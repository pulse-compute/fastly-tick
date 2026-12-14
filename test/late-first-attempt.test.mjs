import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { buildReceiver } from '../scripts/build-profile.mjs'
import { reconcile } from '../scripts/reconcile.mjs'
import { authority, decodeConditionalKvValue, execute, store, token } from './admission-fixture.mjs'
import { workerToken, workerUrl } from './dispatch-fixture.mjs'
import { entry, registry, registryKey, seed } from './registry-fixture.mjs'

const tmp = mkdtempSync(join(tmpdir(), 'tick-late-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
const qa = { timingProfile: 'five-second', dispatchEnabled: true, slotClaims: true, spareRetries: true,
  kvBudgetMs: 2000, instrumentation: 'full', traceDecisions: true }
function compile(lateFirstAttempts) {
  const out = join(tmp, String(lateFirstAttempts))
  buildReceiver(out, { ...qa, lateFirstAttempts })
  const settings = JSON.parse(readFileSync(join(out, 'dist/receiver-settings.json')))
  assert.equal(settings.lateFirstAttempts, lateFirstAttempts)
  assert.equal(settings.kvBudgetMs, 2000)
  return readFileSync(join(out, 'dist/bin/main.wasm'))
}
const control = compile(false)
const candidate = compile(true)

const ids = [...'abcdefgh']
const claim = id => 'fastly-tick-v2/claim/' + id + ':slot:60000'
const ack = id => 'fastly-tick-v2/ack/' + id + ':slot:60000'
const read = (state, key) => decodeConditionalKvValue(state.get(store, key).wire)
function cohort(rotation = 0, workers = ids) {
  const state = authority({ version: 1, nextSweepAtMs: 60000, rotation, nextWorkerIndex: rotation % 8 })
  return seed(state, registryKey, registry(workers.map(id => entry(id, { everyMs: 30000, maxAttempts: 2 }))))
}
function beat(binary, state, offset, fault, delayMs = 0) {
  const fixture = { status: 202, delayMs }
  const nowMs = 60000 + offset
  const result = execute({ binary, state, nowMs, fault, fixtures: { [workerUrl]: fixture },
    headers: { 'x-tick-probe-token': token, 'x-tick-probe-kind': 'healthcheck' },
    secrets: { TICK_PROBE_TOKEN: token, UPTIME_TICK_TOKEN: workerToken },
    onOutboundRequest(request) {
      const id = Object.fromEntries(request.headers)['x-tick-invocation-id']
      fixture.headers = { 'x-tick-invocation-id': id }
    },
  })
  assert.equal(result.response.status, 200)
  assert.ok(result.outboundRequests.length <= 2)
  return result
}

// Recorded sweep offsets and cursors from the three affected slots of qa-tick51-4443f4cf.
// Inject aggregate elapsed time at the last known gate. The live traces do not
// attribute that time to one KV call or measure the latency of an unsent request.
const slots = [
  { rotation: 156, offsets: [5033, 12971, 19855, 26639], slow: 'f', stage: 'insert', ms: 2771, missed: ['e', 'f'] },
  { rotation: 594, offsets: [1966, 8693, 15494, 22365], slow: 'a', stage: 'insert', ms: 2719, missed: ['a'] },
  { rotation: 752, offsets: [2685, 9630, 16781, 24271], slow: 'h', stage: 'lookup', ms: 2535, missed: ['h'] },
]
test('four sweeps can cover the observed pre-send misses when new work fits', async () => {
  for (const { rotation, offsets, slow, stage, ms, missed } of slots) {
    for (const binary of [control, candidate]) {
      const state = cohort(rotation)
      const receipts = new Set()
      for (const offset of offsets) {
        const result = beat(binary, state, offset, (op, detail) => {
          if (op === stage && detail.key === claim(slow)) return { readyDelayMs: ms }
        })
        for (const request of result.outboundRequests) {
          const headers = Object.fromEntries(request.headers)
          const id = headers['x-tick-invocation-id']
          assert.equal(headers['x-tick-attempt'], '1')
          assert.ok(!receipts.has(id))
          receipts.add(id)
        }
      }
      const expected = binary === control ? missed : []
      assert.deepEqual(ids.filter(id => !state.get(store, ack(id))), expected)
      const report = await reconcile({ workers: ids, startMs: 60000, endMs: 90000, everyMs: 30000,
        stateStoreId: 'state', receiptStoreId: 'receipts', receiptPrefix: '', instrumentation: 'full' }, {
        async *keys(id) { yield* id === 'state' ? state.stores.get(store).keys() : receipts },
        async evidence(key) { return read(state, key) },
      }, 90000)
      assert.equal(report.evidence.sweepKeys, 4)
      assert.deepEqual(report.evidence.incompleteAtMs, [])
      assert.equal(report.receipts, 8 - expected.length)
      assert.equal(report.retries.sent, 0)
      const count = binary === candidate ? missed.length : 0
      assert.deepEqual(report.shortAcks, { sent: count, acked: count })
      if (binary === control) {
        assert.deepEqual(report.misses.map(m => m.decisions[0].fence),
          slow === 'f' ? ['none', 'SEND_WORK'] : [slow === 'a' ? 'SEND_WORK' : 'PREPARATION'])
      }
    }
  }
})

test('the QA profile is explicit and reports the actual KV budget', () => {
  for (const option of [{ lateFirstAttempts: 'true' }, { kvBudgetMs: 3000 },
    { lateFirstAttempts: true, slotClaims: false }, { lateFirstAttempts: true, timingProfile: 'standard' },
    { lateFirstAttempts: true, dispatchEnabled: false }]) {
    assert.throws(() => buildReceiver(null, { ...qa, ...option }), /lateFirstAttempts|kvBudgetMs/)
  }
  const status = execute({ binary: candidate, path: '/__tick/status' })
  assert.equal(JSON.parse(status.response.body).kvBudgetMs, 2000)
})

const delayedClaim = (id, ms) => (op, detail) => {
  if (op === 'insert' && detail.key === claim(id)) return { readyDelayMs: ms }
}

test('both positions retain the normal wait up to the strict send cutoff and keep settlement funded', () => {
  for (const [id, position] of [['a', 'p1'], ['b', 'p2']]) {
    for (const [ms, short, sent] of [[2499, 0, 1], [2500, 1, 1], [2999, 1, 1], [3000, 0, 0]]) {
      const state = cohort()
      beat(candidate, state, 0, delayedClaim(id, ms))
      const row = read(state, (ms < 2500 ? 'qa/trace/' : 'qa/anomaly/') + 60000)
      assert.equal(row[position + 'ShortAck'], short)
      assert.equal(row[position + 'Sent'], sent)
      assert.equal(row[position + 'Fence'], sent ? 'none' : 'SEND_WORK')
      assert.equal(read(state, claim(id)).inFlightUntilMs, 63500)
      assert.equal(Boolean(state.get(store, ack(id))), !!sent)
    }
  }
})

test('a slow reply is accepted on time with a full wait but never as a short-window ACK', () => {
  for (const [delay, wait, accepted] of [[0, 600, true], [2500, 499, true], [2500, 500, false], [2500, 600, false]]) {
    const state = cohort(0, ['a'])
    const result = beat(candidate, state, 0, delayedClaim('a', delay), wait)
    assert.equal(result.outboundRequests.length, 1)
    assert.equal(Boolean(state.get(store, ack('a'))), accepted)
    if (!accepted) {
      const row = read(state, 'qa/anomaly/60000')
      assert.equal(row.p1ShortAck, 1)
      assert.ok(['late-ack', 'timeout'].includes(row.p1Outcome))
    }
  }
})

test('slot expiry, uncertain writes and later retries cannot use the short window', () => {
  const edge = cohort(0, ['a'])
  assert.equal(beat(candidate, edge, 27000, delayedClaim('a', 2500)).outboundRequests.length, 0)
  for (const fault of [{ status: 1, commit: true }, { kvError: 4 }]) {
    const state = cohort(0, ['a'])
    const result = beat(candidate, state, 0, (stage, detail) => {
      if (stage === 'insert' && detail.key === claim('a')) return { ...fault, readyDelayMs: 2600 }
    })
    assert.equal(result.outboundRequests.length, 0)
  }
  const state = cohort(0, ['a'])
  beat(candidate, state, 0, delayedClaim('a', 3000))
  const result = beat(candidate, state, 5000, delayedClaim('a', 2600))
  const row = read(state, 'qa/anomaly/65000')
  assert.equal(row.p1Retry, 1)
  assert.equal(row.p1ShortAck, 0)
  assert.equal(result.outboundRequests.length, 0)
  assert.equal(read(state, claim('a')).attempts, 2)
})

test('the second worker still misses when the first reply consumes the available time', () => {
  const state = cohort()
  const result = beat(candidate, state, 0, delayedClaim('a', 2771), 250)
  assert.equal(result.outboundRequests.length, 1)
  assert.ok(state.get(store, ack('a')))
  assert.equal(state.get(store, claim('b')), undefined)
  assert.equal(read(state, 'qa/anomaly/60000').p2Claim, 'read-fence')
})

test('late second-position preparation requires enough slot time and a fresh claim', () => {
  const edge = cohort()
  beat(candidate, edge, 26965, (op, detail) => {
    if (op === 'lookup' && detail.key === claim('b')) return { readyDelayMs: 2535 }
  })
  assert.equal(read(edge, 'qa/anomaly/86965').p2Fence, 'SLOT')
  assert.equal(edge.get(store, claim('b')), undefined)

  const state = cohort(0, ['a', 'b'])
  seed(state, claim('b'), { version: 1, runId: 'b:slot:60000', everyMs: 30000, scheduledForMs: 60000,
    attempts: 1, status: 'pending', nextAttemptAtMs: 65000, inFlightUntilMs: 63500, droppedScheduledForMs: -1 })
  const result = beat(candidate, state, 6000, delayedClaim('a', 2600))
  assert.equal(result.outboundRequests.length, 1)
  assert.equal(read(state, claim('b')).attempts, 1)
  assert.equal(read(state, 'qa/anomaly/66000').p2ShortAck, 0)
})
