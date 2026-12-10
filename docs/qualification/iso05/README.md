# TICK-ISO-05 hosted qualification

Fresh Fastly QA services ran the merged ISO-04 receiver with slot claims, bounded later-sweep retries, and decision tracing. A VCL health check drove the five-second receiver. Eight workers shared a 30-second cadence. The read-only observer sampled durable receipt keys. No guard repairs ran.

| Dec 10, 2026 (UTC) | Durable receipts | Complete eight-worker slots | Longest worker gap |
| --- | ---: | ---: | ---: |
| Full trial, 03:17–03:23 | 84/96 (87.5%) | 9/12 | 3 slots (90 s), workers C and D |
| Uninterrupted comparison, 03:20–03:23 | 48/48 (100%) | 6/6 | 0 slots |

The original warm-up observer received HTTP 400 for its prefix-filtered KV listing. Its replacement listed the store and filtered keys locally. The original supervisor subsequently deactivated the services during the measured window. All three were reactivated. Every missing receipt falls in the three slots around that interruption. The comparison window was selected at 03:19:55 UTC, before it began. All windows are half-open and exclude warm-up.

A seeded legacy pending record for B and its matching ACK survived the trial. The receiver continued claiming new slots. On three measured slots the worker returned 503 after persisting B's first receipt. The cohort produced one worker attempt for each of its 84 receipts, with no same-slot retry for those injected responses. B delivered in both following slots observable before cutoff. The third fell at the end of the window. E also recorded a receipt without a receiver ACK at 03:22:00 UTC. The reason for that missing ACK is unresolved. Claims for C and D in the interruption window had neither receipts nor ACKs.

## Retry and next-slot recovery

A separate B-only trial gave the same receiver a later eligible sweep inside the faulted slot. At 03:28:30 UTC, the worker stored its effect 1.007 s into the slot and withheld the first ACK. Attempt 2 arrived 7.366 s into the same slot with the same invocation ID. The worker returned its existing receipt. The receiver persisted the slot ACK. The next slot produced a new receipt 5.231 s after its boundary and also ACKed. The observer performed status reads only. No manual probe or repair was issued. These callbacks are outside the cohort coverage and CPU windows.

**Disposition.** The hosted evidence supports a longer monitored soak with one supervisor owning shutdown and the repair guard in observation mode. The full trial includes a real supervisor interruption, and the steady comparison covers three minutes. Long-duration liveness and the original canceled soak's cause remain open.

## CPU and evidence scope

| Service | Platform requests | Active CPU (ms) | Active CPU (ms/request) |
| --- | ---: | ---: | ---: |
| Receiver | 91 | 1,548.275 | 17.0140 |
| Worker | 84 | 490.786 | 5.8427 |

Fastly Platform Metrics returned all six minute buckets for each service. The denominator includes all requests to that service in the window. The receiver included tracing, and the QA worker persisted attempt instrumentation. See the per-minute counters and slot census in [hosted-evidence.json](hosted-evidence.json).

The worker's application effect is one conditional receipt insert per stable invocation ID. A separate key records arrival time for each observed attempt number. All 84 measured attempt records arrived within their target slot. Repeated callbacks with an identical invocation ID and attempt number share an audit key, so the census alone cannot count those packets. Managed stdout arrived late and some labels were redacted. The durable records establish acceptance and next-slot progress. Sweep-by-sweep attribution is partial.

## Fixture

The receiver used `timingProfile: five-second`, `dispatchEnabled: true`, `traceDecisions: true`, and `slotClaims: true`. The evidence includes both uploaded package digests and Wasm digests. The QA worker used the production invocation validator, accepted test IDs a–h, and withheld B's first ACK whenever the UTC slot timestamp was divisible by 90,000 ms. To reproduce the worker source in a disposable checkout at the recorded revision:

```sh
git apply docs/qualification/iso05/worker.patch
cp worker/index.ts fixtures/worker/src/worker.ts
npm ci
npm run build:worker
```

The recorded receiver and worker artifact digests identify the actual hosted packages. Applying the fixture patch and rebuilding the worker in a clean checkout reproduced the hosted worker Wasm SHA-256. After the supplemental trial all three roles were verified inactive, and two read-only snapshots at least 30 seconds apart showed a stable sweep and stable item counts.

The temporary entry, receiver, worker, and secret store were deleted. The two QA KV stores were retained for independent readback.
