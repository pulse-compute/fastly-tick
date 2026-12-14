import { Pulse, type PulseRouteContext } from '@pulse-compute/pulse'
import { readTickSlot } from '@pulse-compute/fastly-tick/worker'
import type { Receipt } from './schemas.js'

const app = new Pulse({ auto: true })

async function tickHandler(ctx: PulseRouteContext) {
  const scheduledForMs = await readTickSlot(ctx, 'uptime', 'UPTIME_TICK_TOKEN')
  if (scheduledForMs === -1) return ctx.text('rejected', { status: 401 })
  if (scheduledForMs < 0) return ctx.text('invalid invocation', { status: 400 })
  const runId = 'uptime:slot:' + scheduledForMs

  // readTickSlot already verified one bounded, numeric attempt header.
  const headers = ctx.req.headers
  let attempt = '0'
  for (let i = 0; i < 64 && i < headers.length; i++) {
    const pair = headers[i]
    if (pair[0] === 'x-tick-attempt') attempt = pair[1]
  }

  // This fixture's complete work is durably recording an accepted invocation.
  // It ACKs after persistence, with no background task or implied execution queue.
  const receipts = ctx.kv<Receipt>('receipts')
  const receiptKey = 'fastly-tick-fixture/' + runId
  const claim = await receipts.insertIfAbsent(receiptKey, {
    // @observe firstAttempt
    version: 1, runId, worker: 'uptime', scheduledForMs: scheduledForMs,
  })
  if (claim.status === 'conflict') {
    const seen = await receipts.getVersioned(receiptKey)
    if (seen.status !== 'found') return ctx.text('not accepted', { status: 503 })
    ctx.encodeJson(seen.value, 'fixture.Receipt')
    const value = seen.value
    if (value.version !== 1 || value.runId !== runId || value.worker !== 'uptime' ||
        value.scheduledForMs !== scheduledForMs) return ctx.text('not accepted', { status: 503 })
  } else if (claim.status !== 'stored') {
    return ctx.text('not accepted', { status: 503 })
  }
  // Log only the matched callback route and verified slot after durable acceptance.
  const callbackPath = ctx.req.path === '/__tick' ? '/__tick' : '/__tick/run'
  const receiptState = claim.status === 'stored' ? 'stored' : 'duplicate'
  ctx.log.info('{"event":"fastly_tick.worker_callback","path":"' + callbackPath +
    '","SLOT":' + scheduledForMs + ',"attempt":' + attempt + ',"receipt":"' + receiptState + '"}')
  return ctx.text('', { status: 202, headers: {
    'x-tick-invocation-id': runId, 'cache-control': 'no-store',
  } })
}

app.post('/__tick', tickHandler)
app.post('/__tick/run', tickHandler)

app.error(async (error, ctx, next) => {
  const code = (error as { code?: string }).code
  if (code === 'PULSE_SCHEMA_ENCODE') return ctx.text('not accepted', { status: 503 })
  if (code === 'PULSE_SCHEMA_DECODE' || code === 'PULSE_SCHEMA_JSON_MALFORMED' ||
      code === 'PULSE_SCHEMA_CONTENT_TYPE' || code === 'PULSE_BODY_TOO_LARGE' ||
      code === 'PULSE_REQUEST_BODY_INVALID_UTF8') return ctx.text('invalid invocation', { status: 400 })
  return next(error)
})

export default app
