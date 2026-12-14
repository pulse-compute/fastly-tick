import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { buildReceiver } from '../scripts/build-profile.mjs'
import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execute, authority, token } from './admission-fixture.mjs'

import { seed, registryKey, registry as document, entry } from './registry-fixture.mjs'

const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('..', import.meta.url))
const provider = dirname(require.resolve('@pulse-compute/provider-fastly'))
const { executeFastlyNativePlatformCapabilities } = require(join(provider, 'testing/native-platform-capabilities-host.js'))
export const workerToken = 'fixture-worker-token-not-a-credential'
export const runId = 'uptime:slot:60000'
export const workerUrl = 'https://uptime.example.com/__tick/run'
const workerWasm = join(root, 'fixtures/worker/dist/bin/main.wasm')

export function enabledReceiver({ shared = process.env.FASTLY_TICK_TEST_RECEIVER, timingProfile = 'standard', traceDecisions = false, slotClaims = false, spareRetries = false } = {}) {
  // The suite runner owns this temporary build; standalone commands still build
  // their own variant. Never silently fall back if shared bytes are missing/stale.
  if (shared && timingProfile === 'standard' && !traceDecisions && !slotClaims && !spareRetries) {
    const binary = readFileSync(shared)
    assert.equal(createHash('sha256').update(binary).digest('hex'), process.env.FASTLY_TICK_TEST_RECEIVER_SHA256)
    return { binary, wasmPath: shared, cleanup() {} }
  }
  const directory = mkdtempSync(join(tmpdir(), 'fastly-tick-dispatch-'))
  try {
    const output = join(directory, 'receiver')
    buildReceiver(output, { timingProfile, dispatchEnabled: true, traceDecisions, slotClaims, spareRetries })
    const wasmPath = join(output, 'dist/bin/main.wasm')
    return { binary: readFileSync(wasmPath), wasmPath, cleanup: () => rmSync(directory, { recursive: true, force: true }) }
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    throw error
  }
}

export function receiver(binary, { workerSecret = workerToken, fixture, delayMs = 0, registry = document([entry()]), state = authority(), ...options } = {}) {
  if (registry !== undefined) seed(state, registryKey, registry)
  const captured = []
  const result = execute({ binary, state, secrets: { TICK_PROBE_TOKEN: token, UPTIME_TICK_TOKEN: workerSecret },
    fixtures: { [workerUrl]: fixture ?? { status: 202, headers: { 'x-tick-invocation-id': runId }, body: 'ignored body' } },
    onOutboundRequest: request => captured.push(request),
    hostcallDelayMs: { 'fastly_http_req.pending_req_wait': delayMs },
    ...options,
  })
  return { ...result, captured }
}

export function worker({ binary = readFileSync(workerWasm), state = authority(), request, fault } = {}) {
  state.stores.set('worker_state', state.stores.get('worker_state') ?? new Map())
  const calls = []
  const result = executeFastlyNativePlatformCapabilities(binary, {
    request: request ?? { method: 'POST', path: '/__tick/run', headers: {
      authorization: 'Bearer ' + workerToken, 'x-tick-invocation-id': runId,
      'x-tick-attempt': '1', 'content-type': 'application/json',
    }, body: '{"worker":"uptime","scheduledForMs":60000}' },
    secretStores: { tick_worker_secrets: { UPTIME_TICK_TOKEN: workerToken } },
    conditionalKv: { authority: state, onCall(stage, detail) { calls.push({ stage, ...detail }); return fault?.(stage, detail) } },
    logEndpointFailure: true,
  })
  return { ...result, state, calls }
}
