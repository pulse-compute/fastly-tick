// Run the receiver and soak worker Wasm with an in-memory Fastly ABI host.
// The receiver's scheduling logic is real. Arrival times and KV waits are controlled.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { authority, execute, key, persisted, store, token } from './admission-fixture.mjs'
import { worker, workerToken, workerUrl } from './dispatch-fixture.mjs'
import { registryKey, seed } from './registry-fixture.mjs'

const [workerFile, incidentFile, live04File, arrivalFile] = process.argv.slice(2)
assert.equal(process.argv.length, 6, 'Use sweep-cadence-replay.mjs WORKER INCIDENT LIVE04 ARRIVAL')
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const soakWorker = readFileSync(workerFile)
assert.equal(digest(soakWorker), '3e2842036ab3f215bb3fa4d9fb304578203e7698b03bc634e250389f59b420a7')
const { workers, ...manifest } = JSON.parse(readFileSync(new URL('../deploy/registry.five-second.example.json', import.meta.url)))
const start = 1796877210000
const sweepMs = 5000
const slotMs = 30000
const slots = 8
const claims = 'fastly-tick-v2/claim/'
const receipts = 'fastly-tick-fixture/'
const acks = 'fastly-tick-v2/ack/'
const variants = [
  { name: 'ideal', readMs: 0 },
  { name: 'fixed-25ms-read', readMs: 25 },
  { name: 'jitter-25ms-read', readMs: 25, jitterMs: 25 },
  { name: 'missing-probe', readMs: 0, omit: 2 },
  { name: 'cas-conflict', readMs: 0, forceConflict: 2 },
  { name: 'late-commit', readMs: 0, slowCommit: 2 },
]

function trial(binary, variant) {
  const state = authority({ version: 1, nextSweepAtMs: start, nextWorkerIndex: 0, rotation: 0 })
  seed(state, registryKey, { ...manifest, workers })
  const effects = authority()
  const attempts = []
  const requests = []
  for (let i = 0; i < slots * slotMs / sweepMs; i++) {
    const plannedAtMs = start + i * sweepMs
    if (i === variant.omit) {
      requests.push({ plannedAtMs, arrivedAtMs: null })
      continue
    }
    const arrivedAtMs = plannedAtMs + (i % 2) * (variant.jitterMs ?? 0)
    const before = persisted(state)
    const beforeGen = String(state.get(store, key).generation)
    const response = {}
    const traces = []
    const offered = []
    const result = execute({
      binary, state, nowMs: arrivedAtMs,
      headers: { 'x-tick-probe-token': token, 'x-tick-probe-kind': 'healthcheck' },
      secrets: { TICK_PROBE_TOKEN: token, UPTIME_TICK_TOKEN: workerToken },
      fixtures: { [workerUrl]: response },
      fault(stage, detail) {
        if (detail.key !== key) return
        if (stage === 'lookup' && variant.readMs) return { readyDelayMs: variant.readMs }
        if (stage !== 'insert') return
        if (i === variant.forceConflict) return { kvError: 4 }
        if (i === variant.slowCommit) return { readyDelayMs: 1500 }
      },
      onOutboundRequest(request) {
        const headers = Object.fromEntries(request.headers)
        const id = headers['x-tick-invocation-id']
        const sent = worker({ binary: soakWorker, state: effects,
          request: { method: request.method, path: '/__tick/run', headers: request.headers, body: request.body } }).response
        response.status = sent.status
        response.headers = Object.fromEntries(sent.headers)
        assert.equal(sent.status, 202)
        assert.equal(response.headers['x-tick-invocation-id'], id)
        assert.ok(effects.get('worker_state', receipts + id))
        offered.push(id)
        attempts.push({ id, attempt: Number(headers['x-tick-attempt']) })
      },
      onLogWrite(line) {
        if (line.includes('fastly_tick.admission ') || line.includes('fastly_tick.sweep_recheck ') ||
            line.includes('fastly_tick.decision ')) traces.push(line.trim())
      },
    })
    assert.equal(result.response.status, 200)
    const afterGen = String(state.get(store, key).generation)
    const conditions = result.calls.filter(c => c.key === key && c.stage === 'insert').map(c => String(c.condition))
    const admission = result.headers['x-tick-admission']
    requests.push({ plannedAtMs, arrivedAtMs, admission, before, after: persisted(state),
      beforeGen, afterGen, conditions, dispatch: result.headers['x-tick-dispatch'],
      registry: result.headers['x-tick-registry'], invocationIds: offered, traces })
  }
  const records = []
  for (let i = 0; i < slots; i++) {
    const slotMsUtc = start + i * slotMs
    const perWorker = workers.map(({ id }) => {
      const invocationId = id + ':slot:' + slotMsUtc
      return { worker: id, invocationId,
        claim: !!state.get(store, claims + invocationId),
        receipt: !!effects.get('worker_state', receipts + invocationId),
        ack: !!state.get(store, acks + invocationId),
        attempts: attempts.filter(a => a.id === invocationId).map(a => a.attempt) }
    })
    records.push({ slotMsUtc, perWorker })
  }
  const checks = records.flatMap(r => r.perWorker)
  return { scenario: variant, probes: requests.filter(r => r.arrivedAtMs !== null).length,
    admitted: requests.filter(r => r.admission === 'admitted').length,
    notDue: requests.filter(r => r.admission === 'not-due').length,
    sweepAdvances: requests.filter(r => r.beforeGen !== r.afterGen).length,
    claims: checks.filter(r => r.claim).length, receipts: checks.filter(r => r.receipt).length,
    acks: checks.filter(r => r.ack).length, secondAttempts: attempts.filter(a => a.attempt === 2).length,
    allEight: records.filter(r => r.perWorker.every(w => w.receipt)).length,
    opportunities: slots * workers.length, records, requests }
}

const results = Object.fromEntries([['incident', incidentFile], ['live04', live04File], ['arrival-anchor', arrivalFile]].map(
  ([label, path]) => {
    const binary = readFileSync(path)
    return [label, { sha256: digest(binary), trials: Object.fromEntries(variants.map(v => [v.name, trial(binary, v)])) }]
  }))
for (const [label, { trials }] of Object.entries(results)) {
  const ideal = trials.ideal
  assert.equal(ideal.admitted, 48, label)
  assert.equal(ideal.receipts, 64, label)
  assert.equal(ideal.allEight, 8, label)
  assert.equal(trials['missing-probe'].requests[2].arrivedAtMs, null, label)
  assert.equal(trials['missing-probe'].receipts, 64, label)
  const losing = trials['cas-conflict'].requests[2]
  assert.equal(losing.admission, 'conflict', label)
  assert.equal(losing.beforeGen, losing.afterGen, label)
  assert.equal(losing.conditions.length, 1, label)
  assert.equal(trials['cas-conflict'].receipts, 64, label)
  const late = trials['late-commit'].requests[2]
  assert.equal(late.admission, 'claimed-too-late', label)
  assert.notEqual(late.beforeGen, late.afterGen, label)
  assert.deepEqual(late.invocationIds, [], label)
  assert.equal(trials['late-commit'].receipts, 62, label)
  const fixed = trials['fixed-25ms-read']
  assert.equal(fixed.notDue, label === 'arrival-anchor' ? 0 : 24, label)
  assert.equal(fixed.receipts, label === 'arrival-anchor' ? 64 : 48, label)
  const jitter = trials['jitter-25ms-read']
  assert.equal(jitter.notDue, 23, label)
  assert.equal(jitter.receipts, 50, label)
  for (const trial of Object.values(trials)) {
    assert.equal(trial.claims, trial.receipts, label)
    assert.equal(trial.acks, trial.receipts, label)
    assert.equal(trial.secondAttempts, 0, label)
  }
}
console.log(JSON.stringify({ workerSha256: digest(soakWorker), results }))
