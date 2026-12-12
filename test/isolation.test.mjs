import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { after } from 'node:test'
import { authority, decodeConditionalKvValue, execute, key as sweepKey, store, token } from './admission-fixture.mjs'
import { enabledReceiver, worker, workerToken, workerUrl } from './dispatch-fixture.mjs'
import { ackRecord, delivery, deliveryKey, entry, perItemWriteLimit, registry, registryState, seed } from './registry-fixture.mjs'

const build = process.env.TICK_ISO_BASELINE_WASM
  ? { binary: readFileSync(process.env.TICK_ISO_BASELINE_WASM), cleanup() {} }
  : enabledReceiver({ timingProfile: 'five-second', traceDecisions: true })
after(() => build.cleanup())
const baseline = build.binary
const slotBuild = process.env.TICK_ISO_CANDIDATE_WASM
  ? { binary: readFileSync(process.env.TICK_ISO_CANDIDATE_WASM), cleanup() {} }
  : enabledReceiver({ timingProfile: 'five-second', slotClaims: true })
after(() => slotBuild.cleanup())
const subject = slotBuild.binary
const slotMs = 30000
const sweepMs = 5000
const warmSlot = 60000
const freshSlots = [90000, 120000, 150000]
const key = deliveryKey('uptime')

// Each experiment has independent receiver and worker stores. Send the actual
// receiver request to the emitted worker and return its actual response headers.
function fixture(ids = ['uptime'], options = {}) {
  const state = registryState(registry(ids.map(id => entry(id, { everyMs: slotMs, ...options }))))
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
test('slot claims deliver each fresh slot once while the legacy read stays stale', () => {
  replay(subject, { stale: true, expectStall: false })
})

test('sweep conflict recovery dispatches from the fresh cursor', () => {
  const run = fixture(['first', 'second', 'uptime', 'peer'])
  const stale = authority({ version: 1, nextSweepAtMs: warmSlot - 10000, rotation: 0 }, 99n).get(store, sweepKey)
  seed(run.state, sweepKey, { version: 1, nextSweepAtMs: warmSlot, rotation: 2 }, 100n)
  let sweepReads = 0
  const result = run.beat(subject, warmSlot, {
    fault(stage, detail) {
      if (stage === 'lookup' && detail.key === sweepKey && ++sweepReads === 1) return { observation: stale }
    },
    receive(request) {
      const id = Object.fromEntries(request.headers)['x-tick-invocation-id']
      return id.startsWith('uptime:') ? run.accept(request) : { status: 202, headers: { 'x-tick-invocation-id': id } }
    },
  })
  assert.equal(result.headers['x-tick-admission'], 'admitted')
  assert.equal(result.headers['x-tick-acks'], '2')
  assert.equal(sweepReads, 2)
  assert.deepEqual(run.sent, [`uptime:slot:${warmSlot}`, `peer:slot:${warmSlot}`])
  assert.deepEqual(run.slots(), [warmSlot])
})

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

test('both positions persist separate slot ACKs and advance without reading the prior claim', () => {
  const ids = ['uptime', 'peer']
  const run = fixture(ids)
  const slotKey = (kind, id, slot) => 'fastly-tick-v2/' + kind + '/' + id + ':slot:' + slot
  function receive(request) {
    const id = Object.fromEntries(request.headers)['x-tick-invocation-id']
    return id.startsWith('uptime:') ? run.accept(request) : { status: 202, headers: { 'x-tick-invocation-id': id } }
  }
  for (const slot of [warmSlot, warmSlot + slotMs]) {
    const accepted = run.beat(subject, slot, { receive, fault: perItemWriteLimit() })
    for (const id of ids) {
      const claim = run.state.get(store, slotKey('claim', id, slot))
      const ack = run.state.get(store, slotKey('ack', id, slot))
      assert.equal(decodeConditionalKvValue(claim.wire).attempts, 1)
      assert.deepEqual(decodeConditionalKvValue(ack.wire), { version: 1, runId: id + ':slot:' + slot, scheduledForMs: slot })
    }
    const writes = accepted.calls.filter(call => call.stage === 'insert' && call.key.startsWith('fastly-tick-v2/'))
    assert.equal(writes.length, 4)
    const again = run.beat(subject, slot + sweepMs, { receive })
    assert.equal(again.outboundRequests.length, 0)
    assert.ok(!again.calls.some(call => call.stage === 'insert' && call.key.startsWith('fastly-tick-v2/')))
    if (slot > warmSlot) {
      assert.ok(![...accepted.calls, ...again.calls].some(call => call.key?.endsWith(':slot:' + warmSlot)))
    }
    const response = execute({ binary: subject, state: run.state, nowMs: slot + sweepMs,
      path: '/__tick/status', headers: { 'x-tick-probe-token': token, 'x-tick-worker-id': 'uptime' } })
    const status = JSON.parse(response.response.body)
    assert.equal(status.scope, 'current-slot')
    assert.equal(status.deliveryStatus, 'acked')
    assert.equal(status.scheduledForMs, slot)
  }
  assert.deepEqual(run.slots(), [warmSlot, warmSlot + slotMs])
})

test('a stale missing claim at the current slot cannot authorize a second first attempt', () => {
  const run = fixture()
  run.beat(subject, warmSlot)
  let lookupKey
  const result = run.beat(subject, warmSlot + sweepMs, { fault(stage, detail) {
    if (stage === 'lookup') lookupKey = detail.key
    if (stage === 'lookup_wait_v2' && lookupKey === 'fastly-tick-v2/claim/uptime:slot:60000') return { kvError: 3 }
  } })
  assert.ok(result.calls.some(call => call.stage === 'insert' && call.key.startsWith('fastly-tick-v2/claim/')))
  assert.equal(result.outboundRequests.length, 0)
  assert.deepEqual(run.sent, ['uptime:slot:60000'])
})

test('an uncertain initial claim suppresses the send whether the write committed or failed', () => {
  for (const commit of [true, false]) {
    const run = fixture()
    const result = run.beat(subject, warmSlot, { fault(stage, detail) {
      if (stage === 'insert' && detail.key.startsWith('fastly-tick-v2/claim/')) return { status: 1, commit }
    } })
    assert.equal(result.outboundRequests.length, 0)
    assert.deepEqual(run.slots(), [])
    assert.equal(Boolean(run.state.get(store, 'fastly-tick-v2/claim/uptime:slot:60000')), commit)
    run.beat(subject, warmSlot + slotMs)
    assert.deepEqual(run.slots(), [warmSlot + slotMs])
  }
})

const claimKey = 'fastly-tick-v2/claim/uptime:slot:60000'
const slotAckKey = 'fastly-tick-v2/ack/uptime:slot:60000'
const matchingAck = { version: 1, scheduledForMs: warmSlot, runId: 'uptime:slot:60000' }

test('slot claims allow at most one later-sweep retry even when same-heartbeat retry is enabled', () => {
  for (const maxAttempts of [1, 2, 3]) {
    const run = fixture(['uptime'], { sameHeartbeatRetry: true, maxAttempts })
    const attempts = []
    function loseReply(request) {
      attempts.push(Object.fromEntries(request.headers)['x-tick-attempt'])
      run.accept(request)
      return { neverHeaders: true }
    }
    run.beat(subject, warmSlot, { receive: loseReply })
    assert.deepEqual(attempts, ['1'])
    for (let t = warmSlot + sweepMs; t < warmSlot + slotMs; t += sweepMs) run.beat(subject, t, { receive: loseReply })
    assert.deepEqual(attempts, maxAttempts === 1 ? ['1'] : ['1', '2'])
    assert.deepEqual(run.slots(), [warmSlot])
    assert.equal(decodeConditionalKvValue(run.state.get(store, claimKey).wire).status, 'exhausted')
  }
})

test('a late ACK or an unreadable ACK check suppresses a retry before dispatch', () => {
  for (const scenario of ['already-acked', 'acked-during-reservation', 'failed-first-read', 'failed-second-read']) {
    const run = fixture()
    run.beat(subject, warmSlot, { receive(request) { return { ...run.accept(request), transportStatus: 1 } } })
    if (scenario === 'already-acked') seed(run.state, slotAckKey, matchingAck)
    let reservations = 0, reads = 0, lookup
    const retry = run.beat(subject, warmSlot + sweepMs, { fault(stage, detail) {
      if (stage === 'insert' && detail.key === claimKey) {
        reservations++
        if (scenario === 'acked-during-reservation') seed(run.state, slotAckKey, matchingAck)
      }
      if (stage === 'lookup') lookup = detail.key
      if (stage === 'lookup_wait_v2' && lookup === slotAckKey) {
        reads++
        if ((reads === 1 && scenario === 'failed-first-read') ||
            (reads === 2 && scenario === 'failed-second-read')) return { status: 1 }
      }
    } })
    const afterReservation = scenario === 'acked-during-reservation' || scenario === 'failed-second-read'
    assert.equal(reservations, afterReservation ? 1 : 0)
    assert.equal(retry.outboundRequests.length, 0)
    assert.deepEqual(run.slots(), [warmSlot])
  }
})

// The QA traces crossed the old 500 ms reservation allowance with a full
// ACK and settlement window still available. Exercise both native send sites.
for (const [position, readMs, writeMs] of [[1, 450, 807], [2, 1223, 605]]) {
  test('slot claim covers a slow reservation in position ' + position, () => {
    for (const [delayMs, shouldSend] of [[writeMs, true], [2499 - readMs, true], [2500 - readMs, false]]) {
      const run = fixture(position === 1 ? ['uptime'] : ['peer', 'uptime'])
      const result = run.beat(subject, warmSlot, {
        fault(stage, detail) {
          if (detail.key !== claimKey) return
          if (stage === 'lookup') return { readyDelayMs: readMs }
          if (stage === 'insert') return { readyDelayMs: delayMs }
        },
        receive(request) {
          const id = Object.fromEntries(request.headers)['x-tick-invocation-id']
          if (id.startsWith('peer:')) return { status: 202, headers: { 'x-tick-invocation-id': id } }
          return run.accept(request)
        },
      })
      assert.equal(run.sent.includes('uptime:slot:60000'), shouldSend, 'elapsed ' + (readMs + delayMs))
      assert.deepEqual(run.slots(), shouldSend ? [warmSlot] : [])
      assert.equal(Boolean(run.state.get(store, slotAckKey)), shouldSend)
      assert.equal(result.headers['x-tick-acks'], String(position - 1 + Number(shouldSend)))
      const claim = decodeConditionalKvValue(run.state.get(store, claimKey).wire)
      assert.equal(claim.inFlightUntilMs, warmSlot + 3500)
      assert.ok(claim.inFlightUntilMs < claim.nextAttemptAtMs)
    }
  })
}

test('a live lease or insufficient ACK time prevents a retry of the old slot', () => {
  for (const scenario of ['live-lease', 'at-deadline', 'slow-reservation']) {
    const run = fixture()
    run.beat(subject, warmSlot, { receive(request) { return { ...run.accept(request), transportStatus: 1 } } })
    if (scenario === 'live-lease') {
      const claim = run.state.get(store, claimKey)
      seed(run.state, claimKey, { ...decodeConditionalKvValue(claim.wire), inFlightUntilMs: 67000 }, claim.generation + 1n)
    }
    const t = scenario === 'live-lease' ? 65000 : scenario === 'at-deadline' ? 89000 : 88900
    const retry = run.beat(subject, t, { fault(stage, detail) {
      if (scenario === 'slow-reservation' && stage === 'insert' && detail.key === claimKey) return { readyDelayMs: 150 }
    } })
    const writes = retry.calls.filter(call => call.stage === 'insert' && call.key === claimKey)
    assert.equal(writes.length, scenario === 'slow-reservation' ? 1 : 0)
    assert.equal(retry.outboundRequests.length, 0)
    run.beat(subject, 95000)
    assert.deepEqual(run.sent, ['uptime:slot:60000', 'uptime:slot:90000'])
    assert.deepEqual(run.slots(), [60000, 90000])
  }
})

test('competing later sweeps contend for one retry in either candidate position', () => {
  for (const ids of [['uptime', 'peer'], ['peer', 'uptime']]) {
    const run = fixture(ids)
    function respond(request) {
      const id = Object.fromEntries(request.headers)['x-tick-invocation-id']
      if (id.startsWith('peer:')) return { status: 202, headers: { 'x-tick-invocation-id': id } }
      return { ...run.accept(request), transportStatus: 1 }
    }
    run.beat(subject, warmSlot, { receive: respond })
    let winner
    run.beat(subject, warmSlot + sweepMs, { receive: respond, fault(stage, detail) {
      if (stage === 'insert' && detail.key === claimKey) winner = run.beat(subject, warmSlot + 2 * sweepMs, { receive: respond })
    } })
    assert.equal(winner.outboundRequests.length, 1)
    run.beat(subject, warmSlot + 3 * sweepMs, { receive: respond })
    assert.equal(run.sent.filter(id => id === matchingAck.runId).length, 2)
    assert.deepEqual(run.slots(), [warmSlot])
  }
})
