import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const minuteMs = 60_000
const timing = {
  activeCpuMs: 'compute_execution_time_ms',
  sandboxMs: 'compute_request_time_ms',
  billedSandboxMs: 'compute_request_time_billed_ms',
}
const roles = ['entry', 'receiver', 'worker']

function metricFields(role) {
  return role === 'entry' ? ['requests'] : ['compute_requests', ...Object.values(timing)]
}

function summarize(rows, role, startMs, endMs) {
  const minutes = (endMs - startMs) / minuteMs
  const window = [...rows].filter(([ms]) => ms >= startMs && ms < endMs).map(([, row]) => row)
  const requestField = metricFields(role)[0]
  const finiteCounter = value => Number.isFinite(value) && value >= 0
  const withRequests = window.filter(row => finiteCounter(row[requestField]))
  const requests = withRequests.reduce((sum, row) => sum + row[requestField], 0)
  const byTiming = role === 'entry' ? {} : Object.fromEntries(Object.entries(timing).map(([name, field]) => {
    const paired = withRequests.filter(row => finiteCounter(row[field]))
    const totalMs = paired.reduce((sum, row) => sum + row[field], 0)
    const pairedRequests = paired.reduce((sum, row) => sum + row[requestField], 0)
    return [name, { minutes: paired.length, requests: pairedRequests, totalMs: paired.length ? totalMs : null,
      msPerRequest: pairedRequests ? totalMs / pairedRequests : null }]
  }))
  return { startMs, endMs, minutes, requestMinutes: withRequests.length,
    requests: withRequests.length ? requests : null, ...byTiming }
}

export async function soakMetrics({ startMs, endMs, services }, asOfMs, token, request = fetch) {
  const validTime = time => Number.isSafeInteger(time) && time >= 0 && time <= 253402300799999 && time % minuteMs === 0
  const cutoff = Math.min(asOfMs, endMs)
  assert.ok(validTime(startMs) && validTime(endMs) && validTime(cutoff) && cutoff > startMs && cutoff <= Date.now(),
    'Supply a completed, minute-aligned measurement window')
  assert.ok(roles.every(role => typeof services?.[role] === 'string' && /^[a-zA-Z0-9]{10,64}$/.test(services[role])),
    'Supply the three Fastly service IDs')
  assert.ok(token, 'Set FASTLY_API_TOKEN on the reporting runner')
  const windows = [[startMs, cutoff]]
  if (cutoff - startMs > 240 * minuteMs) windows.push([cutoff - 240 * minuteMs, cutoff])

  async function read(role) {
    const endpoint = new URL('https://api.fastly.com/metrics/v2/platform/entities/' + services[role] + '/minutely')
    endpoint.search = new URLSearchParams({ from: new Date(startMs).toISOString(), to: new Date(cutoff).toISOString(),
      metric: metricFields(role).join(',') })
    const cursors = new Set()
    const rows = new Map()
    try {
      while (true) {
        const response = await request(endpoint.toString(), { method: 'GET', redirect: 'error',
          signal: AbortSignal.timeout(30_000), headers: { 'Fastly-Key': token } })
        if (!response.ok) {
          await response.body?.cancel()
          return { error: 'HTTP ' + response.status }
        }
        const page = await response.json()
        assert.ok(Array.isArray(page.data) && page.meta && typeof page.meta === 'object')
        for (const row of page.data) {
          const ms = Date.parse(row.timestamp)
          assert.ok(validTime(ms))
          if (ms < startMs || ms >= cutoff) continue
          assert.ok(!rows.has(ms), 'Duplicate minute')
          rows.set(ms, row)
        }
        const cursor = page.meta.next_cursor
        if (cursor == null || cursor === '') break
        assert.ok(typeof cursor === 'string' && !cursors.has(cursor))
        cursors.add(cursor)
        endpoint.searchParams.set('cursor', cursor)
      }
      return { windows: windows.map(([fromMs, toMs]) => summarize(rows, role, fromMs, toMs)) }
    } catch {
      // No partial totals from a failed listing and no upstream error text.
      return { error: 'metrics-read-failed' }
    }
  }

  return { cutoffMs: cutoff, services: Object.fromEntries(await Promise.all(roles.map(async role => [role, await read(role)]))) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, flag, cutoff] = process.argv.slice(2)
  assert.ok(process.argv.length === 3 || (process.argv.length === 5 && flag === '--as-of' && /^\d+$/.test(cutoff)),
    'Use soak-metrics.mjs CONFIG.json [--as-of EPOCH_MS]')
  const config = JSON.parse(readFileSync(file, 'utf8'))
  const result = await soakMetrics(config, cutoff === undefined ? config.endMs : Number(cutoff), process.env.FASTLY_API_TOKEN)
  console.log(JSON.stringify(result, null, 2))
  if (Object.values(result.services).some(service => service.error)) process.exitCode = 1
}
