// Compare real receiver packages at the Fastly ABI boundary. Only the clock,
// KV authority, and network transport are simulated. The worker executes Wasm.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { authority, execute, key, persisted, store, token } from './admission-fixture.mjs'
import { worker, workerToken, workerUrl } from './dispatch-fixture.mjs'
import { registryKey, seed } from './registry-fixture.mjs'

const [receiverFile, workerFile] = process.argv.slice(2)
assert.ok(receiverFile && workerFile && process.argv.length === 4, 'Use live03-replay.mjs RECEIVER.wasm LIVE00-WORKER.wasm')
const binary = readFileSync(receiverFile)
const workerBinary = readFileSync(workerFile)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
assert.equal(digest(workerBinary), '3e2842036ab3f215bb3fa4d9fb304578203e7698b03bc634e250389f59b420a7')
const registry = JSON.parse(readFileSync(new URL('../deploy/registry.five-second.example.json', import.meta.url)))
const captured = { version: 1, nextSweepAtMs: 1796877120197, nextWorkerIndex: 6, rotation: 726 }
const generation = 1796877115298049n
const startMs = 1796877121000
const intervalMs = 5000
const receiptPrefix = 'fastly-tick-fixture/'

function trial(condition, count) {
  const state = authority(captured, generation)
  seed(state, registryKey, registry)
  const effects = authority()
  const original = state.get(store, key)
  // Hold the payload fixed while varying only the observed generation. This
  // prior generation is synthetic; the incident did not capture read history.
  const stale = { wire: original.wire, generation: generation - 1n }
  function beat(nowMs, inject) {
    const before = persisted(state)
    const beforeGen = state.get(store, key).generation
    const reply = {}
    const ids = []
    const trace = []
    let peer
    const result = execute({ binary, state, nowMs, path: '/__tick/probe',
      headers: { 'x-tick-probe-token': token, 'x-tick-probe-kind': 'healthcheck' },
      secrets: { TICK_PROBE_TOKEN: token, UPTIME_TICK_TOKEN: workerToken },
      fixtures: { [workerUrl]: reply },
      fault(stage, detail) {
        if (!inject || detail.key !== key) return
        if (stage === 'lookup' && condition === 'stale-read') return { observation: stale }
        // Interleave a real competitor after this probe reads and before its CAS.
        // The inner invocation uses the same authority and receives no injection.
        if (stage === 'insert' && condition === 'contended') peer = beat(nowMs, false)
        if (stage === 'insert' && condition === 'cas-conflict') return { kvError: 4 }
        if (stage === 'lookup' && condition === 'read-budget') return { readyDelayMs: 1500 }
        if (stage === 'insert' && condition === 'write-budget') return { readyDelayMs: 1500 }
      },
      onOutboundRequest(r) {
        assert.equal(r.method, 'POST')
        const id = Object.fromEntries(r.headers)['x-tick-invocation-id']
        const res = worker({ binary: workerBinary, state: effects,
          request: { method: r.method, path: '/__tick/run', headers: r.headers, body: r.body } }).response
        assert.equal(res.status, 202)
        reply.status = res.status
        reply.headers = Object.fromEntries(res.headers)
        assert.equal(reply.headers['x-tick-invocation-id'], id)
        assert.ok(effects.get('worker_state', receiptPrefix + id))
        ids.push(id)
      },
      onLogWrite(line) {
        if (line.includes('fastly_tick.admission ')) trace.push(line.trim())
      },
    })
    const attempts = result.calls.filter(c => c.key === key && c.stage === 'insert')
    const after = persisted(state)
    return { nowMs, http: result.response.status, admission: result.headers['x-tick-admission'],
      peer, dueBeforeMs: before.nextSweepAtMs, dueAfterMs: after.nextSweepAtMs,
      genBefore: String(beforeGen), genAfter: String(state.get(store, key).generation),
      casConditions: attempts.map(c => String(c.condition)), sends: ids,
      acks: Number(result.headers['x-tick-acks'] ?? 0), trace }
  }
  const expected = { fresh: 'admitted', contended: 'conflict', 'stale-read': 'conflict', 'cas-conflict': 'conflict',
    'read-budget': 'budget-exhausted', 'write-budget': 'claimed-too-late' }[condition]
  const delivers = condition === 'fresh' || condition === 'contended'
  const shouldAdvance = delivers || condition === 'write-budget'
  const requests = []
  for (let i = 0; i < count; i++) {
    const row = beat(startMs + i * intervalMs, true)
    if (condition === 'contended') {
      assert.equal(row.peer.http, 200)
      assert.equal(row.peer.admission, 'admitted')
      assert.equal(row.peer.acks, row.peer.sends.length)
      assert.deepEqual(row.peer.casConditions, [row.genBefore])
    }
    assert.equal(row.http, 200)
    assert.equal(row.admission, expected)
    assert.equal(row.dueAfterMs > row.dueBeforeMs, shouldAdvance)
    assert.equal(row.genAfter !== row.genBefore, shouldAdvance)
    const observedGeneration = condition === 'stale-read' ? String(stale.generation) : row.genBefore
    assert.deepEqual(row.casConditions, condition === 'read-budget' ? [] : [observedGeneration])
    if (condition !== 'fresh') assert.deepEqual(row.sends, [])
    assert.equal(row.acks, row.sends.length)
    requests.push(row)
  }
  const receipts = [...(effects.stores.get('worker_state')?.keys() ?? [])].filter(k => k.startsWith(receiptPrefix))
  const slots = count * intervalMs / 30000
  assert.ok(Number.isInteger(slots))
  if (delivers) {
    for (let i = 0; i < slots; i++) {
      const t = startMs - startMs % 30000 + i * 30000
      for (const { id } of registry.workers) assert.ok(receipts.includes(receiptPrefix + id + ':slot:' + t))
    }
  }
  assert.equal(receipts.length, delivers ? slots * registry.workers.length : 0)
  const released = beat(startMs + count * intervalMs, false)
  assert.equal(released.http, 200)
  assert.equal(released.admission, 'admitted')
  assert.ok(released.dueAfterMs > released.dueBeforeMs)
  assert.equal(released.sends.length, 2)
  assert.equal(released.acks, 2)
  return { condition, probes: count * (condition === 'contended' ? 2 : 1), opportunities: slots * registry.workers.length, receipts: receipts.length,
    sweepAdvances: requests.filter(r => r.dueAfterMs > r.dueBeforeMs).length, requests, released }
}
const trials = ['fresh', 'contended', 'stale-read', 'cas-conflict', 'read-budget', 'write-budget'].map(condition =>
  trial(condition, condition === 'fresh' ? 540 : 12))
console.log(JSON.stringify({ receiverSha256: digest(binary), workerSha256: digest(workerBinary), trials }))
