import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export function configuration({ startMs, endMs, intervalMs, everyMs, workers, stateStoreId, receiptStoreId,
  receiptPrefix = 'fastly-tick-fixture/', latestSlotOnly = false }) {
  for (const id of [stateStoreId, receiptStoreId]) assert.match(id, /^[a-zA-Z0-9]{10,64}$/)
  assert.ok([startMs, endMs, intervalMs, everyMs].every(Number.isSafeInteger))
  assert.ok(startMs >= 0 && endMs > startMs && endMs <= 253402300799999)
  assert.ok(intervalMs >= 5000 && intervalMs <= 3600000 && everyMs >= 5000 && everyMs <= 86400000)
  assert.ok(Array.isArray(workers) && workers.length >= 1 && workers.length <= 8)
  assert.ok(workers.every(w => typeof w === 'string' && /^[a-z0-9_-]{1,32}$/.test(w)) && new Set(workers).size === workers.length)
  assert.ok(typeof receiptPrefix === 'string' && receiptPrefix.length > 0)
  assert.equal(typeof latestSlotOnly, 'boolean')
  const config = { startMs, endMs, intervalMs, everyMs, workers: [...workers].sort(), stateStoreId, receiptStoreId, receiptPrefix }
  // Preserve the ledger path of existing full-history configurations.
  return latestSlotOnly ? { ...config, latestSlotOnly } : config
}

// Only local evidence is writable. The token is sent exclusively to these management GETs.
export function management(config, token, request = fetch) {
  assert.ok(token, 'Set FASTLY_API_TOKEN on the observer runner')
  async function get(store, suffix, signal, allowMissing = false) {
    const response = await request('https://api.fastly.com/resources/stores/kv/' + store + '/keys' + suffix, {
      method: 'GET', redirect: 'error', signal, headers: { 'Fastly-Key': token },
    })
    if (allowMissing && response.status === 404) { await response.body?.cancel(); return null }
    if (response.status !== 200) {
      await response.body?.cancel()
      throw new Error('HTTP ' + response.status)
    }
    return response
  }
  async function *keys(store, signal) {
    assert.ok(store === config.receiptStoreId || store === config.stateStoreId)
    const cursors = new Set()
    let cursor = ''
    do {
      const query = new URLSearchParams({ limit: '997' })
      if (cursor) query.set('cursor', cursor)
      const response = await get(store, '?' + query, signal ?? AbortSignal.timeout(15000))
      const page = await response.json()
      assert.ok(Array.isArray(page.data) && page.meta && typeof page.meta === 'object', 'Invalid listing')
      for (const key of page.data) {
        assert.equal(typeof key, 'string')
        yield key
      }
      cursor = page.meta.next_cursor ?? ''
      assert.ok(typeof cursor === 'string' && !cursors.has(cursor), 'Invalid listing cursor')
      cursors.add(cursor)
    } while (cursor)
  }
  return {
    keys,
    async evidence(key) {
      assert.match(key, /^qa\/(trace|anomaly)\/\d+$/)
      const r = await get(config.stateStoreId, '/' + encodeURIComponent(key) + '?consistency=strong', AbortSignal.timeout(15000))
      const body = await r.json()
      assert.ok(body.__pulseKv === 1 && body.value?.version === 1, 'Invalid evidence')
      return body.value
    },
    async firstAttempt(runId) {
      const key = config.receiptPrefix + runId
      const r = await get(config.receiptStoreId, '/' + encodeURIComponent(key) + '?consistency=strong', AbortSignal.timeout(15000))
      const { __pulseKv, value } = await r.json()
      assert.ok(__pulseKv === 1 && value?.version === 1 && value.runId === runId &&
        value.worker + ':slot:' + value.scheduledForMs === runId, 'Invalid receipt')
      if (value.firstAttempt === undefined) return null
      assert.ok(['1', '2'].includes(value.firstAttempt))
      return Number(value.firstAttempt)
    },
    async sweep(signal) {
      const response = await get(config.stateStoreId, '/fastly-tick-v1%2Fsweep?consistency=strong', signal)
      const body = await response.json()
      const generation = response.headers.get('generation')
      assert.ok(generation && /^\d{1,20}$/.test(generation), 'Missing sweep generation')
      assert.ok(body.__pulseKv === 1 && body.value?.version === 1 &&
        Number.isSafeInteger(body.value.nextSweepAtMs) && body.value.nextSweepAtMs >= 0, 'Invalid sweep')
      return { nextSweepAtMs: body.value.nextSweepAtMs, generation }
    },
    async receipts(asOf, signal) {
      const latest = Object.fromEntries(config.workers.map(w => [w, null]))
      // The newest completed slot is the only possible upper bound. This keeps
      // the healthy path constant in store size. On a miss, enumerate all pages.
      const newest = Math.floor(asOf / config.everyMs) * config.everyMs - config.everyMs
      if (config.latestSlotOnly && newest < config.startMs) return { latest, slotMs: null, missing: [] }
      if (newest < config.startMs) return { latest }
      await Promise.all(config.workers.map(async w => {
        const key = config.receiptPrefix + w + ':slot:' + newest
        const r = await get(config.receiptStoreId, '/' + encodeURIComponent(key) + '?consistency=strong', signal, true)
        if (r) { await r.body?.cancel(); latest[w] = newest }
      }))
      if (config.latestSlotOnly) {
        return { latest, slotMs: newest, missing: config.workers.filter(w => latest[w] === null) }
      }
      if (config.workers.every(w => latest[w] === newest)) return { latest }
      for await (const key of keys(config.receiptStoreId, signal)) {
        if (!key.startsWith(config.receiptPrefix)) continue
        const match = /^([a-z0-9_-]+):slot:([1-9]\d*|0)$/.exec(key.slice(config.receiptPrefix.length))
        if (!match || !Object.hasOwn(latest, match[1])) continue
        const slot = Number(match[2])
        if (slot < config.startMs || slot % config.everyMs || slot + config.everyMs > asOf) continue
        latest[match[1]] = Math.max(latest[match[1]] ?? -1, slot)
      }
      return { latest }
    },
  }
}

function ledger(config, directory) {
  return join(directory, createHash('sha256').update(JSON.stringify(config)).digest('hex'))
}

function publish(dir, name, value) {
  const tmp = join(dir, randomUUID() + '.tmp')
  writeFileSync(tmp, JSON.stringify(value) + '\n', { mode: 0o600, flush: true })
  renameSync(tmp, join(dir, name + '.json'))
}

function read(dir, name) {
  try { return JSON.parse(readFileSync(join(dir, name + '.json'), 'utf8')) }
  catch (err) { if (err.code === 'ENOENT') return null; throw err }
}

export async function sample(config, directory, api, now = Date.now) {
  const started = now()
  if (started < config.startMs || started >= config.endMs) return 'outside-window'
  const index = Math.floor((started - config.startMs) / config.intervalMs)
  const base = ledger(config, directory)
  mkdirSync(base, { recursive: true, mode: 0o700 })
  const dir = join(base, String(index))
  // One claimant per interval. A crash leaves the missing result visible on restart.
  try { mkdirSync(dir, { mode: 0o700 }) }
  catch (err) { if (err.code === 'EEXIST') return 'already-started'; throw err }
  publish(dir, 'heartbeat', { at: started })
  const signal = AbortSignal.timeout(config.intervalMs)
  async function record(name, get) {
    let evidence
    try { evidence = { ok: true, ...await get() } }
    catch (err) {
      // Only publish safe diagnostics, including when an upstream error contains credentials.
      evidence = { ok: false, error: /^HTTP \d{3}$/.test(err.message) ? err.message : 'read-failed' }
    }
    publish(dir, name, { at: now(), ...evidence })
  }
  await Promise.all([
    record('sweep', () => api.sweep(signal)),
    record('receipts', () => api.receipts(started, signal)),
  ])
  return 'sampled'
}

export function status(config, directory, asOf = Date.now()) {
  const base = ledger(config, directory)
  let entries
  try { entries = readdirSync(base) }
  catch (err) { if (err.code !== 'ENOENT') throw err; entries = [] }
  const stop = Math.min(asOf, config.endMs)
  const finished = stop === config.endMs ? Math.ceil((stop - config.startMs) / config.intervalMs)
    : Math.max(0, Math.floor((stop - config.startMs) / config.intervalMs))
  const gaps = []
  const incomplete = []
  let next = 0, count = 0, lastBeat = null, previous = null, latestReceipts = null
  let finishedHeartbeats = 0, sweepReads = 0, receiptReads = 0
  let comparisons = 0, frozenSince = null, longestObservedOverdueMs = null
  let sweepState = 'unknown', receiptState = 'unknown', lastSweep = null
  const gap = (first, end) => {
    if (first < end) gaps.push({ fromMs: config.startMs + first * config.intervalMs,
      toMs: Math.min(config.endMs, config.startMs + end * config.intervalMs), intervals: end - first })
  }
  for (const index of entries.filter(s => /^\d+$/.test(s)).map(Number).sort((a, b) => a - b)) {
    const dir = join(base, String(index))
    const beat = read(dir, 'heartbeat')
    if (!beat || beat.at > asOf) continue
    gap(next, index)
    next = index + 1
    count++
    lastBeat = beat.at
    const sweep = read(dir, 'sweep')
    const receipts = read(dir, 'receipts')
    const visible = result => result && result.at <= asOf && result.at < config.endMs
    if (index < finished) {
      finishedHeartbeats++
      if (visible(sweep) && sweep.ok) sweepReads++
      if (visible(receipts) && receipts.ok) receiptReads++
    }
    // A missing result in a finished interval is evidence of incomplete
    // observation even if the next invocation recovered.
    for (const [source, result] of [['sweep', sweep], ['receipts', receipts]]) {
      if (visible(result) && !result.ok) incomplete.push({ atMs: beat.at, source, error: result.error })
      else if (index < finished && !visible(result)) incomplete.push({ atMs: beat.at, source, error: 'no-result' })
    }
    sweepState = 'unknown'
    if (visible(sweep) && sweep.ok) {
      sweepState = 'observed'
      if (previous?.index === index - 1 && previous.at < sweep.at) {
        comparisons++
        longestObservedOverdueMs ??= 0
        if (sweep.nextSweepAtMs > previous.nextSweepAtMs) sweepState = 'advancing'
        else if (sweep.nextSweepAtMs < previous.nextSweepAtMs) sweepState = 'regressed'
        else if (previous.nextSweepAtMs <= previous.at && sweep.nextSweepAtMs <= sweep.at) sweepState = 'stalled'
      }
      if (sweepState === 'stalled') {
        frozenSince ??= previous.at
        longestObservedOverdueMs = Math.max(longestObservedOverdueMs, sweep.at - frozenSince)
      } else frozenSince = null
      previous = { ...sweep, index }
      lastSweep = sweep
    } else {
      previous = null
      frozenSince = null
    }
    receiptState = visible(receipts) && receipts.ok ? 'observed' : 'unknown'
    if (receiptState === 'observed') latestReceipts = { asOfMs: beat.at, ...receipts }
  }
  gap(next, finished)
  const observer = next < finished ? 'missing-heartbeat' : lastBeat === null ? 'awaiting-heartbeat' : 'observed'
  if (observer !== 'observed') { sweepState = 'unknown'; receiptState = 'unknown' }
  return { asOfMs: asOf, observer, heartbeats: count, lastHeartbeatMs: lastBeat, gaps, incomplete,
    completedIntervals: { expected: finished, heartbeats: finishedHeartbeats, sweepReads, receiptReads },
    sweepState, lastSweep, comparisons, longestObservedOverdueMs, receiptState, latestReceipts }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, file, directory, cutoff] = process.argv.slice(2)
  assert.ok(['sample', 'status'].includes(mode) &&
    (process.argv.length === 5 || (mode === 'status' && process.argv.length === 6 && /^\d+$/.test(cutoff))),
    'Use soak-observer.mjs sample|status CONFIG.json EVIDENCE_DIR [STATUS_AS_OF_EPOCH_MS]')
  const asOf = cutoff === undefined ? undefined : Number(cutoff)
  assert.ok(asOf === undefined || (Number.isSafeInteger(asOf) && asOf <= Date.now()), 'Invalid checkpoint cutoff')
  const config = configuration(JSON.parse(readFileSync(file, 'utf8')))
  if (mode === 'sample') await sample(config, directory, management(config, process.env.FASTLY_API_TOKEN))
  console.log(JSON.stringify(status(config, directory, asOf)))
}
