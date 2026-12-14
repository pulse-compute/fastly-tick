import assert from 'node:assert/strict'
import test from 'node:test'
import { soakMetrics } from '../scripts/soak-metrics.mjs'

const minuteMs = 60_000
const startMs = Date.parse('2026-01-01T00:00:00Z')
const endMs = startMs + 241 * minuteMs
const settings = { startMs, endMs, services: { entry: 'entry123456', receiver: 'receiver123456', worker: 'worker123456' } }
const row = (ms, req, cpu, wall, billed) => ({
  timestamp: new Date(ms).toISOString(), compute_requests: req, compute_execution_time_ms: cpu,
  compute_request_time_ms: wall, compute_request_time_billed_ms: billed,
})

test('metrics use paired request weights, follow cursors, and exclude warm-up and cutoff buckets', async () => {
  const checkpoint = await soakMetrics(settings, endMs, 'synthetic', async (url, options) => {
    const endpoint = new URL(url)
    assert.equal(endpoint.origin, 'https://api.fastly.com')
    assert.equal(options.method, 'GET')
    assert.equal(options.redirect, 'error')
    assert.equal(Date.parse(endpoint.searchParams.get('from')), startMs)
    assert.equal(Date.parse(endpoint.searchParams.get('to')), endMs)
    if (url.includes(settings.services.entry)) {
      assert.equal(endpoint.searchParams.get('metric'), 'requests')
      return Response.json({ meta: {}, data: [{ timestamp: new Date(startMs).toISOString(), requests: 4 }] })
    }
    if (endpoint.searchParams.has('cursor')) {
      assert.equal(endpoint.searchParams.get('cursor'), 'opaque+/=')
      return Response.json({ meta: {}, data: [row(startMs + minuteMs, 3, 15, null, 150), row(endMs, 100, 100, 100, 100)] })
    }
    return Response.json({ meta: { next_cursor: 'opaque+/=' }, data: [
      row(startMs - minuteMs, 100, 100, 100, 100), row(startMs, 1, 1, 8, 50),
    ] })
  })
  const [full, recent] = checkpoint.services.receiver.windows
  assert.equal(full.minutes, 241)
  assert.equal(full.requests, 4)
  assert.equal(full.requestMinutes, 2)
  assert.deepEqual(full.activeCpuMs, { minutes: 2, requests: 4, totalMs: 16, msPerRequest: 4 })
  assert.deepEqual(full.sandboxMs, { minutes: 1, requests: 1, totalMs: 8, msPerRequest: 8 })
  assert.deepEqual(full.billedSandboxMs, { minutes: 2, requests: 4, totalMs: 200, msPerRequest: 50 })
  assert.equal(recent.minutes, 240)
  assert.equal(recent.activeCpuMs.msPerRequest, 5)
  assert.equal(recent.sandboxMs.msPerRequest, null)
  assert.equal(checkpoint.services.entry.windows[1].requests, null)
})

test('failed pagination withholds partial totals without hiding healthy services', async () => {
  const checkpoint = await soakMetrics(settings, startMs + minuteMs, 'synthetic', async url => {
    if (url.includes(settings.services.worker)) {
      if (url.includes('cursor=')) return new Response('private data', { status: 503 })
      return Response.json({ meta: { next_cursor: 'page2' }, data: [row(startMs, 10, 10, 20, 500)] })
    }
    return Response.json({ meta: {}, data: [] })
  })
  assert.deepEqual(checkpoint.services.worker, { error: 'HTTP 503' })
  assert.equal(checkpoint.services.receiver.windows[0].activeCpuMs.msPerRequest, null)
  assert.equal(checkpoint.services.entry.windows[0].requestMinutes, 0)
})
