import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { timingSettings } from './settings.mjs'

const { decodeConditionalKvValue } = createRequire(import.meta.url)('@pulse-compute/runtime/host')
const maxTime = 253402300799999
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max
const workerId = value => typeof value === 'string' && /^[a-z0-9_-]{1,32}$/.test(value)
const generation = value => typeof value === 'string' && /^\d{1,20}$/.test(value) && BigInt(value) <= 0xffffffffffffffffn

export function configuration(input) {
  for (const key of ['serviceId', 'storeId']) assert.match(input[key], /^[a-zA-Z0-9]{10,64}$/, 'Invalid ' + key)
  assert.ok(workerId(input.worker) && workerId(input.environment), 'Invalid worker or environment')
  // Pin the reviewed active version, including its dispatch-enabled build and profile.
  assert.ok(integer(input.version, 1, 0x7fffffff), 'Invalid receiver version')
  const { resolutionMs } = timingSettings(input.timingProfile)
  const windowMs = input.windowMs ?? 60000
  assert.ok(integer(windowMs, 3 * resolutionMs, 3600000), 'Observation window must span at least three sweeps and at most one hour')
  return { ...input, resolutionMs, windowMs }
}

export function management(config, token, request = fetch) {
  assert.ok(token, 'Set FASTLY_API_TOKEN on the protected runner')
  const service = '/service/' + config.serviceId + '/version'
  const keys = '/resources/stores/kv/' + config.storeId + '/keys/'
  async function call(path, options = {}) {
    return request('https://api.fastly.com' + path, {
      ...options, redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: { ...options.headers, 'Fastly-Key': token },
    })
  }
  async function get(key) {
    const r = await call(keys + encodeURIComponent(key))
    if (r.status === 404) return null
    assert.equal(r.status, 200, 'KV read failed with HTTP ' + r.status)
    const gen = r.headers.get('generation')
    assert.ok(generation(gen), 'Invalid KV generation')
    // A malformed or unexpectedly large item cannot become a repair candidate.
    const chunks = []
    let bytes = 0
    for await (const chunk of r.body) {
      bytes += chunk.length
      assert.ok(bytes <= 65560, 'KV item exceeds wire limit')
      chunks.push(chunk)
    }
    return { gen, raw: Buffer.concat(chunks), custom: Boolean(r.headers.get('metadata')) || r.headers.has('time_to_live_sec') }
  }
  async function put(key, raw, gen) {
    const add = gen === null
    if (!add) assert.ok(generation(gen), 'Conditional update requires a generation')
    const r = await call(keys + encodeURIComponent(key) + '?background_fetch=false' + (add ? '&add=true' : ''), {
      method: 'PUT', body: raw, headers: { 'Content-Type': 'application/octet-stream', ...(add ? {} : { 'if-generation-match': gen }) },
    })
    await r.body?.cancel()
    return r.status
  }
  async function checkBinding() {
    const version = await call(service + '/' + config.version)
    assert.equal(version.status, 200, 'Receiver version unavailable')
    assert.equal((await version.json()).active, true, 'Configured receiver version is inactive')
    const links = await call(service + '/' + config.version + '/resource')
    assert.equal(links.status, 200, 'Receiver bindings unavailable')
    const matches = (await links.json()).filter(row => row.name === 'tick_state')
    assert.ok(matches.length === 1 && matches[0].resource_id === config.storeId, 'Receiver tick_state binding differs')
  }
  return { get, put, checkBinding }
}

const prefix = 'fastly-tick-v1/'
function decode(item) { return item && decodeConditionalKvValue(item.raw) }

async function sample(api, c) {
  const [registry, sweep, delivery] = await Promise.all(['workers', 'sweep', 'delivery/' + c.worker].map(k => api.get(prefix + k)))
  if (!registry || !sweep || !delivery) return { status: 'record-missing' }
  const r = decode(registry), s = decode(sweep), d = decode(delivery)
  assert.ok(r?.schema === 'fastly-tick.registry.v1' && Array.isArray(r.workers) && r.workers.length <= 8 &&
    new Set(r.workers.map(w => w.id)).size === r.workers.length && r.workers.every(w =>
      workerId(w.id) && typeof w.enabled === 'boolean' && integer(w.everyMs, c.resolutionMs, 86400000) &&
      w.everyMs % c.resolutionMs === 0 && w.backend === 'uptime' && w.method === 'POST' && w.path === '/__tick/run' &&
      w.authSecretRef === 'UPTIME_TICK_TOKEN' && w.headers === undefined && integer(w.ackTimeoutMs, 1, 1000) &&
      integer(w.maxAttempts, 1, 3) && (w.sameHeartbeatRetry === undefined || typeof w.sameHeartbeatRetry === 'boolean')), 'Invalid registry')
  const w = r.workers.find(w => w.id === c.worker)
  if (!w?.enabled) return { status: w ? 'paused' : 'worker-missing' }
  assert.ok(s?.version === 1 && integer(s.nextSweepAtMs, 0, maxTime) &&
    (s.nextWorkerIndex === undefined || integer(s.nextWorkerIndex, 0, 7)) &&
    (s.rotation === undefined || integer(s.rotation, 0, 839)), 'Invalid sweep')
  assert.ok(d?.version === 1 && integer(d.everyMs, 5000, 86400000) && d.everyMs % 5000 === 0 &&
    integer(d.scheduledForMs, 0, maxTime) && d.scheduledForMs % d.everyMs === 0 &&
    d.runId === c.worker + ':slot:' + d.scheduledForMs && ['acked', 'pending', 'exhausted'].includes(d.status) &&
    integer(d.attempts, 0, 3) && (d.status !== 'acked' || d.attempts > 0) &&
    integer(d.inFlightUntilMs, 0, maxTime) && integer(d.nextAttemptAtMs, 0, maxTime) &&
    (d.droppedScheduledForMs === undefined || d.droppedScheduledForMs === -1 ||
      integer(d.droppedScheduledForMs, 0, d.scheduledForMs - 1)), 'Invalid delivery')
  return { status: 'sample', workers: r.workers.length, registryGen: registry.gen, sweep: s.nextSweepAtMs, everyMs: w.everyMs, slot: d.scheduledForMs,
    lease: d.inFlightUntilMs, deliveryStatus: d.status, attempts: d.attempts, item: delivery }
}

function eligible(row, now) {
  if (row.status !== 'sample') return row.status
  if (row.item.custom) return 'custom-item'
  if (row.lease > now) return 'lease-live'
  if (row.attempts === 0) return 'prepared'
  if (now - now % row.everyMs <= row.slot) return 'slot-current'
  return 'due'
}

function evidence(row) {
  if (row.status !== 'sample') return {}
  return { slot: row.slot, deliveryStatus: row.deliveryStatus, generation: row.item.gen, lease: row.lease, sweep: row.sweep }
}

const systemClock = { now: Date.now, elapsed: () => performance.now(), wait: sleep }
export async function guard(api, c, repair = false, clock = systemClock) {
  const journalKey = 'fastly-tick-ops-v1/' + c.environment + '/repair/' + c.worker
  const journal = async () => {
    const item = await api.get(journalKey)
    if (!item) return null
    assert.ok(!item.custom, 'Repair journal has custom attributes')
    const v = JSON.parse(item.raw.toString('utf8'))
    assert.ok(v.version === 1 && integer(v.slot, 0, maxTime) && generation(v.generation) &&
      (v.ackedSlot === undefined || integer(v.ackedSlot, v.slot + 1, maxTime)), 'Invalid repair journal')
    return { ...v, gen: item.gen }
  }
  const result = (status, row, extra = {}) => ({ status, environment: c.environment, storeId: c.storeId, worker: c.worker, ...evidence(row), ...extra })
  async function recovery(mark, row) {
    if (!mark || mark.ackedSlot !== undefined || row.status !== 'sample' || row.slot <= mark.slot) return
    let ackSource = 'delivery'
    if (row.deliveryStatus !== 'acked') {
      if (row.deliveryStatus !== 'pending' || row.attempts === 0) return
      const ack = decode(await api.get(prefix + 'ack/' + c.worker))
      if (ack?.version !== 1 || ack.runId !== c.worker + ':slot:' + row.slot || ack.scheduledForMs !== row.slot) return
      ackSource = 'ack-record'
    }
    if (repair && mark.gen) {
      const { gen, ...value } = mark
      const code = await api.put(journalKey, Buffer.from(JSON.stringify({ ...value, ackedSlot: row.slot })), gen)
      if (code !== 200 && code !== 201 && code !== 204 && code !== 409 && code !== 412) throw Error('Journal update HTTP ' + code)
    }
    return result('recovered', row, { stuckSlot: mark.slot, ackSource })
  }
  await api.checkBinding()
  const mark = await journal()
  const first = await sample(api, c)
  const recovered = await recovery(mark, first)
  if (recovered) return recovered
  const reason = eligible(first, clock.now())
  if (reason !== 'due') {
    if (mark && mark.ackedSlot === undefined && first.status === 'sample') {
      return result('awaiting-ack', first, { stuckSlot: mark.slot, observation: reason })
    }
    return result(reason, first)
  }
  const started = clock.elapsed()
  let advances = 0, row = first, lastAdvance = started
  do {
    await clock.wait(c.resolutionMs)
    const prev = row
    row = await sample(api, c)
    const decision = eligible(row, clock.now())
    if (row.status !== 'sample') return result(decision, row)
    if (row.slot !== first.slot || row.item.gen !== first.item.gen || row.registryGen !== first.registryGen) {
      return await recovery(mark, row) ?? result('state-changed', row)
    }
    if (decision !== 'due') return result(decision, row)
    if (row.sweep < prev.sweep) return result('clock-regressed', row)
    if (row.sweep > prev.sweep) { advances++; lastAdvance = clock.elapsed() }
  } while (clock.elapsed() - started < c.windowMs)
  const info = { firstSweep: first.sweep, advances, observedMs: Math.round(clock.elapsed() - started) }
  if (advances < 2 || clock.elapsed() - lastAdvance > 2 * c.resolutionMs ||
      Math.abs(row.sweep - clock.now()) > 2 * c.resolutionMs) return result('clock-inactive', row, info)
  if (advances < row.workers) return result('insufficient-sweeps', row, info)
  if (mark && mark.slot >= row.slot) return result('repair-suppressed', row, info)
  if (!repair) return result('delivery-stalled', row, info)

  // Reserve the slot in a shared, monotonic journal before touching the delivery.
  // Never replay an uncertain journal or delivery write.
  await api.checkBinding()
  const same = next => eligible(next, clock.now()) === 'due' && next.slot === row.slot && next.registryGen === row.registryGen &&
    next.item.gen === row.item.gen && next.item.raw.equals(row.item.raw) && next.sweep >= row.sweep &&
    Math.abs(next.sweep - clock.now()) <= 2 * c.resolutionMs
  const verified = await sample(api, c)
  if (!same(verified)) return result('verification-changed', verified, info)
  const intent = { version: 1, slot: row.slot, generation: row.item.gen }
  const reserved = await api.put(journalKey, Buffer.from(JSON.stringify(intent)), mark?.gen ?? null)
  if (reserved === 409 || reserved === 412) return result('journal-conflict', row, info)
  assert.ok([200, 201, 204].includes(reserved), 'Unconfirmed journal reservation HTTP ' + reserved)
  const final = await sample(api, c)
  if (!same(final)) return result('verification-changed', final, info)
  const code = await api.put(prefix + 'delivery/' + c.worker, final.item.raw, final.item.gen)
  if (code === 409 || code === 412) return result('generation-changed', final, info)
  assert.ok([200, 201, 204].includes(code), 'Unconfirmed refresh HTTP ' + code)
  const reservedMark = await journal()
  const stop = clock.elapsed() + c.windowMs
  let latest = final
  do {
    await clock.wait(c.resolutionMs)
    const next = await sample(api, c)
    latest = next
    const observed = await recovery(reservedMark?.slot === row.slot ? reservedMark : intent, next)
    if (observed) return observed
    if (next.status !== 'sample') return result(next.status, next, { stuckSlot: row.slot })
  } while (clock.elapsed() < stop)
  return result('recovery-unconfirmed', latest, { ...info, stuckSlot: row.slot })
}

// One pinned worker per process. An uncertain write is reconciled by guard's
// durable journal on the next pass, including after a supervisor restart.
export async function watchRepair(api, config, report, clock = systemClock, signal) {
  while (!signal?.aborted) {
    let observation
    try {
      observation = await guard(api, config, true, clock)
    } catch {
      // Transport errors can contain request details. Export only scope and status.
      observation = { status: 'guard-incomplete', environment: config.environment, worker: config.worker }
    }
    report(observation)
    if (!signal?.aborted) await clock.wait(config.windowMs)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode, file] = process.argv.slice(2)
    assert.ok(['observe', 'repair', 'watch-repair'].includes(mode) && file && process.argv.length === 4, 'Use worker-guard.mjs observe|repair|watch-repair CONFIG.json')
    const config = configuration(JSON.parse(readFileSync(file)))
    const api = management(config, process.env.FASTLY_API_TOKEN)
    if (mode === 'watch-repair') {
      await watchRepair(api, config, observation => console.log(JSON.stringify(observation)))
    } else {
      const outcome = await guard(api, config, mode === 'repair')
      console.log(JSON.stringify(outcome))
      if (['delivery-stalled', 'clock-inactive', 'clock-regressed', 'repair-suppressed', 'recovery-unconfirmed',
        'awaiting-ack', 'insufficient-sweeps', 'custom-item', 'generation-changed', 'record-missing', 'worker-missing'].includes(outcome.status)) process.exitCode = 2
    }
  } catch (error) {
    console.error('Worker guard incomplete:', error.message)
    process.exitCode = 1
  }
}
