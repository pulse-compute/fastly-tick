import { execFileSync } from 'node:child_process'
import { mkdirSync, realpathSync, symlinkSync } from 'node:fs'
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
execFileSync(process.execPath, [cli, 'build'], { cwd: worker, stdio: 'inherit', timeout: 60000 })
