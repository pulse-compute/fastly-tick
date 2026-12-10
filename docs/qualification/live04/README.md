# TICK-LIVE-04 · Overdue sweep recovery

The receiver retries one definite CAS conflict when a full cadence has passed since the sweep came due. In the stale-generation replay the previous receiver returned `conflict` on the recovery probe. The new receiver read the current generation and advanced on that same probe. The production stall remains unattributed.

## Recovery evidence

The Native ABI harness drove the authenticated health-check route at five-second intervals against the captured LIVE-00 sweep and eight-worker registry. Each trial used independent receiver and worker stores. The archived soak worker executed its actual receipt and ACK logic. The clock, transport and conditional KV authority were simulated.

| Fault held for 12 probes | How the fault cleared | First recovered slot, durable receipts / ACK keys |
| --- | --- | --- |
| Stale generation on every sweep read | Fresh read after the first CAS conflict in the recovery probe | 8/8 |
| Definite conflict on every sweep write | Second CAS in the recovery probe could commit | 8/8 |
| Sweep read took the entire 1,500 ms budget | Read returned within budget on the following heartbeat | 8/8 |

All 12 faulted probes in each trial left the captured generation intact and sent zero callbacks. The harness cleared the injected fault without changing persisted state or adding a manual probe. Each first recovery slot had eight first-attempt claims, eight sends, eight receipts, and eight receiver ACK keys. Every duplicate delivered directly to the worker returned the matching ACK and preserved the original receipt generation. Five overlapping probe pairs per trial each produced one sweep advance. Expired slots had no receipts.

[Replay output and Wasm digests](recovery.json) · [Admission rules and timing limits](../../admission.md)

## Reproduce

Run `npm ci` and `npm run build` from the checkout. Build a receiver with the following configuration and extract the worker from the archived LIVE-00 evidence package.

```sh
echo '{"timingProfile":"five-second","dispatchEnabled":true,"slotClaims":true,"traceDecisions":true}' > /tmp/live04-settings.json
node scripts/build-profile.mjs /tmp/live04-settings.json /tmp/live04-receiver
unzip -p "$LIVE00_ZIP" packages/worker.tar.gz | tar -xzO pkg/bin/main.wasm > /tmp/live04-worker.wasm
node test/live04-recovery.mjs /tmp/live04-receiver/dist/bin/main.wasm /tmp/live04-worker.wasm
```

`npm run verify` also exercises the retry bound, legacy cursors, generation width, concurrent winners, uncertain commits and the admission deadline using the packaged receiver. The two-hour hosted qualification belongs to TICK-LIVE-05.
