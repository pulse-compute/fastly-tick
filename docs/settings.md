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
| Receiver KV budget | 1,500 | 1,500 |
| Worker backend first-byte timeout | 1,000 | 3,000 |
| Maximum worker ACK deadline | 1,000 | 1,000 |

The default profile is `standard`. Both profiles default dispatch off. The authenticated status route reports the executing build's `timingProfile`, `dispatch` switch and time budgets. A registry entry can pause its worker independently. Terraform activation selects which service version serves.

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

## Legacy same-heartbeat retry

With the legacy layout, set `sameHeartbeatRetry: true` on an individual worker to permit a second attempt during one admitted sweep. Omission or false uses later-sweep redelivery. The receiver considers this option on attempt one, when the worker is the only enabled candidate and its attempt limit permits a second send. It retains the original ACK deadline. When time permits it can wait for absent headers through the first attempt's lease deadline. An early rejection or transport error can leave the retry for a later sweep.

A second send requires the original lease to have elapsed, enough time for the ACK within the current slot and work budget, and a confirmed conditional reservation for the same invocation. Contention or an uncertain reservation ends the retry. A second transport failure leaves the new claim available for normal recovery after its lease. The two-send limit applies to the entire sweep.
