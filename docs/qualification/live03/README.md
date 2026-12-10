# TICK-LIVE-03 · Frozen sweep comparison

The captured overdue sweep advanced on the pre-ISO receiver, the receiver from the stalled soak, and the current traced receiver. Three separately injected conditions reproduced the combination of HTTP 200, a frozen sweep, and no worker receipts on **all three builds**. The failing soak did not capture a request-level admission decision at onset, so these results establish possible mechanisms. Attribution to a particular mechanism or release remains open.

## Matched Wasm replay

Each run starts with independent receiver and worker stores. The sweep has version 1, due time 1796877120197, rotation 726, next worker index 6, and generation 1796877115298049 from the LIVE-00 strong readback. The fixture includes the captured eight-worker registry and starts with empty delivery and receipt histories. All builds use five-second admission, the same test clock, authenticated GET requests to `/__tick/probe` tagged `healthcheck`, the same named backend, and the archived QA worker Wasm. That worker stores receipts and returns its actual ACK headers. The ABI host supplies the clock, KV authority and transport.

Each row below gives the observed result **per build**. The clean control spans 45 minutes of simulated time. Each injected condition spans one simulated minute. Release probes are excluded from the counts.

| Condition | Requests | Sweep advances | Distinct receipts / opportunities | Observed admission |
|---|---:|---:|---:|---|
| Fresh reads and writes | 540 | 540 | 720/720 | Admitted |
| Two real receiver invocations racing each sweep under the ABI host | 24 | 12 | 16/16 | One stored, one conflict per pair |
| Same overdue payload returned with a stale generation | 12 | 0 | 0/16 | CAS conflict |
| Fresh read, injected conflict at conditional write | 12 | 0 | 0/16 | CAS conflict |
| Sweep read delayed 1,500 ms | 12 | 0 | 0/16 | Budget exhausted before CAS |
| Sweep write completion delayed 1,500 ms | 12 | 12 | 0/16 | Stored, then claimed too late |

The stale-read case uses a synthetic prior generation. The write-conflict case injects a provider return code without a competing write. In the paired race, another receiver actually wins the CAS and advances the shared sweep. A losing request alone therefore gives insufficient evidence for a global stall. The late-write case also loses all receipts, but its advancing sweep differs from the incident. After each injection ended, the first ordinary eligible probe advanced the sweep and received two worker ACKs.

The pre-ISO control was rebuilt from `03e89ef` with its legacy worker keys. The incident receiver was extracted from the verified LIVE-00 package. The current receiver came from the LIVE-01 QA build; LIVE-02 changed the external observer only. Both recent builds have slot claims and decision tracing enabled. See the recorded digests in the evidence. The pre-ISO control is a source baseline, not the separately time-fenced binary from the older canceled soak.

## Hosted admission check

On December 10, 2026, the incident and current packages each received two authenticated healthcheck-tagged GETs on a fresh Fastly receiver with its own sweep store, eight-worker registry, QA worker service and receipt store. Each receiver started from the captured sweep **value**; Fastly assigned the new KV generation. Both probes in both arms returned HTTP 200 and `admitted`. Strong readbacks confirmed rotation 726 → 728 → 730 and advancing due times.

| Receiver | Sends and ACKs per probe | Durable claims / receipts / ACK keys | Second probe registry result |
|---|---|---:|---|
| Incident | 2, then 2 | 4 / 4 / 4 | ready |
| Current | 2, then 1 | 3 / 3 / 3 | budget-exhausted |

All recorded sends were acknowledged. The current receiver's second probe exhausted a downstream preparation budget **after winning the sweep**. That partial dispatch gives a different durable signature from the frozen shared sweep. Two probes per arm do not establish a throughput difference between builds. These probes were issued by the harness and used a direct named TLS backend to the worker. The autonomous VCL clock and the live stalled stores were outside this trial. Fault injection ran only in the ABI host.

[Hosted response headers, sweep readbacks and durable keys](hosted.json) · [Per-request Wasm replay evidence (gzip JSON)](wasm-replay.json.gz)

## Reproduce

From the application checkout, install the locked dependencies and run `npm run build` to initialize the existing ABI harness. Extract the worker and incident receiver from the LIVE-00 bundle:

```sh
unzip -p "$LIVE00_ZIP" packages/worker.tar.gz | tar -xzO pkg/bin/main.wasm > live00-worker.wasm
unzip -p "$LIVE00_ZIP" packages/receiver.tar.gz | tar -xzO pkg/bin/main.wasm > live00-receiver.wasm
node test/live03-replay.mjs live00-receiver.wasm live00-worker.wasm > incident.json
```

Build the current receiver at `cb735ee` using `scripts/build-profile.mjs CONFIG.json NEW_DIRECTORY` with `{"timingProfile":"five-second","dispatchEnabled":true,"traceDecisions":true,"slotClaims":true}`. Build the legacy checkout at `03e89ef` with `{"timingProfile":"five-second","dispatchEnabled":true}`. Use the same replay command for each resulting `dist/bin/main.wasm`.

The replay exits on an unexpected HTTP outcome, CAS condition, sweep transition, receipt count, or recovery result. JSON output records the before/after sweep time and generation, observed write condition, admission response, sends, ACKs, and any matching stdout trace for each request. Peer requests in the race are nested under their contender. Older builds lack the admission trace. Short worker IDs can mask labels on stdout. The returned admission header and KV readback remain independently available.

The 45-minute control exercises application logic under a synthetic clock. It does not simulate Fastly's distribution of reads across POPs, provider quotas, actual KV latency, or autonomous health-check scheduling.
