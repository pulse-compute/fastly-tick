# Trigger routing and warm-up

## Recommended production routing

Use one dedicated VCL hostname, for example `tick.example.com`, as the entry for the trigger and worker traffic. Give each origin its own DNS name and valid TLS certificate. Configure each static backend's address, Host override, TLS SNI and certificate name to match the next hop. The receiver and worker origin names must resolve to their own services.

| Caller and destination | Method and path | Handling |
| --- | --- | --- |
| Operator → entry | `GET /__tick/warm` | Return a small synthetic 200 at VCL. This route requires no secret and does no worker or receiver work. |
| Operator → entry | `GET /__tick/status` | Pass uncached to `receiver.example.com`. Forward the supplied probe token and optional worker selector. The receiver authenticates the request. |
| VCL backend health checker → receiver origin | `GET /__tick/probe` | Configure the probe on the direct receiver backend with the dedicated probe token, the `healthcheck` kind header and expected status 200. This request bypasses the entry's client routes. |
| Receiver → entry → worker origin | `POST /__tick/run` | Pass uncached to `worker.example.com`. Preserve the body, worker bearer credential, invocation headers and the worker's response status and ACK header. The worker authenticates and deduplicates. |
| Any other host, method or path at the entry | Any | Return 404 locally, including for a client request to `/__tick/probe`. |

Implement the pass rules in the entry's receive VCL before any default backend selection. Match the configured Host, method and exact URL path. Never inject a probe or worker credential into client requests. Strip the probe token on the worker route and the worker Authorization header on the status route. Forward no rejected request to an origin.

For this topology, set the fixed worker fetch URL in `src/index.ts` and its static binding in `.pulse/config.ts` to the entry hostname. Point the receiver's named `uptime` backend at that entry. On the entry, the worker backend must point to the **direct worker origin**. Pointing it back at the entry would loop. A deployment can keep the receiver and worker origin names addressable for direct diagnostics under their existing authentication requirements.

The [Terraform module](terraform.md) installs both origins and these routes with `shared_entry = true`. Its default and the standalone script below retain direct dispatch. If a different system owns the entry, configure the same routes there and keep only one intended health check active.

Before starting a shared-entry qualification, read back the **active** receiver's `uptime` backend. Its address, Host override, SNI and certificate hostname must all match the entry. Check that the entry has two distinct origins, with a health check only on the receiver. Reject a direct-to-worker binding even if the bootstrap produces a valid ACK. That ACK proves worker reachability but says nothing about traffic returning to the entry.

## Verifying the flywheel

1. With dispatch off, smoke the direct authenticated receiver and confirm the entry's synthetic warm route, protected status, and 404 for a client probe. An unauthenticated worker POST must be rejected by the worker. Warm the entry once per available vantage point.
2. Watch receiver stdout for healthcheck-tagged arrivals and compare multiple direct status samples for advancing sweep deadlines. A direct manual probe can claim work and confound the observation. Status reads through the entry also generate traffic there.
3. With a reviewed dispatch-enabled build and one eligible worker, correlate a receiver send, a worker POST through the entry and a newer durably ACKed slot. Stop manual entry traffic, observe additional slots and repeat after redeploy. If the clock goes quiet, warm the entry once and verify both sweep and worker progress.
4. For an unattended qualification, observe beyond one hour after the last manual entry request. Record entry request counts, receiver arrivals, sweep advances, worker receipts and durable ACKs separately. A previous direct-worker trial went quiet near that boundary. The timing alone does not identify the cause. Keep status reads off the entry during measurement.
5. To measure truly idle behavior, run a separate multi-day observation with dispatch off and no requests to the entry after initial warm-up. Use receiver logs or direct read-only status. Record service versions, profile, elapsed time, merged arrival gaps and sweep movement. An active worker feeding the entry tests a different operating condition.

## Standalone dedicated trigger setup

The [Terraform setup](terraform.md) is an alternative that creates both services
and stores, uploads the reviewed receiver package and supports explicit staged
activation. When Terraform owns the services, follow that workflow rather than
the manual deployment and trigger-script steps below.

1. Build the receiver with `npm ci --ignore-scripts && npm run verify`.
   Deploy the reviewed `dist/` candidate to a Compute service using the Fastly
   deployment workflow. Attach the Secret Store using resource-link name
   `tick_secrets`, containing a strong `TICK_PROBE_TOKEN` value. Attach one KV
   store with resource-link name `tick_state` for [sweep admission](admission.md).
   Configure a receiver domain with working TLS and DNS. This setup must precede
   the trigger.
2. Create a **separate dedicated CDN/VCL service** for the trigger in Fastly.
   Add its distinct domain on an inactive, unlocked draft version. Use the default
   generated VCL and no unrelated backends; existing custom VCL must not reroute
   requests to a different origin. The setup script does not create services,
   domains, certificates, Secret Stores, or activate versions.
3. Copy `deploy/trigger.example.json` to ignored `deploy/trigger.local.json`.
   Set the two service IDs, the trigger draft version, and both DNS hostnames.
   Keep credentials out of this file.
4. Preview without credentials or network calls:

   ```sh
   node scripts/trigger.mjs plan deploy/trigger.local.json
   ```

5. Supply `FASTLY_API_TOKEN` and `TICK_PROBE_TOKEN` through your environment or
   secret manager. The API token must be allowed to read the receiver and modify
   the trigger draft. Then run:

   ```sh
   node scripts/trigger.mjs apply deploy/trigger.local.json
   ```

The script checks the draft and separate receiver domain, performs one direct
authenticated receiver smoke (requires both HTTP 200 and `healthy`), creates or
updates only `tick_probe` and `tick_receiver`, reads back critical settings, and
asks Fastly to validate the draft. It never activates it. Partial draft changes
can remain after an API error; rerun against the same draft or discard the draft.

Custom health-check headers are stored in Fastly's service configuration; they
cannot reference the receiver Secret Store directly. Inject the same dedicated
probe token at apply time, protect access to service configuration, and rotate
both sides together. The script prints no token, request body, or API response
body; avoid shell tracing and verbose API logging with real credentials.

Review and activate the trigger draft through Fastly's control panel. Check
its backend health status and the saved values before recording live proof.

## Timing and routing

Set the same timing profile for the receiver build and trigger. The default `standard` profile checks every 15,000 ms with a 5,000 ms timeout. The `five-second` profile checks every 5,000 ms with a 4,500 ms timeout. Both configure a 5-check window, threshold 3 and 3 initial successes. The probe uses HTTPS with verified TLS on port 443, HTTP/1.1 and an expected 200. See [settings](settings.md) for work and response reserves.

## Warm-up and redeploy observations

After activation, send a single ordinary request to the **trigger** domain from
each available regional vantage point, for example `curl -i https://TRIGGER/`.
The default backend may return 404 for `/`; that is sufficient to initiate a
service request, but it is not itself heartbeat proof. Record time, vantage point,
service version, status, and any platform-supplied site metadata. One location
does not initialize every site. Do not run a polling loop as the heartbeat.

Fastly initializes a service at a site on its first end-user request. Health
checks then operate periodically; idle operation is the specified mechanism.
`initial = threshold` avoids requiring successful probes before the backend is
initially considered healthy. This setting does not prove receiver readiness.

Observe a bounded window (start with three minutes) after warm-up, then repeat
around a receiver redeploy and a trigger backend/health-check change. Record the
exact versions and artifact digest. Fastly documents that backend changes reset
health state; unchanged backend/health-check configuration preserves it. Compare
the observations with those expectations, including gaps and duplicates.

## Observation and Native logging

The receiver attempts to emit an authenticated `fastly_tick.probe` event with a
provider wall-clock sample, receiver name, and probe kind. The trigger supplies
`x-tick-probe-kind: healthcheck`; direct setup/manual requests are kept separate.
Kind is caller-supplied metadata, **not proof of source or authorization**.
Receiver PoP is explicitly `null`: the pinned provider has no trusted executing-PoP
API, so FT-02 uses all-PoP admission with filtering deferred. Never use a caller
header or a warming client's location as executing-PoP evidence.
FT-06 adds a closed outcome event, HTTP observations, a protected read-only
status view, and bounded aggregate summaries; see [operations](operations.md).

Pulse rc.1 writes Native events to stdout. Run the strict HTTP check with a
local Viceroy binary. Verify hosted log-tail separately on the deployed receiver.

```sh
PULSE_VICEROY_BIN=/absolute/path/to/viceroy npm run test:native-logs
```

`npm run test:native` verifies HTTP behavior only and passes independently.
The hosted procedure also checks delivery from the active service version.

On the active receiver, collect a short
`fastly log-tail --service-id "$RECEIVER_SERVICE_ID" --stream stdout --timestamps`
session, stop it after the
observation window, and feed the resulting plain stdout lines to:

```sh
node scripts/observe.mjs deployed < receiver.log
```

The summarizer retains at most 10,000 matching events within 16 MiB of input,
emits only aggregate counts/timestamps/gaps and sufficiently sampled latencies,
excludes manual probes from cadence calculations, and
never claims the live gate passed automatically. Gaps describe merged arrivals,
not a 15-second per-site guarantee; log loss, multiple sites/IPs, and clock skew
affect them. An empty sample has unknown gaps, not zero gaps. Preserve a concise
summary plus deployment identities and delete raw observation logs afterward.
The pinned release includes the redaction repair tracked in
[Pulse #254](https://github.com/pulse-compute/pulse/issues/254); actual guest writes
now preserve post-KV metric keys and credentials remain excluded. The
[production procedure](operations.md#production-log-tail-and-report) keeps stdio
delivery qualification separate. Until that gate passes, use the protected HTTP
view; do not infer zero work from missing or rejected log events.

The [hosted trial](https://github.com/pulse-compute/fastly-tick/pull/27) observed 107 healthcheck-tagged arrivals in three minutes after warming two ingress locations. The longest merged arrival gap was 11.989 seconds on the five-second profile. Receiver executing-site identity and long-idle continuity remain open.

## References checked for this implementation

- [Health-check behavior and site initialization](https://www.fastly.com/documentation/guides/concepts/healthcheck/)
- [Health-check API](https://www.fastly.com/documentation/reference/api/services/healthcheck/)
- [Backend API and TLS fields](https://www.fastly.com/documentation/reference/api/services/backend/)
- [Fastly SDK form serialization](https://github.com/fastly/go-fastly/blob/main/fastly/client.go)
- [Viceroy reserved logging endpoints](https://github.com/fastly/Viceroy/blob/v0.21.1/src/wiggle_abi/log_impl.rs)
