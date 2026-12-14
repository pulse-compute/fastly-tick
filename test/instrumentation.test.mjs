import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { buildReceiver } from '../scripts/build-profile.mjs'
import { management } from '../scripts/soak-observer.mjs'
import { reconcile } from '../scripts/reconcile.mjs'
import { authority, decodeConditionalKvValue, execute, store, token, wasm } from './admission-fixture.mjs'
import { worker, workerToken, workerUrl } from './dispatch-fixture.mjs'
import { entry, registry, registryState } from './registry-fixture.mjs'

const tmp = mkdtempSync(join(tmpdir(), 'tick-recorder-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
const qa = { timingProfile: 'five-second', slotClaims: true, spareRetries: true, dispatchEnabled: true }
function compile(instrumentation, options) {
  const out = join(tmp, instrumentation)
  buildReceiver(out, { ...options, instrumentation })
  const meta = JSON.parse(readFileSync(join(out, 'dist/receiver-settings.json')))
  assert.equal(meta.instrumentation, instrumentation)
  return readFileSync(join(out, 'dist/bin/main.wasm'))
}

test('the off build is byte-identical to the independently compiled raw receiver', () => {
  const off = compile('off', {})
  assert.ok(off.equals(wasm))
  for (const marker of ['qa/trace/', 'qa/anomaly/', 'FASTLYTICKEVIDENCE', 'FASTLYTICKRETRY', 'fastly_tick.decision']) {
    for (const enc of ['utf8', 'utf16le']) assert.ok(!off.includes(Buffer.from(marker, enc)), marker)
  }
  for (const bad of ['all', false, null, 'full', 'anomalies']) {
    assert.throws(() => buildReceiver(null, { instrumentation: bad }), /instrumentation/)
  }
})

const full = compile('full', qa)
const anomalies = compile('anomalies', qa)
const ids = ['uptime', 'peer']
const startMs = 60000
const runId = 'uptime:slot:60000'
const cohort = (workers = ids) => registryState(registry(workers.map(id => entry(id, { everyMs: 30000 }))))
const read = (state, key) => decodeConditionalKvValue(state.get(store, key).wire)
function beat(binary, state, nowMs, { drop, fault } = {}) {
  const response = {}
  const result = execute({ binary, state, nowMs, fault, secrets: { TICK_PROBE_TOKEN: token, UPTIME_TICK_TOKEN: workerToken },
    headers: { 'x-tick-probe-token': token, 'x-tick-probe-kind': 'healthcheck' },
    fixtures: { [workerUrl]: response },
    onOutboundRequest(request) {
      const id = Object.fromEntries(request.headers)['x-tick-invocation-id']
      response.status = id === drop ? 503 : 202
      response.headers = { 'x-tick-invocation-id': id }
    },
  })
  assert.equal(result.response.status, 200)
  const writes = result.calls.filter(c => c.stage === 'insert').map(c => c.key)
  const evidence = writes.filter(key => key.startsWith('qa/'))
  assert.ok(evidence.length <= 1)
  if (evidence.length) assert.equal(writes.at(-1), evidence[0])
  return { ...result, evidence }
}

test('only full records healthy admissions including a zero-send sweep', () => {
  for (const binary of [full, anomalies]) {
    const state = cohort()
    for (const now of [60000, 65000]) {
      const { evidence, headers } = beat(binary, state, now)
      assert.equal(headers['x-tick-sends'], now === 60000 ? '2' : '0')
      assert.deepEqual(evidence, binary === full ? ['qa/trace/' + now] : [])
    }
    assert.deepEqual(beat(binary, state, 65100).evidence, [])
  }
})

test('both profiles separate outcomes, reservations and retries, including a suppressed retry', () => {
  for (const binary of [full, anomalies]) {
    const state = cohort()
    beat(binary, state, startMs, { drop: runId })
    const failed = read(state, 'qa/anomaly/60000')
    assert.equal(failed.p1Outcome, 'unacknowledged')
    assert.equal(failed.p2Outcome, 'acked')
    assert.equal(failed.p1NextMs, 65000)
    assert.equal(failed.p1LeaseMs, 63500)
    assert.ok(!JSON.stringify(failed).includes(workerToken))
    const conflict = binary === full
    beat(binary, state, 65000, { fault(stage, detail) {
      if (conflict && stage === 'insert' && detail.key === 'fastly-tick-v2/claim/' + runId) return { kvError: 7 }
    } })
    const retry = read(state, 'qa/anomaly/65000')
    assert.equal(retry.p1Outcome, 'skipped')
    assert.equal(retry.p2Retry, 1)
    assert.equal(retry.p2Attempt, 2)
    assert.equal(retry.p2Sent, Number(!conflict))
    assert.equal(retry.p2Claim === 'stored', !conflict)
    assert.equal(retry.p2Outcome, conflict ? 'skipped' : 'acked')
  }
})

test('a late second position cannot inherit the first ACK', () => {
  const state = cohort()
  beat(anomalies, state, 60000, { fault(stage, detail) {
    if (stage === 'lookup' && detail.key === 'fastly-tick-v2/claim/peer:slot:60000') return { readyDelayMs: 2500 }
  } })
  const row = read(state, 'qa/anomaly/60000')
  assert.equal(row.p1Outcome, 'acked')
  assert.equal(row.p2Claim, 'write-fence')
  assert.equal(row.p2Fence, 'PREPARATION')
  assert.equal(row.p2CheckMs, 62500)
  assert.equal(row.p2Sent, 0)
  assert.equal(row.p2Outcome, 'skipped')
})

test('a failed or unfunded recorder cannot change delivered work or issue a retry', () => {
  for (const slow of [true, false]) {
    const state = cohort()
    const result = beat(full, state, 60000, { fault(stage, detail) {
      if (stage !== 'insert') return
      if (slow && detail.key === 'fastly-tick-v2/ack/peer:slot:60000') return { readyDelayMs: 3500 }
      if (detail.key.startsWith('qa/')) return { kvError: 7 }
    } })
    assert.equal(result.evidence.length, Number(!slow))
    assert.equal(result.headers['x-tick-acks'], '2')
    assert.equal(result.outboundRequests.length, 2)
    assert.ok(state.get(store, 'fastly-tick-v2/ack/' + runId))
    assert.ok(!state.get(store, 'qa/trace/60000'))
    assert.ok(result.logs.some(log => log.message.includes(slow ? 'SKIPPED' : 'UNCONFIRMED')))
  }
})

const config = { startMs, endMs: 150000, everyMs: 30000, workers: ids, receiptPrefix: 'fastly-tick-fixture/',
  stateStoreId: 'state123456', receiptStoreId: 'receipt123456', instrumentation: 'full' }

test('a fresh read-only process reconstructs completed slots, with no sampler ledger', async () => {
  const state = cohort()
  beat(full, state, 60000, { drop: runId })
  beat(full, state, 65000)
  beat(full, state, 70000)
  beat(full, state, 90000, { drop: 'peer:slot:90000' })
  beat(full, state, 120000)
  const workerKeys = ['uptime:slot:30000', runId, runId, 'peer:slot:60000', 'uptime:slot:90000',
    'peer:slot:120000'].map(id => config.receiptPrefix + id)
  const reads = []
  const api = management(config, token, async (url, options) => {
    assert.equal(options.method, 'GET')
    const { pathname, searchParams } = new URL(url)
    const key = decodeURIComponent(pathname.split('/keys/')[1] ?? '')
    if (key) {
      assert.equal(searchParams.get('consistency'), 'strong')
      if (key === config.receiptPrefix + runId) {
        return Response.json({ __pulseKv: 1, value: { version: 1, worker: 'uptime', scheduledForMs: startMs, runId, firstAttempt: '2' } })
      }
      reads.push(key)
      return Response.json({ __pulseKv: 1, value: read(state, key) })
    }
    const keys = pathname.includes(config.stateStoreId) ? [...state.stores.get(store).keys()] : workerKeys
    return searchParams.get('cursor') === 'next'
      ? Response.json({ data: keys.slice(1), meta: {} })
      : Response.json({ data: keys.slice(0, 1), meta: { next_cursor: 'next' } })
  })
  const report = await reconcile(config, api, 129000)
  assert.equal(report.slots, 2)
  assert.equal(report.receipts, 3)
  assert.equal(report.allWorkers, 1)
  assert.equal(report.claims, 4)
  assert.equal(report.receiverAcks, 3)
  assert.deepEqual(report.retries, { eligible: 1, reserved: 1, sent: 1, acked: 1, workerAuditKeys: 0 })
  assert.deepEqual(report.retryReceipts, { firstStoredOnRetry: 1, firstStoredOnInitial: 0, unknown: 0 })
  assert.deepEqual(report.evidence.incompleteAtMs, [])
  assert.equal(report.evidence.sweepKeys, 4)
  assert.equal(report.evidence.longestSpacingMs, 20000)
  assert.deepEqual(reads, ['qa/anomaly/60000', 'qa/anomaly/65000', 'qa/anomaly/90000'])
  const missed = report.misses[0]
  assert.equal(missed.runId, 'peer:slot:90000')
  assert.equal(missed.decisions.length, 1)
  assert.equal(missed.decisions[0].position, 1)
  assert.equal(missed.decisions[0].outcome, 'unacknowledged')
  assert.equal(missed.decisions[0].remainingWorkMs, 4000)
  assert.ok(!JSON.stringify(report).includes(token))
})

test('unavailable evidence stays unknown and a partial listing never produces a census', async () => {
  const api = {
    async *keys(storeId) {
      if (storeId === config.stateStoreId) yield 'qa/anomaly/60000'
      else yield config.receiptPrefix + runId
    },
    async evidence() { throw Error(token) },
  }
  const report = await reconcile({ ...config, instrumentation: 'anomalies' }, api, 90000)
  assert.equal(report.missesWithoutDecision, 1)
  assert.equal(report.receiptsWithoutAck, 1)
  assert.equal(report.evidence.longestSpacingMs, null)
  assert.deepEqual(report.evidence.incompleteAtMs, [60000])
  assert.ok(!JSON.stringify(report).includes(token))
  await assert.rejects(reconcile(config, { ...api, async *keys() { yield 'first'; throw Error('listing failed') } },
    90000), /listing failed/)
})

test('the QA fixture preserves which attempt stored the receipt across duplicate acceptance', () => {
  const out = join(tmp, 'worker')
  execFileSync(process.execPath, ['scripts/build-worker.mjs', join(tmp, 'full/dist/receiver-settings.json'), out])
  const binary = readFileSync(join(out, 'dist/bin/main.wasm'))
  for (const first of ['1', '2']) {
    const state = authority()
    for (const attempt of [first, '2']) {
      const result = worker({ binary, state, request: {
        method: 'POST', path: '/__tick/run', headers: {
          authorization: 'Bearer ' + workerToken, 'x-tick-invocation-id': runId,
          'x-tick-attempt': attempt, 'content-type': 'application/json',
        }, body: '{"worker":"uptime","scheduledForMs":60000}',
      } })
      assert.equal(result.response.status, 202)
      const receipt = state.get('worker_state', config.receiptPrefix + runId)
      assert.equal(decodeConditionalKvValue(receipt.wire).firstAttempt, first)
      assert.equal(state.stores.get('worker_state').size, 1)
    }
  }
})

test('healthy eight-worker rotation adds zero anomaly writes and one full record per sweep', () => {
  for (const binary of [full, anomalies]) {
    const state = cohort([...'abcdefgh'])
    let reads = 0, sends = 0, writes = 0
    for (let now = 60000; now < 90000; now += 5000) {
      const r = beat(binary, state, now)
      sends += r.outboundRequests.length
      reads += r.calls.filter(c => c.stage === 'lookup').length
      writes += r.calls.filter(c => c.stage === 'insert').length
    }
    assert.deepEqual([reads, sends, writes], [28, 8, binary === full ? 28 : 22])
    if (binary === full) {
      const last = read(state, 'qa/trace/85000')
      assert.equal(last.spare, true)
      assert.equal(last.p1PrimaryDone, 1)
      assert.equal(last.p2AlternateDone, 1)
      assert.equal(last.p1Sent + last.p2Sent, 0)
    }
  }
})

test('the recorder distinguishes a blocked send from a blocked reservation', () => {
  const state = cohort()
  beat(anomalies, state, startMs, { fault(stage, detail) {
    if (stage === 'insert' && detail.key === 'fastly-tick-v2/claim/' + runId) return { readyDelayMs: 2500 }
  } })
  const row = read(state, 'qa/anomaly/60000')
  assert.equal(row.p1Claim, 'stored')
  assert.equal(row.p1Fence, 'SEND_WORK')
  assert.equal(row.p1Outcome, 'budget-exhausted')
  assert.equal(row.p1Sent, 0)
})
