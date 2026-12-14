import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { configuration, management } from './soak-observer.mjs'

const outcomes = new Set(['skipped', 'timeout', 'transport', 'unacknowledged', 'acked', 'late-ack',
  'secret-unavailable', 'retry-suppressed', 'clock-unavailable', 'budget-exhausted'])
const claims = new Set(['skipped', 'read-fence', 'write-fence', 'stored', 'conflict', 'not-stored', 'unknown', 'failed'])
const reads = new Set(['not-read', 'found', 'not-found', 'failed'])
const checks = new Set(['not-checked', 'budget-skipped', 'not-found', 'failed', 'match', 'mismatch'])
const settlements = new Set(['unattempted', 'stored', 'conflict', 'not-stored', 'unknown', 'failed'])
const fences = new Set(['none', 'CLOCK', 'PREPARATION', 'SLOT', 'RECOVERY',
  'SEND_CLOCK', 'SEND_WORK', 'SEND_SLOT', 'SEND_LEASE', 'SEND_RECOVERY'])

// Project only verified worker IDs, closed outcomes and bounded numbers. Neither
// management response bodies nor arbitrary log fields belong in a report.
function decode(value, atMs, workers, everyMs) {
  assert.ok(value?.version === 1 && value.atMs === atMs && value.workMs === 4000)
  assert.ok(['healthcheck', 'manual'].includes(value.kind))
  const decisions = []
  for (const position of [1, 2]) {
    const field = name => value['p' + position + name]
    const id = field('Id')
    if (id === '') continue
    const slot = field('Slot')
    assert.ok(workers.includes(id) && slot === atMs - atMs % everyMs)
    const attempt = field('Attempt'), claim = field('Claim'), outcome = field('Outcome')
    const fence = field('Fence'), check = field('CheckMs')
    assert.ok(claims.has(claim) && outcomes.has(outcome) && fences.has(fence))
    assert.ok([0, 1, 2].includes(attempt) && [0, 1].includes(field('Retry')) && [0, 1].includes(field('Sent')))
    assert.ok(Number.isSafeInteger(check) && check >= -1)
    const read = field('Read'), ackCheck = field('Ack'), settlement = field('Settlement')
    assert.ok(reads.has(read) && checks.has(ackCheck) && settlements.has(settlement))
    const leaseMs = field('LeaseMs'), nextMs = field('NextMs')
    assert.ok([leaseMs, nextMs].every(t => Number.isSafeInteger(t) && t >= -1))
    const sent = field('Sent') === 1
    const shortAck = field('ShortAck') === 1
    // Old v1 traces predate the opt-in short ACK window.
    assert.ok([undefined, 0, 1].includes(field('ShortAck')))
    assert.ok(!shortAck || (attempt === 1 && claim === 'stored' && sent))
    const retry = field('Retry') === 1
    assert.ok(retry === (attempt === 2) && (!sent || (attempt > 0 && claim === 'stored')))
    const timed = check >= atMs
    decisions.push({ runId: id + ':slot:' + slot, atMs, kind: value.kind, position, attempt, retry, claim,
      shortAck, sent, outcome, fence, read, ackCheck, settlement, leaseMs, nextMs,
      remainingWorkMs: timed ? atMs + value.workMs - check : null,
      remainingSlotMs: timed ? slot + everyMs - check : null })
  }
  return decisions
}

async function census(api, id) {
  const keys = new Set()
  for await (const key of api.keys(id)) keys.add(key)
  return keys
}

// Stateless readback, safe to repeat after losing the sampler or its disk.
// Refuse partial listings. Individual unreadable traces leave explicit gaps.
export async function reconcile(config, api, asOfMs) {
  const { startMs, endMs, everyMs, workers, receiptPrefix, stateStoreId, receiptStoreId, instrumentation } = config
  assert.ok(Number.isSafeInteger(asOfMs) && asOfMs >= startMs)
  assert.ok(['full', 'anomalies', 'off'].includes(instrumentation))
  const first = Math.ceil(startMs / everyMs) * everyMs
  const stop = Math.floor(Math.min(asOfMs, endMs) / everyMs) * everyMs
  assert.ok(stop > first, 'No completed slots')
  const [state, receipts] = await Promise.all([census(api, stateStoreId), census(api, receiptStoreId)])
  const workersById = Object.fromEntries(workers.map(id => [id, { misses: 0, longestGap: 0, latestReceiptMs: null }]))
  const gaps = new Map()
  const missing = [], missedSlots = new Set()
  let allWorkers = 0, claimCount = 0, ackCount = 0, auditCount = 0, receiptsWithoutAck = 0
  for (let slot = first; slot < stop; slot += everyMs) {
    for (const id of workers) {
      const runId = id + ':slot:' + slot
      const claim = state.has('fastly-tick-v2/claim/' + runId)
      const ack = state.has('fastly-tick-v2/ack/' + runId)
      if (claim) claimCount++
      if (ack) ackCount++
      if (receipts.has('audit/' + runId + '/2')) auditCount++
      const worker = workersById[id]
      if (receipts.has(receiptPrefix + runId)) {
        if (!ack) receiptsWithoutAck++
        worker.latestReceiptMs = slot
        gaps.set(id, 0)
      } else {
        worker.misses++
        gaps.set(id, (gaps.get(id) ?? 0) + 1)
        worker.longestGap = Math.max(worker.longestGap, gaps.get(id))
        missing.push({ runId, claim, ack })
        missedSlots.add(slot)
      }
    }
    if (!missedSlots.has(slot)) allWorkers++
  }
  const times = new Set(), slotsObserved = new Set(), details = [], unknown = []
  let anomalies = 0
  for (const key of state) {
    const m = /^qa\/(trace|anomaly)\/(0|[1-9]\d*)$/.exec(key)
    if (!m) continue
    const atMs = Number(m[2])
    if (atMs < first || atMs >= stop) continue
    const slot = atMs - atMs % everyMs
    if (times.has(atMs)) unknown.push(atMs)
    times.add(atMs)
    slotsObserved.add(slot)
    const exceptional = m[1] === 'anomaly'
    if (exceptional) anomalies++
    // Full mode stores exceptions under anomaly too. Avoid a GET per healthy sweep.
    if (exceptional || missedSlots.has(slot)) details.push({ key, atMs })
  }
  const decisions = new Map()
  const retries = { eligible: 0, reserved: 0, sent: 0, acked: 0, workerAuditKeys: auditCount }
  const shortAcks = { sent: 0, acked: 0 }
  const ordered = [...times].sort((a, b) => a - b)
  let longestSpacingMs = null
  for (let i = 1; i < ordered.length; i++) longestSpacingMs = Math.max(longestSpacingMs ?? 0, ordered[i] - ordered[i - 1])
  for (const { key, atMs } of details.sort((a, b) => a.atMs - b.atMs)) {
    try {
      for (const d of decode(await api.evidence(key), atMs, workers, everyMs)) {
        if (!decisions.has(d.runId)) decisions.set(d.runId, [])
        decisions.get(d.runId).push(d)
        if (d.shortAck) {
          shortAcks.sent++
          if (d.outcome === 'acked') shortAcks.acked++
        }
        if (d.retry) {
          retries.eligible++
          if (d.claim === 'stored') retries.reserved++
          if (d.sent) retries.sent++
          if (d.sent && d.outcome === 'acked') retries.acked++
        }
      }
    } catch { unknown.push(atMs) }
  }
  const retryReceipts = { firstStoredOnRetry: 0, firstStoredOnInitial: 0, unknown: 0 }
  const incidents = []
  for (const [runId, records] of decisions) {
    const received = receipts.has(receiptPrefix + runId)
    const relevant = records.filter(d => d.shortAck || d.retry || d.fence !== 'none' || d.read === 'failed' ||
      ['failed', 'mismatch', 'budget-skipped'].includes(d.ackCheck) ||
      (d.claim !== 'skipped' && (d.claim !== 'stored' || d.outcome !== 'acked' || d.settlement !== 'stored')))
    if (!relevant.length) continue
    let firstAttempt = null
    if (received && relevant.some(d => d.retry && d.sent)) {
      try { firstAttempt = await api.firstAttempt(runId) }
      catch { unknown.push(relevant.find(d => d.retry && d.sent).atMs) }
      if (firstAttempt === 2) retryReceipts.firstStoredOnRetry++
      else if (firstAttempt === 1) retryReceipts.firstStoredOnInitial++
      else retryReceipts.unknown++
    }
    incidents.push({ runId, received, firstAttempt, decisions: relevant })
  }
  const slots = (stop - first) / everyMs
  const opportunities = slots * workers.length
  const misses = missing.map(row => ({ ...row, decisions: decisions.get(row.runId) ?? [] }))
  return {
    firstSlotMs: first, endExclusiveMs: stop, instrumentation, slots, allWorkers,
    opportunities, receipts: opportunities - missing.length, claims: claimCount, receiverAcks: ackCount,
    receiptsWithoutAck, workers: workersById, retries, retryReceipts, shortAcks, incidents,
    evidence: { sweepKeys: times.size, anomalyKeys: anomalies, fetched: details.length,
      incompleteAtMs: unknown, slotsWithKeys: slotsObserved.size,
      firstMs: ordered[0] ?? null, lastMs: ordered.at(-1) ?? null,
      longestSpacingMs: instrumentation === 'full' ? longestSpacingMs : null },
    misses, missesWithoutDecision: misses.filter(m => !m.decisions.length).length,
    scope: 'Receipt keys measure unique acceptance. Recorded retries are lower bounds. Missing traces and audit keys leave outcomes unknown. Spacing cannot establish a stall.',
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [path, cutoff] = process.argv.slice(2)
    const now = Date.now()
    const asOf = cutoff === undefined ? now : Number(cutoff)
    assert.ok(asOf <= now)
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    const config = { ...configuration({ intervalMs: 15000, ...raw }), instrumentation: raw.instrumentation }
    const report = await reconcile(config, management(config, process.env.FASTLY_API_TOKEN), asOf)
    console.log(JSON.stringify(report))
    if (report.evidence.incompleteAtMs.length) process.exitCode = 2
  } catch {
    console.error('Census unavailable. Check the observer config, cutoff in UTC milliseconds, protected token and both KV listings.')
    process.exitCode = 1
  }
}
