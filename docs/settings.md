# Receiver and worker settings

## Build a receiver

`npm run build` builds the standard receiver with outbound dispatch disabled. To select a profile, write a local JSON file such as `deploy/build.local.json`:

```json
{
  "timingProfile": "five-second",
  "dispatchEnabled": false
}
```

```sh
npm run build:profile -- deploy/build.local.json /tmp/tick-candidate
```

Use a fresh output directory. The command compiles an isolated copy of the receiver with the installed toolchain. Its `dist/receiver-settings.json` records the effective settings and SHA-256 of `dist/bin/main.wasm`. Pass `dist/timing.tfvars.json` to the Terraform plan with `-var-file` and supply the reviewed archive and archive digest as usual. For standalone trigger setup, set `timingProfile` in the trigger JSON. For offline observation, pass the profile as the final argument, for example `node scripts/observe.mjs deployed five-second`.

| Timing (ms) | standard | five-second |
| --- | ---: | ---: |
| Sweep resolution and trigger interval | 15,000 | 5,000 |
| Health check and trigger backend timeout | 5,000 | 4,500 |
| Response reserve | 1,000 | 500 |
| Receiver work budget | 4,000 | 4,000 |
| Default receiver KV budget | 1,500 | 1,500 |
| Worker backend first-byte timeout | 1,000 | 3,000 |
| Maximum worker ACK deadline | 1,000 | 1,000 |

The default profile is `standard`. Both profiles default dispatch off. The authenticated status route reports the executing build's `timingProfile`, `dispatch` switch and time budgets. A registry entry can pause its worker independently. Terraform activation selects which service version serves.

## Experimental late first attempts

The following isolated QA build keeps the four-second work ceiling and two-send
limit. Set `lateFirstAttempts` to false for the matching control. Both builds
use the same 2,000 ms KV preparation budget as the instrumented two-hour soak.

```json
{
  "timingProfile": "five-second",
  "dispatchEnabled": true,
  "slotClaims": true,
  "spareRetries": true,
  "kvBudgetMs": 2000,
  "lateFirstAttempts": true,
  "traceDecisions": true,
  "instrumentation": "full"
}
```

`kvBudgetMs` accepts 1,500 (default) or 2,000. The 2,000 ms setting and
`lateFirstAttempts` (default false) each require the five-second profile,
dispatch and slot claims. The status route reports the selected KV budget.
The build manifest records both options.

For a worker with a 1,000 ms ACK timeout, the receiver makes the following
decision after a confirmed fresh claim, measured from the probe start.

| Elapsed | First send |
| --- | --- |
| Below 2,500 ms | Keep the configured ACK timeout. |
| 2,500 through 2,999 ms | Allow a 500 ms wait only if the slot has more than 500 ms left and the lease covers the wait. |
| 3,000 ms or later | Skip the send. |

The shorter wait only applies when the configured wait exceeds 500 ms and
would fail the work check. Both the fetch and ACK acceptance use the same
deadline. The receiver still reserves 500 ms for settlement. After a returned
first fetch, the second position may start a claim lookup until 3,000 ms
if the shorter wait fits. Only a missing claim can use the extra time to
reserve. Retry and transport recovery keep their original deadlines. No
expired slot is replayed.

A short wait can leave a durable worker receipt without a timely receiver
ACK. Workers must deduplicate the stable invocation ID. Compare receipts,
ACKs, timeouts, retries and CPU against the control before rollout. Every
short-window send is exceptional for recording purposes, even when ACKed.

### Replay evidence

The two-hour QA run on December 14, 2026 recorded four sweeps in each of
the three affected slots. The local Native replay uses those offsets and
starting cursors. It injects elapsed time at the observed gate without
assuming which provider operation consumed that time.

| UTC slot | Control | Candidate with immediate synthetic ACKs |
| --- | --- | --- |
| 02:06 | f blocked after claim, e skipped before read | 8/8 |
| 02:31 | a blocked after claim | 8/8 |
| 02:40 | h blocked before reservation | 8/8 |

The control reproduced 20/24 ACKs. A 250 ms reply after the first send at
2,771 ms still leaves too little time for the second position. Hosted
recovery rates remain unmeasured. Run `npm run test:instrumentation` after
building both applications to repeat the replay and boundary tests.

## Built-in instrumentation

The receiver can record its own decisions for a fixed QA window. Select
`instrumentation` at build time. No runtime switch, polling loop or separate
sampler is required to reconstruct completed slots.

| Build setting | Evidence in the receiver state store | Extra KV writes |
| --- | --- | --- |
| `off` (default) | None | Zero |
| `anomalies` | `qa/anomaly/<atMs>` for exceptional sweeps | At most one per exceptional sweep |
| `full` | Same anomaly keys and `qa/trace/<atMs>` for other sweeps | At most one per admitted sweep |

The raw receiver contains comment hooks. Only the profile builder inserts
diagnostic code and the optional schema into its temporary project. The
independent `traceDecisions` switch still enables detailed stdout. Leave it
false for a clean receiver. Existing operational logs remain available.
`npm run verify:native` checks the default off Wasm byte for byte against the
raw `npm run build` output and checks for leftover recorder markers.

For an isolated trial, give each arm its own state and receipt stores. Use
the same settings on both arms except for the change being evaluated.
Durable recording requires dispatch and slot claims. The retry experiment
has its [own requirements](#experimental-spare-positions).

```json
{
  "timingProfile": "five-second",
  "dispatchEnabled": true,
  "slotClaims": true,
  "spareRetries": true,
  "instrumentation": "anomalies"
}
```

```sh
npm run build:profile -- deploy/build.local.json /tmp/tick-receiver
npm run build:worker -- /tmp/tick-receiver/dist/receiver-settings.json /tmp/tick-fixture
```

Both output directories must be new. The second command builds the optional
QA fixture with `firstAttempt` on the existing atomic receipt insert. A replay
cannot replace the first writer. The standard `npm run build:worker` remains
available without that field. The published worker helper is unchanged.

### What the recorder can prove

One row contains the probe start, kind, admitted cursor, registry state,
elapsed time, work ceiling, original pair, spare decisions and two independent
worker positions. Each position includes worker and UTC slot, claim result,
attempt number, retry eligibility, send status, ACK check, outcome, settlement,
lease and next-attempt times. The check timestamp uses the send check when
available, otherwise the last measured preparation check. A fence distinguishes
a blocked write from a reserved attempt that could not send. A position without
a worker ID was unused. Neither the other position's result nor an earlier
sweep supplies its outcome.

The receiver marks a sweep exceptional for a registry problem, failed read,
inconclusive ACK check, failed reservation, timing fence, retry, or unconfirmed
dispatch or settlement. It finishes both positions before attempting the
insert. A failed insert emits `FASTLYTICKEVIDENCE=UNCONFIRMED` and is never
retried. An unavailable clock or less than or equal to 500 ms left in the
work budget emits `SKIPPED`. A slow KV operation already in flight can still
delay the response. Budget and CPU measurements should identify the profile.

Full mode records admitted sweeps that reach the recording point. Probes
that lose admission, an early schema error, an interrupted request, a failed
write or a silent clock can leave gaps. No row can prove why the next sweep
was absent. For independent liveness measurements keep the
[external sampler](operations.md#independent-soak-observer). See
[checkpoint reconciliation](operations.md#reconcile-a-qa-window) for readback.

## Slot-scoped claims for isolation builds

Set `"slotClaims": true` in the receiver build JSON to select the slot layout. The default is false. The sweep and registry keep their existing keys. For a worker named `uptime` at UTC slot `90000`, the receiver uses:

| KV key | Purpose |
| --- | --- |
| `fastly-tick-v2/claim/uptime:slot:90000` | Atomic first reservation. A same-slot attempt uses the observed generation for its conditional update. |
| `fastly-tick-v2/ack/uptime:slot:90000` | Created on a timely 202 matching the invocation ID. An ACK for another slot has its own key. |

The worker receives `uptime:slot:90000` as before. A new slot can reserve on the first eligible sweep even when the prior delivery observation stays stale. The authenticated worker status selector reads the registry cadence and reports the current UTC slot with `scope: current-slot`. Between the slot boundary and its first claim, the delivery read can return `not-found`. Use worker receipts for historical coverage. The legacy repair guard reads the v1 delivery keys.

Use a fresh QA store or quiesce all dispatchers when switching layouts. Resume only in a fresh slot for every enabled worker, after prior leases expire. A mid-slot switch or overlapping v1 and v2 dispatchers can each reserve the same invocation ID. Each accepted worker-slot retains one claim and one ACK. At 30-second intervals, eight workers can create 46,080 keys per day. This isolation build does not expire keys. Plan retention before continuous deployment.

## Worker settings and profile changes

A worker's `everyMs` must be a whole multiple of the current sweep resolution, up to 86,400,000 ms. For eight enabled workers sharing the five-second receiver, the recommended starting period is **30,000 ms**. A full rotation needs four productive two-send sweeps. The hosted comparison measured roughly seven seconds between claims. Worker periods are explicit in every registry entry. [Eight-worker registry](../deploy/registry.five-second.example.json) · [Hosted results](operations.md#hosted-worker-cadence-comparison) The registry also owns `enabled`, `ackTimeoutMs` (1–1,000), and `maxAttempts` (1–3 including the first send).

Both profiles recognize persisted deliveries on the five-second grid. On a profile switch, install worker periods valid for the target profile. The new receiver respects the existing sweep deadline and live delivery lease. For a changed period it can reserve only a strictly newer aligned slot. Replacing an expired pending slot records its dropped timestamp. This compatibility applies to receivers built with profile support. An older binary with the original 15-second-only reader can reject a five-second record.

## Slot-scoped retries

With `slotClaims: true`, `maxAttempts: 1` disables redelivery. Values 2 and 3 permit one retry on a later admitted sweep. The retry keeps the invocation ID and sends attempt header `2`. A worker that commits before losing its reply can use that ID to return its existing durable receipt.

The receiver waits for lease expiry and the next-attempt time, checks for an absent slot ACK, and reserves the retry with the observed claim generation. It checks the ACK again after reservation. An ACK arriving during reservation or an unavailable second read suppresses the send and consumes the reserved attempt. The full ACK window must fit before the slot ends, both at reservation and at send time. A worker may still receive both attempts if its ACK arrives after the final check. Worker-side deduplication protects the effect in that race.

### Experimental spare positions

Set `"spareRetries": true` in the build JSON together with `"timingProfile": "five-second"`, `"dispatchEnabled": true` and `"slotClaims": true`. The switch defaults off. It applies only to eight enabled workers with 30-second slots. Other registries retain normal rotation.

Four admitted sweeps can give all eight workers a first turn. In the final ten seconds, the receiver checks for an exact current-slot ACK for each scheduled worker. Only a confirmed ACK frees that position. Its substitute is four registry positions away, so the last two nominal sweeps can revisit the third and fourth pairs. An unsettled primary stays ahead of any substitute. A missing claim still needs a successful first reservation. A pending claim must pass the usual retry checks. Neither the cursor nor the two-send limit changes.

With `traceDecisions` enabled, `FASTLYTICKSPARE` gives the resulting registry indices (`-1` skips a settled substitute). Each `FASTLYTICKRETRY` indicates eligibility before the write fence and records position, reservation and send separately. A send means the receiver invoked the fetch. The fixture's `worker_callback` reports the accepted attempt and whether it stored or recognized the receipt. Missing logs leave the outcome unknown. `FASTLYTICKWRITEFENCE` records the first failed write check separately from the existing decision line.

Run `node --test test/isolation.test.mjs` after building receiver and worker. The local Native test rotates one real fixture worker through every position with seven simulated healthy peers. Each case drops its first request before persistence.

| Admitted sweeps in 30 seconds | Spacing | Control recovered | Spare positions recovered |
| --- | --- | --- | --- |
| 6 | 5 s | 4/8 | 8/8 |
| 5 | 6 s | 2/8 | 4/8 |
| 4 | 7.5 s | 0/8 | 0/8 |

With six sweeps and a withheld ACK after persistence, all eight cases recovered the ACK with one durable receipt each. In the healthy case both builds performed eight sends and 28 KV lookups. A failed or delayed lookup can consume preparation time and unsettled workers can require additional reads. These deterministic tests do not measure hosted latency, CPU cost or the cause of prior misses. No capacity is reserved for retries and expired slots are never replayed.

## Legacy same-heartbeat retry

With the legacy layout, set `sameHeartbeatRetry: true` on an individual worker to permit a second attempt during one admitted sweep. Omission or false uses later-sweep redelivery. The receiver considers this option on attempt one, when the worker is the only enabled candidate and its attempt limit permits a second send. It retains the original ACK deadline. When time permits it can wait for absent headers through the first attempt's lease deadline. An early rejection or transport error can leave the retry for a later sweep.

A second send requires the original lease to have elapsed, enough time for the ACK within the current slot and work budget, and a confirmed conditional reservation for the same invocation. Contention or an uncertain reservation ends the retry. A second transport failure leaves the new claim available for normal recovery after its lease. The two-send limit applies to the entire sweep.
