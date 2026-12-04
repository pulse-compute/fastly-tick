# Receiver and worker settings

## Current behavior

The receiver embeds its sweep resolution at build time. Each worker has a separate period in the KV registry. For example, a 60-second worker on a 15-second receiver has one delivery slot per minute. Additional probes in that minute can compete for a sweep or retry an eligible pending delivery.

| Setting | Current owner and behavior |
| --- | --- |
| Sweep and trigger interval | The receiver, standalone trigger planner and observation summary each use 15,000 ms. Terraform supports both 15,000 ms (`standard`) and 5,000 ms (`five-second`). Selecting a Terraform profile changes infrastructure only. |
| Worker period (`everyMs`) | Registry field, from one receiver interval through 86,400,000 ms, in whole multiples of the interval. The shipped registry reader, both delivery selection paths, the status reader and the example worker's slot validator encode the 15,000 ms assumption. |
| Time budgets | The receiver allows 1,500 ms for KV and 4,000 ms for work. Standard timing allows 5,000 ms for the probe with 1,000 ms reserved for the response. Five-second infrastructure allows 4,500 ms for the probe, leaving 500 ms after a 4,000 ms work budget. Worker backend first-byte timeouts are 1,000 and 3,000 ms respectively. The receiver separately enforces the worker ACK deadline. |
| Dispatch and pause | The receiver build gates outbound sends. The shipping build disables dispatch. The registry's `enabled` flag controls one worker. The status handler independently reports a literal `disabled`. Terraform activation selects a service version. |
| Redelivery | Registry `maxAttempts` is 1–3 including the initial send, and `ackTimeoutMs` is 1–1,000. The receiver retries on a later eligible sweep while the slot is current. The registry schema has no `sameHeartbeatRetry` field. |
| Scheduling bounds | The receiver considers up to eight registry entries and selects up to two candidates per sweep. The destination, method, path and secret binding are fixed in the build. |

### Local receiver observations

Using the dispatch-enabled Wasm fixture from upstream commit `1d41761`, a five-second worker yielded `registry=invalid` and zero sends. At a 60-second worker period, a synthetic HTTP 503 produced one send and a pending delivery with either an omitted retry flag or `sameHeartbeatRetry: true`. Both registries read as ready. In a separate case the same build acknowledged a matching 202, then reported `dispatch=disabled` on its status route. These observations used the local Fastly ABI test host.

## Proposed configuration

Use one named build input, `timingProfile`, initially accepting the two existing Terraform names. Default to `standard`. The release process should use the resolved profile for the receiver artifact, trigger plan and Terraform input. Include the profile and effective values alongside the artifact hash. The authenticated status handler should report the values used by the executing receiver. The observation tool should take its configured interval from the selected profile and calculate observed gaps independently.

Keep the receiver-wide dispatch switch explicit and default it off for either timing profile. Report it separately from each worker's pause state. Operators can then distinguish a paused worker from a receiver built with sends disabled.

Keep `everyMs`, `enabled`, `ackTimeoutMs` and `maxAttempts` on the worker record. Introduce `sameHeartbeatRetry` as an optional worker boolean when retry execution is implemented. Omission or false preserves later-sweep behavior. True permits a second attempt only when the same invocation is still current, the previous attempt's lease has expired, another conditional reservation succeeds, the attempt and two-send limits allow it, and the remaining slot and request budgets cover the ACK. Preserve capacity for a second eligible worker. Waiting through a lease cannot extend the first attempt's ACK deadline.

## Verification before adopting a profile

- Exercise a five-second worker at a slot such as 65,000 ms. A slot at 60,000 ms aligns with both profiles and can hide a stale 15-second assumption in the example worker.
- Run enabled and disabled receiver builds with enabled and paused workers. Compare the status fields with actual reservation and send outcomes.
- Check legacy registries with the retry field omitted, explicit false, and opt-in with one and two eligible workers. Exercise late ACK, lease expiry, reservation conflict, exhausted attempts and insufficient time for a second send.
- Check persisted records across profile changes in both directions. A five-second delivery is currently invalid to the standard reader. Define how a returning standard build handles it before switching profiles on an existing store.
