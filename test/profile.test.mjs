import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test, { after } from 'node:test'
import { parseEvent, summarize } from '../scripts/observe.mjs'
import { authority, execute, token } from './admission-fixture.mjs'
import { enabledReceiver, worker, workerToken, workerUrl } from './dispatch-fixture.mjs'
import { ackKey, ackRecord, record, delivery, deliveryKey, entry, registry, registryKey, registryState, seed } from './registry-fixture.mjs'

const fast = enabledReceiver({ timingProfile: 'five-second', traceDecisions: true })
const standard = enabledReceiver()
after(() => { fast.cleanup(); standard.cleanup() })
const secrets = { TICK_PROBE_TOKEN: token, UPTIME_TICK_TOKEN: workerToken }
const fastWorker = options => entry('uptime', { everyMs: 5000, ...options })

function probe(binary, state, nowMs, fixture = {}, options = {}) {
  return execute({ binary, state, nowMs, secrets, fixtures: { [workerUrl]: fixture }, ...options })
}
function status(binary, state) {
  return JSON.parse(execute({ binary, state, path: '/__tick/status', headers: {
    'x-tick-probe-token': token, 'x-tick-worker-id': 'uptime',
  } }).response.body)
}

test('profile metadata, effective status and dispatch agree at a five-second-only boundary', () => {
  const dist = dirname(dirname(fast.wasmPath))
  const metadata = JSON.parse(readFileSync(join(dist, 'receiver-settings.json')))
  assert.equal(metadata.wasmSha256, createHash('sha256').update(fast.binary).digest('hex'))
  assert.deepEqual(JSON.parse(readFileSync(join(dist, 'timing.tfvars.json'))), { timing_profile: 'five-second' })
  const state = registryState(registry([fastWorker({ enabled: false })]))
  const paused = probe(fast.binary, state, 60000)
  assert.equal(paused.outboundRequests.length, 0)
  seed(state, registryKey, registry([fastWorker({})]))
  const fixture = {}
  const result = probe(fast.binary, state, 65000, fixture, { onOutboundRequest(request) {
    const reply = worker({ request: { method: request.method, path: '/__tick/run', headers: request.headers, body: request.body } })
    fixture.status = reply.response.status
    fixture.headers = Object.fromEntries(reply.response.headers)
  } })
  assert.equal(result.headers['x-tick-dispatch'], 'acked')
  const observed = status(fast.binary, state)
  assert.equal(observed.scheduledForMs, 65000)
  for (const field of ['timingProfile', 'resolutionMs', 'responseReserveMs', 'healthcheckTimeoutMs']) {
    assert.equal(observed[field], metadata[field])
  }
  assert.equal(observed.dispatch, 'enabled')
  assert.equal(status(undefined, authority()).dispatch, 'disabled')
  assert.equal(status(standard.binary, authority()).resolutionMs, 15000)
})

test('switch profiles with a pending record and keep its slot and lease fences', () => {
  const state = registryState(registry([fastWorker({})]))
  probe(fast.binary, state, 65000, { neverHeaders: true })
  const old = delivery(state)
  assert.equal(old.scheduledForMs, 65000)
  assert.ok(old.inFlightUntilMs > 65000)
  assert.equal(status(standard.binary, state).deliveryRead, 'found')
  seed(state, registryKey, registry([entry('uptime', { everyMs: 15000 })]))
  assert.equal(probe(standard.binary, state, 70000).outboundRequests.length, 0)
  assert.deepEqual(delivery(state), old)
  const ack = slot => ({ status: 202, headers: { 'x-tick-invocation-id': 'uptime:slot:' + slot } })
  assert.equal(probe(standard.binary, state, 85000, ack(75000)).headers['x-tick-dispatch'], 'acked')
  assert.equal(delivery(state).droppedScheduledForMs, 65000)
  seed(state, registryKey, registry([fastWorker({})]))
  assert.equal(probe(fast.binary, state, 100000, ack(100000)).headers['x-tick-dispatch'], 'acked')
})

function retry({ workerOptions = {}, workers, firstDelay = 1500, secondStatus = 202, secondDelay = 0, nowMs = 65000, fault } = {}) {
  const state = registryState(registry(workers ?? [fastWorker({ sameHeartbeatRetry: true, ...workerOptions })]))
  const attempts = []
  const observed = []
  const fixture = { delayMs: firstDelay, headers: {}, status: 202 }
  const result = probe(fast.binary, state, nowMs, fixture, { fault, onLogWrite(line) { observed.push(parseEvent(line)) }, onOutboundRequest(request) {
    const headers = Object.fromEntries(request.headers)
    attempts.push([headers['x-tick-invocation-id'], headers['x-tick-attempt']])
    fixture.headers = { 'x-tick-invocation-id': headers['x-tick-invocation-id'] }
    fixture.delayMs = secondDelay
    fixture.status = attempts.length === 1 ? 202 : secondStatus
  } })
  return { attempts, result, record: delivery(state), summary: summarize(observed, 'local') }
}

test('retry reserves the same ID after lease expiry and settles the second result', () => {
  for (const secondStatus of [202, 503]) {
    const r = retry({ workerOptions: { maxAttempts: 2 }, secondStatus })
    assert.deepEqual(r.attempts, [['uptime:slot:65000', '1'], ['uptime:slot:65000', '2']])
    assert.equal(r.record.status, secondStatus === 202 ? 'acked' : 'exhausted')
    assert.equal(r.summary.dispatchFailures.timeout, 1)
    assert.equal(r.summary.retryAcksObserved, secondStatus === 202 ? 1 : 0)
    assert.equal(r.summary.outcomesObserved, 0)
    assert.equal(r.record.attempts, 2)
    assert.equal(r.record.nextAttemptAtMs, 71500)
    assert.equal(r.record.inFlightUntilMs, 0)
  }
  const uncertain = retry({ secondDelay: 1500 })
  assert.equal(uncertain.summary.dispatchFailures.timeout, 2)
  assert.equal(uncertain.summary.retryAcksObserved, 0)
  assert.equal(uncertain.result.response.status, 200)
  assert.equal(uncertain.record.status, 'pending')
  assert.equal(uncertain.record.attempts, 2)
  assert.ok(uncertain.record.inFlightUntilMs > 66500)
})

test('late ACK, live lease, attempt ceiling, second candidate and slot budget fence retries', () => {
  for (const options of [{ firstDelay: 1000 }, { firstDelay: 1499 }, { workerOptions: { maxAttempts: 1 } },
    { workers: [fastWorker({})] }, { workerOptions: { sameHeartbeatRetry: false } }, { nowMs: 68500 }]) {
    const r = retry(options)
    assert.equal(r.attempts.length, 1)
    assert.notEqual(r.record.status, 'acked')
  }
  const withPeer = retry({ workers: [fastWorker({ sameHeartbeatRetry: true }), entry('other')] })
  assert.deepEqual(withPeer.attempts, [['uptime:slot:65000', '1'], ['other:slot:60000', '1']])
  assert.equal(withPeer.record.status, 'pending')
  assert.equal(withPeer.summary.retryAcksObserved, 0)
  let writes = 0
  const lost = retry({ fault(stage, detail) {
    if (stage === 'insert' && detail.key === deliveryKey('uptime') && ++writes === 2) return { status: 1, commit: true }
  } })
  assert.equal(lost.attempts.length, 1)
  assert.equal(lost.record.attempts, 2)
  assert.equal(lost.record.status, 'pending')
})

test('a settled late response can reuse only the spare send after the original lease', () => {
  const state = registryState(registry([fastWorker({ sameHeartbeatRetry: true })]))
  let calls = 0
  const fixture = { headers: { 'x-tick-invocation-id': 'uptime:slot:65000' } }
  const result = probe(fast.binary, state, 65000, fixture, {
    realtimeClock() { return { nanoseconds: BigInt(calls ? 66500 : 65000) * 1000000n } },
    onOutboundRequest() { fixture.status = ++calls === 1 ? 503 : 202 },
  })
  assert.equal(result.headers['x-tick-sends'], '2')
  assert.equal(result.headers['x-tick-redeliveries'], '1')
  assert.equal(result.headers['x-tick-ack-timeouts'], '1')
  assert.equal(delivery(state).status, 'acked')
})

test('another delivery writer winning the second reservation prevents a retry send', () => {
  const state = registryState(registry([fastWorker({ sameHeartbeatRetry: true })]))
  let writes = 0
  const result = probe(fast.binary, state, 65000, { neverHeaders: true }, { logEndpointFailure: false, fault(stage, detail) {
    if (stage === 'insert' && detail.key === deliveryKey('uptime') && ++writes === 2) {
      seed(state, detail.key, { ...delivery(state), status: 'acked', inFlightUntilMs: 0 }, 99n)
    }
  } })
  assert.ok(result.logs.some(log => log.message.includes('fastly_tick.selection atMs=65000 workerIndex=0 enabled=true deliveryRead=found observedSlotMs=65000 inFlightUntilMs=66500 targetSlotMs=65000 reservation=conflict')))
  assert.equal(writes, 2)
  assert.equal(result.outboundRequests.length, 1)
  assert.equal(delivery(state).status, 'acked')
  assert.equal(delivery(state).attempts, 1)
})

test('a throttled retry settlement keeps its ACK, so the next slot records no drop', () => {
  // The same-heartbeat retry writes the delivery key three times within seconds.
  // Fastly's per-item write limit can throttle the last one (KV error 7).
  let writes = 0
  const r = retry({ fault(stage, detail) {
    if (stage === 'insert' && detail.key === deliveryKey('uptime') && ++writes === 3) return { kvError: 7 }
  } })
  assert.equal(writes, 3)
  assert.equal(r.result.headers['x-tick-dispatch'], 'acked')
  assert.equal(r.record.status, 'pending')
  assert.deepEqual(ackRecord(r.result.state), { version: 1, runId: 'uptime:slot:65000', scheduledForMs: 65000 })
  const next = probe(fast.binary, r.result.state, 70000, { status: 202, headers: { 'x-tick-invocation-id': 'uptime:slot:70000' } })
  assert.equal(next.headers['x-tick-dispatch'], 'acked')
  assert.equal(next.headers['x-tick-dropped'], '0')
  assert.equal(delivery(r.result.state).droppedScheduledForMs, -1)
})

test('retry ACK remains observable when its settlement is uncertain', () => {
  for (const commit of [true, false]) {
    let writes = 0
    const r = retry({ fault(stage, detail) {
      if (stage === 'insert' && detail.key === deliveryKey('uptime') && ++writes === 3) return { status: 1, commit }
    } })
    assert.equal(writes, 3)
    assert.equal(r.result.headers['x-tick-dispatch'], 'acked')
    assert.equal(r.record.status, commit ? 'acked' : 'pending')
    assert.equal(r.record.attempts, 2)
  }
})

test('timeout retry respects the remaining budget after the fallback ACK lookup', () => {
  let writes = 0
  const ackKey = 'fastly-tick-v1/ack/uptime'
  const r = retry({ fault(stage, detail) {
    if (stage === 'insert' && detail.key === deliveryKey('uptime') && ++writes === 3) return { kvError: 7 }
    if (stage === 'lookup' && detail.key === ackKey) return { readyDelayMs: 3000 }
  } })
  assert.equal(r.result.headers['x-tick-dispatch'], 'acked')
  assert.ok(r.result.calls.some(c => c.stage === 'lookup' && c.key === ackKey))
  assert.ok(!r.result.calls.some(c => c.stage === 'insert' && c.key === ackKey))
})

test('the unattended guard recovers a repeatedly stale reservation and the worker persists a newer slot once', async () => {
  const { watchRepair, configuration } = await import('../scripts/worker-guard.mjs')
  const config = configuration({ environment: 'test', serviceId: 'ReceiverService123', version: 1,
    storeId: 'TestStore123', worker: 'uptime', timingProfile: 'five-second', windowMs: 15000 })
  const state = registryState(registry([fastWorker({ everyMs: 20000 })]))
  const workerState = authority()
  const key = deliveryKey('uptime')
  const sent = []
  let now = 40000, stale, refreshes = 0, conflicts = 0
  function heartbeat(throttle = false) {
    const fixture = {}
    let writes = 0
    const result = probe(fast.binary, state, now, fixture, {
      fault(stage, detail) {
        if (detail.key !== key) return
        if (stage === 'lookup' && stale && !refreshes) return { observation: stale }
        if (stage === 'insert' && throttle && ++writes === 2) return { kvError: 7 }
      },
      onOutboundRequest(request) {
        sent.push(Object.fromEntries(request.headers)['x-tick-invocation-id'])
        const reply = worker({ state: workerState, request: { method: request.method, path: '/__tick/run',
          headers: request.headers, body: request.body } })
        fixture.status = reply.response.status
        fixture.headers = Object.fromEntries(reply.response.headers)
      },
    })
    conflicts += result.logs.filter(l => l.message.includes('reservation=conflict')).length
  }
  heartbeat()
  const old = state.get('tick_state', key)
  now = 60000
  heartbeat(true)
  assert.equal(delivery(state).status, 'pending')
  assert.equal(ackRecord(state).scheduledForMs, now)
  stale = old
  now = 120000
  heartbeat()
  const api = {
    async checkBinding() {},
    async get(k) {
      const item = state.get('tick_state', k)
      return item && { raw: item.wire, gen: String(item.generation) }
    },
    async put(k, raw, gen) {
      const code = state.apply('tick_state', k, raw, gen === null ? 1 : 0, gen === null ? undefined : BigInt(gen))
      if (code === 1 && k === key) refreshes++ // Model invalidation on the management refresh.
      return code === 1 ? 200 : 412
    },
  }
  const controller = new AbortController()
  const observations = []
  await watchRepair(api, config, report => { observations.push(report); controller.abort() }, {
    now: () => now, elapsed: () => now, wait: async ms => { now += ms; heartbeat() },
  }, controller.signal)
  assert.equal(observations[0].status, 'recovered')
  assert.equal(observations[0].slot, 140000)
  assert.ok(conflicts >= 3)
  assert.equal(refreshes, 1)
  now += 5000
  heartbeat()
  assert.deepEqual(sent, [40000, 60000, 140000].map(t => 'uptime:slot:' + t))
  assert.ok(workerState.get('worker_state', 'fastly-tick-fixture/uptime:slot:140000'))
})

test('decision trace isolates a stale generation from an advancing peer in either position', () => {
  for (const ids of [['stalled', 'control'], ['control', 'stalled']]) {
    const state = registryState(registry(ids.map(id => entry(id))))
    const key = deliveryKey('stalled')
    const pending = record('stalled', { status: 'pending', inFlightUntilMs: 62000 })
    seed(state, key, pending, 0xabcdef123456n)
    const staleRead = state.get('tick_state', key)
    seed(state, key, pending, 0xabcdef123457n)
    seed(state, ackKey('stalled'), { version: 1, runId: pending.runId, scheduledForMs: 60000 })
    const logs = []
    const result = probe(fast.binary, state, 120000, { status: 202, headers: { 'x-tick-invocation-id': 'control:slot:120000' } }, {
      onLogWrite(line) { if (line.includes('fastly_tick.decision')) logs.push(line.trim()) },
      fault(stage, detail) { if (stage === 'lookup' && detail.key === key) return { observation: staleRead } },
    })
    assert.equal(logs.length, 2)
    const stalled = ids.indexOf('stalled')
    const control = ids.indexOf('control')
    assert.ok(logs[stalled].includes('workerIndex=' + stalled + ' position=' + (stalled + 1)))
    assert.match(logs[stalled], /targetSlotMs=120000 deliveryRead=found observedSlotMs=60000 generationTag=123456 inFlightUntilMs=62000 ack=match reservation=conflict elapsedMs=\d+ cutoffMs=\d+$/)
    assert.ok(logs[control].includes('workerIndex=' + control + ' position=' + (control + 1)))
    assert.match(logs[control], /deliveryRead=not-found observedSlotMs=-1 generationTag=- inFlightUntilMs=-1 ack=not-checked reservation=stored/)
    assert.equal(result.outboundRequests.length, 1)
    assert.equal(delivery(state, 'control').scheduledForMs, 120000)
    assert.equal(delivery(state, 'control').status, 'acked')
    assert.equal(state.get('tick_state', key).generation, 0xabcdef123457n)
    assert.ok(logs.every(line => !line.includes('abcdef') && !line.includes(token) && !line.includes(workerToken)))
  }
})

test('decision trace distinguishes a preparation cutoff from a CAS conflict and is opt-in', () => {
  function slowRead(binary) {
    const state = registryState(registry([entry('slow'), entry('peer')]))
    const logs = []
    const result = probe(binary, state, 120000, {}, {
      onLogWrite(line) { if (line.includes('fastly_tick.decision')) logs.push(line.trim()) },
      fault(stage, detail) { if (stage === 'lookup' && detail.key === deliveryKey('slow')) return { readyDelayMs: 1600 } },
    })
    assert.equal(result.outboundRequests.length, 0)
    assert.ok(!result.calls.some(call => call.stage === 'insert' && call.key.includes('/delivery/')))
    return logs
  }
  const logs = slowRead(fast.binary)
  assert.equal(logs.length, 2)
  assert.match(logs[0], /reservation=write-fence elapsedMs=1600 cutoffMs=1500$/)
  assert.match(logs[1], /deliveryRead=not-read .*reservation=read-fence elapsedMs=1600 cutoffMs=1500$/)
  assert.deepEqual(slowRead(standard.binary), [])
})

test('a concurrent winner leaves a newer delivery that can be correlated with the losing trace', () => {
  const state = registryState(registry([entry('racing')]))
  const key = deliveryKey('racing')
  seed(state, key, record('racing'), 0x123456n)
  const winner = record('racing', { runId: 'racing:slot:120000', scheduledForMs: 120000 })
  const logs = []
  const result = probe(fast.binary, state, 120000, {}, {
    onLogWrite(line) { if (line.includes('fastly_tick.decision')) logs.push(line.trim()) },
    fault(stage, detail) {
      if (stage === 'insert' && detail.key === key) seed(state, key, winner, 0x123457n)
    },
  })
  assert.equal(logs.length, 1)
  assert.match(logs[0], /generationTag=123456 .*ack=not-checked reservation=conflict/)
  assert.deepEqual(delivery(state, 'racing'), winner)
  assert.equal(result.outboundRequests.length, 0)
  probe(fast.binary, state, 125000, {}, {
    onLogWrite(line) { if (line.includes('fastly_tick.decision')) logs.push(line.trim()) },
  })
  assert.equal(logs.length, 2)
  assert.match(logs[1], /observedSlotMs=120000 generationTag=123457 .*reservation=skipped/)
})

test('one admission trace per request distinguishes zero-send exits on the emitted receiver', () => {
  const nowMs = 1796877121000
  const sweep = { version: 1, nextSweepAtMs: 1796877120197, rotation: 726, nextWorkerIndex: 6 }
  const generation = 1796877115298049n
  const key = 'fastly-tick-v1/sweep'
  const store = 'tick_state'
  const state = authority(sweep, generation)
  const stale = state.get(store, key)
  state.seed(store, key, stale.wire, generation + 1n)

  function sample(options, expected, status = 200) {
    const traces = []
    const result = execute({ binary: fast.binary, state, nowMs,
      headers: { 'x-tick-probe-token': token, 'x-tick-probe-kind': 'healthcheck' },
      ...options, onLogWrite(line) {
        if (line.includes('fastly_tick.admission ')) traces.push(line.trim())
      } })
    assert.equal(result.response.status, status)
    assert.equal(result.outboundRequests.length, 0)
    assert.equal(traces.length, 1)
    for (const field of expected.split(' ')) assert.ok(traces[0].split(' ').includes(field), traces[0])
    assert.ok(!traces[0].includes(token))
    assert.ok(!traces[0].includes(String(generation)))
    return result
  }

  sample({ headers: {} }, 'route=probe auth=rejected read=unattempted write=unattempted', 401)
  sample({ path: '/__tick/status' }, 'route=status auth=accepted exit=outside-admission')
  sample({ fault: stage => stage === 'lookup' ? { status: 1 } : undefined },
    'read=failed due=unknown write=unattempted exit=read-failed')
  sample({ fault: stage => stage === 'lookup' ? { readyDelayMs: 1500 } : undefined },
    'read=found due=yes write=unattempted exit=budget-exhausted elapsedMs=1500')
  sample({ fault: stage => stage === 'lookup' ? { observation: stale } : undefined },
    'kind=healthcheck atMs=1796877121000 observedNextMs=1796877120197 generationTag=299101 due=yes write=cas result=conflict exit=conflict sends=0')
  assert.equal(state.get(store, key).generation, generation + 1n)
  sample({}, 'due=yes write=cas result=stored admission=admitted registry=missing sends=0')
  sample({}, 'due=no write=unattempted exit=not-due')
  sample({ state: authority({}) }, 'read=found write=unattempted exit=invalid-state')
})
