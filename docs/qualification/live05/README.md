# TICK-LIVE-05 hosted qualification

**In progress.** The fixed measurement window for `qa-tick-live05-3bd309d6` is December 10, 2026, 06:50–08:50 UTC. Qualification requires the full two hours of evidence.

| Setting | Value |
| --- | --- |
| Receiver | Merged LIVE-04 at `ec39e00`, slot claims and decision tracing enabled |
| Trigger | Autonomous VCL health checks every 5 seconds |
| Cohort | Workers a–h, one eligible slot per worker every 30 seconds |
| Measured denominator | 240 completed slots, 1,920 worker opportunities |
| Guard | Independent, read-only sweep and receipt observations every 15 seconds |

The hosted receiver and worker package hashes were checked against the uploaded bytes. Before measurement, one manual bootstrap request returned two matching ACKs. All eight workers produced durable warm-up receipts. The registry and the two-hour end time were fixed before activation. [Build and startup evidence](startup.json)

## Reading the result

Count receipt, claim, ACK and second-attempt keys separately over the half-open interval. Follow all pages and filter keys locally. A slot counts as complete when all eight distinct worker receipts exist. Record the longest contiguous receipt gap separately for each worker, including gaps at the start and end.

For the sweep, measure elapsed time between consecutive successful observer reads with the same overdue due time and generation. Record the longest observed interval. Gaps in observer heartbeats or failed reads break continuity. Fifteen-second samples can miss shorter stalls. Inspect managed stdout around multi-slot gaps when available. The receiver log tail returned HTTP 403 during startup. An overdue sweep alone cannot establish which admission branch ran.

For each Compute service, divide the sum of active execution milliseconds by the sum of requests in the minute buckets Fastly actually returns. Report bucket coverage and keep the receiver and worker denominators separate. After the window, verify all three services are inactive and retain both evidence stores. Any unexplained multi-slot stall keeps the next 24-hour soak on hold.
