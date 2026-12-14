import assert from 'node:assert/strict'
import { decisionFields, stdout } from './receiver-trace.mjs'

// Pulse emits a flat typed record. Generate matching fields for both unrolled
// positions. The defaults distinguish an empty position from a failed send.
const initial = {
  Primary: '', PrimaryDone: 0, AlternateDone: 0, Id: '', Slot: -1, Read: 'not-read', Claim: 'skipped', Attempt: 0, Sent: 0,
  Outcome: 'skipped', Ack: 'not-checked', Settlement: 'unattempted',
  Fence: 'none', ShortAck: 0, CheckMs: -1, LeaseMs: -1, NextMs: -1, Retry: 0,
}
const fields = Object.fromEntries(['p1', 'p2'].flatMap(p =>
  Object.entries(initial).map(([key, value]) => [p + key, value])))

export function withRecorderSchema(source) {
  const marker = 'export default defineSchemaRegistry({'
  assert.ok(source.includes(marker) && source.includes('  schemas: {'))
  const members = Object.entries(fields).map(([key, value]) => `  ${key}: ${typeof value}`).join('\n')
  return source.replace(marker, `export interface SweepEvidence {
  version: number; atMs: number; kind: string; cursor: number; registry: string
  workMs: number; elapsedMs: number; spare: boolean
${members}
}

${marker}`).replace('  schemas: {', "  schemas: {\n    'tick.SweepEvidence': schema<SweepEvidence>(),")
}

function recorder(profile) {
  const all = profile === 'full'
  const declarations = Object.entries(fields).map(([key, value]) => `let ${key} = ${JSON.stringify(value)}`).join('\n')
  const hooks = {
    import: "import type { SweepEvidence } from './schemas.js'",
    begin: `let exceptional = false
let usedSpareSweep = false
${declarations}`,
    primaries: `if (first >= 0) p1Primary = registry.workers[first].id
if (second >= 0) p2Primary = registry.workers[second].id`,
    settledPrimaries: `if (firstDone) p1PrimaryDone = 1
if (secondDone) p2PrimaryDone = 1`,
    settledAlternates: `if (skipFirst) p1AlternateDone = 1
if (skipSecond) p2AlternateDone = 1`,
    spare: 'usedSpareSweep = true',
    finish: `if (registryStatus !== 'ready') exceptional = true
if (${all ? 'true' : 'exceptional'}) {
  const capture = await ctx.time.now()
  if (capture.status === 'ok' && capture.unixEpochMs >= clock.unixEpochMs &&
      capture.unixEpochMs - clock.unixEpochMs < requestWorkBudgetMs - 500) {
    const evidence = ctx.kv<SweepEvidence>('tick')
    const evidencePrefix = ${all ? "exceptional ? 'qa/anomaly/' : 'qa/trace/'" : "'qa/anomaly/'"}
    const savedEvidence = await evidence.insertIfAbsent(evidencePrefix + clock.unixEpochMs, {
      version: 1, atMs: clock.unixEpochMs, kind: probeKind, cursor: workerIndex, registry: registryStatus,
      workMs: requestWorkBudgetMs, elapsedMs: capture.unixEpochMs - clock.unixEpochMs, spare: usedSpareSweep,
      ${Object.keys(fields).join(', ')}
    })
    if (savedEvidence.status !== 'stored') ctx.log.warn('{"FASTLYTICKEVIDENCE":"UNCONFIRMED"}')
  } else ctx.log.warn('{"FASTLYTICKEVIDENCE":"SKIPPED"}')
}`,
  }
  for (const n of [1, 2]) {
    const p = 'p' + n
    hooks['attempt' + n] = `if (!retire) ${p}Attempt = attemptNumber`
    hooks['sendCheck' + n] = `if (beforeSend.status === 'ok') {
  ${p}CheckMs = beforeSend.unixEpochMs
  if (ackWindowMs < item.ackTimeoutMs) {
    ${p}ShortAck = 1
    exceptional = true
  }
  if (beforeSend.unixEpochMs < beforeWrite.unixEpochMs) ${p}Fence = 'SEND_CLOCK'
  else if (beforeSend.unixEpochMs + (retry ? item.ackTimeoutMs : 0) >= scheduledForMs + item.everyMs) ${p}Fence = 'SEND_SLOT'
  else if (beforeSend.unixEpochMs - clock.unixEpochMs >= requestWorkBudgetMs - ackWindowMs - 500) ${p}Fence = 'SEND_WORK'
  else if (beforeSend.unixEpochMs + ackWindowMs > candidateDelivery.inFlightUntilMs) ${p}Fence = 'SEND_LEASE'
  ${n === 2 ? "else if (recovering && beforeSend.unixEpochMs + item.ackTimeoutMs >= slotEnd) p2Fence = 'SEND_RECOVERY'" : ''}
} else ${p}Fence = 'SEND_CLOCK'`
    hooks['reply' + n] = `${p}Sent = 1
if (reply === 'timeout' || reply === 'transport') ${p}Outcome = reply`
    hooks['ack' + n] = `${p}Settlement = saved.status`
    hooks['outcome' + n] = `if (${p}Outcome === 'skipped') ${p}Outcome = dispatch
${p}LeaseMs = candidateDelivery.inFlightUntilMs
${p}NextMs = candidateDelivery.nextAttemptAtMs`
    hooks['decision' + n] = `${p}Id = item.id
${p}Slot = clock.unixEpochMs - clock.unixEpochMs % item.everyMs
${p}Read = readStatus
${p}Claim = reservation
${p}Ack = ackCheck
if (writeFence !== 'none') ${p}Fence = writeFence
${p}Retry = retryEligible
if (${p}CheckMs < 0 && elapsedMs >= 0) ${p}CheckMs = clock.unixEpochMs + elapsedMs
if (${p}LeaseMs < 0) ${p}LeaseMs = observedLeaseMs
if (retryEligible === 1 || readStatus === 'failed' ||
    (ackCheck !== 'not-checked' && ackCheck !== 'match' && ackCheck !== 'not-found') ||
    (reservation !== 'skipped' && (reservation !== 'stored' || ${p}Outcome !== 'acked' || ${p}Settlement !== 'stored'))) exceptional = true`
  }
  return hooks
}

// Only the build process sees these fragments. The raw receiver is also the
// independently compilable reference for checking the off artifact.
export function instrument(source, profile, traceDecisions) {
  if (profile === 'off' && !traceDecisions) return source
  const hooks = [decisionFields]
  if (profile !== 'off') hooks.push(recorder(profile))
  if (traceDecisions) hooks.push(stdout)
  const counts = new Map()
  const result = source.replace(/^( *)\/\/ @observe (\w+)$/gm, (_, indent, name) => {
    counts.set(name, (counts.get(name) ?? 0) + 1)
    return hooks.map(group => group[name]).filter(Boolean).join('\n')
      .split('\n').map(line => line ? indent + line : '').join('\n')
  })
  for (const group of hooks) {
    for (const name of Object.keys(group)) {
      const expected = Object.hasOwn(decisionFields, name) || name === 'generation' ? 2 : name === 'statusHeader' ? 3 : 1
      assert.equal(counts.get(name), expected, 'Missing or repeated receiver hook ' + name)
    }
  }
  return result
}
