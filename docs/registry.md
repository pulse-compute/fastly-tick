# The default receiver prepares zero-attempt pending records. A dispatch-enabled build can reserve attempts and send to the compiled worker destination. The [settings](settings.md) select the build profile, and the [redelivery policy](redelivery.md) covers retry and exhaustion. See [operations](operations.md#integrated-proof-and-remaining-gates) for local and hosted evidence.

## Registry contract

After a confirmed, timely sweep claim, read **`fastly-tick-v1/workers`** from the
existing `tick_state` resource. Store this JSON value using Pulse's conditional
KV envelope (`encodeConditionalKvValue`); plain unwrapped JSON is not a valid
Pulse KV value. Provisioning the store/registry is an operator action.

```json
{
  "schema": "fastly-tick.registry.v1",
  "workers": [{
    "id": "uptime",
    "enabled": true,
    "everyMs": 60000,
    "backend": "uptime",
    "path": "/__tick/run",
    "method": "POST",
    "authSecretRef": "UPTIME_TICK_TOKEN",
    "ackTimeoutMs": 1000,
    "maxAttempts": 3
  }]
}
```

| Field / limit | Policy |
| --- | --- |
| Total workers | 0–8; reject an oversized list, never slice it |
| IDs | Unique, 1–32 lowercase ASCII letters, digits, `_` or `-` |
| Enablement | Required boolean; false leaves its delivery record untouched |
| Interval | One or more whole receiver intervals, up to 86,400,000ms |
| ACK timeout | Integer 1–1,000ms; default example 1,000ms |
| Attempts | Integer 1–3; default example 3; bounded retry policy in FT-05 |
| Same-heartbeat retry | Optional boolean `sameHeartbeatRetry`, default false. See [retry eligibility](settings.md#same-heartbeat-retry). |
| Destination | Exactly `uptime`, `POST`, `/__tick/run`, `UPTIME_TICK_TOKEN` |
| Custom headers | Unsupported; reject even an empty `headers` object |
| Document | Schema-bound, at most 8 KiB encoded declared content |

There is currently one compiled destination descriptor. Multiple logical worker
IDs can select that same endpoint, but the endpoint must own each configured ID.
The independent fixture accepts only `uptime`. Add actual destinations as literal
fetch sites and bindings when forking; a KV entry cannot authorize a new backend,
URL, path, method, secret reference or protocol header. Unknown extra fields are
ignored by the closed codec and never used as dispatch configuration.

The provider bounds **all raw conditional KV wire reads at 65,560 bytes before
parsing**, with finite node/depth limits. Registry schema and semantic checks then
reject oversized/invalid documents before any delivery lookup or write. This is
not an unbounded parse followed by a worker-list slice. Missing registry is an
empty scheduling opportunity; failed read, unknown version, bad schema,
duplicates or any invalid entry skip the entire document. No fallback workers,
partial registry repair, or overwrite of invalid state is attempted.

## Selection and identity

Each confirmed sweep advances optional `Sweep.rotation` by **two**, the number of
send positions per sweep, modulo 840. 840 is the least common multiple of every
registry size from one to eight, so `rotation % count` advances evenly whatever
the registry size, including across the wrap. The sweep also keeps
`nextWorkerIndex = rotation % 8` so older receivers, which validate that field as
0–7 and ignore unknown fields, keep working during a rollout or rollback. When
`rotation` is absent, older documents seed it from `nextWorkerIndex` (or zero) and
upgrade through their normal conditional claim. Invalid values of either field
fail closed. A read cannot advance the cursor or authorize scheduling.

Scan the entire bounded list in cyclic order from `rotation % count`, choosing up
to **two enabled candidate positions**. Stride two starts at every index in an odd-sized registry. For even sizes, the receiver reverses the pair on alternate passes. This preserves pair coverage and lets a peer go first on a later pass when the budget repeatedly runs out after one send. Examine delivery state only for those
candidates. Not-due, failed or in-flight candidates leave their position unused
rather than scanning more KV records. With a stable, all-enabled registry and
normal budgets, any `ceil(count / 2)` consecutive admitted sweeps give every
worker a position. So when a slot holds at least that many admitted sweeps, each
worker gets a send opportunity in every slot: for example eight 60-second workers
need four 15-second sweeps per minute. Fewer sweeps than that, or more workers
than two sends per sweep can cover, means some slots are skipped. Skipped slots
write no record and are not counted as `dropped`. Registry reordering changes
rotation order; this is best-effort fairness, not a cadence SLA.

Earlier receivers advanced the cursor by one modulo eight. With adjacent
candidate pairs that revisited each worker twice in a row and reached all eight
positions only every eight sweeps, so with eight 60-second workers at 15-second
resolution, six of them received only half their slots.

For the heartbeat's initial UTC time `nowMs`:

- `scheduledForMs = nowMs - (nowMs % everyMs)`.
- `runId = id + ':slot:' + scheduledForMs` (timestamp is **milliseconds**).
- First observation of a worker schedules the latest current slot, including slot
  zero near the epoch. Missed slots are dropped; there is no catch-up loop.
- ACKed and exhausted current slots do not send again. An unattempted prepared
  record can be conditionally claimed when dispatch is enabled. Pending attempted
  records follow FT-05's retry-time, in-flight and attempt-limit fences.
- At a strictly newer slot, replace the old record only after its in-flight
  deadline. A future timestamp never authorizes a replacement.
- Disable/re-enable preserves the record. An interval edit takes effect at a
  strictly newer aligned timestamp; the same/earlier timestamp is not sent again.

## One record per worker

The fixed key is **`fastly-tick-v1/delivery/<id>`**, never a key per interval or
attempt. Its version-one value contains:

```json
{
  "version": 1,
  "runId": "uptime:slot:60000",
  "scheduledForMs": 60000,
  "everyMs": 60000,
  "status": "pending",
  "attempts": 0,
  "nextAttemptAtMs": 60000,
  "inFlightUntilMs": 0,
  "droppedScheduledForMs": -1
}
```

A missing record uses `insertIfAbsent`; a replacement/prepared first attempt uses
CAS with the observed opaque generation. Only confirmed `stored` on an attempt reservation authorizes a
send; exhaustion writes never send. Conflict, failure and uncertain writes never send or retry immediately.
Enabling dispatch records attempt one and a deadline of claim time plus the ACK
timeout plus 500ms before sending. A failure after that claim may consume an
attempt without a send; the pending record is retained for a later heartbeat to recover.

An exact, timely 202 ACK is settled through a fresh read and CAS only if the
stored slot, interval, attempt, retry timestamp, in-flight deadline and
dropped-slot marker still match. A newer record cannot be overwritten. `x-tick-dispatch: acked` describes
an observed worker ACK; an uncertain settlement can still leave storage pending.
Tick never polls for completion or reads the ACK body.

Fastly accepts about one write per second to each KV item, and the settlement
usually lands well under a second after the attempt's reservation on the same
key, so it can be throttled. When an observed ACK's settlement does not confirm
`stored`, the receiver also writes **`fastly-tick-v1/ack/<id>`**:
`{ "version": 1, "runId": "uptime:slot:60000", "scheduledForMs": 60000 }`. It is
one item per worker, written at most once per slot (`insertIfAbsent`, or CAS over
an older slot's ACK), never over a newer one. Before retrying, retiring or
replacing an attempted pending record whose in-flight deadline has passed, a sweep
reads that worker's ACK record. An exact `runId` and slot match counts as
`acked`: no send, no exhaustion, no `dropped` count, and the current slot's record
converges to the settled form through the usual CAS. The ACK record can only
suppress sends. A missing, unreadable, other-slot or out-of-budget ACK record
leaves ordinary recovery unchanged, so the worst case is the duplicate delivery
the worker contract already allows. A malformed one fails closed like other
persisted state.

At most eight active worker records exist for an unchanged registry. Removed IDs
are no longer read and their records are left for operator cleanup; continuously
inventing new IDs is not a supported retention policy. The application stores no
per-run history. No delete or unconditional write is used in the receiver.

## Bounds and verification

One sweep performs at most one registry read, two delivery reads, two first-attempt
conditional writes, two sends, two settlement reads and two settlement CAS writes,
plus up to two ACK-record reads before deciding and, only when a settlement does
not land, two ACK-record reads and two ACK-record writes. Including sweep
coordination, the maximum is ten reads and seven conditional writes; a sweep whose
settlements land needs no ACK-record writes. There are two explicit delivery blocks because Native does not admit
writes/fetches inside read loops; the scan itself is pure and literally capped at
eight. No compiler/runtime/package is patched.

By default admission and preparation for the first send use a 1,500 ms elapsed cutoff. After
a worker fetch, the next candidate can use the remaining time in the same
4,000 ms work budget. The receiver reserves the candidate's full ACK timeout
plus 500 ms for settlement. For a 1,000 ms ACK timeout the cutoff is 2,500 ms
from probe start. The receiver checks before the delivery read, fallback ACK
lookup, reservation and send. An in-progress provider KV wait can cross a cutoff.
The [late first attempt experiment](settings.md#experimental-late-first-attempts)
adds a bounded shorter wait for fresh slot claims in opted-in builds.

Authenticated winner responses expose bounded counts via `x-tick-workers-considered`,
`x-tick-workers-selected`, and `x-tick-sends`, plus `x-tick-registry`. These are
per-request observations, not aggregate telemetry. Schema errors remain explicit
healthy skips with an invalid registry/delivery outcome.

```sh
npm run verify
PULSE_VICEROY_BIN=/absolute/path/to/viceroy npm run test:native
PULSE_VICEROY_BIN=/absolute/path/to/viceroy npm run test:native-registry
PULSE_VICEROY_BIN=/absolute/path/to/viceroy npm run test:native-dispatch-qualification
```

The emitted-Wasm tests cover registry bounds, due/disabled workers, UTC boundaries,
missed windows, rotation, interval edits, corruption, uncertain/stale writes and
ACK settlement races. Native HTTP checks separately exercise populated registry
reads and preparation against Viceroy. Strict FT-03 timeout, transport and absent
ACK-header checks remain failing diagnostics until Pulse is fixed. Deployed
Fastly behavior is not claimed by either local runner.
