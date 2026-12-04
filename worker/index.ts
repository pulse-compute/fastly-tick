import type { PulseRouteContext } from '@pulse-compute/pulse'

export interface TickInvocation { worker: string; scheduledForMs: number }

/** Returns the verified slot, -1 for rejected credentials or headers, or -2 for an invalid invocation. */
export async function readTickSlot(ctx: PulseRouteContext, worker: string, secretName: string): Promise<number> {
  const headers = ctx.req.headers
  let authorization = ''
  let runId = ''
  let attempt = ''
  let authCount = 0
  let idCount = 0
  let attemptCount = 0
  if (headers.length > 64) return -1
  for (let i = 0; i < 64 && i < headers.length; i++) {
    const pair = headers[i]
    if (pair[0] === 'authorization') { authorization = pair[1]; authCount++ }
    if (pair[0] === 'x-tick-invocation-id') { runId = pair[1]; idCount++ }
    if (pair[0] === 'x-tick-attempt') { attempt = pair[1]; attemptCount++ }
  }
  if (authCount !== 1 || idCount !== 1 || attemptCount !== 1) {
    return -1
  }
  const token = await ctx.secret.get(secretName)
  if (!token || token.length < 32 || token.length > 256) return -1
  let validToken = true
  for (let i = 0; i < 256 && i < token.length; i++) {
    if (token[i] < '!' || token[i] > '~') validToken = false
  }
  if (!validToken || authorization !== 'Bearer ' + token) return -1
  if (attempt !== '1' && attempt !== '2' && attempt !== '3') return -2
  const input = await ctx.req.json<TickInvocation>('tick.Invocation')
  if (input.worker !== worker || input.scheduledForMs < 0 ||
      input.scheduledForMs > 253402300799999 || input.scheduledForMs % 5000 !== 0 ||
      runId !== worker + ':slot:' + input.scheduledForMs) return -2
  return input.scheduledForMs
}
