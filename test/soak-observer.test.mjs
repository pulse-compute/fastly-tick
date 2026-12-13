import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { configuration, management, sample, status } from '../scripts/soak-observer.mjs'

const config = configuration({ stateStoreId: 'state123456', receiptStoreId: 'receipt123456',
  startMs: 60000, endMs: 105000, everyMs: 5000, intervalMs: 10000, workers: ['a', 'b'] })
const observerUrl = new URL('../scripts/soak-observer.mjs', import.meta.url)
const api = {
  async sweep() { return { nextSweepAtMs: 50000, generation: '17' } },
  async receipts() { return { latest: { a: 65000, b: 65000 } } },
}
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tick-observer-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('two consecutive samples of a frozen overdue sweep report a stall while receipts fail independently', async t => {
  const dir = directory(t)
  await sample(config, dir, api, () => 71000)
  assert.equal(status(config, dir, 71000).sweepState, 'observed')
  await sample(config, dir, { ...api, async receipts() { throw Error('do not expose token') } }, () => 81000)
  const s = status(config, dir, 81000)
  assert.equal(s.sweepState, 'stalled')
  assert.equal(s.comparisons, 1)
  assert.equal(s.longestObservedOverdueMs, 10000)
  assert.deepEqual(s.completedIntervals, { expected: 2, heartbeats: 1, sweepReads: 1, receiptReads: 1 })
  assert.equal(s.observer, 'observed')
  assert.equal(s.receiptState, 'unknown')
  assert.equal(s.latestReceipts.asOfMs, 71000)
  assert.deepEqual(s.incomplete, [{ atMs: 81000, source: 'receipts', error: 'read-failed' }])
  assert.deepEqual(s.gaps, [{ fromMs: 60000, toMs: 70000, intervals: 1 }])
  assert.equal(await sample(config, dir, api, () => 81999), 'already-started')
  assert.equal(status(config, dir, 81000).heartbeats, 2)
  assert.equal(status(config, dir, 79999).sweepState, 'observed')
})

test('killing a sampler before its reads finish leaves a heartbeat, missing results and a gap on restart', async t => {
  const dir = directory(t)
  const worker = join(dir, 'interrupted.mjs')
  writeFileSync(worker, `import {sample} from ${JSON.stringify(observerUrl.href)};
    setInterval(() => {}, 10000);
    const pending = new Promise(() => {});
    await sample(${JSON.stringify(config)}, ${JSON.stringify(dir)}, {
      sweep() { process.send('heartbeat written'); return pending }, receipts() { return pending }
    }, () => 61000)`)
  const child = fork(worker, [], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [] })
  t.after(() => child.kill())
  await once(child, 'message')
  const exited = once(child, 'exit')
  child.kill('SIGKILL')
  await exited
  const interrupted = status(config, dir, 80000)
  assert.equal(interrupted.observer, 'missing-heartbeat')
  assert.equal(interrupted.sweepState, 'unknown')
  assert.equal(interrupted.incomplete.length, 2)
  await sample(config, dir, api, () => 81000)
  const resumed = status(config, dir, 81000)
  assert.deepEqual(resumed.gaps, [{ fromMs: 70000, toMs: 80000, intervals: 1 }])
  assert.equal(resumed.sweepState, 'observed')
  assert.equal(resumed.incomplete.length, 2)
})

test('a missing heartbeat or failed sweep breaks the comparison; recovery and progress are distinguishable', async t => {
  const dir = directory(t)
  await sample(config, dir, api, () => 60000)
  await sample(config, dir, api, () => 80000)
  assert.equal(status(config, dir, 80000).sweepState, 'observed')
  await sample(config, dir, { ...api, async sweep() { throw Error('HTTP 503') } }, () => 90000)
  const failed = status(config, dir, 90000)
  assert.equal(failed.observer, 'observed')
  assert.equal(failed.sweepState, 'unknown')
  assert.equal(failed.receiptState, 'observed')
  assert.equal(failed.incomplete[0].error, 'HTTP 503')
  assert.equal(await sample(config, dir, api, () => config.endMs), 'outside-window')
  assert.equal(status(config, dir, config.endMs + 100000).gaps.at(-1).toMs, config.endMs)

  const fresh = directory(t)
  await sample(config, fresh, api, () => 60000)
  await sample(config, fresh, { ...api, async sweep() { return { nextSweepAtMs: 70005, generation: '18' } } }, () => 70000)
  assert.equal(status(config, fresh, 70000).sweepState, 'advancing')
})

test('management reads only the two configured stores; pagination excludes warm-up and incomplete slots', async () => {
  const calls = []
  const key = (w, t) => 'fastly-tick-fixture/' + w + ':slot:' + t
  const client = management(config, 'synthetic', async (url, options) => {
    assert.equal(options.method, 'GET')
    assert.equal(options.redirect, 'error')
    const u = new URL(url)
    assert.equal(u.origin, 'https://api.fastly.com')
    calls.push(u)
    if (u.pathname.endsWith('%2Fsweep')) {
      assert.equal(u.searchParams.get('consistency'), 'strong')
      return Response.json({ __pulseKv: 1, value: { version: 1, nextSweepAtMs: 69000 } }, { headers: { generation: '1796877115298049' } })
    }
    if (!u.pathname.endsWith('/keys')) return new Response(null, { status: 404 })
    if (u.searchParams.has('cursor')) {
      assert.equal(u.searchParams.get('cursor'), 'opaque+cursor')
      return Response.json({ data: [key('a', 65000), key('b', 71000)], meta: { next_cursor: null } })
    }
    return Response.json({ data: [key('a', 55000), key('b', 60000), key('a', 70000), key('c', 65000), 'audit/a:slot:65000/2'], meta: { next_cursor: 'opaque+cursor' } })
  })
  const signal = AbortSignal.timeout(1000)
  assert.equal((await client.sweep(signal)).generation, '1796877115298049')
  assert.deepEqual(await client.receipts(74000, signal), { latest: { a: 65000, b: 60000 } })
  assert.equal(calls.length, 5)
  const healthy = management(config, 'synthetic', async url => {
    assert.ok(url.includes('%3Aslot%3A65000'))
    return new Response()
  })
  assert.deepEqual(await healthy.receipts(74000, signal), { latest: { a: 65000, b: 65000 } })
})

test('a slow receipt scan cannot hide a sweep stall from the independent status reader', async t => {
  const dir = directory(t)
  await sample(config, dir, api, () => 60000)
  let release
  const sampling = sample(config, dir, { ...api, receipts: () => new Promise(resolve => { release = resolve }) }, () => 70000)
  await new Promise(resolve => setImmediate(resolve))
  const s = status(config, dir, 70001)
  assert.equal(s.sweepState, 'stalled')
  assert.equal(s.receiptState, 'unknown')
  assert.equal(s.latestReceipts.asOfMs, 60000)
  release({ latest: { a: null, b: null } })
  await sampling
})

test('a broken receipt listing cannot publish partial results as a complete read', async () => {
  const client = management(config, 'synthetic', async url => {
    if (!url.includes('?limit=')) return new Response(null, { status: 404 })
    return Response.json({ data: ['fastly-tick-fixture/a:slot:65000'], meta: { next_cursor: 'repeats' } })
  })
  await assert.rejects(client.receipts(74000, AbortSignal.timeout(1000)), /Invalid listing cursor/)
})

test('latest-slot mode reports a missing key without a full-store scan', async () => {
  const calls = []
  const client = management(configuration({ ...config, latestSlotOnly: true }), 'synthetic', async url => {
    calls.push(url)
    assert.ok(url.includes('%3Aslot%3A65000?consistency=strong'))
    return url.includes('%2Fa%3A') ? new Response() : new Response(null, { status: 404 })
  })
  assert.deepEqual(await client.receipts(62000, AbortSignal.timeout(1000)), { latest: { a: null, b: null }, slotMs: null, missing: [] })
  assert.equal(calls.length, 0)
  assert.deepEqual(await client.receipts(74000, AbortSignal.timeout(1000)), {
    latest: { a: 65000, b: null }, slotMs: 65000, missing: ['b'],
  })
  assert.equal(calls.length, 2)
})

test('overdue duration only spans adjacent successful samples, with no extrapolation through a gap', async t => {
  const dir = directory(t)
  for (const at of [60000, 70000, 90000, 100000]) await sample(config, dir, api, () => at)
  const result = status(config, dir, config.endMs)
  assert.deepEqual(result.completedIntervals, { expected: 5, heartbeats: 4, sweepReads: 4, receiptReads: 4 })
  assert.equal(result.comparisons, 2)
  assert.equal(result.longestObservedOverdueMs, 10000)
  assert.deepEqual(result.gaps, [{ fromMs: 80000, toMs: 90000, intervals: 1 }])
})
