# fastly-tick

[![verify](https://github.com/pulse-compute/fastly-tick/actions/workflows/verify.yml/badge.svg)](https://github.com/pulse-compute/fastly-tick/actions/workflows/verify.yml)

**Scheduled workers on Fastly, without a scheduler.** Fastly has no cron for Compute. Tick borrows one: a VCL backend health check supplies a steady heartbeat, and a small [Pulse](https://github.com/pulse-compute/pulse) Native Wasm receiver turns each heartbeat into, at most, a couple of carefully fenced worker invocations.

It is built for workers that can wake up, durably accept an invocation, deduplicate a repeat and resume from their own checkpoint. Scheduling is best effort: approximate timing, no catch-up, and duplicates are possible. [Production design](docs/design.md)

## How it works

```mermaid
flowchart LR
    OP(["Operator"])

    subgraph ENTRY["VCL entry service · tick.example.com"]
        HC["Backend health check<br/>every 15 s or 5 s"]
        WARM["GET /__tick/warm<br/>synthetic 200"]
        STATUSR["GET /__tick/status<br/>pass to receiver"]
        RUN["POST /__tick/run<br/>pass to worker"]
        DENY["Anything else<br/>local 404"]
    end

    subgraph RECEIVER["Receiver · Pulse Native Wasm on Compute"]
        PROBE["GET /__tick/probe<br/>authenticate, admit, select,<br/>reserve, send, settle"]
        STATUS["GET /__tick/status<br/>read-only snapshot"]
    end

    SECRETS[("Secret Store tick_secrets<br/>probe token, worker token")]
    KV[("KV tick_state<br/>sweep, worker registry,<br/>delivery and ACK records")]

    subgraph WORKER["Worker · Compute"]
        W["POST /__tick/run<br/>readTickSlot, persist,<br/>202 + invocation ID"]
        RECEIPTS[("Worker KV<br/>receipts")]
    end

    HC -- "probe token, direct receiver origin" --> PROBE
    PROBE --> SECRETS
    PROBE <-- "conditional writes only" --> KV
    PROBE -- "bearer token + invocation ID" --> RUN
    RUN --> W
    W --> RECEIPTS
    W -. "202 ACK on the same request" .-> PROBE
    OP --> WARM
    OP --> STATUSR --> STATUS
    STATUS --> KV
```

1. **Heartbeat.** The entry service health-checks the receiver's direct origin every sweep interval. Every Fastly site that has initialized the service runs its own check, so many probes arrive per interval.
2. **Admission.** Each authenticated probe reads the shared sweep record. Only a probe that wins a compare-and-swap on that record when it is due runs a sweep. The rest answer `200 healthy` and stop.
3. **Selection and reservation.** The winning sweep takes up to two enabled workers from a rotating start in the registry. For each one whose latest UTC slot is due, it conditionally reserves a delivery record with a stable invocation ID, attempt number and lease.
4. **Dispatch.** Only a confirmed reservation sends. The receiver POSTs to the entry, which passes the request to the fixed worker origin. The worker authenticates, persists, and answers `202` with the exact invocation ID.
5. **Settlement.** The receiver conditionally records the ACK. A later sweep retries the same ID after the lease if no ACK arrived, up to the attempt limit.

**The flywheel.** Worker calls go through the same entry service that owns the health check, so every dispatch is ordinary traffic that keeps the entry's sites initialized. After the first warm-up, the heartbeat sustains itself while workers are due. A quiet registry, disabled dispatch or a stopped sweep can still let it go idle, so warm-up and observation are part of operating it. [Routing and warm-up](docs/trigger.md#recommended-production-routing)

## Hardening

A health-check hack is only safe to run if every failure ends in "do nothing" instead of "do something twice, or somewhere else". Tick is built that way.

### Authentication and secrets

- **Dedicated probe token.** `/__tick/probe` and `/__tick/status` require `x-tick-probe-token`. A missing, wrong, empty or duplicated token is a `401`, and more than 64 header pairs are rejected. The token lookup is inside the elapsed-time fences, so a slow secret read stops before any KV work.
- **Separate worker credential.** Workers get their own 32–256 character bearer token, distinct from the probe token. The worker helper `readTickSlot` checks it and validates the slot before the application does anything.
- **No secrets in the repo.** The root `fastly.toml` carries only a public fixture token for local runs; only `dist/fastly.toml` is deployable. Live tokens come from the Secret Store. The entry VCL never injects credentials into client requests, and strips the probe token on the worker route and the worker `Authorization` header on the status route.

### Destinations are compiled in

- The worker URL and its backend are fixed at build time in `src/index.ts` and `.pulse/config.ts`. The KV registry chooses **which** worker IDs run and **how often**, never **where** a request goes. A tampered registry cannot add a destination, a dynamic backend, a method, a path or a header.
- Dispatch ships **compiled off**. The default build prepares delivery records but never sends. Enabling it is a reviewed build setting, not a runtime flag.

### State changes are conditional and fail closed

- **Every write is insert-if-absent or compare-and-swap on an exact generation.** No unconditional writes, no TTLs, no deletes.
- **Corrupt or unexpected state stops work instead of being repaired by a guess.** An invalid sweep, registry, delivery or ACK record ends the probe healthy, with no writes. Reading a plausible value after an uncertain write never authorizes a send.
- **One sweep per interval across all sites.** Many sites can see the same due sweep; only one confirmed CAS wins. In a hosted test, eight overlapping requests produced one admission, one send and one ACK.

### Delivery is bounded and idempotent

```mermaid
stateDiagram-v2
    direction LR
    state "ACK record kept" as AckRecord
    [*] --> Reserved: CAS reserves slot,<br/>stable ID, attempt, lease
    Reserved --> Acked: timely 202 with<br/>matching ID
    Reserved --> AckRecord: 202, but settlement<br/>not confirmed
    AckRecord --> Acked: later sweep finds<br/>matching ACK record
    Reserved --> Waiting: reject, late ACK,<br/>timeout, transport error
    Waiting --> Reserved: lease and retry time passed,<br/>attempts left, same ID
    Waiting --> Exhausted: attempt limit reached
    Waiting --> Dropped: a newer UTC slot arrives
    Acked --> [*]
    Exhausted --> [*]
    Dropped --> [*]
```

- **Same ID on every attempt.** Retries reuse `<worker>:slot:<UTC ms>`, so workers can deduplicate. At most three attempts, and only within the current slot.
- **Only a precise ACK closes delivery.** A timely `202` echoing the exact `x-tick-invocation-id`. A generic `200`, a missing or mismatched ID, or a late reply does not.
- **No backfill.** Only the latest UTC slot is eligible. Missed slots are never replayed in a burst; a pending attempt replaced by a newer slot is counted as `dropped`.
- **Throttled settlements are recovered.** Fastly limits each KV item to about one write per second, and a fast ACK's settlement lands on the same key as its reservation. If the settlement isn't confirmed, the ACK is also recorded under `ack/<id>`. That record can only suppress a resend, never cause one.
- **Fair rotation.** Each sweep advances the cursor by its two send positions, modulo 840 (the LCM of registry sizes 1–8). When the sweeps in a slot can cover the registry, every worker gets a position in every slot.
- **Isolated failures.** A worker's timeout or transport error comes back as a value, not an exception, so the other candidate in the same sweep still runs if time remains.

### Time is fenced

In the standard profile, each probe has a 4,000 ms work budget inside a 5,000 ms health-check timeout. Admission and first-send preparation stop at 1,500 ms. A second send must leave its full ACK timeout plus 500 ms for settlement, and 1,000 ms is held back for the response. Fences stop **new** work; they cannot interrupt a KV call already in progress, so a hard upper bound under slow KV is still open. [Settings](docs/settings.md)

### Builds are traceable

- Native Wasm only, with no JavaScript fallback. The report step checks the module's host imports, Native identity and SHA-256 before writing provenance.
- Every CI candidate carries the module, its digest, the build provenance, reports matched to the final bytes, and the commit with its dirty state.
- CI never deploys. npm publishing is a manual workflow on `main` that publishes the same checked tarball, with npm trusted publishing once the package exists.

### Operations stay read-only by default

- `/__tick/status` reads the sweep and at most one worker's delivery and ACK records. It never reads the registry, claims, writes or sends, and it never echoes raw KV.
- The [stall guard](docs/operations.md#worker-delivery-stall-guard) observes before it acts. Repair needs a confirmed stall, coordinates runners through one journal key, refreshes the stuck record with its verified generation, allows one repair per slot, and skips records with metadata or a TTL. A protected runner can use `watch-repair` for unattended recovery.

## Guarantees and limits

| Tick guarantees | Tick does not guarantee |
| --- | --- |
| At most one sweep per interval wins, across sites | That every slot is delivered |
| No send without a confirmed reservation | Exactly-once delivery: lost ACKs can duplicate |
| Retries reuse the same invocation ID | Timing: delivery is approximate, with no SLA |
| Corrupt state stops work without writes | Worker completion: the worker owns it after the ACK |
| Destinations cannot change at runtime | A hard response deadline under slow KV |

What has been exercised live, on one five-second build: 107 tagged arrivals in three minutes after warming two locations; contention; lost, withheld and delayed ACKs; same-heartbeat and later-sweep retries (27 ACKs, 595 ms p95); receiver and trigger redeploys; and a guarded repair. Still open: multi-day idle continuity, per-site execution, the cost of your fan-out, and the slow-KV bound. [Evidence and remaining gates](docs/operations.md#integrated-proof-and-remaining-gates)

## Quick start

Use **Node 24.19.0** (Pulse also supports Node 22.14+). No Fastly account, CLI or Viceroy is needed to build and test.

```sh
npm ci --ignore-scripts
npm run verify
```

`verify` checks package metadata and types, builds the real Native receiver and worker, and runs the admission, dispatch, registry, redelivery and observability suites against the emitted Wasm through injected Fastly hostcalls. The same commands gate PRs and `main` in [CI](.github/workflows/verify.yml), followed by the npm tarball check.

For local HTTP tests, install **Viceroy 0.21.1** and run `PULSE_VICEROY_BIN=/absolute/path/to/viceroy npm run test:native`. Strict KV and dispatch qualification live in [admission](docs/admission.md) and [dispatch](docs/dispatch.md).

## Deploy

**Infrastructure as code:** the [Terraform module](docs/terraform.md) provisions the receiver, its stores and a dedicated trigger as inactive drafts. The example enables `shared_entry = true` to install the worker origin and entry snippets. Existing deployments default to direct dispatch. **Manual setup** follows below. See [recommended routing](docs/trigger.md#recommended-production-routing).

**1. Resources.** On the receiver service, link these names:

| Resource | Link name and contents |
| --- | --- |
| Secret Store | `tick_secrets`: `TICK_PROBE_TOKEN`, and `UPTIME_TICK_TOKEN` when dispatch is enabled |
| KV Store | `tick_state`: registry, sweep, delivery and ACK records |
| Static backend | `uptime`: the entry hostname, or the worker origin for direct dispatch, with Host override, TLS verification and short timeouts |

**2. Destination and build.** Replace the placeholder `uptime.example.com` in `src/index.ts` and `.pulse/config.ts` with your entry hostname. Choose the standard or five-second profile and keep dispatch off until qualification passes. [Settings](docs/settings.md)

**3. Registry.** For eight workers on the five-second receiver, start with [the 30-second worker registry](deploy/registry.five-second.example.json). The [standard starter registry](deploy/registry.example.json) configures one worker at 60 seconds. Copy the appropriate example to `deploy/registry.local.json`, set the IDs your worker handles, then wrap it in Pulse's KV envelope once:

```sh
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const { encodeConditionalKvValue } = createRequire(import.meta.url)('@pulse-compute/runtime/host')
const path = 'deploy/registry.local.json'
writeFileSync(path, Buffer.from(encodeConditionalKvValue(JSON.parse(readFileSync(path, 'utf8')))))
JS
```

Upload the result as the value of `fastly-tick-v1/workers`. Up to eight workers, with lowercase IDs, periods that are whole multiples of the sweep interval (up to 24 hours), ACK timeouts of 1–1,000 ms and 1–3 attempts. [Registry](docs/registry.md)

**4. Package and deploy** the reviewed candidate:

```sh
(cd dist/bin && sha256sum -c main.wasm.sha256)
cd dist
fastly compute pack --wasm-binary bin/main.wasm
fastly compute deploy --service-id "$RECEIVER_SERVICE_ID" --package pkg/fastly-tick.tar.gz
```

**5. Trigger.** Configure the health check on the entry's direct receiver backend, or use the standalone helper for a dedicated trigger service:

```sh
node scripts/trigger.mjs plan deploy/trigger.local.json
node scripts/trigger.mjs apply deploy/trigger.local.json   # validates a draft; never activates
```

**6. Warm up and watch.** After activation, request `/__tick/warm` on the entry from each region you can reach, then confirm the sweep keeps advancing and workers keep accepting newer slots. Repeat after every redeploy. [Verifying the flywheel](docs/trigger.md#verifying-the-flywheel)

## Connect a worker

```ts
import { readTickSlot } from '@pulse-compute/fastly-tick/worker'
```

`readTickSlot` authenticates the bearer token and validates the slot. Your route then durably records the invocation, deduplicating by ID, and returns `202` with the same `x-tick-invocation-id`, only **after** it has persisted. Tick ignores the body. Execution, retention and completion belong to the worker. [Worker contract](docs/worker.md) · [Example worker](fixtures/worker)

## Operate

- **Status:** `GET /__tick/status` with `x-tick-probe-token`, optionally `x-tick-worker-id`. It reports the build profile, dispatch switch, budgets, sweep, and one worker's delivery state.
- **Logs:** the receiver writes `fastly_tick.probe`, `fastly_tick.outcome` and dispatch events to stdout. Tail them with `fastly log-tail --service-id "$RECEIVER_SERVICE_ID" --stream stdout --timestamps` and summarize with `scripts/observe.mjs`. [Log procedure](docs/operations.md#production-log-tail-and-report)
- **Liveness** means both an advancing sweep and newer accepted worker slots. A healthy probe or one old ACK proves neither.

| Symptom | First check |
| --- | --- |
| `401` | Resource link, matching non-empty probe secret, duplicate headers |
| Healthy, but no sends | Dispatch build setting, then admission, registry, due slot, credential and budget |
| Read failure or invalid state | KV binding, envelope and schema. Do not overwrite state as a guess |
| Sweep stops advancing | Routing and warm-up |
| Sweep advances, one worker stuck | Its registry entry, attempts and lease, then the [stall guard](docs/operations.md#worker-delivery-stall-guard) |

## npm package

`@pulse-compute/fastly-tick` ships the receiver source and configuration, the precompiled Native module with its digest, provenance and reports, the worker helper, examples and docs. Local settings, credentials and test binaries are excluded. Build it with `npm run pack:release` after `verify`. Publishing is a manual Actions workflow on `main`. [Candidates and release](docs/release.md)

## Documentation

| Topic | Doc |
| --- | --- |
| Architecture and delivery guarantees | [design.md](docs/design.md) |
| Routing, warm-up and the flywheel | [trigger.md](docs/trigger.md) |
| Sweep admission and CAS | [admission.md](docs/admission.md) |
| Registry, rotation and ACK records | [registry.md](docs/registry.md) |
| Retries, leases and outcomes | [redelivery.md](docs/redelivery.md) |
| Dispatch qualification and combined acceptance | [dispatch.md](docs/dispatch.md) |
| QA instrumentation and checkpoint readback | [Build profiles](docs/settings.md#built-in-instrumentation) and [reconciliation](docs/operations.md#reconcile-a-qa-window) |
| Timing profiles and worker settings | [settings.md](docs/settings.md) |
| Status, logs, per-slot coverage and the stall guard | [operations.md](docs/operations.md) |
| CI candidates, npm kit and publishing | [release.md](docs/release.md) |
| Terraform module | [terraform.md](docs/terraform.md) |
| Worker integration | [worker.md](docs/worker.md) |
| Original v0.1 specification | [spec.md](docs/spec.md) |
