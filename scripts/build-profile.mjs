import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { instrument, withRecorderSchema } from './instrumentation.mjs'
import { timingSettings } from './settings.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)
const defaults = { ...timingSettings(), dispatchEnabled: false, slotClaims: false, spareRetries: false, lateFirstAttempts: false, kvBudgetMs: 1500 }

// Pulse lowers route-local literals. Specialize only marked build settings in a fresh tree.
export function buildReceiver(output, config) {
  assert.ok(config && typeof config === 'object' && !Array.isArray(config), 'Expected a build configuration object')
  assert.ok(Object.keys(config).every(key => ['timingProfile', 'dispatchEnabled', 'traceDecisions', 'slotClaims', 'spareRetries', 'lateFirstAttempts', 'kvBudgetMs', 'instrumentation'].includes(key)), 'Unknown build setting')
  const { dispatchEnabled = false, traceDecisions = false, slotClaims = false, spareRetries = false, lateFirstAttempts = false, kvBudgetMs = 1500, instrumentation = 'off' } = config
  assert.equal(typeof dispatchEnabled, 'boolean', 'dispatchEnabled must be a boolean')
  assert.equal(typeof traceDecisions, 'boolean', 'traceDecisions must be a boolean')
  assert.equal(typeof slotClaims, 'boolean', 'slotClaims must be a boolean')
  assert.equal(typeof spareRetries, 'boolean', 'spareRetries must be a boolean')
  assert.equal(typeof lateFirstAttempts, 'boolean', 'lateFirstAttempts must be a boolean')
  assert.ok(kvBudgetMs === 1500 || kvBudgetMs === 2000, 'kvBudgetMs must be 1500 or 2000')
  assert.ok((!lateFirstAttempts && kvBudgetMs === 1500) ||
    (slotClaims && dispatchEnabled && config.timingProfile === 'five-second'),
    'lateFirstAttempts and extended kvBudgetMs require dispatchEnabled, slotClaims and the five-second profile')
  assert.ok(!spareRetries || (slotClaims && dispatchEnabled && config.timingProfile === 'five-second'),
    'spareRetries requires dispatchEnabled, slotClaims and the five-second profile')
  assert.ok(['off', 'anomalies', 'full'].includes(instrumentation), 'Unknown instrumentation profile')
  assert.ok(instrumentation === 'off' || (dispatchEnabled && slotClaims),
    'Durable instrumentation requires dispatchEnabled and slotClaims')
  const settings = { ...timingSettings(config.timingProfile), dispatchEnabled, slotClaims, spareRetries, lateFirstAttempts, kvBudgetMs }
  // Reserve the requested directory before compiling. Other builders cannot replace it.
  mkdirSync(output)
  const project = mkdtempSync(join(tmpdir(), 'fastly-tick-build-'))
  try {
    for (const path of ['src', '.pulse/config.ts', 'test/pulse.harness.ts', 'package.json']) {
      mkdirSync(dirname(join(project, path)), { recursive: true })
      cpSync(join(root, path), join(project, path), { recursive: true })
    }
    symlinkSync(join(root, 'node_modules'), join(project, 'node_modules'), 'dir')
    const entry = join(project, 'src/index.ts')
    const used = new Set()
    const source = readFileSync(entry, 'utf8').replace(/\/\* @build (\w+) \*\/ ("[^"]*"|\d+|true|false)/g, (marker, key, literal) => {
      assert.ok(Object.hasOwn(defaults, key), 'Unrecognized receiver build marker ' + key)
      assert.equal(JSON.parse(literal), defaults[key], 'Default receiver setting differs for ' + key)
      used.add(key)
      // Pulse embeds a source-sensitive plan hash. Preserve unchanged markers
      // so the off artifact can be compared directly with a raw pulse build.
      return settings[key] === defaults[key] ? marker : JSON.stringify(settings[key])
    })
    assert.equal(used.size, Object.keys(settings).length, 'Missing receiver build marker')
    writeFileSync(entry, instrument(source, instrumentation, traceDecisions))
    if (instrumentation !== 'off') {
      const schemas = join(project, 'src/schemas.ts')
      writeFileSync(schemas, withRecorderSchema(readFileSync(schemas, 'utf8')))
    }
    const cli = join(dirname(require.resolve('@pulse-compute/cli')), '../bin/pulse.js')
    execFileSync(process.execPath, [cli, 'build'], { cwd: project, stdio: 'inherit', timeout: 120000 })
    const dist = join(project, 'dist')
    const wasmSha256 = createHash('sha256').update(readFileSync(join(dist, 'bin/main.wasm'))).digest('hex')
    writeFileSync(join(dist, 'receiver-settings.json'), JSON.stringify({ ...settings, traceDecisions, instrumentation, wasmSha256 }, null, 2) + '\n')
    writeFileSync(join(dist, 'timing.tfvars.json'), JSON.stringify({ timing_profile: settings.timingProfile }) + '\n')
    // Copy to a staging directory on the output filesystem before exposing the completed build.
    cpSync(dist, join(output, 'building'), { recursive: true })
    renameSync(join(output, 'building'), join(output, 'dist'))
  } catch (error) {
    rmSync(output, { recursive: true, force: true })
    throw error
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [config, output] = process.argv.slice(2)
  assert.ok(config && output && process.argv.length === 4, 'Use build-profile.mjs CONFIG.json NEW_DIRECTORY')
  buildReceiver(resolve(output), JSON.parse(readFileSync(config, 'utf8')))
}
