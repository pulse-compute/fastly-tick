# Sweep cadence replay

The exact stalled ISO-04 receiver and the exact hosted LIVE-04 receiver exhibited the same cadence loss. With probes arriving every 5,000 ms and a successful sweep read taking 25 ms, both accepted only 24 of 48 probes. Each read was current and every attempted write committed. Both builds delivered six of eight workers in each slot.

The receiver checks the due time against the clock sampled at probe arrival. It schedules the next sweep from the later claim-start timestamp. A probe that arrives exactly 5,000 ms after the previous probe falls 25 ms before that sweep is due. It returns `not-due` without a CAS. The existing LIVE-04 retry applies to conflicts and therefore does not run on this path.

## Matched arms

All three arms used eight 30-second worker schedules and the exact archived multi-worker Wasm. Each scenario had fresh receiver and worker authorities, an eight-slot window, and the same planned probe times, KV fault schedule, and worker response behavior. This was a Native ABI replay with simulated time, KV, and callback transport. The first two receiver digests match the deployed incident and LIVE-05 packages.

| Scenario | ISO-04 receipts | LIVE-04 receipts | Experimental arrival anchor receipts |
| --- | ---: | ---: | ---: |
| Exact cadence, immediate sweep read | 64/64 | 64/64 | 64/64 |
| Exact cadence, 25 ms sweep read | 48/64 | 48/64 | 64/64 |
| Alternating 5,025 and 4,975 ms arrivals, 25 ms sweep read | 50/64 | 50/64 | 50/64 |
| One omitted probe, otherwise ideal | 64/64 | 64/64 | 64/64 |
| One definite CAS conflict, otherwise ideal | 64/64 | 64/64 | 64/64 |
| One sweep CAS commits but takes 1,500 ms, otherwise ideal | 62/64 | 62/64 | 62/64 |

Claims, receipts and receiver ACKs matched in every arm. There were no second attempts. The omitted probe has no arrival or CAS record. The rejected write has an arrival and condition with an unchanged generation. The late commit has an advancing generation, `claimed-too-late`, and no dispatch from that request. These controls distinguish three paths that can be invisible in a receipt-only report.

The experimental build calculates the next due time as `clock.unixEpochMs + resolutionMs` after both the initial claim and the bounded retry. That removes the claim-read offset at an exact cadence. Alternating jitter still causes `not-due` decisions and incomplete worker slots, so the experiment is insufficient as a production fix. It has no shipping code change.

**Disposition:** Tick's timing policy can cause missed slots under healthy KV operation. It reproduces intermittent or recurring capacity loss, while the original hours-long frozen sweep remains unattributed. A hosted matched run with protected QA access and a working decision sink is still required to attribute the hosted misses. Capture actual autonomous trigger arrivals independently of the receiver, the due time and returned write outcome for each arrival, and invocation IDs for downstream claims, receipts and ACKs. Confirm capture by joining those records during warm-up before qualifying a hosted run.

## Reproduce

Use `npm ci` and `npm run build` to initialize the ABI harness. Extract both packages from the archived LIVE-00 bundle. Build LIVE-04 at `ec39e00` using `scripts/build-profile.mjs` with `timingProfile: "five-second"`, `dispatchEnabled: true`, `traceDecisions: true` and `slotClaims: true`. In a separate local checkout, make the two next-due assignments described above, then build with the same profile.

```sh
unzip -p "$LIVE00_ZIP" packages/worker.tar.gz | tar -xzO pkg/bin/main.wasm > worker.wasm
unzip -p "$LIVE00_ZIP" packages/receiver.tar.gz | tar -xzO pkg/bin/main.wasm > incident.wasm
node test/sweep-cadence-replay.mjs worker.wasm incident.wasm live04.wasm arrival-anchor.wasm > replay.json
```

[Per-probe decisions and per-worker outcomes (gzip JSON)](sweep-cadence.json.gz)
