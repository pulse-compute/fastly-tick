import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const cli = resolve(dirname(require.resolve('@pulse-compute/cli')), '../bin/pulse.js')
const root = fileURLToPath(new URL('..', import.meta.url))
const worker = join(root, 'fixtures/worker')
// The in-repo fixture imports the checkout as a package. The release gate installs
// the actual tarball in a separate application with its own dependency tree.
const scope = join(worker, 'node_modules/@pulse-compute')
const helper = join(scope, 'fastly-tick')
mkdirSync(scope, { recursive: true })
try {
  symlinkSync(root, helper, 'dir')
} catch (error) {
  if (error.code !== 'EEXIST' || realpathSync(helper) !== realpathSync(root)) throw error
}
function compile(cwd) {
  execFileSync(process.execPath, [cli, 'build'], { cwd, stdio: 'inherit', timeout: 60000 })
}

// The optional QA fixture records which attempt created the first receipt
// in that same atomic insert. Replays can never replace its provenance.
if (process.argv.length === 2) compile(worker)
else {
  assert.equal(process.argv.length, 4, 'Use build-worker.mjs RECEIVER-SETTINGS.json NEW_DIRECTORY')
  const [settings, output] = process.argv.slice(2)
  const { instrumentation } = JSON.parse(readFileSync(settings, 'utf8'))
  assert.ok(['anomalies', 'full'].includes(instrumentation), 'Expected an instrumented receiver build')
  mkdirSync(output)
  const project = mkdtempSync(join(worker, 'qa-build-'))
  try {
    for (const path of ['src', '.pulse/config.ts', 'package.json']) {
      cpSync(join(worker, path), join(project, path), { recursive: true })
    }
    for (const [file, field] of [['index.ts', 'firstAttempt: attempt,'], ['schemas.ts', 'firstAttempt?: string']]) {
      const path = join(project, 'src', file)
      const source = readFileSync(path, 'utf8')
      assert.equal(source.split('// @observe firstAttempt').length, 2)
      writeFileSync(path, source.replace('// @observe firstAttempt', field))
    }
    symlinkSync(join(worker, 'node_modules'), join(project, 'node_modules'), 'dir')
    compile(project)
    cpSync(join(project, 'dist'), join(output, 'dist'), { recursive: true })
  } catch (error) {
    rmSync(output, { recursive: true, force: true })
    throw error
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
}
