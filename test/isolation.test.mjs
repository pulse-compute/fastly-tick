import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { after } from 'node:test'
import { authority, decodeConditionalKvValue, execute, key as sweepKey, store, token } from './admission-fixture.mjs'
import { enabledReceiver, worker, workerToken, workerUrl } from './dispatch-fixture.mjs'
import { ackRecord, delivery, deliveryKey, entry, perItemWriteLimit, registry, registryState } from './registry-fixture.mjs'

const build = process.env.TICK_ISO_BASELINE_WASM
  ? { binary: readFileSync(process.env.TICK_ISO_BASELINE_WASM), cleanup() {} }
  : enabledReceiver({ timingProfile: 'five-second', traceDecisions: true })
after(() => build.cleanup())
const baseline = build.binary
const candidate = process.env.TICK_ISO_CANDIDATE_WASM && readFileSync(process.env.TICK_ISO_CANDIDATE_WASM)
const subject = candidate || baseline
const slotMs = 30000
const sweepMs = 5000
const warmSlot = 60000
const freshSlots = [90000, 120000, 150000]
const key = deliveryKey('uptime')

// Each experiment has independent receiver and worker stores. Send the actual
// receiver request to the emitted worker and return its actual response headers.
function fixture() {
  const state = registryState(registry([entry('uptime', { everyMs: slotMs })]))
  const receipts = authority()
  const sent = []
  function accept(request) {
    const reply = worker({ state: receipts, request: {
      method: request.method, path: '/__tick/run', headers: request.headers, body: request.body,
    } })
    assert.equal(reply.response.status, 202)
    return { status: reply.response.status, headers: Object.fromEntries(reply.response.headers) }
  }
  function beat(binary, nowMs, { fault, receive = accept } = {}) {
    const response = {}
    const decisions = []
    const result = execute({ binary, state, nowMs, fault,
      secrets: { TICK_PROBE_TOKEN: token, UPTIME_TICK_TOKEN: workerToken },
      fixtures: { [workerUrl]: response },
      onOutboundRequest(request) {
        sent.push(Object.fromEntries(request.headers)['x-tick-invocation-id'])
        Object.assign(response, receive(request))
      },
      onLogWrite(line) { if (line.includes('fastly_tick.decision')) decisions.push(line.trim()) },
    })
    assert.equal(result.response.status, 200)
    return { ...result, decisions }
  }
  function slots() {
    const records = receipts.stores.get('worker_state') ?? new Map()
    return [...records.values()].map(item => decodeConditionalKvValue(item.wire).scheduledForMs).sort((a, b) => a - b)
  }
  return { state, beat, slots, sent, accept }
}

function replay(binary, { stale, expectStall }) {
  const run = fixture()
  // Produce the old receipt and the fallback ACK through the actual two modules.
  // A second sweep promotes the pending delivery, creating a newer generation.
  run.beat(baseline, warmSlot, { fault: perItemWriteLimit() })
  const old = run.state.get(store, key)
  assert.equal(delivery(run.state).status, 'pending')
  const expectedAck = { version: 1, runId: 'uptime:slot:60000', scheduledForMs: warmSlot }
  assert.deepEqual(ackRecord(run.state), expectedAck)
  run.beat(baseline, warmSlot + sweepMs)
  const current = run.state.get(store, key)
  assert.equal(delivery(run.state).status, 'acked')
  assert.ok(current.generation > old.generation)
  assert.deepEqual(run.slots(), [warmSlot])
  const tag = old.generation.toString(16).padStart(6, '0').slice(-6)
  function fault(stage, detail) {
    if (stale && stage === 'lookup' && detail.key === key) return { observation: old }
  }
  for (const slot of freshSlots) {
    for (let nowMs = slot; nowMs < slot + slotMs; nowMs += sweepMs) {
      const result = run.beat(binary, nowMs, { fault })
      assert.equal(result.headers['x-tick-admission'], 'admitted')
      if (expectStall) {
        assert.equal(result.decisions.length, 1)
        assert.ok(result.decisions[0].includes('targetSlotMs=' + slot + ' deliveryRead=found observedSlotMs=' + warmSlot))
        assert.ok(result.decisions[0].includes('generationTag=' + tag + ' '))
        assert.match(result.decisions[0], /ack=match reservation=conflict /)
        assert.equal(run.state.get(store, key).generation, current.generation)
        assert.deepEqual(ackRecord(run.state), expectedAck)
      } else if (nowMs === slot) {
        assert.ok(run.slots().includes(slot), 'missing durable receipt on first eligible sweep for slot ' + slot)
      }
    }
  }
  const expected = expectStall ? [warmSlot] : [warmSlot, ...freshSlots]
  assert.deepEqual(run.slots(), expected)
  assert.deepEqual(run.sent, expected.map(slot => 'uptime:slot:' + slot))
}

test('legacy receiver loses all 18 stale reservations across three fresh slots', () => {
  replay(baseline, { stale: true, expectStall: true })
})
test('fresh-read control accepts each of the three slots on its first sweep', () => {
  replay(baseline, { stale: false, expectStall: false })
})
if (candidate) {
  test('candidate accepts each fresh slot once while the legacy read stays stale', () => {
    replay(candidate, { stale: true, expectStall: false })
  })
}

test('two admitted receivers racing for the same slot produce one callback and receipt', () => {
  const run = fixture()
  let winner
  const loser = run.beat(subject, warmSlot, { fault(stage, detail) {
    // Suspend the first reservation until a second admitted sweep in the same
    // worker slot has finished. Only the receiver that wins the write may send.
    if (!winner && stage === 'insert' && detail.key !== sweepKey) winner = run.beat(subject, warmSlot + sweepMs)
  } })
  assert.equal(loser.headers['x-tick-admission'], 'admitted')
  assert.equal(winner.headers['x-tick-admission'], 'admitted')
  assert.equal(loser.outboundRequests.length, 0)
  assert.deepEqual(run.sent, ['uptime:slot:60000'])
  assert.deepEqual(run.slots(), [warmSlot])
})

test('a lost ACK retries the same invocation with one durable receipt', () => {
  const run = fixture()
  const lost = run.beat(subject, warmSlot, { receive(request) {
    return { ...run.accept(request), transportStatus: 1 }
  } })
  assert.equal(lost.headers['x-tick-dispatch'], 'unacknowledged')
  assert.deepEqual(run.slots(), [warmSlot])
  const retry = run.beat(subject, warmSlot + sweepMs)
  assert.equal(retry.headers['x-tick-dispatch'], 'acked')
  run.beat(subject, warmSlot + 2 * sweepMs)
  assert.deepEqual(run.sent, ['uptime:slot:60000', 'uptime:slot:60000'])
  assert.deepEqual(run.slots(), [warmSlot])
})

test('a callback arriving across a slot boundary cannot acknowledge the new invocation', () => {
  const run = fixture()
  let delayedRequest
  run.beat(subject, warmSlot + slotMs - sweepMs, { receive(request) {
    delayedRequest = request
    return { neverHeaders: true }
  } })
  assert.deepEqual(run.slots(), [])
  const next = run.beat(subject, warmSlot + slotMs, { receive(request) {
    run.accept(request)
    // Deliver the delayed old callback after the new receipt, then give the
    // new request the old ACK. Its invocation ID must fail validation.
    return run.accept(delayedRequest)
  } })
  assert.equal(next.headers['x-tick-dispatch'], 'unacknowledged')
  assert.deepEqual(run.slots(), [warmSlot, warmSlot + slotMs])
  const retry = run.beat(subject, warmSlot + slotMs + sweepMs)
  assert.equal(retry.headers['x-tick-dispatch'], 'acked')
  assert.deepEqual(run.sent, ['uptime:slot:60000', 'uptime:slot:90000', 'uptime:slot:90000'])
  assert.deepEqual(run.slots(), [warmSlot, warmSlot + slotMs])
})
