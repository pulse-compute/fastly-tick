import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { authority } from './admission-fixture.mjs'
import { worker, workerToken } from './dispatch-fixture.mjs'

const archive = resolve(process.argv[2])
const cli = join(dirname(createRequire(import.meta.url).resolve('@pulse-compute/cli')), '../bin/pulse.js')
const app = mkdtempSync(join(tmpdir(), 'fastly-tick-installed-'))
try {
  const fixture = new URL('../fixtures/worker/', import.meta.url)
  for (const path of ['src', '.pulse/config.ts', 'package.json']) {
    cpSync(new URL(path, fixture), join(app, path), { recursive: true })
  }
  execFileSync('npm', ['install', '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund', archive], { cwd: app, stdio: 'inherit' })
  execFileSync(process.execPath, ['--input-type=module', '-e',
    "import { readTickSlot } from '@pulse-compute/fastly-tick/worker'; if (typeof readTickSlot !== 'function') throw Error('Missing worker export')"],
  { cwd: app, stdio: 'inherit' })
  execFileSync(process.execPath, [cli, 'build'], { cwd: app, stdio: 'inherit', timeout: 60000 })
  const installed = JSON.parse(readFileSync(join(app, 'node_modules/@pulse-compute/fastly-tick/package.json'), 'utf8'))
  const manifest = JSON.parse(readFileSync(join(app, 'dist/canonical-native-manifest.json'), 'utf8'))
  const helper = manifest.application.router.helpers.find(entry => entry.source.name === 'readTickSlot')
  assert.ok(helper?.source.file.startsWith('npm/' + installed.name + '@' + installed.version + '/'))
  assert.ok(helper.source.file.endsWith('/worker/index.ts'))
  const binary = readFileSync(join(app, 'dist/bin/main.wasm'))
  const state = authority()
  const id = 'uptime:slot:5000'
  const headers = { authorization: 'Bearer ' + workerToken, 'x-tick-attempt': '1',
    'x-tick-invocation-id': id, 'content-type': 'application/json' }
  const request = { method: 'POST', path: '/__tick', headers, body: '{"worker":"uptime","scheduledForMs":5000}' }
  const send = (overrides = {}, options = {}) => worker({ binary, state, request: { ...request, ...overrides }, ...options })
  const rejected = send({ headers: { ...headers, authorization: 'Bearer incorrect' } })
  assert.equal(rejected.response.status, 401)
  assert.ok(!rejected.calls.some(call => call.stage === 'insert'))
  assert.equal(send({ headers: { ...headers, 'x-tick-invocation-id': 'uptime:slot:10000' } }).response.status, 400)
  const uncertain = send({}, { fault: stage => stage === 'insert_wait' ? { status: 1 } : undefined, state: authority() })
  assert.equal(uncertain.response.status, 503)
  assert.equal(Object.fromEntries(uncertain.response.headers)['x-tick-invocation-id'], undefined)
  const accepted = send()
  assert.equal(accepted.response.status, 202)
  assert.equal(Object.fromEntries(accepted.response.headers)['x-tick-invocation-id'], id)
  assert.ok(state.get('worker_state', 'fastly-tick-fixture/' + id))
  const replay = send({ path: '/__tick/run', headers: { ...headers, 'x-tick-attempt': '2' } })
  assert.ok(replay.calls.some(call => call.stage === 'lookup'))
  assert.equal(replay.response.status, 202)
  assert.equal(Object.fromEntries(replay.response.headers)['x-tick-invocation-id'], id)
  console.log('Installed worker export passed Native auth, five-second slot, durable ACK and replay checks')
} finally {
  rmSync(app, { recursive: true, force: true })
}
