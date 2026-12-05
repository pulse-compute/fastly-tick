# Connect a Pulse worker

Pin the application’s `@pulse-compute/fastly-tick` dependency to a version with the `./worker` export (introduced in 0.2.0), or install a reviewed application-kit tarball. The export supplies typed source to Pulse Native and an ESM entry to JavaScript consumers. The fixture uses Pulse rc.1.

Register the body schema under the exact ID `tick.Invocation` in the application's schema registry. It has a string `worker` and a numeric `scheduledForMs`. Bind the worker’s token through the application’s Secret Store. Use the worker ID from the receiver registry and the application’s own secret name. The token is 32–256 printable, non-space ASCII characters.

```ts
import { readTickSlot } from '@pulse-compute/fastly-tick/worker'

app.post('/__tick/run', async (ctx) => {
  const slot = await readTickSlot(ctx, 'uptime', 'UPTIME_TICK_TOKEN')
  if (slot === -1) return ctx.text('rejected', { status: 401 })
  if (slot < 0) return ctx.text('invalid invocation', { status: 400 })

  const runId = 'uptime:slot:' + slot
  const accepted = await acceptTick(ctx, runId, slot)
  if (!accepted) return ctx.text('not accepted', { status: 503 })
  return ctx.text('', { status: 202, headers: {
    'x-tick-invocation-id': runId, 'cache-control': 'no-store',
  } })
})
```

Implement `acceptTick` in the consuming application. Return true when durable storage confirms the work or an existing matching invocation. On a failed or uncertain write, withhold the ACK so the receiver can retry with the same ID. Choose the route path that the receiver's dispatch descriptor targets.

`readTickSlot` checks the bearer token, required header cardinality, attempt (1–3), worker ID, slot alignment on the supported five-second grid, and exact invocation ID. Slot zero is valid. Body decoding uses the registered schema and can throw. The fixture’s error handler maps malformed input to 400 and receipt encoding failures to 503. [Route and receipt implementation](../fixtures/worker/src/index.ts) · [Schema registration](../fixtures/worker/src/schemas.ts) · [Fastly bindings](../fixtures/worker/.pulse/config.ts)
