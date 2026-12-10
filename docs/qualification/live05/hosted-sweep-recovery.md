# Hosted overdue sweep recovery

On December 10, 2026, a controlled stale first observation froze the pre-fix receiver for all 12 probes on Fastly QA. The receiver with [PR #47](https://github.com/pulse-compute/fastly-tick/pull/47) advanced eight times and durably delivered 14 of 16 worker opportunities under the same injected condition.

| Window UTC | Receiver | Admitted / probes | Sweep rotation | Receipts / opportunities | All eight | Claims | Durable ACKs |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 20:00:30–20:02:00, ordinary reads | LIVE-04 | 11/18 | 4 → 26 | 21/24 | 1/3 | 21 | 20 |
| 20:00:30–20:02:00, ordinary reads | Fresh-cursor retry | 11/18 | 4 → 26 | 22/24 | 2/3 | 22 | 21 |
| 20:03:00–20:04:00, stale first read | LIVE-04 | 0/12 | 4 → 4 | 0/16 | 0/2 | 0 | 0 |
| 20:03:00–20:04:00, stale first read | Fresh-cursor retry | 8/12 | 4 → 20 | 14/16 | 1/2 | 14 | 14 |

The runner issued paired probes every five seconds. Actual arrivals were jittered. Both arms used their own Fastly receiver, worker, and KV stores, the same eight-worker 30-second registry, and the archived LIVE-00 worker Wasm. The receivers derive from LIVE-04 and PR #47, respectively, with identical QA-only instrumentation. The authenticated QA switch reads an older cursor and a different generation from a dedicated KV fixture key on the first lookup. Both the initial CAS and any retry operate against the real sweep key with Fastly's conditional write authority. The runner injected the first read only and supplied the probes directly. The autonomous VCL trigger was outside the experiment.

## What kept the sweep from advancing

- The control's initial CAS failed on every stale probe. Each request reread the still-overdue current cursor and stopped. Strong readback returned rotation 4 and the same generation through the end of the phase. Every probe returned HTTP 200.
- The patched arm confirmed eight retry writes. Three losing requests reread a deadline still in the future at arrival. One attempted a second CAS and lost the race. The last winning sweep advanced rotation but reported registry `budget-exhausted` and sent zero workers. Workers c and d missed that final slot.
- The ordinary phase had six `not-due` results on the control and seven on the patch. Its first two control probes arrived one millisecond apart and one won the CAS. The ordinary-arm receipt difference is within a single send on a three-slot run.

All 60 responses contained admission trace fields and all 60 post-response sweep reads succeeded. Independent KV listings agreed on the measured keys. Both arms recorded zero second attempts. All four services were verified inactive after the run. Both evidence stores per arm were preserved.

## Active CPU

| Phase | Receiver build | Receiver ms/request | Worker ms/request |
| --- | --- | ---: | ---: |
| Ordinary reads | LIVE-04 | 11.3207 | 3.0988 |
| Ordinary reads | Fresh-cursor retry | 14.2549 | 2.9436 |
| Stale first read | LIVE-04 | 3.8917 | Unavailable |
| Stale first read | Fresh-cursor retry | 15.0105 | 2.8879 |

The metrics cover the one full minute bucket inside each phase, starting at 20:01 and 20:03 UTC respectively. Values are active Compute CPU divided by returned requests. Fastly returned no worker bucket for the control during the stale phase. CPU comparisons are descriptive for this short run.

**Disposition:** The changed-cursor recovery works against real hosted KV for the injected failure. The trial also reproduced a remaining loss after a successful sweep advance. The original pause’s first read and CAS outcome remain unknown.

[Hosted observations and durable slot census (gzip JSON)](hosted-sweep-recovery.json.gz)
