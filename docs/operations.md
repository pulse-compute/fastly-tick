# FT-06 — minimal operational visibility

The application exposes bounded HTTP observations and a protected current-state
view. The injected host checks structured events after registry reads, including ACK
metrics and secret exclusion. The strict Viceroy HTTP test checks real stdout.
Dispatch defaults off. The [hosted qualification](https://github.com/pulse-compute/fastly-tick/pull/27) exercised a dispatch-enabled five-second build.

## Current state without triggering work

`GET /__tick/status` requires the same `x-tick-probe-token` authentication as the
probe. It returns schema-bound JSON with `Cache-Control: no-store`. For the local
fixture only:

```sh
curl -sS -H 'x-tick-probe-token: fixture-only-not-a-credential' \
  -H 'x-tick-worker-id: uptime' http://127.0.0.1:7676/__tick/status
```

Omit `x-tick-worker-id` for the sweep alone. A supplied ID must be 1–32 lowercase
letters, digits, `_` or `-`, with no duplicate selector. The endpoint reads the
sweep and at most one worker delivery record. For an attempted `pending` record it
also reads that worker's ACK record and reports `acked` when it holds the same
invocation, since a throttled settlement can leave an accepted attempt pending.
It never reads the registry,
resolves worker credentials, claims a sweep, writes KV, sends work, or records
itself as a heartbeat. A selector may name a retired worker's record; this view
does not imply current registry membership or enablement.

The response labels its scope `current-persisted-records`, reports observation
time, static shipped settings, qualification deferrals, read statuses, sweep
deadline, and the selected delivery's status/attempt/deadlines/drop marker. `-1`
means unavailable or no known drop. Reads are independent snapshots, not a
transaction. `acked` describes persisted acceptance, not worker completion or
recent liveness. A future sweep deadline alone does not prove fresh heartbeats.

Invalid values and failed reads are labeled without echoing raw KV. Schema
failure or an unavailable clock returns `503 status unavailable`; it cannot
affect probe health. Later reads are skipped after the 1,500ms elapsed fence.
The provider's fixed KV wait remains a qualification gap for this endpoint too.
The status settings mirror the shipped probe constants and must be updated when
dispatch/PoP settings change; the enabled test variant is not a deployment.

## Per-probe observations

Authenticated probe responses retain admission/registry/dispatch headers and add:

| Headers | Meaning |
| --- | --- |
| `x-tick-observed-at-ms`, `x-tick-probe-kind` | Initial clock sample and caller-supplied kind; kind is not source proof |
| `x-tick-pop-mode`, `x-tick-receiver-pop` | Static selection policy; trusted executing PoP remains unavailable |
| `x-tick-workers-considered`, `x-tick-workers-selected`, `x-tick-sends` | Request-local selection and completed outbound calls |
| `x-tick-acks`, `x-tick-ack-timeouts`, `x-tick-invalid-acks` | Exact timely ACKs, observed late responses, and rejection/mismatched ACKs |
| `x-tick-ack-latency-one-ms`, `x-tick-ack-latency-two-ms` | Individual valid-ACK latency samples; `-1` means no sample |
| `x-tick-redeliveries`, `x-tick-exhausted`, `x-tick-dropped` | Completed retry calls and confirmed exhaustion/replacement writes |
| `x-tick-dispatch-lateness-ms` | Maximum send-start minus scheduled slot among this probe's completed sends |
| `x-tick-response-elapsed-ms` | Before probe secret lookup through the pre-response clock sample; excludes header scan, final log/response construction and transmission |

Counts are per response, never aggregate KV counters. Skipped probes have no
dispatch work. Recoverable fetch errors, schema errors or fatal exits may lack outcome
metrics; missing metrics are unknown, not zero. Legacy `x-tick-dispatch` and
`x-tick-ack-latency-ms` describe the last handled send, so use the new counts and
individual samples for two-worker observations. ACK observations and confirmed
ACK persistence remain separate, as described in [redelivery](redelivery.md).
`ack-timeouts` currently means an observed late return, not successful timeout
cancellation or healthy transport recovery.

The app attempts one `fastly_tick.probe` arrival log and one closed
`fastly_tick.outcome` summary. It includes no IDs, bodies, tokens, secret-bearing
headers, opaque generations, or raw KV. Logging failure does not gate work.
When Native stdout masks part of the fixed `receiverPop` value `unavailable`, the summarizer still counts an otherwise complete outcome. PoP coverage stays unavailable. A missing or unreadable required counter still excludes that outcome from sweep totals. Existing log captures can be replayed with the updated summarizer.

Each recoverable fetch failure emits a `fastly_tick.dispatch_error` warning before another attempt can start. The log summarizer counts these under `dispatchFailures.timeout` and `dispatchFailures.transport`. A timely, matching ACK on attempt two or three emits `fastly_tick.retry_ack` and increments `retryAcksObserved`, including a same-heartbeat recovery. A fixed uppercase dispatch marker keeps these observations recognizable when a short worker ID masks part of the lowercase event name in stdout. The marker contains only the event category. These counts describe observed events. A retry ACK can also appear in a complete sweep's ACK totals.

The receiver emits fixed `FASTLYTICKSETTLE` markers on stdout. The summarizer groups them under `ackSettlement`. Divide `primaryThrottled` by `primaryResultsObserved` for the fraction of observed ACK settlement CAS results that explicitly returned `not-stored/throttled`. Compare `primaryAttempts` with `primaryResultsObserved` to spot coverage gaps. Keep a zero denominator unknown. Other unsuccessful returns count as `primaryUnconfirmed`. A fallback can also follow a failed read or a changed delivery record. `fallbackAttempts` counts calls to record the ACK, with results counted under `fallbackStored`, `fallbackAlreadyPresent` and `fallbackUnconfirmed`. `recoveryMatches` counts later sweep reads that match a pending invocation. Multiple reads can match the same invocation. Status requests do not increment this counter. Log loss can separate attempts from results.

The example worker emits `fastly_tick.worker_callback` after its receipt is durable, with its matched path, slot and stored or duplicate disposition. An accepted worker callback can outlive the receiver's ACK deadline. Compare worker and receiver observations when investigating late delivery.

A sweep with a fetch failure returns the last dispatch disposition and the last fetch error reason. For example, `x-tick-dispatch: acked` with `x-tick-dispatch-error: timeout` is possible when a peer or retry succeeds. Such a sweep omits the complete outcome summary because the receiver cannot tell whether the failed fetch reached its worker. Preserve missing totals as unknown.

The pinned release includes the fix for [Pulse #254](https://github.com/pulse-compute/pulse/issues/254):
registry key `id` no longer corrupts unrelated structured metric keys. Tests
inspect actual guest log writes before the injected host's separate trace
redaction; a permissive injected sink is not proof of platform delivery.
Pulse rc.1 implements the [stdio fix](https://github.com/pulse-compute/pulse/issues/309)
with WASI `fd_write` on descriptor 1. Run `npm run test:native-logs` with
`PULSE_VICEROY_BIN` set to check stdout from an authenticated Native HTTP probe.

## Production log-tail and report

Deploy the reviewed receiver before checking the hosted stream.
[Fastly log-tail](https://www.fastly.com/documentation/reference/cli/log-tail/)
streams Compute stdout/stderr; Terraform does not create a named `stdout` endpoint.

1. Supply `FASTLY_API_TOKEN` and `RECEIVER_SERVICE_ID` securely. Start tailing before
   warming the trigger. Capture outside the checkout if a summary is needed:

   ```sh
   tick_log_path="$(mktemp "${TMPDIR:-/tmp}/fastly-tick-log.XXXXXX")"
   fastly log-tail --service-id "$RECEIVER_SERVICE_ID" --stream stdout --timestamps \
     | tee "$tick_log_path"
   ```

2. From another terminal, warm the activated trigger with one ordinary request
   from each available regional vantage as described in [trigger](trigger.md).
   During a three-minute idle window, avoid manual receiver probes. Look for
   `fastly_tick.probe` arrivals tagged `healthcheck`, admission outcomes and any
   dispatch-error warnings. Status reads do not generate heartbeats.
3. Stop the tail with Ctrl-C, then summarize the captured stream:

   ```sh
   node scripts/observe.mjs deployed < "$tick_log_path"
   rm -- "$tick_log_path"
   ```

Record receiver/trigger versions and receiver Wasm digest alongside the concise
summary. Require valid arrival and outcome events before using its counts. With
shipping dispatch disabled, sends/ACKs are zero; delivery testing is a separate
enabled-candidate gate. An empty stream means delivery is unverified, not that no
probes arrived. Merged arrivals do not establish per-site cadence or PoP coverage.

## Bounded summaries

After checking stdout delivery on the deployed receiver, stop a
short log-tail session and summarize it:

```sh
node scripts/observe.mjs deployed < receiver.log
```

The reader accepts at most 10,000 events, 16 MiB of input, and 4 KiB per line. It
drops malformed/unrelated lines and preserves only closed fields. It reports
time range, source, observed arrivals/outcomes, admission and PoP-selection
counts, worker/send/ACK/retry/drop/exhaustion totals, unclassified sends, and
maximum merged healthcheck-tagged arrival gap. Unknown executing-PoP coverage
and incomplete coverage are explicit. Manual probes do not enter cadence gaps.
No sample means unknown, not zero. Limits and rejected lines are reported.

ACK median/p95 appear only at 20 individual valid-ACK samples, with sample count;
p95 uses nearest rank. Per-probe maximum lateness and work-time summaries are
labeled separately. This sample threshold is a display rule, not a statistical
confidence or precision SLA. `local` is labeled synthetic; `deployed` never
certifies the live gate. Missing logs, multiple sites, crashes, clock skew, and
caller-supplied kind limit all conclusions. No per-site or complete service
counters can be inferred. The exported `fromHeaders` helper normalizes the same
closed response metadata for existing operator tooling;
it does not manufacture arrival history or poll the receiver.

## Integrated proof and remaining gates

`npm run verify` builds the actual Native receiver/worker, checks artifact identity,
and exercises focused admission, transport, registry, redelivery and operational
fixtures. `npm run test:observability` checks status isolation/auth/privacy,
independent receiver/worker ACK visibility, both ACK samples, healthy rejection
and late-return observations, log failures, summary bounds, and percentile rules.
The prior lost-ACK, stale-contender and crash tests remain in the normal gate.
Each fixture invocation is a fresh Wasm instance with external conditional KV
state; this is synthetic persistence evidence, not a Fastly redeploy result.

The combined-wait fixture injects 50ms per KV operation plus two 999ms ACK waits.
It observes 2,548ms of probe work, leaving the configured 1,000ms reserve under
the 5,000ms upstream timeout. Authentication now enters elapsed fences: a slow
probe secret lookup stops before any KV. Late work stops another candidate.
These fences cannot interrupt fixed KV waits. The injected-ABI acceptance
checks healthy fetch timeout/transport recovery and header deadlines; a universal
response deadline under slow KV remains unproven. Strict HTTP
qualification retains its assertions and remains separate from the normal gate.

| Gate | Current result |
| --- | --- |
| Genuine Native build/report and focused state transitions | Locally verified; report identifies actual artifact/configuration |
| Protected status and bounded observations | Verified through emitted Wasm; Native HTTP checked separately |
| Usable post-KV structured log shape | Verified through actual guest writes |
| Native stdio delivery / production log-tail | rc.1 Viceroy stdout and a bounded hosted log-tail sample |
| Trigger arrivals and redeploy | 107 tagged arrivals in three minutes after warming two ingress locations. Newer acknowledged slots after receiver and trigger redeploys. |
| Executing site and idle continuity | All-PoP admission. Per-site execution, per-site cadence and multi-day idle continuity remain unqualified. |
| Conditional-write contention | Eight overlapping hosted requests produced one admission, one send and one ACK. Cross-site execution identity unavailable. |
| Worker ACK and retry | Withheld ACK ID and delayed first ACK exercised later-sweep and same-heartbeat retry. 27 observed ACKs with 595 ms p95 in the hosted window. |
| Bounded repair | On a deliberate delivery stall, one journaled refresh, duplicate suppression after restart and a newer durably accepted slot. |
| Timing under failure | Injected transport recovery and bounded hosted delay cases. An in-progress KV call can exceed the response reserve. |

The [hosted results](https://github.com/pulse-compute/fastly-tick/pull/27) describe one build and topology. The later [rotation and fallback ACK changes](https://github.com/pulse-compute/fastly-tick/pull/28) have emitted-Wasm regression coverage. Repeat the [routing and warm-up checks](trigger.md#verifying-the-flywheel) against the active version and record the build digest, timing profile and observation window.

## Worker delivery stall guard

Run the guard on a protected operations runner with `FASTLY_API_TOKEN` and the reviewed active receiver version, linked KV store, worker ID and build profile. Use a stable environment name across all runners. Use repair with dispatch-enabled versions and ordinary Tick-owned delivery keys created without an expiry. The management API returns the value, generation and optional metadata. An absent or empty metadata header is normal for these keys. The guard skips records with nonempty metadata or an explicit TTL header. A GET does not establish the original TTL policy.

```json
{
  "environment": "staging",
  "serviceId": "ReceiverService123",
  "version": 3,
  "storeId": "ExampleStore123",
  "worker": "uptime",
  "timingProfile": "five-second",
  "windowMs": 60000
}
```

```sh
node scripts/worker-guard.mjs observe deploy/guard.local.json
node scripts/worker-guard.mjs repair deploy/guard.local.json
```

Each invocation samples via the management API and checks the active version's `tick_state` binding. Observation is read-only. A stall requires the same overdue slot, generation and enabled registry throughout the window, an expired lease, at least two distinct sweep advances, enough advances for a registry rotation, and a recently moving sweep. Choose a window long enough to see a rotation with your registry size. `clock-inactive` directs investigation to the trigger. `prepared` means the selected delivery has consumed zero attempts. Check the build dispatch setting. The 60-second default is an observation policy.

The receiver emits `fastly_tick.selection` when a conditional delivery reservation fails. Correlate its `atMs` with the sweep outcome. Its zero-based `workerIndex` identifies the entry in the registry observed by that receiver. The line contains the delivery read result, observed slot, lease deadline, target slot and reservation result. Capture the corresponding registry revision when investigating. A losing sweep never reaches these reservation sites.

#### Capture a stalled worker and an advancing peer

For an isolation build, set `"traceDecisions": true` in the receiver build-profile JSON alongside the existing timing and dispatch settings. Build with `node scripts/build-profile.mjs CONFIG.json NEW_DIRECTORY`. Check `dist/receiver-settings.json` in the output for the flag and Wasm digest. Tracing defaults to off.

In receiver stdout, select `fastly_tick.decision`. A completed candidate evaluation emits one line, including successful reservations and skips. Group lines by sweep timestamp and map `workerIndex` to the zero-based entry in the captured registry revision. `position` is the order evaluated within this sweep. Use the worker's durable receipt to confirm acceptance after a stored reservation.

| Field | Interpretation |
| --- | --- |
| `targetSlotMs`, `observedSlotMs`, `inFlightUntilMs` | Target UTC slot, delivery slot returned by KV, and its lease deadline, all in epoch milliseconds. Missing observations use −1. |
| `generationTag` | Last six hex digits of the observed Native KV generation. Compare to the low 24 bits of an independently read management generation. A difference distinguishes versions. Matching tags can collide. A dash means unavailable. |
| `ack` | `match` or `mismatch` against the observed delivery, the fallback read outcome, `not-checked`, or `budget-skipped`. |
| `reservation` | The conditional write outcome, `prepared` for an existing dispatch-disabled preparation, `skipped` when no write was attempted, or the read/write fence that prevented preparation. |
| `elapsedMs`, `cutoffMs` | Time since sweep start at the last sampled delivery read/write gate, and its preparation cutoff. A negative elapsed value indicates an unavailable or regressed clock. Second-position retries also have lease and slot-end fences. |

A stale read and a racing writer can both return `conflict`. Compare consecutive decisions with time-aligned management observations. Repeated observations of an older tag while authority stays ahead support a stale read. A newly committed slot followed by the receiver observing its new generation supports a racing writer. A read/write fence with elapsed time at or above the cutoff identifies budget exhaustion before reservation. Missing lines leave that decision unknown.

The Native ABI fixture captured this pair in one sweep at 120000 ms. The host supplied a stale delivery generation for worker 0 and accepted the current conditional write for worker 1.

| Worker index | Target slot | Observed slot | Generation tag | Lease deadline | Fallback ACK | Reservation | Verified outcome |
| --- | ---: | ---: | --- | ---: | --- | --- | --- |
| 0 | 120000 | 60000 | `123456` | 62000 | match | conflict | Zero sends for this worker. Authority retained generation ending in `123457`. |
| 1 | 120000 | −1 | — | −1 | not-checked | stored | One callback and matching ACK for slot 120000. |

Repair rechecks the binding and observed records, reserves the stuck slot in `fastly-tick-ops-v1/<environment>/repair/<worker>`, then re-reads the records before submitting the exact bytes with the verified generation and `background_fetch=false`. A conditional insert or update of that one journal key coordinates all runners sharing the environment and store. Preserve it across restarts and releases. Its slot only advances. A conflict or lost response can consume the one allowed repair without refreshing the delivery. Re-run observation after an interruption. Preserve the evidence if a slot stays stuck.

`recovered` requires a newer slot with durable acceptance. For an attempted pending delivery, the guard also accepts a version-one ACK record matching the worker, slot and invocation ID. The recovery result identifies the ACK source. Repair polls for one more window and records the observed ACK in its journal. A later run can confirm an ACK missed during that window. A newer pending slot or an accepted PUT alone leaves recovery unconfirmed. Investigate worker ACK mismatches against the receiver and worker invocation ID. Worker application progress has its own durable checkpoints.

The command emits a JSON observation. Exit 2 flags a stall or a condition requiring follow-up. Exit 1 indicates an incomplete operation, including a transport failure with uncertain write outcome.

[Fastly KV item API](https://www.fastly.com/documentation/reference/api/services/resources/kv-store-item/) · [Service resource links](https://www.fastly.com/documentation/reference/api/services/resource/)

### Replay a persistent stale delivery read locally

After `npm ci`, run `npm run build`, `npm run build:worker`, then `node --test test/isolation.test.mjs`. The fixture runs the emitted receiver and worker against separate in-memory stores. The baseline uses five-second sweeps and one worker with 30-second slots.

Warm-up accepts slot 60000 and throttles primary ACK settlement. The fixture retains the pending read, lets the next sweep promote the delivery, and verifies that the worker receipt, matching fallback ACK, and newer delivery generation exist. From slot 90000 onward, the host can return the old observation on every legacy delivery lookup. Conditional writes always check the current generation.

| Receiver and read behavior | Admitted sweeps | Fresh slots with a durable receipt | Callback count after warm-up |
| --- | ---: | ---: | ---: |
| Legacy receiver, delivery read held stale | 18 | 0 of 3 | 0 |
| Legacy receiver, fresh delivery reads | 18 | 3 of 3 | 3 |
| Slot claims, stale legacy delivery read | 18 | 3 of 3 | 3 |

The stale replay requires a matching ACK and a reservation conflict on every measured sweep. All runs exclude the warm-up receipt from the counts above. These observations reproduce one sufficient failure condition under the injected host. The hosted incident still requires independent evidence.

The suite builds and exercises both layouts by default. To compare specific binaries, retain a dispatch-enabled five-second baseline Wasm built with `traceDecisions` from the ISO-01 revision. Supply it alongside the dispatch-enabled five-second candidate:

```sh
TICK_ISO_BASELINE_WASM=/path/to/baseline.wasm \
TICK_ISO_CANDIDATE_WASM=/path/to/candidate.wasm \
node --test test/isolation.test.mjs
```

The baseline prepares the same legacy state for each replay. The candidate must deliver the first eligible sweep of each new slot with the stale read held in place and zero guard refreshes. The suite checks worker receipt contents and outbound invocation IDs. It also exercises competing receiver instances, lost ACK redelivery, and a delayed callback crossing a slot boundary. Supplying the baseline as its own candidate should fail at slot 90000.

### Unattended recovery on a protected runner

Run one supervised process per configured worker with the same reviewed configuration and journal used by the one-shot guard:

```sh
node scripts/worker-guard.mjs watch-repair deploy/guard.local.json
```

The first pass starts immediately. After each pass the process waits `windowMs` before starting another. Enable this mode only where the pinned dispatch-enabled service version and ordinary delivery keys have been verified. Size the observation window to see at least as many sweep advances as registry entries, allowing for missed admissions. Keep the runner's management credential outside Compute. On receiver version changes, update the pin and restart the process. Alert on `guard-incomplete`, repeated suppression or unconfirmed recovery. A restart retains the shared one-refresh-per-slot limit. Losing the runner suspends automatic repair while normal probe delivery continues.

### Qualifying slot coverage

Measure a cohort in which all enabled workers share a period and remain enabled throughout the window. Export the complete worker KV receipt key list as a JSON array (paginate to the end). Supply UTC epoch milliseconds for a half-open window and the exact roster, for example:

```json
{"startMs":1800000000000,"endMs":1800003600000,"everyMs":30000,"workers":["a","b","c","d","e","f","g","h"]}
```

```sh
node scripts/qualify-slots.mjs window.json receipt-keys.json named-stdout < receiver-stdout.log
node scripts/qualify-slots.mjs window.json receipt-keys.json managed-tail < receiver-tail.log
```

Use an isolated census with autonomous worker receipts only. Exclude manual controls and use plain receiver log lines from that same deployment and a single source per run. The census expects `receipt/<worker>:slot:<UTC ms>` keys by default. Set `receiptPrefix` to `fastly-tick-fixture/` for the shipped worker fixture. It counts each worker once per complete slot, including empty slots and workers absent for the entire window. Longest consecutive misses include startup and the trailing gap. Multiply missed slots by the configured period for the duration.

Each admitted healthcheck emits `FASTLYTICKADMITTED` with its probe start time before registry and dispatch work. The report joins that marker and any completed admitted outcome on this timestamp, deduplicating repeated observations. Older receivers contribute through complete outcomes only. `bySendsObserved` counts sweeps with zero, one and two sends in that order. `unknownSends` counts observed admissions without a complete outcome. Manual probes are excluded. A sampled or interrupted log capture yields lower bounds even when the durable receipt census is complete.

Eight workers sharing a period require four two-send sweeps per slot. The report also computes a lower bound from durable receipts. For example, seven distinct worker receipts prove at least four admitted sweeps even if the tail missed every marker. Each observed one-send or zero-send outcome reduces the possible deliveries from those sweeps. Compare both lower bounds with the required admissions, then compare known sends and receipts. An admission shortfall in sampled logs alone cannot establish a missed sweep. Compare the per-worker longest gaps alongside the aggregate coverage.

### Hosted worker cadence comparison

Two 45-minute runs on PR #35 used the same dispatch-enabled five-second receiver, eight enabled worker IDs and a two-send limit. Each fixture ACK followed a durable receipt. The table counts distinct worker receipts across complete UTC slots, including the first complete slot.

| Worker period | Durable receipts / scheduled | Slots with all eight receipts | Longest consecutive misses per worker (maximum) | Receipts per minute of complete slots |
| --- | ---: | ---: | ---: | ---: |
| 20 s | 751/1,072 (70.06%) | 0/134 | 2 | 16.81 |
| 30 s | 702/712 (98.60%) | 85/89 | 1 | 15.78 |

At 30 seconds the first complete slot had two receipts. The remaining 88 slots had 700/704 (99.43%). Sampled median claim spacing was 7.04 seconds at 20 seconds and 7.14 seconds at 30 seconds (16 and 9 consecutive intervals respectively). Choose the 30-second starter when coverage across all eight workers matters. Qualify the period again if worker response times, cohort size or receiver profile change.

## Reconcile a QA window

Use the [instrumented build](settings.md#built-in-instrumentation) for a single
isolated worker cohort with a common UTC cadence. Supply the existing observer
window JSON shown below with a matching `instrumentation` value of `anomalies`,
`full` or `off`. The reconciliation command ignores the sampling interval. Use
the protected runner's `FASTLY_API_TOKEN` with read access to both stores.

```sh
node scripts/reconcile.mjs /etc/tick/window.json 1797187560000
```

The optional cutoff is UTC epoch **milliseconds**. It defaults to the current
time and cannot exceed it. The report caps at the configured end, excludes a
partial first or last slot and rereads the complete window on every invocation.
It requires no previous ledger. Only Fastly management GETs are issued.

- The two key listings follow every page and deduplicate keys. Counts use the
  exact worker and slot for receipts, claims, receiver ACKs and optional worker
  attempt-two audit keys. Per-worker gaps count consecutive missing receipts.
- Strong reads fetch anomaly records and full records from slots with a miss.
  The report joins decisions by exact invocation ID. An empty decision list
  identifies a miss without an observed decision. A matched decision can
  narrow the cause without proving the cause of a missing receipt.
- `shortAcks.sent` and `shortAcks.acked` count observed first sends with a
  shortened ACK deadline and their timely responses. They are included in
  `incidents` even on success. Older records lack the `p1ShortAck` and
  `p2ShortAck` markers and contribute no observed short waits.
- The retry counts separate eligibility, confirmed reservation, send and
  timely ACK. For observed retries with a receipt, the fixture's first writer
  distinguishes delivery first stored on retry from delivery already stored
  on attempt one. An older receipt without provenance stays unknown. Audit
  keys are optional independent evidence. The fixture does not write them.
- Full-mode spacing measures time between listed evidence keys. Anomaly mode
  deliberately omits healthy sweeps. Neither absence nor a long interval
  establishes a stall. Reports count observed keys, so repeat a readback
  after listing lag before interpreting gaps.
- Exit 1 indicates an unavailable census, including a failed listing. Exit 2
  returns a report with incomplete individual evidence reads. Missing writes
  may be undetectable even on exit 0. Keep the original stores for subsequent
  reconciliation and compare reports at the same fixed cutoff.

## Independent soak observer

Run the sampler on a protected operational runner with a persistent evidence directory.
An external timer invokes it once per interval. A second process or host with read access
to that directory can check coverage even when the sampler is down. The sampler reads
Fastly's management API. It records evidence locally and has no probe, repair, or
service-management operation.

For an eight-worker trial with 30-second worker slots and one sample per minute, use
a config like the following. Set the IDs to the two stores allocated for the run and set
the UTC epoch millisecond bounds to the actual measured window.

```json
{
  "stateStoreId": "STATESTOREID",
  "receiptStoreId": "RECEIPTSTOREID",
  "startMs": 1796874660000,
  "endMs": 1796961060000,
  "everyMs": 30000,
  "intervalMs": 60000,
  "latestSlotOnly": true,
  "receiptPrefix": "fastly-tick-fixture/",
  "workers": ["a", "b", "c", "d", "e", "f", "g", "h"]
}
```

For example, this cron entry runs on each UTC minute boundary on a runner with Node
in its PATH and `FASTLY_API_TOKEN` supplied by its protected environment. Match the
timer cadence to the configuration. Retain the same absolute evidence path on restart.
Before a longer soak, test the timer and an independent status reader against a short
fixed window. Stop or skip the sampler for one interval, verify the reader flags it,
and verify the gap remains after sampling resumes. The runner and evidence path must
remain available after the launch session exits.

```cron
* * * * * cd /opt/fastly-tick && node scripts/soak-observer.mjs sample /etc/tick/window.json /var/lib/tick/observations
```

Run the following independently for a checkpoint. It requires the config and evidence
directory only and prints JSON. Append an optional UTC epoch millisecond cutoff for historical reports.
Schedule this reader independently if timely alerts are
required. Alert on `observer=missing-heartbeat` or `sweepState=stalled` or `regressed`.

```sh
node scripts/soak-observer.mjs status /etc/tick/window.json /var/lib/tick/observations
```

Each interval has one heartbeat written before either API call. The sweep and receipt
results are published independently. A delayed receipt scan therefore leaves the
sweep result visible to the status reader. A repeated timer invocation in the same
interval preserves the first attempt. A missed interval stays in `gaps` after restart;
a failed read or missing result for a finished interval appears in `incomplete`.
Both outputs use the fixed measurement window. If the reader itself cannot access the
evidence volume, its I/O error requires investigation.

Two consecutive successful sweep reads with the same overdue due time establish
`stalled`. A missed interval or failed sweep read breaks that comparison. The latest
successful sweep and receipt evidence carry their observation times even when current
coverage is unknown. The report gives separate counts of completed intervals,
heartbeats, successful sweep reads and successful receipt reads. The longest observed
unchanged overdue time extends only across adjacent successful sweep reads. It is
unknown before any comparable pair and excludes time across observer gaps.

With `latestSlotOnly` enabled, each sample checks the latest completed slot with at
most one strong GET per worker. A missing key in that spot check is provisional. Run
the complete durable slot census at checkpoints to count misses. Existing configs
without that flag still fall back to a paginated listing for the latest historical
receipt per worker. The slot census also reports observed productive sweeps and the
longest gap between observed sweeps when receiver logs are supplied. Trace or log
spacing only measures the spacing of records that were captured.

### Soak compute measurements

Keep a QA config with the measured `startMs`, `endMs`, and a `services` object
containing the `entry`, `receiver`, and `worker` service IDs. Use minute-aligned UTC
epoch milliseconds. Collect the full completed window and the latest four hours
with read-only Fastly Platform Metrics calls.

```sh
node scripts/soak-metrics.mjs /etc/tick/metrics.json --as-of CHECKPOINT_EPOCH_MS
```

Omit `--as-of` for a completed run's final report. Supply `FASTLY_API_TOKEN` through
the runner environment. The report gives entry request counts and three independent
Compute measurements for each service. Active CPU measures execution time. Sandbox
time includes waits during processing. Billed sandbox time reflects Fastly's
duration rounding. For each timing metric, only minute buckets with both timing and
request counters enter the weighted mean. Compare each coverage count with the
expected minutes and rerun the same cutoff when recent buckets are lagged. A service
read or pagination failure is reported separately from healthy services.

The service-wide average covers dispatching and non-dispatching receiver requests.
Use receiver decision logs to distinguish productive sweeps, and compare otherwise
matched builds to estimate the overhead of QA tracing.
