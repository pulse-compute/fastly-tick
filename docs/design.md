# Fastly Tick production design

Fastly Tick is designed for production workers that need periodic opportunities to do durable work on Fastly. A VCL backend health check supplies the heartbeat. A small Pulse Native Wasm receiver uses Fastly KV to decide whether a sweep is due and which worker attempts it can send. The worker owns execution from the moment it durably accepts an invocation.

A good fit is a worker that can wake up, inspect its own queue or checkpoint, and safely see the same invocation twice. A workload that must run every wall-clock slot or finish by a deadline needs stronger scheduling guarantees.

## One entry, two origins

For a deployment that should sustain its own trigger traffic, use one dedicated VCL entry hostname with two fixed origins. Attach the health check to the **direct receiver origin**. Configure the receiver's worker backend to call the **entry**. There, VCL passes the worker POST to the **direct worker origin**. The worker's ACK travels back on that same request.

```mermaid
sequenceDiagram
    participant E as VCL entry
    participant R as Receiver
    participant K as Tick KV
    participant W as Worker
    E->>R: Periodic backend health check
    R->>K: Claim due sweep and reserve attempt
    opt Confirmed reservation and time remaining
        R->>E: POST /__tick/run
        E->>W: Pass to fixed worker origin
        W->>W: Durably accept invocation
        W-->>E: 202 with invocation ID
        E-->>R: Forward ACK
        R->>K: Record acceptance
    end
    R-->>E: Probe response
```

The worker POST brings ordinary traffic back to the service that owns the health check. That is the flywheel. The next heartbeat still comes from Fastly's health checker. A quiet registry, a stopped clock, or disabled dispatch can leave the entry without worker traffic. Initial warm-up and a way to observe and restart the clock are part of operating it. [Routing and warm-up](trigger.md#recommended-production-routing)

## What authorizes a send

| Decision | Authority and failure behavior |
| --- | --- |
| May a sweep run? | After probe authentication, read the shared sweep record. Insert if absent or compare-and-swap (CAS) the exact generation when due. Only a confirmed write within budget admits the sweep. Another site can observe the same due time and lose the claim. |
| Which slot is eligible? | Validate the registry, then consider up to two enabled candidates from a rotating start across at most eight entries. Only the latest UTC slot for each worker is eligible. Missed slots are never backfilled. |
| May this attempt leave the receiver? | Conditionally reserve the worker's delivery record with its stable invocation ID, attempt number and lease. A conflict, uncertain reservation or invalid delivery record grants no send. Dispatch also requires a compiled destination, a worker credential and remaining time. |
| What closes delivery? | A worker authenticates the request, takes durable responsibility and returns a timely 202 echoing the exact invocation ID. The receiver conditionally settles the delivery. If settlement is unconfirmed, it can record the ACK under a separate bounded key for that worker. A matching ACK suppresses a resend. |
| Who recovers after interruption? | A later admitted sweep can retry the same ID after the lease and retry deadline, within the current slot and attempt limit. A lost ACK can produce a duplicate. Workers deduplicate and track their own completion. An opt-in same-heartbeat retry needs a new confirmed reservation and fits inside the same two-send budget. |

The sweep, per-worker delivery and fallback ACK records have fixed key names. The receiver fails closed on corrupt scheduling state. Reading a plausible value after an uncertain reservation never authorizes a send. The worker's own receipt bridges the failure where it accepted work but the receiver never recorded the ACK. [Admission](admission.md) · [Registry](registry.md) · [Redelivery](redelivery.md) · [Worker contract](worker.md)

## Operating envelope and evidence

The standard build uses a 15-second sweep. A five-second profile is available when the trigger and receiver are configured together. Both have a four-second work budget and default dispatch off. Elapsed-time checks stop new work. An in-progress KV hostcall can outlast the probe timeout. Multiple initialized sites and multiple addresses for the receiver can multiply authenticated requests and reads even when only one sweep wins. Measure probe volume, admitted sweeps and accepted slots separately. [Settings](settings.md) · [Fastly health-check mechanics](https://www.fastly.com/documentation/guides/concepts/healthcheck/)

For liveness, look for both an advancing sweep and newer durably accepted worker slots. A healthy probe, one old ACK or missing logs cannot establish either trend. If the sweep stops advancing, investigate routing and warm-up. If the sweep advances while a worker stays stuck, inspect its registry entry, attempts and lease before considering the guarded repair. [Operations and repair](operations.md#worker-delivery-stall-guard)

A hosted five-second trial exercised contention, lost and delayed ACKs, redeploy and guarded recovery. Its three-minute observation after warm-up establishes a bounded sample. Multi-day idle behavior, executing-site coverage, the cost of your fan-out and a hard upper bound under slow KV remain open. The rotation and fallback ACK regressions were exercised against emitted Wasm with a multi-worker rotation fixture and an injected per-key write limiter. Qualify the actual entry, origins and build together before relying on them. [Hosted qualification](https://github.com/pulse-compute/fastly-tick/pull/27) · [Rotation and ACK regression coverage](https://github.com/pulse-compute/fastly-tick/pull/28)
