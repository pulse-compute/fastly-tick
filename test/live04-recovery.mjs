// Run the emitted five-second slot-claim receiver with the archived soak worker.
// The harness drives only scheduled healthcheck-tagged probes on a simulated clock.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { authority, execute, key, persisted, store, token } from './admission-fixture.mjs'
import { worker, workerToken, workerUrl } from './dispatch-fixture.mjs'
import { registryKey, seed } from './registry-fixture.mjs'

const [receiverFile, workerFile] = process.argv.slice(2)
assert.ok(process.argv.length === 4, 'Use live04-recovery.mjs RECEIVER.wasm LIVE00-WORKER.wasm')
const receiver = readFileSync(receiverFile)
const fixture = readFileSync(workerFile)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
assert.equal(digest(fixture), '3e2842036ab3f215bb3fa4d9fb304578203e7698b03bc634e250389f59b420a7')
const registry = JSON.parse(readFileSync(new URL('../deploy/registry.five-second.example.json', import.meta.url)))
const captured = { version: 1, nextSweepAtMs: 1796877120197, nextWorkerIndex: 6, rotation: 726 }
const generation = 1796877115298049n
const sweepMs = 5000
const slotMs = 30000
const start = Math.ceil(captured.nextSweepAtMs / slotMs) * slotMs

function trial(condition) {
  const state = authority(captured, generation)
  seed(state, registryKey, registry)
  const effects = authority()
  const stale = { ...state.get(store, key), generation: generation - 1n }
  const sends = []

  function beat(nowMs, fault) {
    const reply = {}
    const result = execute({ binary: receiver, state, nowMs, fault,
      headers: { 'x-tick-probe-token': token, 'x-tick-probe-kind': 'healthcheck' },
      secrets: { TICK_PROBE_TOKEN: token, UPTIME_TICK_TOKEN: workerToken },
      fixtures: { [workerUrl]: reply },
      onOutboundRequest(request) {
        const id = Object.fromEntries(request.headers)['x-tick-invocation-id']
        const input = { method: request.method, path: '/__tick/run', body: request.body, headers: request.headers }
        const accept = () => worker({ binary: fixture, state: effects, request: input }).response
        const first = accept()
        assert.equal(first.status, 202)
        reply.status = first.status
        reply.headers = Object.fromEntries(first.headers)
        assert.equal(reply.headers['x-tick-invocation-id'], id)
        const receiptKey = 'fastly-tick-fixture/' + id
        const stored = effects.get('worker_state', receiptKey)
        assert.ok(stored)
        // Deliver a duplicate to the actual worker. Its original effect survives.
        const duplicate = accept()
        assert.equal(duplicate.status, 202)
        assert.equal(Object.fromEntries(duplicate.headers)['x-tick-invocation-id'], id)
        assert.equal(effects.get('worker_state', receiptKey).generation, stored.generation)
        sends.push(id)
      },
    })
    assert.equal(result.response.status, 200)
    return result.headers['x-tick-admission']
  }

  function fault(stage, detail) {
    if (detail.key !== key) return
    if (condition === 'stale-generation' && stage === 'lookup') return { observation: stale }
    if (condition === 'write-conflict' && stage === 'insert') return { kvError: 4 }
    if (condition === 'read-budget' && stage === 'lookup') return { readyDelayMs: 1500 }
  }
  const release = start + 2 * slotMs
  for (let now = start; now < release; now += sweepMs) {
    assert.equal(beat(now, fault), condition === 'read-budget' ? 'budget-exhausted' : 'conflict')
    assert.equal(state.get(store, key).generation, generation)
  }
  assert.deepEqual(sends, [])

  // For the conflict arms the transient clears between two observations in
  // the same probe. The budget arm clears at the next clock-driven probe.
  let injected = false
  assert.equal(beat(release, (stage, detail) => {
    if (condition === 'read-budget' || injected) return
    const injection = fault(stage, detail)
    if (injection) injected = true
    return injection
  }), 'admitted')
  assert.ok(persisted(state).nextSweepAtMs > release)
  for (let now = release + sweepMs; now < release + slotMs; now += sweepMs) {
    // Interleave a second scheduled receiver before the first CAS. Only the
    // winner may advance rotation and issue callbacks against the shared store.
    const before = persisted(state).rotation
    let peer
    const loser = beat(now, (stage, detail) => {
      if (stage === 'insert' && detail.key === key && peer === undefined) peer = beat(now)
    })
    assert.equal(peer, 'admitted')
    assert.equal(loser, 'conflict')
    assert.equal(persisted(state).rotation, (before + 2) % 840)
  }
  const expected = registry.workers.map(w => w.id + ':slot:' + release).sort()
  assert.deepEqual([...sends].sort(), expected)
  const keys = [...effects.stores.get('worker_state').keys()]
  assert.deepEqual(keys.filter(k => k.startsWith('fastly-tick-fixture/')).sort(), expected.map(id => 'fastly-tick-fixture/' + id))
  assert.deepEqual(keys.filter(k => k.startsWith('audit/')).sort(), expected.map(id => 'audit/' + id + '/1'))
  for (const kind of ['claim', 'ack']) {
    const prefix = 'fastly-tick-v2/' + kind + '/'
    assert.deepEqual([...state.stores.get(store).keys()].filter(k => k.startsWith(prefix)).sort(), expected.map(id => prefix + id))
  }
  return { condition, frozenProbes: (release - start) / sweepMs, firstRecoveredAtMs: release, sends, racePairs: 5 }
}

console.log(JSON.stringify({ receiverSha256: digest(receiver), workerSha256: digest(fixture),
  trials: ['stale-generation', 'write-conflict', 'read-budget'].map(trial) }, null, 2))
