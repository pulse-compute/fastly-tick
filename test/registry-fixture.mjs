import { authority, store, encodeConditionalKvValue, decodeConditionalKvValue } from './admission-fixture.mjs'

export const registryKey = 'fastly-tick-v1/workers'
export const deliveryKey = id => 'fastly-tick-v1/delivery/' + id
export const ackKey = id => 'fastly-tick-v1/ack/' + id
export const entry = (id = 'uptime', overrides = {}) => ({
  id, enabled: true, everyMs: 60000, backend: 'uptime', path: '/__tick/run', method: 'POST',
  authSecretRef: 'UPTIME_TICK_TOKEN', ackTimeoutMs: 1000, maxAttempts: 3, ...overrides,
})
export const registry = workers => ({ schema: 'fastly-tick.registry.v1', workers })
export function seed(state, key, value, generation = 1n) {
  state.seed(store, key, encodeConditionalKvValue(value), generation)
  return state
}
export const registryState = (value = registry([entry()])) => seed(authority(), registryKey, value)
export const delivery = (state, id = 'uptime') => {
  const found = state.get(store, deliveryKey(id))
  return found && decodeConditionalKvValue(found.wire)
}
export const ackRecord = (state, id = 'uptime') => {
  const found = state.get(store, ackKey(id))
  return found && decodeConditionalKvValue(found.wire)
}
// Fastly allows one write per second to each KV item and returns a throttling
// error (KV error 7) past that. One simulated heartbeat finishes well inside a
// second, so a repeat write to any key within one execution is throttled and
// never commits. Use a fresh limiter for every heartbeat.
export function perItemWriteLimit() {
  const written = new Set()
  return (stage, detail) => {
    if (stage !== 'insert') return undefined
    if (written.has(detail.key)) return { kvError: 7 }
    written.add(detail.key)
    return undefined
  }
}
export const record = (id = 'uptime', overrides = {}) => ({
  version: 1, runId: id + ':slot:60000', scheduledForMs: 60000, everyMs: 60000,
  status: 'acked', attempts: 1, nextAttemptAtMs: 100000, inFlightUntilMs: 0, droppedScheduledForMs: -1, ...overrides,
})
