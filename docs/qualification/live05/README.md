# TICK-LIVE-05 hosted qualification

**Two-hour delivery result:** The LIVE-04 receiver produced 1,917 unique durable receipts in 1,920 worker opportunities (99.84%). All eight workers delivered in 238 of 240 slots. Each affected worker delivered again in the next slot. The second hour produced 960/960 receipts.

The fixed window for `qa-tick-live05-3bd309d6` ran from 06:50 through 08:50 UTC (end exclusive) on December 10, 2026. The VCL health check ran on a five-second cadence and workers a–h had 30-second slots. Warm-up, including the single manual bootstrap probe, was excluded. Two paginated KV listings using different page sizes agreed on the measured keys.

| Worker | Receipts / slots | Missing slot start (UTC) | Longest consecutive gap |
| --- | ---: | --- | ---: |
| a, b | 239/240 each | 07:18:30 | 1 slot each |
| d | 239/240 | 06:53:30 | 1 slot |
| c, e, f, g, h | 240/240 each | None | 0 |

The census found **1,918 claims, 1,916 receiver ACK keys and zero audited second attempts**. Worker d's missed slot and worker a's missed slot had no claim. Worker b had a claim without a receipt at 07:18:30. Worker h had a receipt without a receiver ACK key at 08:21:30. The captured admission trace did not coincide with these events. Their causes remain unknown.

## Sweep and observer coverage

The independent read-only observer recorded 22 of 480 expected heartbeats. Twenty had both read results, two were incomplete, and 458 were absent. The longest observed unchanged overdue sweep was 0 seconds across 18 adjacent valid read pairs. The full-window maximum is unknown.

The observer stopped after the 06:52:15 heartbeat, which had no results. It resumed at 07:48:30 and stopped again after the incomplete 07:51:30 heartbeat. No later sample exists before the 08:50 cutoff. The guard recorded zero repairs. Durable worker receipts cover both interruptions. Managed stdout initially returned HTTP 403 and supplied only one matching in-window health-check admission line.

## Active CPU

| Compute service | Requests | Active CPU ms | Weighted ms/request | Minute buckets |
| --- | ---: | ---: | ---: | ---: |
| Receiver | 2,196 | 20,745.338 | 9.4469 | 120/120 |
| Worker | 1,917 | 5,427.970 | 2.8315 | 120/120 |

**Verdict:** The durable evidence shows two-hour delivery without a consecutive worker-slot miss. Sweep continuity is inconclusive because of the observer interruptions. Closeout verified that the isolated entry, receiver and worker were inactive and retained both evidence stores.

[Final census, observer ledger and minute counters (gzip JSON)](final.json.gz) · [Receiver build, hosted package hashes and warm-up evidence](startup.json)

[Follow-up sweep cadence replay](sweep-cadence.md) reproduces a scheduler timing loss shared by the incident and LIVE-04 builds under healthy simulated KV.

[Hosted recovery follow-up](hosted-sweep-recovery.md) tests the fresh-cursor retry against Fastly KV under a controlled stale-first-read fault.
