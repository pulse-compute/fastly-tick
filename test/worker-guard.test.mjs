import assert from 'node:assert/strict'
import test from 'node:test'
import { configuration, management, guard, watchRepair } from '../scripts/worker-guard.mjs'

const config = configuration({ environment: 'test', serviceId: 'ReceiverService123', version: 3, storeId: 'TestStore123',
  worker: 'sample', timingProfile: 'five-second', windowMs: 15000 })
const delivery = slot => ({ version: 1, runId: 'sample:slot:' + slot, scheduledForMs: slot, everyMs: 5000,
  status: 'pending', attempts: 1, nextAttemptAtMs: slot + 5000, inFlightUntilMs: slot + 1500 })
const registry = { schema: 'fastly-tick.registry.v1', workers: [{ id: 'sample', enabled: true, everyMs: 5000,
  backend: 'uptime', path: '/__tick/run', method: 'POST', authSecretRef: 'UPTIME_TICK_TOKEN', ackTimeoutMs: 1000, maxAttempts: 3 }] }
const deliveryKey = 'fastly-tick-v1/delivery/sample'
const receipt = 'fastly-tick-ops-v1/test/repair/sample'
const wire = value => JSON.stringify({ __pulseKv: 1, value }, null, 2)

function fixture() {
  let now = 120000, sequence = 18000000000000000000n
  const items = new Map()
  const calls = []
  const f = { calls, items }
  function set(key, raw, metadata) {
    items.set(key, { raw, gen: String(++sequence), metadata })
  }
  f.set = set
  set('fastly-tick-v1/workers', wire(registry))
  set('fastly-tick-v1/sweep', wire({ version: 1, nextSweepAtMs: now + 5000, nextWorkerIndex: 2, rotation: 834 }))
  set(deliveryKey, wire(delivery(60000)))
  f.clock = { now: () => now, elapsed: () => now, async wait(ms) {
    now += ms
    if (!f.flat) set('fastly-tick-v1/sweep', wire({ version: 1, nextSweepAtMs: now + 5000, nextWorkerIndex: 2, rotation: 834 }))
    f.onWait?.(now)
  } }
  f.api = management(config, 'fixture', async (url, options) => {
    const u = new URL(url)
    assert.equal(u.origin, 'https://api.fastly.com')
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers['Fastly-Key'], 'fixture')
    if (u.pathname === '/service/ReceiverService123/version/3') return Response.json({ active: true })
    if (u.pathname === '/service/ReceiverService123/version/3/resource') return Response.json([{ name: 'tick_state', resource_id: f.wrongStore ? 'other' : config.storeId }])
    const root = '/resources/stores/kv/TestStore123/keys/'
    assert.ok(u.pathname.startsWith(root))
    const key = decodeURIComponent(u.pathname.slice(root.length))
    if (options.method !== 'PUT') {
      const item = items.get(key)
      return item ? new Response(item.raw, { headers: { generation: item.gen, metadata: '', ...item.metadata } }) : new Response(null, { status: 404 })
    }
    calls.push({ key, gen: options.headers['if-generation-match'], raw: Buffer.from(options.body).toString() })
    assert.equal(u.searchParams.get('background_fetch'), 'false')
    if (key === deliveryKey) f.beforeWrite?.()
    const old = items.get(key)
    if (u.searchParams.get('add') === 'true' ? old : !old || options.headers['if-generation-match'] !== old.gen) {
      return new Response(null, { status: 412 })
    }
    set(key, Buffer.from(options.body).toString())
    if (key === receipt) f.onMarker?.()
    if (key === deliveryKey && f.loseReply) throw Error('response lost')
    return new Response(null, { status: 200 })
  })
  return f
}

test('observe classifies an overdue delivery only after multiple advancing sweeps', async () => {
  const f = fixture()
  const observation = await guard(f.api, config, false, f.clock)
  assert.equal(observation.status, 'delivery-stalled')
  assert.equal(observation.advances, 3)
  assert.equal(observation.observedMs, 15000)
  assert.deepEqual(f.calls, [])
})

test('flat clock, paused worker, live lease, current slot, prepared or custom records cannot trigger a refresh', async () => {
  for (const [reason, configure] of [
    ['clock-inactive', f => { f.flat = true }],
    ['paused', f => f.set('fastly-tick-v1/workers', wire({ ...registry, workers: [{ ...registry.workers[0], enabled: false }] }))],
    ['lease-live', f => f.set(deliveryKey, wire({ ...delivery(60000), inFlightUntilMs: 200000 }))],
    ['slot-current', f => f.set(deliveryKey, wire({ ...delivery(120000), inFlightUntilMs: 0 }))],
    ['prepared', f => f.set(deliveryKey, wire({ ...delivery(60000), attempts: 0 }))],
    ['custom-item', f => f.set(deliveryKey, wire(delivery(60000)), { metadata: 'existing' })],
    ['custom-item', f => f.set(deliveryKey, wire(delivery(60000)), { time_to_live_sec: '600' })],
    ['state-changed', f => { f.onWait = () => f.set(deliveryKey, wire(delivery(65000))) }],
  ]) {
    const f = fixture()
    configure(f)
    assert.equal((await guard(f.api, config, true, f.clock)).status, reason)
    assert.deepEqual(f.calls, [])
  }
})

test('repair preserves exact bytes and opaque generation, and requires a newer ACK', async () => {
  const f = fixture()
  const original = f.items.get(deliveryKey)
  let samples = 0
  f.onWait = now => {
    if (f.calls.some(w => w.key === deliveryKey)) {
      samples++
      f.set(deliveryKey, wire({ ...delivery(now), status: samples > 1 ? 'acked' : 'pending' }))
    }
  }
  const result = await guard(f.api, config, true, f.clock)
  assert.equal(result.status, 'recovered')
  assert.equal(result.stuckSlot, 60000)
  assert.equal(result.slot, 145000)
  assert.deepEqual(f.calls.map(w => w.key), [receipt, deliveryKey, receipt])
  assert.deepEqual(f.calls[1], { key: deliveryKey, gen: original.gen, raw: original.raw })
  assert.equal(JSON.parse(f.items.get(receipt).raw).ackedSlot, result.slot)
})

test('CAS race and uncertain refresh both suppress another write after restart', async () => {
  for (const uncertain of [true, false]) {
    const f = fixture()
    f.loseReply = uncertain
    if (!uncertain) f.beforeWrite = () => f.set(deliveryKey, wire({ ...delivery(60000), attempts: 2 }))
    const first = guard(f.api, config, true, f.clock)
    if (uncertain) await assert.rejects(first, /response lost/)
    else assert.equal((await first).status, 'generation-changed')
    assert.equal((await guard(f.api, config, true, f.clock)).status, 'repair-suppressed')
    assert.equal(f.calls.filter(w => w.key === deliveryKey).length, 1)
    f.set(deliveryKey, wire({ ...delivery(170000), status: 'acked', inFlightUntilMs: 0 }))
    assert.equal((await guard(f.api, config, true, f.clock)).status, 'recovered')
  }
})

test('concurrent guards share the reservation and a pending newer slot cannot confirm recovery', async () => {
  const f = fixture()
  f.onWait = () => {
    if (f.calls.some(w => w.key === deliveryKey)) f.set(deliveryKey, wire(delivery(130000)))
  }
  const results = await Promise.all([guard(f.api, config, true, f.clock), guard(f.api, config, true, f.clock)])
  assert.equal(f.calls.filter(w => w.key === deliveryKey).length, 1)
  assert.ok(results.some(r => r.status === 'recovery-unconfirmed'))
  assert.ok(results.every(r => r.status !== 'recovered'))
})

test('a pause after intent, a lost journal response, and a mismatched binding all stop the delivery write', async () => {
  const paused = fixture()
  paused.onMarker = () => paused.set('fastly-tick-v1/workers', wire({ ...registry, workers: [{ ...registry.workers[0], enabled: false }] }))
  assert.equal((await guard(paused.api, config, true, paused.clock)).status, 'verification-changed')
  assert.deepEqual(paused.calls.map(w => w.key), [receipt])
  const lost = fixture()
  lost.onMarker = () => { throw Error('journal response lost') }
  await assert.rejects(guard(lost.api, config, true, lost.clock), /journal response lost/)
  assert.equal((await guard(lost.api, config, true, lost.clock)).status, 'repair-suppressed')
  assert.deepEqual(lost.calls.map(w => w.key), [receipt])
  const wrong = fixture()
  wrong.wrongStore = true
  await assert.rejects(guard(wrong.api, config, true, wrong.clock), /binding differs/)
  assert.deepEqual(wrong.calls, [])
})

test('only a matching fallback ACK for a newer attempted slot completes recovery', async () => {
  for (const [slot, matches] of [[115000, false], [120000, true]]) {
    const f = fixture()
    f.set(receipt, JSON.stringify({ version: 1, slot: 60000, generation: '1' }))
    f.set(deliveryKey, wire(delivery(120000)))
    f.set('fastly-tick-v1/ack/sample', wire({ version: 1, runId: 'sample:slot:' + slot, scheduledForMs: slot }))
    const result = await guard(f.api, config, true, f.clock)
    assert.equal(result.status, matches ? 'recovered' : 'awaiting-ack')
    assert.equal(JSON.parse(f.items.get(receipt).raw).ackedSlot, matches ? 120000 : undefined)
    assert.ok(f.calls.every(call => call.key === receipt))
  }
})


test('watch resumes after an uncertain refresh and suppresses a repeat write', async () => {
  const f = fixture()
  f.loseReply = true
  const controller = new AbortController()
  const reports = []
  await watchRepair(f.api, config, result => {
    reports.push(result)
    if (reports.length === 2) controller.abort()
  }, f.clock, controller.signal)
  assert.deepEqual(reports.map(r => r.status), ['guard-incomplete', 'repair-suppressed'])
  assert.equal(f.calls.filter(w => w.key === deliveryKey).length, 1)
})
