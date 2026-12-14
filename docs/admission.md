# FT-02 — conditional sweep admission

The receiver uses generation-conditional KV writes to arbitrate competing health checks. A [hosted five-second trial](https://github.com/pulse-compute/fastly-tick/pull/27) observed one admission, send and ACK across eight overlapping requests. Receiver execution locations were unavailable.

## State and control flow

Attach one KV store to the receiver using resource-link name **`tick_state`**.
The app namespace `tick` maps to that link in `.pulse/config.ts`. All receiver
versions and instances coordinating this scheduler must use the same store and
key. The app owns **`fastly-tick-v1/sweep`**; do not share it with another writer,
delete it between requests, or add a TTL.

Its minimum application value is `{ version: 1, nextSweepAtMs: <integer UTC ms> }`, wrapped
in Pulse's conditional KV wire format by the provider. Leave the key absent on
first use. Do not manually seed unwrapped JSON. The schema validates object and
numeric types; the handler validates version, integer range, and due time.
Unknown/corrupt state skips without repair or overwrite.

| Step | Behavior |
| --- | --- |
| Authenticate | Missing, wrong, empty, duplicate, or excessive headers return 401 before KV |
| Select PoP | `all` participates; any other static mode skips before KV while identity is unavailable |
| Sample time | An unavailable clock skips before KV |
| Read versioned state | Failed read skips; a future timestamp skips without a write |
| Claim | Absent state uses `insertIfAbsent`; due state uses `compareAndSwap` with the exact opaque generation |
| Confirm | Only `stored`, followed by a valid in-budget clock sample, reaches `admitted` |

Ordinary admission uses one versioned read and at most one conditional mutation.
When an existing sweep is overdue by at least one full resolution at probe arrival
and its CAS returns a definite conflict, the receiver can read the sweep once more.
If the reread passes validation and its deadline was due at probe arrival, the
receiver can attempt one CAS with that record's generation. It uses the reread
cursor for both the next rotation and this sweep's worker selection. A peer
that advanced the deadline past probe arrival leaves this probe with a conflict.
An invalid reread skips with `invalid-state`. The one-retry limit bounds work
when reads stay stale. Creation conflicts and uncertain writes skip recovery.

The receiver checks the configured KV budget before the extra read, before
the CAS, and after a confirmed write. Each successful write sets `nextSweepAtMs`
to its own claim start time plus the configured resolution.
The `standard` build uses a 15,000ms resolution. The `five-second` build
uses 5,000ms. Both default to a 1,500 ms KV elapsed-time fence. The
[five-second isolation build](settings.md#experimental-late-first-attempts)
also accepts 2,000 ms. Select the matching
trigger and receiver [profile](settings.md) when building. A stale read may attempt a claim, but a stale
generation must lose at the write authority. `conflict`, `not-stored`, and
`unknown` never authorize work. Do not infer success by reading back an uncertain
write: another request may have written it.

A request can die after its claim commits. Its sweep remains advanced and that
opportunity is lost; a later heartbeat can claim once the timestamp is due.
An uncertain write can likewise have committed. Never clear or roll it back.
This is best-effort admission, not exactly-once dispatch or an exclusion lease
covering arbitrary work duration. Clock skew can change sweep spacing; stale
reads and conflicts can delay progress. A send also requires a separate
[per-worker reservation](redelivery.md).

## Tracing a stopped sweep

Build an isolated receiver with `traceDecisions: true` and collect Compute stdout.
Filter for `fastly_tick.admission`. A probe line records its own admission decision,
so overlapping requests can be inspected individually even when their timestamps match.
The status route emits `exit=outside-admission`. A rejected probe records the
authentication outcome before it reaches KV. The probe kind is a caller-supplied label.

| Trace fields | Interpretation |
| --- | --- |
| `atMs`, `observedNextMs`, `due` | Receiver clock, due time from the sweep read, and scheduling decision. A missing time uses −1. |
| `read`, `generationTag` | Versioned read result and the low 24 bits of a found generation in hexadecimal. Tags can collide. |
| `write`, `result` | Conditional insert or CAS and its returned result. An unattempted write and a conflict identify different exits. |
| `admission`, `exit`, `sends`, `elapsedMs` | Admission and terminal dispatch outcome, sends and elapsed receiver time when measured. Early or schema-error exits carry only the fields available there. |

For example, an overdue sweep with `due=yes write=cas result=conflict` observed
a losing conditional write. With `due=yes write=unattempted exit=budget-exhausted`,
the receiver stopped before attempting the write. If admission succeeded, inspect
`registry` and the existing per-worker decision events for reservation outcomes.
A `fastly_tick.sweep_recheck` line records the second read after a confirmed
conflict. On the admission line, `write=cas-retry` means the second CAS ran, and
`result` describes that attempt. The generation tag describes the initial read.
If the recheck stops before a second write, the original CAS conflict remains the
admission outcome. A missing log line leaves that request unattributed.

## Trusted PoP identity is deferred

The pinned Pulse context exposes no execution-location/environment accessor, and
its Native provider has no executing-PoP hostcall mapping. `ctx.config.get()` is
Config Store, not runtime environment metadata. The supported default is
`popMode = 'all'`. An operator changing it to `allowlist` currently makes every
authenticated request skip with `pop-unavailable`; there is no working allowlist
configuration to populate yet. Receiver PoP observations remain `null`.

Caller headers such as `fastly-pop`, `x-tick-pop`, and `x-served-by` never select
a participant. The test builds a separate filtering-mode Wasm and verifies even
forged location headers cause zero KV calls.

## Inspecting a probe without logs

Authenticated application outcomes return `200 healthy`, `Cache-Control: no-store`,
and `x-tick-admission`. `admitted` is the sole authorization outcome. Only that
outcome includes `x-tick-next-sweep-at-ms`, identifying the committed timestamp.
Skips include `not-due`, `pop-unavailable`, `clock-unavailable`, `read-failed`,
`invalid-state`, `conflict`, `not-stored`, `unknown`, `budget-exhausted`,
`claimed-too-late`, and `invalid-settings`. No storage generation or token is
returned. These headers support inspection independently of stdout delivery;
a caller-supplied probe kind remains descriptive only.

## Provider timing limitation

**The five-second health-check timeout is not yet guaranteed during slow KV.**
The pinned provider fixes each KV effect timeout at 10 seconds and exposes no
per-effect timeout option. A whole-request `fastly.maxDurationMs` is not a healthy
skip solution: expiry returns a terminal 504 before application continuation.
The app therefore does not configure it as a pretend KV budget.

Elapsed-time checks after the read and after a confirmed write prevent starting
more work after the configured admission budget or a backwards clock sample. They cannot
interrupt an already pending hostcall. A late read never starts a claim; a late
confirmed write remains committed but does not admit work. Ordinary returned KV
errors produce a healthy skip, possibly after the trigger has already timed out.
Pulse needs a supported bounded KV deadline that returns an outcome before the
health-check reserve is exhausted. Resolve and validate this before production
relies on the current five-second health-check budget. No compiler/provider
or generated-Wasm patch is included here.

## Validation and hosted contention

```sh
npm run verify
PULSE_VICEROY_BIN=/absolute/path/to/viceroy npm run test:native
PULSE_VICEROY_BIN=/absolute/path/to/viceroy npm run test:native-admission
```

`test:admission` runs the **actual emitted Wasm** with an injected Fastly ABI and
shared atomic authority. It checks stale-observation contention, full-width
generations, malformed data, failures before and after remote commit, elapsed
fences, and crash recovery. Deterministic stale reads model competing snapshots;
they do not prove Fastly's backend implementation. `test:native-admission` uses
concurrent HTTP requests and fresh real Viceroy stores for create and CAS. It
retains strict one-winner assertions and fails on duplicate winners. This local
diagnostic is nonblocking under the owner's disposition; do not weaken its
assertions or reinterpret its raw failures as passing semantics.

Implementation run on 2026-10-09: `verify` passed (5 setup tests, 10 canonical
fixtures, 13 injected-ABI admission tests); Viceroy 0.21.1 passed 11 HTTP cases.
One strict 16-request Viceroy create burst **failed**: 2 admitted, 4 conflicts,
10 not-due. Its CAS burst had 1 admitted, 3 conflicts, 12 not-due. A final replay
after a source-comment edit produced one winner in each burst. All responses
were healthy. The intermittent duplicate remains a documented, nonblocking
Viceroy discrepancy; a passing replay cannot erase it or prove deployed behavior.
Keep the assertions intact; no timestamp-only substitute or retry workaround is
valid. The final Native artifact is 109,164 bytes, SHA-256
`311fe9e8de4a62940a4f8b49dba34f607a3a03165885996f05dd8cef35fba799`.

Fastly documents [generation-conditional modifications](https://www.fastly.com/documentation/reference/api/services/resources/kv-store-item/)
and [eventually consistent edge data](https://www.fastly.com/documentation/guides/compute/edge-data-storage/about-edge-data-stores/).
These justify using a conditional mutation instead of trusting a read. They are
not a measurement of this app's deployed cross-location coordination. The pinned
Pulse project also records [Viceroy CAS discrepancies](https://github.com/pulse-compute/pulse/blob/main/wasm/test/kv/K4.md).
A local passing schedule cannot erase those discrepancies or qualify live scope.

For the deployed trial, use an isolated receiver and store shared by its instances,
with the trigger disabled during the controlled burst. Record the artifact hash,
service version, store binding, and independently verified execution locations.
Run concurrent authenticated probes while the key is absent, then again once the
persisted timestamp is due. Repeat from multiple execution locations against the
same key. Collect HTTP admission headers, then inspect persisted state after each
burst. Require one confirmed winner per due sweep; zero winners is inconclusive,
not a passing race. Any duplicate winner stops dependent dispatch work. Do not
use a caller-supplied location tag as evidence of where a request executed.

The FT-02 implementation run above is historical. The later hosted overlap test is recorded in [the qualification results](https://github.com/pulse-compute/fastly-tick/pull/27). A universal bound for slow KV and independently verified cross-site contention remain open.

FT-04 adds an optional bounded `nextWorkerIndex` to the version-one sweep value,
and a later change adds an optional `rotation` counter (0–839) that is
authoritative when present while `nextWorkerIndex` mirrors it modulo eight.
Old values upgrade through their normal conditional claim. Registry scheduling
begins only after confirmed admission; see [registry and slot policy](registry.md).
