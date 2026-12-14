import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { Readable } from 'node:stream'
import { collect, fromHeaders, normalize, parseEvent, summarize } from '../scripts/observe.mjs'
import { authority, execute, key, store, token } from './admission-fixture.mjs'
import { enabledReceiver, worker, workerToken, workerUrl } from './dispatch-fixture.mjs'
import { ackKey, delivery, deliveryKey, entry, record, registry, registryState, seed } from './registry-fixture.mjs'

const enabled = enabledReceiver()
after(() => enabled.cleanup())
const events = result => result.logs.map(log => parseEvent(log.message)).filter(Boolean)
const outcome = result => fromHeaders(result.response.headers)
const status = (state, options = {}) => execute({ state, path: '/__tick/status', ...options })
const snapshot = (state, options) => {
  const result = status(state, options)
  assert.equal(result.response.status, 200)
  assert.equal(result.headers['cache-control'], 'no-store')
  assert.deepEqual(result.outboundRequests, [])
  assert.ok(!result.calls.some(call => call.stage === 'insert'))
  assert.ok(!result.trace.some(call => call.module === 'fastly_secret_store' && call.key === 'UPTIME_TICK_TOKEN'))
  return { result, value: JSON.parse(result.response.body) }
}
function send(state, { fixture = { status: 202, headers: {} }, receive, ...options } = {}) {
  return execute({ binary: enabled.binary, state, nowMs: 60000, logEndpointFailure: false,
    secrets: { TICK_PROBE_TOKEN: token, UPTIME_TICK_TOKEN: workerToken }, fixtures: { [workerUrl]: fixture },
    onOutboundRequest(request) {
      fixture.headers = { 'x-tick-invocation-id': Object.fromEntries(request.headers)['x-tick-invocation-id'] }
      receive?.(request, fixture)
    }, ...options,
  })
}

test('status rejects invalid auth and worker selectors before KV; accepts no caller location authority', () => {
  for (const headers of [{}, { 'x-tick-probe-token': '' }, { 'x-tick-probe-token': 'wrong' },
    [['x-tick-probe-token', token], ['x-tick-probe-token', token]],
    { 'x-tick-probe-token': token, ...Object.fromEntries(Array.from({ length: 65 }, (_, i) => ['x-' + i, 'x'])) }]) {
    const result = status(authority(), { headers })
    assert.equal(result.response.status, 401)
    assert.deepEqual(result.calls, [])
    assert.deepEqual(result.logs, [])
  }
  for (const workerId of ['', '../sweep', 'a'.repeat(33), 'UPTIME', 'x\r\nsecret: value']) {
    const result = status(authority(), { headers: { 'x-tick-probe-token': token, 'x-tick-worker-id': workerId } })
    assert.equal(result.response.status, 400)
    assert.deepEqual(result.calls, [])
    assert.ok(!result.response.body.includes(workerId || 'secret'))
  }
  const duplicate = status(authority(), { headers: [['x-tick-probe-token', token], ['x-tick-worker-id', 'a'], ['x-tick-worker-id', 'b']] })
  assert.equal(duplicate.response.status, 400)
  assert.deepEqual(duplicate.calls, [])
  const { value } = snapshot(authority(), { headers: { 'x-tick-probe-token': token, 'fastly-pop': 'DEN' } })
  assert.equal(value.receiverPop, 'unavailable')
  assert.equal(value.logging, 'stdio')
  assert.equal(value.liveGate, 'deferred')
})

test('status reports an ACK kept in the ACK record only for the pending invocation it closes', () => {
  const headers = { 'x-tick-probe-token': token, 'x-tick-worker-id': 'uptime' }
  const state = seed(authority(), deliveryKey('uptime'), record('uptime', { status: 'pending', nextAttemptAtMs: 75000, inFlightUntilMs: 61500 }))
  assert.equal(snapshot(state, { headers }).value.deliveryStatus, 'pending')
  seed(state, ackKey('uptime'), { version: 1, runId: 'uptime:slot:0', scheduledForMs: 0 })
  assert.equal(snapshot(state, { headers }).value.deliveryStatus, 'pending')
  seed(state, ackKey('uptime'), { version: 1, runId: 'uptime:slot:60000', scheduledForMs: 60000 })
  assert.equal(snapshot(state, { headers }).value.deliveryStatus, 'acked')
  const failed = snapshot(state, { headers, fault: (stage, detail) =>
    stage === 'lookup' && detail.key === ackKey('uptime') ? { status: 1 } : undefined })
  assert.equal(failed.value.deliveryStatus, 'pending')
})

test('status reads one sweep plus at most one worker, without changing state or echoing raw KV', () => {
  const state = authority({ version: 1, nextSweepAtMs: 75000, nextWorkerIndex: 1, hidden: 'secret-payload' })
  seed(state, deliveryKey('uptime'), record('uptime', { hidden: 'secret-payload' }))
  const before = [...state.stores.get(store)]
  const first = snapshot(state)
  assert.equal(first.value.sweepRead, 'found')
  assert.equal(first.value.nextSweepAtMs, 75000)
  assert.equal(first.value.deliveryRead, 'not-requested')
  assert.equal(first.result.calls.filter(call => call.stage === 'lookup').length, 1)
  for (const deliveryStatus of ['pending', 'acked', 'exhausted']) {
    const value = record('uptime', { status: deliveryStatus })
    delete value.droppedScheduledForMs // FT-04 compatibility.
    seed(state, deliveryKey('uptime'), value)
    const selected = snapshot(state, { headers: { 'x-tick-probe-token': token, 'x-tick-worker-id': 'uptime' } })
    assert.equal(selected.value.deliveryStatus, deliveryStatus)
    assert.equal(selected.value.droppedScheduledForMs, -1)
    // An attempted pending record also reads that worker's ACK record.
    assert.equal(selected.result.calls.filter(call => call.stage === 'lookup').length, deliveryStatus === 'pending' ? 3 : 2)
    assert.deepEqual(selected.result.logs, [])
    assert.ok(!selected.result.response.body.includes('secret-payload'))
    assert.ok(!selected.result.response.body.includes(token))
  }
  assert.equal(state.get(store, key), before[0][1])
})

test('status labels invalid/failed reads and stops after a slow sweep read', () => {
  const headers = { 'x-tick-probe-token': token, 'x-tick-worker-id': 'uptime' }
  const state = seed(authority({ version: 2, nextSweepAtMs: 75000 }), deliveryKey('uptime'), record('uptime', { attempts: 4 }))
  const invalid = snapshot(state, { headers })
  assert.equal(invalid.value.sweepRead, 'invalid')
  assert.equal(invalid.value.deliveryRead, 'invalid')
  assert.equal(invalid.value.deliveryStatus, 'unknown')
  const slow = snapshot(state, { headers, fault: (stage, detail) =>
    stage === 'lookup' && detail.key === key ? { readyDelayMs: 1500 } : undefined })
  assert.equal(slow.value.deliveryRead, 'budget-exhausted')
  assert.equal(slow.result.calls.filter(call => call.stage === 'lookup').length, 1)
  const failed = snapshot(state, { fault: stage => stage === 'lookup' ? { status: 1 } : undefined })
  assert.equal(failed.value.sweepRead, 'failed')
  const malformed = status(authority({ version: 'bad', nextSweepAtMs: 'secret-payload' }))
  assert.equal(malformed.response.status, 503)
  assert.equal(malformed.response.body, 'status unavailable')
  assert.equal(malformed.headers['cache-control'], 'no-store')
  const noClock = status(authority(), { realtimeClock: () => ({ status: 1 }) })
  assert.equal(noClock.response.status, 503)
  assert.deepEqual(noClock.calls.filter(call => call.stage !== 'clock'), [])
})

test('slow authentication stops before all KV and is measured in response work', () => {
  const result = execute({ secretDelayMs: 1500, logEndpointFailure: false })
  assert.equal(result.response.body, 'healthy')
  assert.equal(result.headers['x-tick-admission'], 'budget-exhausted')
  assert.equal(result.headers['x-tick-response-elapsed-ms'], '1500')
  assert.deepEqual(result.calls.filter(call => call.stage !== 'clock'), [])
  assert.equal(outcome(result).responseElapsedMs, 1500)
})

test('stdout works without a named endpoint and failed writes preserve admission', () => {
  const available = execute({ logEndpointFailure: true })
  assert.deepEqual(events(available).map(event => event.event), ['fastly_tick.probe', 'fastly_tick.outcome'])
  const failed = execute({ logWriteFailure: true })
  assert.equal(failed.response.body, 'healthy')
  assert.equal(failed.headers['x-tick-admission'], 'admitted')
  assert.equal(failed.headers['x-tick-acks'], '0')
  assert.deepEqual(failed.logs, [])
})

test('admitted and duplicate probes retain independent summary counts', () => {
  const state = authority()
  const admitted = execute({ state, logEndpointFailure: false })
  const duplicate = execute({ state, logEndpointFailure: false })
  const summary = summarize([...events(admitted), ...events(duplicate)], 'local')
  assert.equal(summary.authenticatedProbes, 2)
  assert.equal(summary.admissionCounts.admitted, 1)
  assert.equal(summary.admissionCounts['not-due'], 1)
  assert.equal(summary.coverage.incomplete, true)
  assert.equal(summary.receiverPopCoverage, 'unavailable')
})

test('Native receiver ACK is visible in a fresh read-only instance; status does not count as a trigger', () => {
  const state = registryState()
  const workerState = authority()
  const emitted = []
  const accepted = send(state, { onLogWrite(message) { emitted.push(message) }, receive(request, fixture) {
    const result = worker({ state: workerState, request: { method: 'POST', path: '/__tick/run', headers: request.headers, body: request.body } })
    fixture.status = result.response.status
    fixture.headers = Object.fromEntries(result.response.headers)
  } })
  assert.equal(accepted.response.body, 'healthy')
  assert.equal(outcome(accepted).acks, 1)
  // Assert actual guest writes before the injected host's evidence redaction.
  const closed = emitted.map(parseEvent).filter(event => event?.event === 'fastly_tick.outcome')
  assert.equal(closed.length, 1)
  assert.deepEqual(closed[0], outcome(accepted))
  assert.equal(closed[0].considered, 1)
  assert.equal(closed[0].acks, 1)
  for (const secret of [token, workerToken]) assert.ok(!emitted.some(line => line.includes(secret)))
  const view = snapshot(state, { headers: { 'x-tick-probe-token': token, 'x-tick-worker-id': 'uptime' }, logEndpointFailure: false })
  assert.equal(view.value.deliveryStatus, 'acked')
  assert.equal(view.value.attempts, 1)
  assert.deepEqual(events(view.result), [])
})

test('stdout counts a complete outcome when a short worker ID masks the unavailable PoP', async () => {
  const lines = []
  const result = send(registryState(registry([entry('b')])), {
    onLogWrite(message) { lines.push(message) },
  })
  const line = lines.find(line => line.includes('fastly_tick.outcome'))
  assert.ok(line?.includes('unavaila<redacted>le'))
  const expected = outcome(result)
  assert.equal(expected.acks, 1)
  assert.deepEqual(parseEvent(line), expected)
  const { events, coverage } = await collect(Readable.from([lines.join('\n')]))
  const summary = summarize(events, 'deployed', coverage)
  assert.equal(summary.outcomesObserved, 1)
  assert.equal(summary.totals.sends, 1)
  assert.equal(summary.totals.acks, 1)
  assert.equal(summary.receiverPopCoverage, 'unavailable')
  for (const masked of ['un<redacted>v<redacted>il<redacted>ble', '<redacted>']) {
    assert.deepEqual(parseEvent(line.replace('unavaila<redacted>le', masked)), expected)
  }
  for (const invalid of ['SEA<redacted>', 'unavailable<redacted>', 'unavaila<redacted><redacted>le']) {
    assert.equal(parseEvent(line.replace('unavaila<redacted>le', invalid)), null)
  }
  assert.equal(parseEvent(line.replace('"acks":1', '"acks":"<redacted>"')), null)
  assert.equal(parseEvent(line.replace('"sends":1', '"sends":0')), null)
  assert.equal(normalize({ ...expected, receiverPop: 'unavaila<redacted>le' }), null)
})

test('both sends retain individual ACK latencies, rejection/late-response counts and lateness', () => {
  const pair = () => registryState(registry([entry('a'), entry('b')]))
  const two = send(pair(), { nowMs: 60100, hostcallDelayMs: { 'fastly_http_req.pending_req_wait': 10 } })
  assert.equal(outcome(two).acks, 2)
  assert.equal(outcome(two).ackLatencyOneMs, 10)
  assert.equal(outcome(two).ackLatencyTwoMs, 10)
  assert.equal(two.headers['x-tick-acks'], '2')
  assert.equal(outcome(two).dispatchLatenessMs, 110)
  let sent = false
  for (const [options, field] of [[{ fixture: { status: 503, headers: {} } }, 'invalidAcks'],
    [{ receive() { sent = true }, realtimeClock() {
      return { nanoseconds: BigInt(60000 + (sent ? 1000 : 0)) * 1000000n }
    } }, 'ackTimeouts']]) {
    const result = send(registryState(), options)
    assert.equal(result.response.body, 'healthy')
    assert.equal(outcome(result)[field], 1)
    assert.equal(outcome(result).acks, 0)
    assert.equal(outcome(result).ackLatencyOneMs, -1)
  }
})

test('KV plus two bounded ACK waits leave response reserve; two timed-out sends leave their outcome totals unknown', () => {
  const state = registryState(registry([entry('a'), entry('b')]))
  const result = send(state, { fault: stage => ['lookup', 'insert'].includes(stage) ? { readyDelayMs: 50 } : undefined,
    hostcallDelayMs: { 'fastly_http_req.pending_req_wait': 999 } })
  assert.equal(result.response.body, 'healthy')
  assert.equal(outcome(result).acks, 2)
  assert.equal(outcome(result).responseElapsedMs, 2548)
  assert.ok(outcome(result).responseElapsedMs <= 5000 - 1000)
  const slow = send(registryState(registry([entry('a'), entry('b')])), {
    fixture: { delayMs: 2000 },
  })
  assert.equal(slow.response.body, 'healthy')
  assert.equal(slow.headers['x-tick-dispatch-error'], 'timeout')
  assert.equal(slow.outboundRequests.length, 2)
  assert.equal(outcome(slow), null, 'partial error-path counters stay unknown')
})

test('a recoverable first fetch leaves its lease pending and a funded peer can ACK', () => {
  for (const [reason, failure] of [['timeout', { delayMs: 2000 }], ['transport', { transportStatus: 1 }]]) {
    const state = registryState(registry([entry('a'), entry('b')]))
    const observed = []
    const result = send(state, { fixture: { status: 202, ...failure },
      onLogWrite(line) { observed.push(parseEvent(line)) }, receive(request, fixture) {
      fixture.delayMs = 0
      // The injected host reads the transport result after observing the request.
      fixture.transportStatus = JSON.parse(request.body).worker === 'a' && reason === 'transport' ? 1 : 0
    } })
    assert.equal(delivery(state, 'a').status, 'pending')
    assert.ok(delivery(state, 'a').inFlightUntilMs > 60000)
    assert.equal(delivery(state, 'b')?.status, 'acked')
    assert.equal(result.outboundRequests.length, 2)
    const summary = summarize(observed, 'local')
    assert.equal(summary.dispatchFailures[reason], 1)
    assert.equal(summary.retryAcksObserved, 0)
    assert.equal(summary.outcomesObserved, 0)
  }
})

// Advance the probe clock during the first ACK's delivery lookup, then optionally
// during the peer's lookup or reservation. The peer has an 800 ms ACK allowance.
function stackedProbe({ firstElapsed = 1600, expireAt, fallback = false } = {}) {
  const state = registryState(registry([entry('a'), entry('b', { ackTimeoutMs: 800 })]))
  if (fallback) {
    seed(state, deliveryKey('b'), record('b', { status: 'pending', nextAttemptAtMs: 60000 }))
    seed(state, ackKey('b'), { version: 1, runId: 'b:slot:60000', scheduledForMs: 60000 })
  }
  let now = 60000
  let firstSent = false
  return send(state, {
    receive() { firstSent = true },
    realtimeClock: () => ({ nanoseconds: BigInt(now) * 1000000n }),
    fault(stage, detail) {
      if (firstSent && detail.key === deliveryKey('a') && stage === 'lookup') now = 60000 + firstElapsed
      if (detail.key === deliveryKey('b') && stage === expireAt) now = 62700
    },
  })
}

test('a stacked peer uses its ACK-specific cutoff measured from probe start', () => {
  const funded = stackedProbe({ firstElapsed: 2699 })
  assert.equal(outcome(funded).acks, 2)
  for (const [options, read, reserved] of [
    [{ firstElapsed: 2700 }, false, false],
    [{ expireAt: 'lookup' }, true, false],
    [{ expireAt: 'insert' }, true, true],
  ]) {
    const result = stackedProbe(options)
    assert.equal(result.outboundRequests.length, 1)
    const calls = result.calls.filter(call => call.key === deliveryKey('b'))
    assert.equal(calls.some(call => call.stage === 'lookup'), read)
    assert.equal(calls.some(call => call.stage === 'insert'), reserved)
  }
})

test('a stacked peer consults its fallback ACK during the extra preparation time', () => {
  const result = stackedProbe({ fallback: true })
  assert.ok(result.calls.some(call => call.stage === 'lookup' && call.key === ackKey('b')))
  assert.equal(result.outboundRequests.length, 1)
  assert.equal(delivery(result.state, 'b').status, 'acked')
})

test('after a timeout a peer needs its full ACK budget before its slot expires', () => {
  const state = registryState(registry([entry('a'), entry('b')]))
  const result = send(state, { nowMs: 118500, fixture: { neverHeaders: true } })
  assert.equal(result.headers['x-tick-dispatch-error'], 'timeout')
  assert.equal(result.outboundRequests.length, 1)
  assert.equal(result.calls.some(call => call.key === deliveryKey('b')), false)
})

test('each enabled peer gets first position if only one send fits, including across cursor wrap', () => {
  for (let count = 1; count <= 8; count++) {
    const entries = Array.from({ length: count }, (_, i) => entry('w' + i, { everyMs: 15000 }))
    const state = registryState(registry(entries))
    seed(state, key, { version: 1, nextSweepAtMs: 0, rotation: 838, nextWorkerIndex: 6 })
    const firsts = []
    const sweeps = count === 2 ? 8 : 3 * count
    for (let i = 0; i < sweeps; i++) {
      const now = 60000 + i * 15000
      let sent = false
      const result = send(state, { nowMs: now, fixture: { neverHeaders: true },
        receive() { sent = true },
        realtimeClock() { return { nanoseconds: BigInt(now + (sent ? 4000 : 0)) * 1000000n } },
      })
      assert.equal(result.outboundRequests.length, 1)
      firsts.push(JSON.parse(result.outboundRequests[0].body).worker)
    }
    assert.equal(new Set(firsts).size, count, firsts.join(','))
    if (count === 2) assert.equal(firsts.filter(id => id === 'w1').length, 4)
  }
})

test('summaries withhold percentiles below 20 individual ACK samples and never certify deployment', () => {
  const base = outcome(send(registryState()))
  const many = Array.from({ length: 10 }, (_, i) => ({ ...base, sends: 2, acks: 2,
    ackLatencyOneMs: i + 1, ackLatencyTwoMs: i + 101 }))
  const summary = summarize(many, 'deployed')
  assert.equal(summary.ackLatency.sampleCount, 20)
  assert.equal(summary.ackLatency.medianMs, 55.5)
  assert.equal(summary.ackLatency.p95Ms, 109)
  assert.equal(summary.liveGate, 'requires-operator-verification')
  assert.equal(summary.coverage.incomplete, true)
  assert.equal(summarize(many.slice(0, 9), 'local').ackLatency.p95Ms, null)
  assert.equal(summarize([], 'deployed').maxObservedGapMs, null)
  assert.equal(normalize({ ...base, acks: 3 }), null)
  assert.equal(normalize({ ...base, admission: 'secret-payload' }), null)
})

test('summarizer accepts earlier dispatch warnings and drops unrecognized markers', () => {
  const warning = { event: 'fastly_tick.dispatch_error', receiver: 'fastly-tick', reason: 'timeout' }
  assert.deepEqual(normalize({ ...warning, unrelated: token }), warning)
  assert.equal(normalize({ FASTLYTICKDISPATCH: 'OTHER' }), null)
  assert.equal(normalize({ ...warning, reason: token }), null)
})

test('stream collection bounds bytes/lines/events and drops unrelated secret-bearing content', async () => {
  const probe = JSON.stringify({ event: 'fastly_tick.probe', receiver: 'fastly-tick', kind: 'healthcheck', atMs: 1000, secret: token })
  const chunks = Readable.from(['[pulse:info] ' + probe.slice(0, 40), probe.slice(40) + '\r\n', 'x'.repeat(5000), '\nsecret-payload\n', probe])
  const collected = await collect(chunks)
  assert.equal(collected.events.length, 2)
  assert.equal(collected.coverage.oversizedLines, 1)
  assert.ok(!JSON.stringify(collected).includes(token))
  const capped = await collect(Readable.from([(probe + '\n').repeat(10001)]))
  assert.equal(capped.events.length, 10000)
  assert.equal(capped.coverage.limitReached, true)
  const bytes = await collect(Readable.from([Buffer.alloc(16 * 1024 * 1024 + 1, 120)]))
  assert.equal(bytes.events.length, 0)
  assert.equal(bytes.coverage.limitReached, true)
})

test('a stale delivery reservation identifies each affected worker even when the sweep wins', () => {
  const state = registryState(registry([entry('first'), entry('second')]))
  const stale = record('first', { scheduledForMs: 0, runId: 'first:slot:0' })
  seed(state, deliveryKey('first'), stale)
  const old = state.get(store, deliveryKey('first'))
  seed(state, deliveryKey('first'), record('first'), 99n)
  let firstReads = 0
  const result = send(state, { fault(stage, detail) {
    if (stage === 'lookup' && detail.key === deliveryKey('first') && ++firstReads === 1) return { observation: old }
    if (stage === 'insert' && detail.key === deliveryKey('second')) return { status: 1, commit: false }
  } })
  const lines = result.logs.map(log => log.message.trim()).filter(line => line.includes('fastly_tick.selection'))
  assert.equal(lines.length, 2)
  assert.match(lines[0], /atMs=60000 workerIndex=0 enabled=true deliveryRead=found observedSlotMs=0 inFlightUntilMs=0 targetSlotMs=60000 reservation=conflict$/)
  assert.match(lines[1], /workerIndex=1 enabled=true deliveryRead=not-found observedSlotMs=-1 inFlightUntilMs=-1 targetSlotMs=60000 reservation=(failed|unknown|not-stored)$/)
  assert.equal(result.headers['x-tick-admission'], 'admitted')
  assert.equal(result.outboundRequests.length, 0)
})

test('a healthcheck admission survives timeout and is absent on a losing or manual probe', () => {
  const state = registryState()
  const headers = { 'x-tick-probe-token': token, 'x-tick-probe-kind': 'healthcheck' }
  const markers = options => {
    const lines = []
    const result = send(state, { headers, onLogWrite: line => lines.push(line), ...options })
    return { result, admissions: lines.map(parseEvent).filter(e => e?.event === 'fastly_tick.admitted') }
  }
  const { result, admissions } = markers({ fixture: { neverHeaders: true } })
  assert.equal(result.headers['x-tick-dispatch-error'], 'timeout')
  assert.deepEqual(admissions.map(e => e.atMs), [60000])
  assert.deepEqual(markers({}).admissions, [])
  assert.deepEqual(markers({ nowMs: 120000, headers: { 'x-tick-probe-token': token } }).admissions, [])
})

test('complete-slot census separates sampled admissions, partial outcomes and worker gaps', async () => {
  const { qualifySlots } = await import('../scripts/qualify-slots.mjs')
  const config = { startMs: 119999, endMs: 200001, everyMs: 20000, workers: ['a', 'b', 'c'] }
  const event = { ...outcome(send(registryState())), kind: 'healthcheck', atMs: 120000 }
  const lines = [event, { FASTLYTICKADMITTED: 120000 }, event, { FASTLYTICKADMITTED: 139999 },
    { ...event, atMs: 140000, kind: 'manual' }, { ...event, atMs: 160000 },
    { FASTLYTICKADMITTED: 119999 }, { FASTLYTICKADMITTED: 200000 }].map(e => JSON.stringify(e))
  const keys = ['receipt/a:slot:120000', 'receipt/a:slot:120000', 'receipt/b:slot:140000',
    'receipt/b:slot:0', 'receipt/c:slot:200000', 'receipt/d:slot:180000']
  const report = await qualifySlots(config, keys, lines, 'managed-tail')
  assert.equal(report.completeSlots, 4)
  assert.equal(report.totalReceipts, 2)
  assert.equal(report.coverage, 2 / 12)
  assert.deepEqual(report.slots.map(s => s.admittedObserved), [2, 0, 1, 0])
  assert.deepEqual(report.slots.map(s => s.unknownSends), [1, 0, 0, 0])
  assert.deepEqual(report.slots[0].bySendsObserved, [0, 1, 0])
  assert.equal(report.allWorkersDeliveredSlots, 0)
  assert.equal(report.observedSweeps, 3)
  assert.equal(report.productiveSweepsObserved, 2)
  assert.equal(report.slotsWithObservedSweeps, 2)
  assert.equal(report.longestObservedSweepSpacingMs, 20001)
  assert.equal(report.slotsObservedWithRequiredSweeps, 1)
  const sparse = await qualifySlots({ ...config, receiptPrefix: 'fastly-tick-fixture/' },
    ['a', 'b', 'c'].map(w => 'fastly-tick-fixture/' + w + ':slot:120000'), [], 'managed-tail')
  assert.equal(sparse.slotsObservedWithRequiredSweeps, 0)
  assert.equal(sparse.slotsWithRequiredSweepsProven, 1)
  assert.equal(sparse.allWorkersDeliveredSlots, 1)
  assert.equal(sparse.longestObservedSweepSpacingMs, null)
  const zeroSend = { ...event, sends: 0, acks: 0, ackLatencyOneMs: -1 }
  const partial = await qualifySlots(config, ['receipt/a:slot:120000'], [JSON.stringify(zeroSend)], 'named-stdout')
  assert.equal(partial.slots[0].minimumAdmissions, 2)
  assert.deepEqual(Object.values(report.perWorker).map(w => w.longestMissedSlots), [3, 2, 4])
  assert.equal((await qualifySlots({ ...config, endMs: 120001 }, [], [], 'named-stdout')).coverage, null)
})
