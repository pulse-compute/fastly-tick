# CI candidates, npm kit and publishing

## Retrieve a CI candidate

The single [CI workflow](../.github/workflows/verify.yml) runs `npm ci --ignore-scripts` and `npm run verify` on
PRs and main, followed by the npm tarball gate. It needs no deployment credentials and retains one successful
candidate per run for **seven days**. Download it from that Actions run,
unzip into an empty directory, and retain its `dist/` layout and lockfile. PR
artifacts identify the tested merge commit; they are not automatically promoted.
Access follows repository/Actions permissions. Regenerate expired candidates
from the reviewed commit. The tarball is also included in the candidate;
publication is a separate manual action.

| Candidate file | Purpose |
| --- | --- |
| `dist/bin/main.wasm`, `dist/bin/main.wasm.sha256` | Exact receiver module and SHA-256 |
| `dist/fastly.toml` | Deployment manifest, without local fixture credentials |
| `dist/pulse-build.json` | Native target, compiler and binding provenance |
| `dist/report.json`, `dist/report.html` | Reports matched to final Wasm digest and bytes |
| `dist/artifact.json`, `package-lock.json` | Commit/dirty state, Node/tool versions and seven distributed file hashes; pinned dependency graph |
| `dist/pulse-compute-fastly-tick-<version>.tgz` | Validated npm application kit |

`report` checks the actual module's host imports, Native identity and final report
hash/size before writing these files. Run it after every build. An exported
checkout has unknown Git identity; a dirty local tree is labeled dirty. Generated
files are ignored and never committed. The worker and enabled-test artifacts are
not included in the receiver candidate. These hashes tie files together; they
are not a signature or proof of live behavior.

## npm application kit and manual publication

**`@pulse-compute/fastly-tick`** packages the receiver source/configuration, focused
tests, worker fixture source, setup examples, docs and the actual Native Wasm /
digest / build provenance / JSON and HTML reports. Its allowlist excludes local
settings, credentials, compiler caches, canonical intermediate builds and worker
test binaries. The root `fastly.toml` remains a public-token local fixture;
deploy only `dist/fastly.toml`. The Actions-only `dist/artifact.json` is not part
of the npm kit because it references the repository lockfile layout.

After `npm run verify`, run `npm run pack:release` to create and check the tarball.
It ships the reviewed lockfile as `npm-shrinkwrap.json`. To work from the downloaded
kit in an empty directory, extract it with `tar -xzf <tarball> --strip-components=1`,
then run `npm ci --ignore-scripts` and `npm run verify`. Installing it into another
project also makes its precompiled deployment files available under
`node_modules/@pulse-compute/fastly-tick/dist/`. Dispatch and live proof retain the
same restrictions as the source checkout.

PR/main CI exposes the stable **`verify`** check, including metadata/lock agreement,
Native fixtures/report identity and actual tarball contents/Wasm checks. Require
`verify` and the independent **`terraform`** check in the main branch rule to
enforce the merge gates. Repository rules are
an administrator setting, separate from the workflow file.

To publish, merge the version/name/lock changes first, then run **Publish npm
application kit** from Actions on **main**. Enter the exact committed version
(as recorded in `package.json`), choose `latest`, `beta` or `next`, and select npm access.
Access defaults to **restricted**; selecting **public** exposes the kit contents
regardless of repository visibility. Private scoped packages require an npm plan
that supports them. Bump versions in a reviewed PR; the workflow never invents
or rewrites a version, creates tags, or publishes on pushes. It validates/builds
once and publishes that same checked tarball.

Use the GitHub environment **`npm`**. For first-package bootstrap, choose `token`
and configure a publish-capable **`NPM_TOKEN`** secret there. Once the package
exists, configure its npm [trusted publisher](https://docs.npmjs.com/trusted-publishers/)
as owner **`pulse-compute`**, repository **`fastly-tick`**, workflow **`publish.yml`**,
environment **`npm`**, with direct publishing allowed; then choose `trusted`.
The pinned Node version provides an OIDC-capable npm CLI. Eligible trusted publishes generate npm provenance automatically.
