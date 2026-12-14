import { defineSchemaRegistry, schema } from '@pulse-compute/pulse/schema'

export interface Invocation { worker: string; scheduledForMs: number }
export interface Receipt {
  // @observe firstAttempt
  version: number; runId: string; worker: string; scheduledForMs: number
}

export default defineSchemaRegistry({ schemas: {
  'tick.Invocation': schema<Invocation>(),
  'fixture.Receipt': schema<Receipt>(),
} })
