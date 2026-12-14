import { Pulse } from '@pulse-compute/pulse'
import type { PulseContext } from '@pulse-compute/pulse'
import type { Sweep, Registry, Delivery, Ack } from './schemas.js'

const app = new Pulse({ auto: true })

// Fastly accepts about one write per second to each KV item, so the settlement
// that follows a fast ACK on the same delivery key can be throttled. Keep a
// confirmed ACK in its own per-worker item when that happens. This record can
// only suppress later sends of the same invocation; it never authorizes one.
// It is written at most once per slot, and never over a newer slot's ACK.
async function recordAck(ctx: PulseContext, key: string, runId: string, scheduledForMs: number,
                         readAtMs: number, deadlineMs: number): Promise<string> {
  const records = ctx.kv<Ack>('tick')
  const seen = await records.getVersioned(key)
  const writeAt = await ctx.time.now()
  if (writeAt.status !== 'ok' || writeAt.unixEpochMs < readAtMs || writeAt.unixEpochMs >= deadlineMs) return 'budget-exhausted'
  if (seen.status === 'not-found') {
    const inserted = await records.insertIfAbsent(key, { version: 1, runId, scheduledForMs })
    return inserted.status
  }
  if (seen.status !== 'found') return 'read-failed'
  ctx.encodeJson(seen.value, 'tick.Ack')
  if (seen.value.version !== 1) return 'invalid'
  if (seen.value.runId === runId) return 'present'
  if (seen.value.scheduledForMs >= scheduledForMs) return 'newer'
  const replaced = await records.compareAndSwap(key, seen.generation, { version: 1, runId, scheduledForMs })
  return replaced.status
}

// Recheck after the retry CAS, since the first attempt can ACK while it is
// being reserved. Only an explicit miss authorizes proceeding to the send fence.
async function retryAckStatus(ctx: PulseContext, key: string, reservedAtMs: number,
                              workDeadlineMs: number, slotDeadlineMs: number): Promise<string> {
  const now = await ctx.time.now()
  if (now.status !== 'ok' || now.unixEpochMs < reservedAtMs ||
      now.unixEpochMs >= workDeadlineMs || now.unixEpochMs >= slotDeadlineMs) return 'budget-exhausted'
  const records = ctx.kv<Ack>('tick')
  const ack = await records.getVersioned(key)
  return ack.status
}

// Only a matching current-slot ACK can free a position. This lookup never
// authorizes a send. The replacement still goes through ordinary slot admission.
async function settledSlot(ctx: PulseContext, runId: string, slotMs: number,
                           startedMs: number, cutoffMs: number): Promise<boolean> {
  const now = await ctx.time.now()
  if (now.status !== 'ok' || now.unixEpochMs < startedMs || now.unixEpochMs >= cutoffMs) return false
  const records = ctx.kv<Ack>('tick')
  const ack = await records.getVersioned('fastly-tick-v2/ack/' + runId)
  if (ack.status !== 'found') return false
  ctx.encodeJson(ack.value, 'tick.Ack')
  return ack.value.version === 1 && ack.value.runId === runId && ack.value.scheduledForMs === slotMs
}

// Stop at response headers. A rejected fetch leaves the reservation intact.
async function sendAttempt(ctx: PulseContext, token: string, runId: string, attempt: number,
                           body: string, waitMs: number): Promise<string> {
  const fetched = await ctx.fetch('https://uptime.example.com/__tick/run', {
    method: 'POST', errors: 'collect', timeoutMs: waitMs, body,
    headers: {
      authorization: 'Bearer ' + token, 'x-tick-invocation-id': runId,
      'x-tick-attempt': '' + attempt, 'x-tick-source': 'fastly-tick', 'content-type': 'application/json',
    },
  })
  if (fetched.status === 'rejected') {
    if (fetched.error.code === 'PULSE_FETCH_TIMEOUT') {
      ctx.log.warn('{"event":"fastly_tick.dispatch_error","receiver":"fastly-tick","reason":"timeout","FASTLYTICKDISPATCH":"TIMEOUT"}')
      return 'timeout'
    }
    ctx.log.warn('{"event":"fastly_tick.dispatch_error","receiver":"fastly-tick","reason":"transport","FASTLYTICKDISPATCH":"TRANSPORT"}')
    return 'transport'
  }
  const response = fetched.value
  if (response.status === 202 && response.header('x-tick-invocation-id') === runId) return 'matched'
  return 'unacknowledged'
}

app.get('/__tick/probe', async (ctx) => {
  // Keep normalized header-list auth and duplicate rejection after the beta.8
  // missing-header fix; this also enforces the explicit header-count bound.
  const traceDecisions = /* @build traceDecisions */ false
  const headers = ctx.req.headers
  let supplied = ''
  let matches = 0
  let probeKind = 'manual'
  if (headers.length > 64) {
    if (traceDecisions) ctx.log.info('fastly_tick.admission route=probe kind=unchecked auth=rejected read=unattempted write=unattempted exit=header-limit')
    return ctx.text('unauthorized', { status: 401 })
  }
  for (let i = 0; i < 64 && i < headers.length; i++) {
    const pair = headers[i]
    if (pair[0] === 'x-tick-probe-token') {
      supplied = pair[1]
      matches++
    }
    if (pair[0] === 'x-tick-probe-kind' && pair[1] === 'healthcheck') {
      probeKind = 'healthcheck'
    }
  }
  if (matches !== 1 || !supplied) {
    if (traceDecisions) ctx.log.info('fastly_tick.admission route=probe kind=' + probeKind + ' auth=rejected read=unattempted write=unattempted exit=missing-or-duplicate')
    return ctx.text('unauthorized', { status: 401 })
  }

  // Include authentication in elapsed fences; a slow provider wait cannot be cancelled.
  const clock = await ctx.time.now()
  const expected = await ctx.secret.get('TICK_PROBE_TOKEN')
  if (!expected || supplied !== expected) {
    if (traceDecisions) ctx.log.info('fastly_tick.admission route=probe kind=' + probeKind + ' auth=rejected read=unattempted write=unattempted exit=secret-mismatch')
    return ctx.text('unauthorized', { status: 401 })
  }

  // Static app settings. Rebuild after changing them. The provider has no trusted
  // executing-PoP API: all mode works; any filtering mode must skip before KV.
  const popMode = 'all'
  const resolutionMs = /* @build resolutionMs */ 15000
  const dispatchEnabled = /* @build dispatchEnabled */ false
  const slotClaims = /* @build slotClaims */ false
  const spareRetries = /* @build spareRetries */ false
  const kvBudgetMs = 1500
  // Caller-supplied kind and location headers carry no admission authority.
  if (clock.status === 'ok') {
    ctx.log.info('{"event":"fastly_tick.probe","receiver":"fastly-tick","kind":"' + probeKind + '","atMs":' + clock.unixEpochMs + ',"receiverPop":null}')
  } else {
    if (traceDecisions) ctx.log.info('fastly_tick.admission route=probe kind=' + probeKind +
      ' auth=accepted atMs=-1 read=unattempted write=unattempted exit=clock-unavailable')
    ctx.log.info('{"event":"fastly_tick.probe","receiver":"fastly-tick","kind":"' + probeKind + '","atMs":null,"receiverPop":null}')
    ctx.log.info(ctx.encodeJson({
      event: 'fastly_tick.outcome', receiver: 'fastly-tick', kind: probeKind, atMs: -1,
      popMode, receiverPop: 'unavailable', admission: 'clock-unavailable', registry: 'not-read',
      considered: 0, selected: 0, sends: 0, acks: 0, ackTimeouts: 0, invalidAcks: 0,
      redeliveries: 0, exhausted: 0, dropped: 0, ackLatencyOneMs: -1, ackLatencyTwoMs: -1,
      dispatchLatenessMs: -1, responseElapsedMs: -1,
    }, 'tick.Observation'))
    return ctx.text('healthy', { headers: {
      'cache-control': 'no-store', 'x-tick-admission': 'clock-unavailable',
      'x-tick-observed-at-ms': '-1', 'x-tick-probe-kind': probeKind,
      'x-tick-pop-mode': popMode, 'x-tick-receiver-pop': 'unavailable', 'x-tick-response-elapsed-ms': '-1',
    } })
  }

  if (popMode !== 'all') {
    if (traceDecisions) ctx.log.info('fastly_tick.admission route=probe kind=' + probeKind + ' auth=accepted read=unattempted write=unattempted exit=pop-unavailable')
    ctx.log.info(ctx.encodeJson({
      event: 'fastly_tick.outcome', receiver: 'fastly-tick', kind: probeKind, atMs: clock.unixEpochMs,
      popMode, receiverPop: 'unavailable', admission: 'pop-unavailable', registry: 'not-read',
      considered: 0, selected: 0, sends: 0, acks: 0, ackTimeouts: 0, invalidAcks: 0,
      redeliveries: 0, exhausted: 0, dropped: 0, ackLatencyOneMs: -1, ackLatencyTwoMs: -1,
      dispatchLatenessMs: -1, responseElapsedMs: -1,
    }, 'tick.Observation'))
    return ctx.text('healthy', { headers: {
      'cache-control': 'no-store', 'x-tick-admission': 'pop-unavailable',
      'x-tick-observed-at-ms': '' + clock.unixEpochMs, 'x-tick-probe-kind': probeKind,
      'x-tick-pop-mode': popMode, 'x-tick-receiver-pop': 'unavailable', 'x-tick-response-elapsed-ms': '-1',
    } })
  }

  const afterAuth = await ctx.time.now()
  if (afterAuth.status !== 'ok' || afterAuth.unixEpochMs < clock.unixEpochMs ||
      afterAuth.unixEpochMs - clock.unixEpochMs >= kvBudgetMs) {
    const admission = afterAuth.status !== 'ok' ? 'clock-unavailable' : 'budget-exhausted'
    const responseElapsedMs = afterAuth.status === 'ok' && afterAuth.unixEpochMs >= clock.unixEpochMs ?
      afterAuth.unixEpochMs - clock.unixEpochMs : -1
    if (traceDecisions) ctx.log.info('fastly_tick.admission route=probe kind=' + probeKind + ' auth=accepted read=unattempted write=unattempted atMs=' + clock.unixEpochMs + ' elapsedMs=' + responseElapsedMs + ' exit=' + admission)
    ctx.log.info(ctx.encodeJson({
      event: 'fastly_tick.outcome', receiver: 'fastly-tick', kind: probeKind, atMs: clock.unixEpochMs,
      popMode, receiverPop: 'unavailable', admission, registry: 'not-read',
      considered: 0, selected: 0, sends: 0, acks: 0, ackTimeouts: 0, invalidAcks: 0,
      redeliveries: 0, exhausted: 0, dropped: 0, ackLatencyOneMs: -1, ackLatencyTwoMs: -1,
      dispatchLatenessMs: -1, responseElapsedMs,
    }, 'tick.Observation'))
    return ctx.text('healthy', { headers: {
      'cache-control': 'no-store', 'x-tick-admission': admission,
      'x-tick-observed-at-ms': '' + clock.unixEpochMs, 'x-tick-probe-kind': probeKind,
      'x-tick-pop-mode': popMode, 'x-tick-receiver-pop': 'unavailable',
      'x-tick-response-elapsed-ms': '' + responseElapsedMs,
    } })
  }

  const store = ctx.kv<Sweep>('tick')
  const key = 'fastly-tick-v1/sweep'
  const seen = await store.getVersioned(key)
  let admission = 'read-failed'
  let due = false
  let generationTag = '-'
  let observedNextMs = -1
  let write = 'unattempted'
  let writeResult = 'unattempted'
  let workerIndex = 0
  if (seen.status === 'not-found') {
    due = true
  } else if (seen.status === 'found') {
    // Keep explicit bounded value checks without assuming Native typeof support.
    // Use its supported schema validator; the error lane below skips bad data.
    if (traceDecisions) {
      const gen = seen.generation
      if (gen.length === 29) generationTag = gen[23] + gen[24] + gen[25] + gen[26] + gen[27] + gen[28]
      ctx.state.set('tickAdmissionSchemaTrace', 'fastly_tick.admission route=probe kind=' + probeKind +
        ' auth=accepted atMs=' + clock.unixEpochMs + ' read=found generationTag=' + generationTag +
        ' write=unattempted exit=invalid-state')
    }
    ctx.encodeJson(seen.value, 'tick.Sweep')
    const value = seen.value
    if (traceDecisions) observedNextMs = value.nextSweepAtMs
    // The generic type is not persisted-data validation. Unknown versions and
    // corrupt values fail closed; an operator must repair them, never overwrite.
    if (value.version !== 1 || value.nextSweepAtMs < 0 ||
        value.nextSweepAtMs > 253402300799999 || value.nextSweepAtMs % 1 !== 0 ||
        (value.nextWorkerIndex !== undefined && (value.nextWorkerIndex < 0 ||
         value.nextWorkerIndex > 7 || value.nextWorkerIndex % 1 !== 0)) ||
        (value.rotation !== undefined && (value.rotation < 0 ||
         value.rotation > 839 || value.rotation % 1 !== 0))) {
      admission = 'invalid-state'
    } else if (clock.unixEpochMs < value.nextSweepAtMs) {
      admission = 'not-due'
    } else {
      due = true
      if (value.rotation !== undefined) workerIndex = value.rotation
      else if (value.nextWorkerIndex !== undefined) workerIndex = value.nextWorkerIndex
    }
  }

  let nextSweepAtMs = 0
  if (due) {
    const beforeClaim = await ctx.time.now()
    // These fences prevent starting MORE work after a slow KV operation. They
    // cannot interrupt the provider's fixed 10s KV wait; see docs/admission.md.
    if (beforeClaim.status !== 'ok') {
      admission = 'clock-unavailable'
    } else if (beforeClaim.unixEpochMs < clock.unixEpochMs ||
               beforeClaim.unixEpochMs - clock.unixEpochMs >= kvBudgetMs) {
      admission = 'budget-exhausted'
    } else if (resolutionMs < 5000 || resolutionMs % 1 !== 0 ||
               beforeClaim.unixEpochMs + resolutionMs > 253402300799999) {
      admission = 'invalid-settings'
    } else {
      nextSweepAtMs = beforeClaim.unixEpochMs + resolutionMs
      // Advance by the two send positions per sweep. Counting modulo 840 keeps
      // `rotation % count` advancing evenly for every registry size up to eight,
      // so any ceil(count / 2) consecutive sweeps offer every worker a position.
      const nextRotation = (workerIndex + 2) % 840
      const candidate = { version: 1, nextSweepAtMs, nextWorkerIndex: nextRotation % 8, rotation: nextRotation }
      // A read only filters. The opaque storage generation arbitrates the write.
      let claimStartedAtMs = beforeClaim.unixEpochMs
      if (seen.status === 'not-found') {
        const claim = await store.insertIfAbsent(key, candidate)
        if (traceDecisions) {
          write = 'insert'
          writeResult = claim.status
          if (claim.status === 'not-stored') writeResult = claim.status + '/' + claim.reason
        }
        admission = claim.status
      } else if (seen.status === 'found') {
        const claim = await store.compareAndSwap(key, seen.generation, candidate)
        if (traceDecisions) {
          write = 'cas'
          writeResult = claim.status
          if (claim.status === 'not-stored') writeResult = claim.status + '/' + claim.reason
        }
        admission = claim.status
        // A definitely rejected CAS on a sweep overdue by a whole cadence can
        // be a transient stale generation. Recheck once within the same budget.
        if (claim.status === 'conflict' && clock.unixEpochMs - seen.value.nextSweepAtMs >= resolutionMs) {
          const recheck = await ctx.time.now()
          if (recheck.status === 'ok' && recheck.unixEpochMs >= beforeClaim.unixEpochMs &&
              recheck.unixEpochMs - clock.unixEpochMs < kvBudgetMs) {
            const fresh = await store.getVersioned(key)
            if (traceDecisions) ctx.log.info('fastly_tick.sweep_recheck atMs=' + clock.unixEpochMs +
              ' firstWrite=conflict read=' + fresh.status)
            if (fresh.status === 'found') {
              if (traceDecisions) ctx.state.set('tickAdmissionSchemaTrace', 'fastly_tick.admission route=probe kind=' + probeKind +
                ' auth=accepted atMs=' + clock.unixEpochMs + ' read=found write=cas result=conflict recheck=invalid-state exit=invalid-state')
              ctx.encodeJson(fresh.value, 'tick.Sweep')
              // A stale generation may also carry an older deadline and cursor.
              // Use the fresh value only if it was due at this probe's arrival.
              const freshValue = fresh.value
              if (freshValue.version !== 1 || freshValue.nextSweepAtMs < 0 ||
                  freshValue.nextSweepAtMs > 253402300799999 || freshValue.nextSweepAtMs % 1 !== 0 ||
                  (freshValue.nextWorkerIndex !== undefined && (freshValue.nextWorkerIndex < 0 ||
                   freshValue.nextWorkerIndex > 7 || freshValue.nextWorkerIndex % 1 !== 0)) ||
                  (freshValue.rotation !== undefined && (freshValue.rotation < 0 ||
                   freshValue.rotation > 839 || freshValue.rotation % 1 !== 0))) {
                admission = 'invalid-state'
              } else if (freshValue.nextSweepAtMs <= clock.unixEpochMs) {
                const retryAt = await ctx.time.now()
                if (retryAt.status === 'ok' && retryAt.unixEpochMs >= recheck.unixEpochMs &&
                    retryAt.unixEpochMs - clock.unixEpochMs < kvBudgetMs &&
                    retryAt.unixEpochMs + resolutionMs <= 253402300799999) {
                  claimStartedAtMs = retryAt.unixEpochMs
                  nextSweepAtMs = retryAt.unixEpochMs + resolutionMs
                  let freshCursor = 0
                  if (freshValue.rotation !== undefined) freshCursor = freshValue.rotation
                  else if (freshValue.nextWorkerIndex !== undefined) freshCursor = freshValue.nextWorkerIndex
                  const retryRotation = (freshCursor + 2) % 840
                  const retry = await store.compareAndSwap(key, fresh.generation,
                    { version: 1, nextSweepAtMs, nextWorkerIndex: retryRotation % 8, rotation: retryRotation })
                  admission = retry.status
                  if (retry.status === 'stored') workerIndex = freshCursor
                  if (traceDecisions) {
                    write = 'cas-retry'
                    writeResult = retry.status
                    if (retry.status === 'not-stored') writeResult = retry.status + '/' + retry.reason
                  }
                }
              }
            }
          }
        }
      }
      if (admission === 'stored') {
        const afterClaim = await ctx.time.now()
        if (afterClaim.status !== 'ok') {
          admission = 'clock-unavailable'
        } else if (afterClaim.unixEpochMs < claimStartedAtMs ||
                   afterClaim.unixEpochMs - clock.unixEpochMs >= kvBudgetMs) {
          admission = 'claimed-too-late'
        } else {
          // The only future registry/dispatch entry point. A failure after this
          // claim loses this opportunity; leave it in place until the next due
          // heartbeat. This is admission, not a renewable lease or completion.
          admission = 'admitted'
        }
      }
    }
  }

  let trace = ''
  if (traceDecisions) {
    const dueDecision = due ? 'yes' : admission === 'not-due' ? 'no' : 'unknown'
    trace = 'fastly_tick.admission route=probe kind=' + probeKind + ' auth=accepted atMs=' + clock.unixEpochMs +
      ' read=' + seen.status + ' generationTag=' + generationTag + ' observedNextMs=' + observedNextMs +
      ' due=' + dueDecision + ' write=' + write + ' result=' + writeResult + ' admission=' + admission
    ctx.state.set('tickAdmissionTrace', trace)
  }
  // Small authenticated HTTP observations make admission inspectable even while
  // No generation, token, or raw KV payload is exposed.
  if (admission === 'admitted') {
    // Emit before registry work. A failed dispatch may have no complete outcome.
    if (probeKind === 'healthcheck') {
      ctx.log.info('{"FASTLYTICKADMITTED":' + clock.unixEpochMs + '}')
    }
    // Keep the fixed descriptor disabled until deployed dispatch qualification.
    const requestWorkBudgetMs = 4000
    // Slot claims retry only on later sweeps. Cover the entire funded ACK
    // window, including time spent committing the claim, before settlement.
    const slotLeaseUntilMs = clock.unixEpochMs + requestWorkBudgetMs - 500
    let dispatch = dispatchEnabled ? 'not-due' : 'disabled'
    let dispatchError = ''
    let ackLatencyMs = -1
    let registryStatus = 'missing'
    let considered = 0
    let selected = 0
    let sends = 0
    let redeliveries = 0
    let exhausted = 0
    let dropped = 0
    let acks = 0
    let ackTimeouts = 0
    let invalidAcks = 0
    let ackLatencyOneMs = -1
    let ackLatencyTwoMs = -1
    let dispatchLatenessMs = -1
    const beforeRegistry = await ctx.time.now()
    if (beforeRegistry.status !== 'ok' || beforeRegistry.unixEpochMs < clock.unixEpochMs ||
        beforeRegistry.unixEpochMs - clock.unixEpochMs >= kvBudgetMs) registryStatus = 'budget-exhausted'
    else {
      const registryStore = ctx.kv<Registry>('tick')
      const registryRead = await registryStore.getVersioned('fastly-tick-v1/workers')
      if (registryRead.status === 'failed') registryStatus = 'read-failed'
      if (registryRead.status === 'found') {
        ctx.state.set('tickPhase', 'registry')
        const encoded = ctx.encodeJson(registryRead.value, 'tick.Registry')
        const registry = registryRead.value
        let valid = registry.schema === 'fastly-tick.registry.v1' &&
          registry.workers.length <= 8 && encoded.length <= 8192
        // The experiment assumes four adjacent pairs and six sweeps per slot.
        let spareSweep = spareRetries && registry.workers.length === 8 && clock.unixEpochMs % 30000 >= 20000
        // Validate the entire bounded document before touching any delivery record.
        for (let i = 0; i < 8 && i < registry.workers.length; i++) {
          const item = registry.workers[i]
          if (!item.enabled || item.everyMs !== 30000) spareSweep = false
          if (item.id.length < 1 || item.id.length > 32 ||
              item.everyMs < resolutionMs || item.everyMs > 86400000 || item.everyMs % resolutionMs !== 0 ||
              item.backend !== 'uptime' || item.path !== '/__tick/run' || item.method !== 'POST' ||
              item.authSecretRef !== 'UPTIME_TICK_TOKEN' || item.headers !== undefined ||
              item.ackTimeoutMs < 1 || item.ackTimeoutMs > 1000 || item.ackTimeoutMs % 1 !== 0 ||
              item.maxAttempts < 1 || item.maxAttempts > 3 || item.maxAttempts % 1 !== 0) valid = false
          for (let c = 0; c < 32 && c < item.id.length; c++) {
            const char = item.id[c]
            if (!((char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') || char === '-' || char === '_')) valid = false
          }
          for (let j = 0; j < 8 && j < i; j++) {
            if (registry.workers[j].id === item.id) valid = false
          }
        }
        registryStatus = valid ? 'ready' : 'invalid'
        if (valid) {
          // Keep the rotating start independent of any spare-position substitutions.
          let first = -1
          let second = -1
          for (let offset = 0; offset < 8 && offset < registry.workers.length; offset++) {
            const index = (workerIndex + offset) % registry.workers.length
            considered++
            if (registry.workers[index].enabled) {
              if (first === -1) first = index
              else if (second === -1) second = index
            }
          }
          // Stride two starts at every index for odd sizes. For even sizes, let the
          // second member lead on alternate passes without changing the selected pair.
          const count = registry.workers.length
          if (second >= 0 && count % 2 === 0 && workerIndex % (2 * count) >= count) {
            const swap = first
            first = second
            second = swap
          }
          ctx.state.set('tickPhase', 'delivery')
          // Revisit the opposite pair ten seconds after its nominal first turn.
          // Keep an unsettled primary ahead of any substitute. Never advance
          // the durable cursor here or add a third candidate.
          if (spareSweep && first >= 0 && second >= 0) {
            const slotMs = clock.unixEpochMs - clock.unixEpochMs % 30000
            const cutoff = clock.unixEpochMs + kvBudgetMs
            const firstDone = await settledSlot(ctx, registry.workers[first].id + ':slot:' + slotMs,
              slotMs + 0, clock.unixEpochMs + 0, cutoff + 0)
            const secondDone = await settledSlot(ctx, registry.workers[second].id + ':slot:' + slotMs,
              slotMs + 0, clock.unixEpochMs + 0, cutoff + 0)
            if (firstDone && secondDone) {
              // In a healthy rotation four ACK reads replace two claim/ACK
              // pairs. Skip already settled substitutes without reading claims.
              first = (first + 4) % 8
              second = (second + 4) % 8
              const skipFirst = await settledSlot(ctx, registry.workers[first].id + ':slot:' + slotMs,
                slotMs + 0, clock.unixEpochMs + 0, cutoff + 0)
              const skipSecond = await settledSlot(ctx, registry.workers[second].id + ':slot:' + slotMs,
                slotMs + 0, clock.unixEpochMs + 0, cutoff + 0)
              if (skipFirst) first = -1
              if (skipSecond) second = -1
            } else if (firstDone) {
              const replacement = (first + 4) % 8
              first = second
              second = replacement
            } else if (secondDone) second = (second + 4) % 8
            if (traceDecisions) ctx.log.info('{"FASTLYTICKSPARE":' + clock.unixEpochMs +
              ',"P1":' + first + ',"P2":' + second + '}')
          }
          const deliveries = ctx.kv<Delivery>('tick')
          const ackRecords = ctx.kv<Ack>('tick')
          // Native admits only selected read effects in loops. Keep two explicit
          // conditional-write/send blocks, matching the hard two-worker cap.
          let retryFence = -1
          let retryAtMs = -1
          let retryDroppedSlot = -1
          // A returned but unaccepted reply clears the lease. A fetch failure keeps it.
          let expectedLease = 0
          if (first >= 0) {
            const item = registry.workers[first]
            const attemptLimit = slotClaims && item.maxAttempts > 2 ? 2 : item.maxAttempts
            let readStatus = 'not-read'
            let generationTag = '-'
            let observedSlotMs = -1
            let observedLeaseMs = -1
            let ackCheck = 'not-checked'
            let reservation = 'skipped'
            let writeFence = 'none'
            let retryEligible = 0
            let retryReserved = 0
            let retrySent = 0
            let elapsedMs = -1
            const beforeRead = await ctx.time.now()
            if (traceDecisions && beforeRead.status === 'ok') elapsedMs = beforeRead.unixEpochMs - clock.unixEpochMs
            if (beforeRead.status !== 'ok' || beforeRead.unixEpochMs < clock.unixEpochMs ||
                beforeRead.unixEpochMs - clock.unixEpochMs >= kvBudgetMs) {
              registryStatus = 'budget-exhausted'
              reservation = 'read-fence'
            } else {
              const scheduledForMs = clock.unixEpochMs - (clock.unixEpochMs % item.everyMs)
              const runId = item.id + ':slot:' + scheduledForMs
              const deliveryKey = slotClaims ? 'fastly-tick-v2/claim/' + runId : 'fastly-tick-v1/delivery/' + item.id
              const ackKey = slotClaims ? 'fastly-tick-v2/ack/' + runId : 'fastly-tick-v1/ack/' + item.id
              const deliveryRead = await deliveries.getVersioned(deliveryKey)
              readStatus = deliveryRead.status
              let eligible = deliveryRead.status === 'not-found'
              let ready = false
              let retry = false
              let retire = false
              let attemptNumber = 1
              let previousRetryAtMs = scheduledForMs
              let droppedScheduledForMs = -1
              let dropping = false
              let promote = false
              if (deliveryRead.status === 'found') {
                ctx.state.set('tickPhase', 'delivery')
                ctx.encodeJson(deliveryRead.value, 'tick.Delivery')
                if (traceDecisions) {
                  const gen = deliveryRead.generation
                  // Low 24 bits of the Native provider's 16-hex-digit generation.
                  if (gen.length === 29) generationTag = gen[23] + gen[24] + gen[25] + gen[26] + gen[27] + gen[28]
                }
                const old = deliveryRead.value
                observedSlotMs = old.scheduledForMs
                observedLeaseMs = old.inFlightUntilMs
                if ((slotClaims && old.scheduledForMs !== scheduledForMs) || old.version !== 1 || old.everyMs < 5000 || old.everyMs > 86400000 || old.everyMs % 5000 !== 0 ||
                    old.scheduledForMs < 0 || old.scheduledForMs > 253402300799999 || old.scheduledForMs % old.everyMs !== 0 ||
                    old.runId !== item.id + ':slot:' + old.scheduledForMs ||
                    (old.status !== 'pending' && old.status !== 'acked' && old.status !== 'exhausted') ||
                    old.attempts < 0 || old.attempts > 3 || old.attempts % 1 !== 0 ||
                    old.nextAttemptAtMs < 0 || old.nextAttemptAtMs > 253402300799999 || old.nextAttemptAtMs % 1 !== 0 ||
                    old.inFlightUntilMs < 0 || old.inFlightUntilMs > 253402300799999 || old.inFlightUntilMs % 1 !== 0 ||
                    (old.status === 'acked' && old.attempts === 0) ||
                    (old.droppedScheduledForMs !== undefined && (old.droppedScheduledForMs < -1 ||
                     old.droppedScheduledForMs >= old.scheduledForMs || old.droppedScheduledForMs % 1 !== 0))) registryStatus = 'invalid-delivery'
                else {
                  // Newer UTC slots replace older records after their in-flight deadline.
                  // A cadence edit cannot re-send the same or an earlier timestamp.
                  eligible = old.scheduledForMs < scheduledForMs && old.inFlightUntilMs <= beforeRead.unixEpochMs
                  ready = old.runId === runId && old.everyMs === item.everyMs && old.status === 'pending' &&
                    old.attempts === 0 && old.inFlightUntilMs === 0
                  // A throttled settlement can leave an ACKed attempt pending. Its separate
                  // ACK record closes it; a missing or unreadable record changes nothing.
                  let observedStatus = old.status
                  if (dispatchEnabled && (slotClaims || retryFence < 0) && old.status === 'pending' && old.attempts > 0 &&
                      old.inFlightUntilMs <= beforeRead.unixEpochMs) {
                    ackCheck = 'budget-skipped'
                    const beforeAckRead = await ctx.time.now()
                    if (beforeAckRead.status === 'ok' && beforeAckRead.unixEpochMs >= beforeRead.unixEpochMs &&
                        beforeAckRead.unixEpochMs - clock.unixEpochMs < kvBudgetMs) {
                      const ackRead = await ackRecords.getVersioned(ackKey)
                      ackCheck = ackRead.status
                      if (ackRead.status === 'found') {
                        ackCheck = 'mismatch'
                        ctx.encodeJson(ackRead.value, 'tick.Ack')
                        if (ackRead.value.version === 1 && ackRead.value.runId === old.runId &&
                            ackRead.value.scheduledForMs === old.scheduledForMs) {
                          ackCheck = 'match'
                          observedStatus = 'acked'
                          ctx.log.info('{"FASTLYTICKSETTLE":"MATCH"}')
                        }
                      }
                    }
                  }
                  // Converge the current slot's record to the settled form a later sweep can trust.
                  promote = !slotClaims && observedStatus === 'acked' && old.status === 'pending' && !eligible &&
                    old.runId === runId && old.everyMs === item.everyMs
                  if (promote) {
                    attemptNumber = old.attempts
                    previousRetryAtMs = old.nextAttemptAtMs
                  }
                  if (old.droppedScheduledForMs !== undefined) droppedScheduledForMs = old.droppedScheduledForMs
                  dropping = eligible && observedStatus === 'pending'
                  if (dropping) droppedScheduledForMs = old.scheduledForMs
                  if (dispatchEnabled && old.runId === runId && old.everyMs === item.everyMs &&
                      observedStatus === 'pending' && (!slotClaims || ackCheck === 'not-found') &&
                      old.attempts > 0 && old.inFlightUntilMs <= beforeRead.unixEpochMs) {
                    if (old.attempts >= attemptLimit) {
                      retire = true
                      attemptNumber = old.attempts
                      previousRetryAtMs = old.nextAttemptAtMs
                    } else if (old.nextAttemptAtMs <= beforeRead.unixEpochMs) {
                      retry = true
                      retryEligible = 1
                      attemptNumber = old.attempts + 1
                    }
                  }
                }
              }
              if (eligible || ready || retry || retire || promote) {
                const beforeWrite = await ctx.time.now()
                if (traceDecisions) elapsedMs = beforeWrite.status === 'ok' ? beforeWrite.unixEpochMs - clock.unixEpochMs : -1
                if (beforeWrite.status !== 'ok' || beforeWrite.unixEpochMs < beforeRead.unixEpochMs) writeFence = 'CLOCK'
                else if (slotClaims && beforeWrite.unixEpochMs + (retry ? item.ackTimeoutMs : 0) >= scheduledForMs + item.everyMs) writeFence = 'SLOT'
                else if (beforeWrite.unixEpochMs - clock.unixEpochMs >= kvBudgetMs) writeFence = 'PREPARATION'
                if (beforeWrite.status !== 'ok' || writeFence !== 'none') {
                  registryStatus = 'budget-exhausted'
                  reservation = 'write-fence'
                } else if (scheduledForMs + item.everyMs > 253402300799999 ||
                         beforeWrite.unixEpochMs + resolutionMs > 253402300799999) registryStatus = 'invalid-slot'
                else {
                  // Reserve each attempt before send. Retiring a last crashed
                  // attempt is a conditional state change with no worker request.
                  const candidateDelivery = {
                    version: 1, runId, scheduledForMs, everyMs: item.everyMs,
                    status: promote ? 'acked' : retire ? 'exhausted' : 'pending',
                    attempts: dispatchEnabled ? attemptNumber : 0,
                    nextAttemptAtMs: retire || promote ? previousRetryAtMs : dispatchEnabled ? beforeWrite.unixEpochMs + resolutionMs : scheduledForMs,
                    inFlightUntilMs: dispatchEnabled && !retire && !promote
                      ? (slotClaims ? slotLeaseUntilMs : beforeWrite.unixEpochMs + item.ackTimeoutMs + 500) : 0,
                    droppedScheduledForMs,
                  }
                  let claimed = 'not-stored'
                  if (ready && !dispatchEnabled) claimed = 'prepared'
                  else if (deliveryRead.status === 'not-found') {
                    const result = await deliveries.insertIfAbsent(deliveryKey, candidateDelivery)
                    claimed = result.status
                  } else if (deliveryRead.status === 'found') {
                    const result = await deliveries.compareAndSwap(deliveryKey, deliveryRead.generation, candidateDelivery)
                    claimed = result.status
                  }
                  reservation = claimed
                  if (retry && claimed === 'stored') retryReserved = 1
                  if (claimed !== 'stored' && claimed !== 'prepared') {
                    ctx.log.info('fastly_tick.selection atMs=' + clock.unixEpochMs + ' workerIndex=' + first +
                      ' enabled=true deliveryRead=' + deliveryRead.status + ' observedSlotMs=' + observedSlotMs +
                      ' inFlightUntilMs=' + observedLeaseMs + ' targetSlotMs=' + scheduledForMs + ' reservation=' + claimed)
                  }
                  if (claimed === 'stored' || claimed === 'prepared') {
                    selected++
                    if (dropping && claimed === 'stored') dropped++
                    if (retire) { exhausted++; dispatch = 'exhausted' }
                    else if (dispatchEnabled && !promote) {
                      const workerToken = await ctx.secret.get('UPTIME_TICK_TOKEN')
                      let validToken = true
                      if (!workerToken || workerToken.length < 32 || workerToken.length > 256) validToken = false
                      else {
                        for (let c = 0; c < 256 && c < workerToken.length; c++) {
                          if (workerToken[c] <= ' ' || workerToken[c] > '~') validToken = false
                        }
                      }
                      let retryAck = 'not-found'
                      if (slotClaims && retry && validToken) {
                        const ackStatus = await retryAckStatus(ctx, ackKey, beforeWrite.unixEpochMs + 0,
                          clock.unixEpochMs + requestWorkBudgetMs - item.ackTimeoutMs - 500, scheduledForMs + item.everyMs - item.ackTimeoutMs)
                        retryAck = ackStatus
                      }
                      if (!validToken) dispatch = 'secret-unavailable'
                      else if (retryAck !== 'not-found') dispatch = 'retry-suppressed'
                      else {
                        const beforeSend = await ctx.time.now()
                        if (beforeSend.status !== 'ok' || beforeSend.unixEpochMs < beforeWrite.unixEpochMs) dispatch = 'clock-unavailable'
                        else if ((slotClaims && beforeSend.unixEpochMs + (retry ? item.ackTimeoutMs : 0) >= scheduledForMs + item.everyMs) ||
                                 beforeSend.unixEpochMs - clock.unixEpochMs >= requestWorkBudgetMs - item.ackTimeoutMs - 500 ||
                                 beforeSend.unixEpochMs + item.ackTimeoutMs > candidateDelivery.inFlightUntilMs) dispatch = 'budget-exhausted'
                        else {
                          // Only the compiled destination and reserved headers have authority.
                          let headerWaitMs = item.ackTimeoutMs
                          if (!slotClaims && second === -1 && item.sameHeartbeatRetry === true && attemptNumber === 1 && item.maxAttempts >= 2 &&
                              candidateDelivery.inFlightUntilMs + item.ackTimeoutMs + 500 < clock.unixEpochMs + requestWorkBudgetMs &&
                              candidateDelivery.inFlightUntilMs + item.ackTimeoutMs < scheduledForMs + item.everyMs) {
                            // Continue waiting for absent headers through the lease fence.
                            // ACK acceptance below still uses the original deadline.
                            headerWaitMs = candidateDelivery.inFlightUntilMs - beforeSend.unixEpochMs
                          }
                          const body = '{"worker":"' + item.id + '","scheduledForMs":' + scheduledForMs + '}'
                          if (retry) retrySent = 1
                          const reply = await sendAttempt(ctx, workerToken + '', runId, attemptNumber + 0, body, headerWaitMs + 0)
                          if (reply === 'timeout' || reply === 'transport') {
                            dispatch = 'unacknowledged'
                            dispatchError = reply
                            if (!slotClaims && second === -1 && item.sameHeartbeatRetry === true && attemptNumber === 1 && item.maxAttempts >= 2) {
                              retryFence = candidateDelivery.inFlightUntilMs
                              expectedLease = retryFence
                              retryAtMs = candidateDelivery.nextAttemptAtMs
                              retryDroppedSlot = droppedScheduledForMs
                              second = first
                            }
                          } else {
                            sends++
                            const lateness = beforeSend.unixEpochMs - scheduledForMs
                            if (lateness > dispatchLatenessMs) dispatchLatenessMs = lateness
                            if (attemptNumber > 1) redeliveries++
                            const afterAck = await ctx.time.now()
                            if (afterAck.status !== 'ok' || afterAck.unixEpochMs < beforeSend.unixEpochMs) dispatch = 'clock-unavailable'
                            else {
                              ackLatencyMs = afterAck.unixEpochMs - beforeSend.unixEpochMs
                              if (ackLatencyMs >= item.ackTimeoutMs) dispatch = 'late-ack'
                              else if (reply === 'matched') dispatch = 'acked'
                              else dispatch = 'unacknowledged'
                              if (dispatch === 'acked') {
                                acks++
                                if (attemptNumber > 1) ctx.log.info('{"event":"fastly_tick.retry_ack","receiver":"fastly-tick","FASTLYTICKDISPATCH":"RETRYACK"}')
                                if (ackLatencyOneMs < 0) ackLatencyOneMs = ackLatencyMs
                                else ackLatencyTwoMs = ackLatencyMs
                              } else if (dispatch === 'late-ack') ackTimeouts++
                              else invalidAcks++
                              // Settle only the identical attempt under its current generation.
                              const outcome = dispatch === 'acked' ? 'acked' : attemptNumber >= attemptLimit ? 'exhausted' : 'pending'
                              let ackSettled = false
                              if (slotClaims && dispatch === 'acked') {
                                if (afterAck.unixEpochMs - clock.unixEpochMs < requestWorkBudgetMs - 500) {
                                  ctx.log.info('{"FASTLYTICKSETTLE":"PRIMARYATTEMPT"}')
                                  const saved = await ackRecords.insertIfAbsent(ackKey, { version: 1, runId, scheduledForMs })
                                  if (saved.status === 'stored') ctx.log.info('{"FASTLYTICKSETTLE":"PRIMARYSTORED"}')
                                  else ctx.log.info('{"FASTLYTICKSETTLE":"PRIMARYUNCONFIRMED"}')
                                }
                              } else if (afterAck.unixEpochMs - clock.unixEpochMs < requestWorkBudgetMs - 500) {
                                const receipt = await deliveries.getVersioned(deliveryKey)
                                if (receipt.status === 'found') {
                                  ctx.state.set('tickPhase', 'delivery')
                                  ctx.encodeJson(receipt.value, 'tick.Delivery')
                                  if (receipt.value.version === 1 && receipt.value.runId === runId && receipt.value.status === 'pending' &&
                                      receipt.value.attempts === attemptNumber && receipt.value.inFlightUntilMs === candidateDelivery.inFlightUntilMs &&
                                      receipt.value.everyMs === item.everyMs && receipt.value.scheduledForMs === scheduledForMs &&
                                      receipt.value.nextAttemptAtMs === candidateDelivery.nextAttemptAtMs &&
                                      receipt.value.droppedScheduledForMs === candidateDelivery.droppedScheduledForMs) {
                                    const beforeSettle = await ctx.time.now()
                                    if (beforeSettle.status === 'ok' && beforeSettle.unixEpochMs >= afterAck.unixEpochMs &&
                                        beforeSettle.unixEpochMs - clock.unixEpochMs < requestWorkBudgetMs - 500) {
                                      if (outcome === 'acked') ctx.log.info('{"FASTLYTICKSETTLE":"PRIMARYATTEMPT"}')
                                      const settled = await deliveries.compareAndSwap(deliveryKey, receipt.generation, {
                                        version: 1, runId, scheduledForMs, everyMs: item.everyMs, status: outcome,
                                        attempts: attemptNumber, nextAttemptAtMs: candidateDelivery.nextAttemptAtMs, inFlightUntilMs: 0,
                                        droppedScheduledForMs,
                                      })
                                      if (settled.status === 'stored' && outcome === 'exhausted') exhausted++
                                      if (outcome === 'acked') {
                                        if (settled.status === 'stored') {
                                          ackSettled = true
                                          ctx.log.info('{"FASTLYTICKSETTLE":"PRIMARYSTORED"}')
                                        } else if (settled.status === 'not-stored' && settled.reason === 'throttled') {
                                          ctx.log.info('{"FASTLYTICKSETTLE":"PRIMARYTHROTTLED"}')
                                        } else {
                                          ctx.log.info('{"FASTLYTICKSETTLE":"PRIMARYUNCONFIRMED"}')
                                        }
                                      }
                                      if (!slotClaims && settled.status === 'stored' && outcome === 'pending' && item.sameHeartbeatRetry === true &&
                                          second === -1 && attemptNumber === 1) {
                                        retryFence = candidateDelivery.inFlightUntilMs
                                        retryAtMs = candidateDelivery.nextAttemptAtMs
                                        retryDroppedSlot = droppedScheduledForMs
                                        second = first
                                      }
                                    }
                                  }
                                }
                              }
                              if (!slotClaims && dispatch === 'acked' && !ackSettled) {
                                const beforeAckRecord = await ctx.time.now()
                                if (beforeAckRecord.status === 'ok' && beforeAckRecord.unixEpochMs >= afterAck.unixEpochMs &&
                                    beforeAckRecord.unixEpochMs - clock.unixEpochMs < requestWorkBudgetMs - 500) {
                                  ctx.log.info('{"FASTLYTICKSETTLE":"FALLBACKATTEMPT"}')
                                  const ackRecorded = await recordAck(ctx, ackKey, runId, scheduledForMs,
                                    beforeAckRecord.unixEpochMs + 0, clock.unixEpochMs + requestWorkBudgetMs - 500)
                                  if (ackRecorded === 'stored') ctx.log.info('{"FASTLYTICKSETTLE":"FALLBACKSTORED"}')
                                  else if (ackRecorded === 'present') ctx.log.info('{"FASTLYTICKSETTLE":"FALLBACKPRESENT"}')
                                  else ctx.log.info('{"FASTLYTICKSETTLE":"FALLBACKUNCONFIRMED"}')
                                }
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
            if (traceDecisions) {
              // Short worker IDs can redact lowercase decision text in Native logs.
              if (retryEligible === 1) ctx.log.info('{"FASTLYTICKRETRY":' + clock.unixEpochMs +
                ',"INDEX":' + first + ',"POSITION":1,"RESERVED":' + retryReserved + ',"SENT":' + retrySent + '}')
              if (writeFence !== 'none') ctx.log.info('{"FASTLYTICKWRITEFENCE":' + clock.unixEpochMs +
                ',"INDEX":' + first + ',"POSITION":1,"REASON":"' + writeFence + '"}')
              ctx.log.info('fastly_tick.decision atMs=' + clock.unixEpochMs + ' workerIndex=' + first +
                ' position=1 targetSlotMs=' + (clock.unixEpochMs - clock.unixEpochMs % item.everyMs) +
                ' deliveryRead=' + readStatus + ' observedSlotMs=' + observedSlotMs +
                ' generationTag=' + generationTag + ' inFlightUntilMs=' + observedLeaseMs +
                ' ack=' + ackCheck + ' reservation=' + reservation +
                ' elapsedMs=' + elapsedMs + ' cutoffMs=' + kvBudgetMs)
            }
          }
          if (second >= 0) {
            const item = registry.workers[second]
            const attemptLimit = slotClaims && item.maxAttempts > 2 ? 2 : item.maxAttempts
            const recovering = retryFence >= 0 || dispatchError !== ''
            // A stacked attempt shares the probe clock and leaves time for its ACK and settlement.
            const sendCutoffMs = requestWorkBudgetMs - item.ackTimeoutMs - 500
            const preparationCutoffMs = sends > 0 || recovering ? sendCutoffMs : kvBudgetMs
            const slotEnd = clock.unixEpochMs - clock.unixEpochMs % item.everyMs + item.everyMs
            let readStatus = 'not-read'
            let generationTag = '-'
            let observedSlotMs = -1
            let observedLeaseMs = -1
            let ackCheck = 'not-checked'
            let reservation = 'skipped'
            let writeFence = 'none'
            let retryEligible = 0
            let retryReserved = 0
            let retrySent = 0
            let elapsedMs = -1
            const beforeRead = await ctx.time.now()
            if (traceDecisions && beforeRead.status === 'ok') elapsedMs = beforeRead.unixEpochMs - clock.unixEpochMs
            if (beforeRead.status !== 'ok' || beforeRead.unixEpochMs < clock.unixEpochMs ||
                beforeRead.unixEpochMs - clock.unixEpochMs >= preparationCutoffMs ||
                (retryFence >= 0 && beforeRead.unixEpochMs < retryFence) ||
                (recovering && beforeRead.unixEpochMs + item.ackTimeoutMs >= slotEnd)) {
              registryStatus = 'budget-exhausted'
              reservation = 'read-fence'
            } else {
              const scheduledForMs = clock.unixEpochMs - (clock.unixEpochMs % item.everyMs)
              const runId = item.id + ':slot:' + scheduledForMs
              const deliveryKey = slotClaims ? 'fastly-tick-v2/claim/' + runId : 'fastly-tick-v1/delivery/' + item.id
              const ackKey = slotClaims ? 'fastly-tick-v2/ack/' + runId : 'fastly-tick-v1/ack/' + item.id
              const deliveryRead = await deliveries.getVersioned(deliveryKey)
              readStatus = deliveryRead.status
              let eligible = deliveryRead.status === 'not-found'
              let ready = false
              let retry = false
              let retire = false
              let attemptNumber = 1
              let previousRetryAtMs = scheduledForMs
              let droppedScheduledForMs = -1
              let dropping = false
              let promote = false
              if (deliveryRead.status === 'found') {
                ctx.state.set('tickPhase', 'delivery')
                ctx.encodeJson(deliveryRead.value, 'tick.Delivery')
                if (traceDecisions) {
                  const gen = deliveryRead.generation
                  // Low 24 bits of the Native provider's 16-hex-digit generation.
                  if (gen.length === 29) generationTag = gen[23] + gen[24] + gen[25] + gen[26] + gen[27] + gen[28]
                }
                const old = deliveryRead.value
                observedSlotMs = old.scheduledForMs
                observedLeaseMs = old.inFlightUntilMs
                if ((slotClaims && old.scheduledForMs !== scheduledForMs) || old.version !== 1 || old.everyMs < 5000 || old.everyMs > 86400000 || old.everyMs % 5000 !== 0 ||
                    old.scheduledForMs < 0 || old.scheduledForMs > 253402300799999 || old.scheduledForMs % old.everyMs !== 0 ||
                    old.runId !== item.id + ':slot:' + old.scheduledForMs ||
                    (old.status !== 'pending' && old.status !== 'acked' && old.status !== 'exhausted') ||
                    old.attempts < 0 || old.attempts > 3 || old.attempts % 1 !== 0 ||
                    old.nextAttemptAtMs < 0 || old.nextAttemptAtMs > 253402300799999 || old.nextAttemptAtMs % 1 !== 0 ||
                    old.inFlightUntilMs < 0 || old.inFlightUntilMs > 253402300799999 || old.inFlightUntilMs % 1 !== 0 ||
                    (old.status === 'acked' && old.attempts === 0) ||
                    (old.droppedScheduledForMs !== undefined && (old.droppedScheduledForMs < -1 ||
                     old.droppedScheduledForMs >= old.scheduledForMs || old.droppedScheduledForMs % 1 !== 0))) registryStatus = 'invalid-delivery'
                else {
                  // Newer UTC slots replace older records after their in-flight deadline.
                  // A cadence edit cannot re-send the same or an earlier timestamp.
                  eligible = old.scheduledForMs < scheduledForMs && old.inFlightUntilMs <= beforeRead.unixEpochMs
                  ready = old.runId === runId && old.everyMs === item.everyMs && old.status === 'pending' &&
                    old.attempts === 0 && old.inFlightUntilMs === 0
                  // A throttled settlement can leave an ACKed attempt pending. Its separate
                  // ACK record closes it; a missing or unreadable record changes nothing.
                  let observedStatus = old.status
                  if (dispatchEnabled && (slotClaims || retryFence < 0) && old.status === 'pending' && old.attempts > 0 &&
                      old.inFlightUntilMs <= beforeRead.unixEpochMs) {
                    ackCheck = 'budget-skipped'
                    const beforeAckRead = await ctx.time.now()
                    if (beforeAckRead.status === 'ok' && beforeAckRead.unixEpochMs >= beforeRead.unixEpochMs &&
                        beforeAckRead.unixEpochMs - clock.unixEpochMs < preparationCutoffMs) {
                      const ackRead = await ackRecords.getVersioned(ackKey)
                      ackCheck = ackRead.status
                      if (ackRead.status === 'found') {
                        ackCheck = 'mismatch'
                        ctx.encodeJson(ackRead.value, 'tick.Ack')
                        if (ackRead.value.version === 1 && ackRead.value.runId === old.runId &&
                            ackRead.value.scheduledForMs === old.scheduledForMs) {
                          ackCheck = 'match'
                          observedStatus = 'acked'
                          ctx.log.info('{"FASTLYTICKSETTLE":"MATCH"}')
                        }
                      }
                    }
                  }
                  // Converge the current slot's record to the settled form a later sweep can trust.
                  promote = !slotClaims && observedStatus === 'acked' && old.status === 'pending' && !eligible &&
                    old.runId === runId && old.everyMs === item.everyMs
                  if (promote) {
                    attemptNumber = old.attempts
                    previousRetryAtMs = old.nextAttemptAtMs
                  }
                  if (old.droppedScheduledForMs !== undefined) droppedScheduledForMs = old.droppedScheduledForMs
                  dropping = eligible && observedStatus === 'pending'
                  if (dropping) droppedScheduledForMs = old.scheduledForMs
                  if (dispatchEnabled && old.runId === runId && old.everyMs === item.everyMs &&
                      observedStatus === 'pending' && (!slotClaims || ackCheck === 'not-found') &&
                      old.attempts > 0 && old.inFlightUntilMs <= beforeRead.unixEpochMs) {
                    if (old.attempts >= attemptLimit) {
                      retire = true
                      attemptNumber = old.attempts
                      previousRetryAtMs = old.nextAttemptAtMs
                    } else if (retryFence < 0 ? old.nextAttemptAtMs <= beforeRead.unixEpochMs :
                               old.attempts === 1 && old.inFlightUntilMs === expectedLease &&
                               old.nextAttemptAtMs === retryAtMs && old.droppedScheduledForMs === retryDroppedSlot) {
                      retry = true
                      retryEligible = 1
                      attemptNumber = old.attempts + 1
                    }
                  }
                }
              }
              if (retryFence >= 0 ? retry : eligible || ready || retry || retire || promote) {
                const beforeWrite = await ctx.time.now()
                if (traceDecisions) elapsedMs = beforeWrite.status === 'ok' ? beforeWrite.unixEpochMs - clock.unixEpochMs : -1
                if (beforeWrite.status !== 'ok' || beforeWrite.unixEpochMs < beforeRead.unixEpochMs) writeFence = 'CLOCK'
                else if (slotClaims && beforeWrite.unixEpochMs + (retry ? item.ackTimeoutMs : 0) >= scheduledForMs + item.everyMs) writeFence = 'SLOT'
                else if (beforeWrite.unixEpochMs - clock.unixEpochMs >= preparationCutoffMs) writeFence = 'PREPARATION'
                else if (recovering && beforeWrite.unixEpochMs + item.ackTimeoutMs >= slotEnd) writeFence = 'RECOVERY'
                if (beforeWrite.status !== 'ok' || writeFence !== 'none') {
                  registryStatus = 'budget-exhausted'
                  reservation = 'write-fence'
                } else if (scheduledForMs + item.everyMs > 253402300799999 ||
                         beforeWrite.unixEpochMs + resolutionMs > 253402300799999) registryStatus = 'invalid-slot'
                else {
                  // Reserve each attempt before send. Retiring a last crashed
                  // attempt is a conditional state change with no worker request.
                  const candidateDelivery = {
                    version: 1, runId, scheduledForMs, everyMs: item.everyMs,
                    status: promote ? 'acked' : retire ? 'exhausted' : 'pending',
                    attempts: dispatchEnabled ? attemptNumber : 0,
                    nextAttemptAtMs: retire || promote ? previousRetryAtMs : dispatchEnabled ? beforeWrite.unixEpochMs + resolutionMs : scheduledForMs,
                    inFlightUntilMs: dispatchEnabled && !retire && !promote
                      ? (slotClaims ? slotLeaseUntilMs : beforeWrite.unixEpochMs + item.ackTimeoutMs + 500) : 0,
                    droppedScheduledForMs,
                  }
                  let claimed = 'not-stored'
                  if (ready && !dispatchEnabled) claimed = 'prepared'
                  else if (deliveryRead.status === 'not-found') {
                    const result = await deliveries.insertIfAbsent(deliveryKey, candidateDelivery)
                    claimed = result.status
                  } else if (deliveryRead.status === 'found') {
                    const result = await deliveries.compareAndSwap(deliveryKey, deliveryRead.generation, candidateDelivery)
                    claimed = result.status
                  }
                  reservation = claimed
                  if (retry && claimed === 'stored') retryReserved = 1
                  if (claimed !== 'stored' && claimed !== 'prepared') {
                    ctx.log.info('fastly_tick.selection atMs=' + clock.unixEpochMs + ' workerIndex=' + second +
                      ' enabled=true deliveryRead=' + deliveryRead.status + ' observedSlotMs=' + observedSlotMs +
                      ' inFlightUntilMs=' + observedLeaseMs + ' targetSlotMs=' + scheduledForMs + ' reservation=' + claimed)
                  }
                  if (claimed === 'stored' || claimed === 'prepared') {
                    selected++
                    if (dropping && claimed === 'stored') dropped++
                    if (retire) { exhausted++; dispatch = 'exhausted' }
                    else if (dispatchEnabled && !promote) {
                      const workerToken = await ctx.secret.get('UPTIME_TICK_TOKEN')
                      let validToken = true
                      if (!workerToken || workerToken.length < 32 || workerToken.length > 256) validToken = false
                      else {
                        for (let c = 0; c < 256 && c < workerToken.length; c++) {
                          if (workerToken[c] <= ' ' || workerToken[c] > '~') validToken = false
                        }
                      }
                      let retryAck = 'not-found'
                      if (slotClaims && retry && validToken) {
                        const ackStatus = await retryAckStatus(ctx, ackKey, beforeWrite.unixEpochMs + 0,
                          clock.unixEpochMs + sendCutoffMs, scheduledForMs + item.everyMs - item.ackTimeoutMs)
                        retryAck = ackStatus
                      }
                      if (!validToken) dispatch = 'secret-unavailable'
                      else if (retryAck !== 'not-found') dispatch = 'retry-suppressed'
                      else {
                        const beforeSend = await ctx.time.now()
                        if (beforeSend.status !== 'ok' || beforeSend.unixEpochMs < beforeWrite.unixEpochMs) dispatch = 'clock-unavailable'
                        else if ((slotClaims && beforeSend.unixEpochMs + (retry ? item.ackTimeoutMs : 0) >= scheduledForMs + item.everyMs) ||
                                 beforeSend.unixEpochMs - clock.unixEpochMs >= sendCutoffMs ||
                                 beforeSend.unixEpochMs + item.ackTimeoutMs > candidateDelivery.inFlightUntilMs ||
                                 (recovering && beforeSend.unixEpochMs + item.ackTimeoutMs >= slotEnd)) dispatch = 'budget-exhausted'
                        else {
                          // Only the compiled destination and reserved headers have authority.
                          const body = '{"worker":"' + item.id + '","scheduledForMs":' + scheduledForMs + '}'
                          if (retry) retrySent = 1
                          const reply = await sendAttempt(ctx, workerToken + '', runId, attemptNumber + 0, body, item.ackTimeoutMs + 0)
                          if (reply === 'timeout' || reply === 'transport') {
                            dispatch = 'unacknowledged'
                            dispatchError = reply
                          } else {
                            sends++
                            const lateness = beforeSend.unixEpochMs - scheduledForMs
                            if (lateness > dispatchLatenessMs) dispatchLatenessMs = lateness
                            if (attemptNumber > 1) redeliveries++
                            const afterAck = await ctx.time.now()
                            if (afterAck.status !== 'ok' || afterAck.unixEpochMs < beforeSend.unixEpochMs) dispatch = 'clock-unavailable'
                            else {
                              ackLatencyMs = afterAck.unixEpochMs - beforeSend.unixEpochMs
                              if (ackLatencyMs >= item.ackTimeoutMs) dispatch = 'late-ack'
                              else if (reply === 'matched') dispatch = 'acked'
                              else dispatch = 'unacknowledged'
                              if (dispatch === 'acked') {
                                acks++
                                if (attemptNumber > 1) ctx.log.info('{"event":"fastly_tick.retry_ack","receiver":"fastly-tick","FASTLYTICKDISPATCH":"RETRYACK"}')
                                if (ackLatencyOneMs < 0) ackLatencyOneMs = ackLatencyMs
                                else ackLatencyTwoMs = ackLatencyMs
                              } else if (dispatch === 'late-ack') ackTimeouts++
                              else invalidAcks++
                              // Settle only the identical attempt under its current generation.
                              const outcome = dispatch === 'acked' ? 'acked' : attemptNumber >= attemptLimit ? 'exhausted' : 'pending'
                              let ackSettled = false
                              if (slotClaims && dispatch === 'acked') {
                                if (afterAck.unixEpochMs - clock.unixEpochMs < requestWorkBudgetMs - 500) {
                                  ctx.log.info('{"FASTLYTICKSETTLE":"PRIMARYATTEMPT"}')
                                  const saved = await ackRecords.insertIfAbsent(ackKey, { version: 1, runId, scheduledForMs })
                                  if (saved.status === 'stored') ctx.log.info('{"FASTLYTICKSETTLE":"PRIMARYSTORED"}')
                                  else ctx.log.info('{"FASTLYTICKSETTLE":"PRIMARYUNCONFIRMED"}')
                                }
                              } else if (afterAck.unixEpochMs - clock.unixEpochMs < requestWorkBudgetMs - 500) {
                                const receipt = await deliveries.getVersioned(deliveryKey)
                                if (receipt.status === 'found') {
                                  ctx.state.set('tickPhase', 'delivery')
                                  ctx.encodeJson(receipt.value, 'tick.Delivery')
                                  if (receipt.value.version === 1 && receipt.value.runId === runId && receipt.value.status === 'pending' &&
                                      receipt.value.attempts === attemptNumber && receipt.value.inFlightUntilMs === candidateDelivery.inFlightUntilMs &&
                                      receipt.value.everyMs === item.everyMs && receipt.value.scheduledForMs === scheduledForMs &&
                                      receipt.value.nextAttemptAtMs === candidateDelivery.nextAttemptAtMs &&
                                      receipt.value.droppedScheduledForMs === candidateDelivery.droppedScheduledForMs) {
                                    const beforeSettle = await ctx.time.now()
                                    if (beforeSettle.status === 'ok' && beforeSettle.unixEpochMs >= afterAck.unixEpochMs &&
                                        beforeSettle.unixEpochMs - clock.unixEpochMs < requestWorkBudgetMs - 500) {
                                      if (outcome === 'acked') ctx.log.info('{"FASTLYTICKSETTLE":"PRIMARYATTEMPT"}')
                                      const settled = await deliveries.compareAndSwap(deliveryKey, receipt.generation, {
                                        version: 1, runId, scheduledForMs, everyMs: item.everyMs, status: outcome,
                                        attempts: attemptNumber, nextAttemptAtMs: candidateDelivery.nextAttemptAtMs, inFlightUntilMs: 0,
                                        droppedScheduledForMs,
                                      })
                                      if (settled.status === 'stored' && outcome === 'exhausted') exhausted++
                                      if (outcome === 'acked') {
                                        if (settled.status === 'stored') {
                                          ackSettled = true
                                          ctx.log.info('{"FASTLYTICKSETTLE":"PRIMARYSTORED"}')
                                        } else if (settled.status === 'not-stored' && settled.reason === 'throttled') {
                                          ctx.log.info('{"FASTLYTICKSETTLE":"PRIMARYTHROTTLED"}')
                                        } else {
                                          ctx.log.info('{"FASTLYTICKSETTLE":"PRIMARYUNCONFIRMED"}')
                                        }
                                      }
                                    }
                                  }
                                }
                              }
                              if (!slotClaims && dispatch === 'acked' && !ackSettled) {
                                const beforeAckRecord = await ctx.time.now()
                                if (beforeAckRecord.status === 'ok' && beforeAckRecord.unixEpochMs >= afterAck.unixEpochMs &&
                                    beforeAckRecord.unixEpochMs - clock.unixEpochMs < requestWorkBudgetMs - 500) {
                                  ctx.log.info('{"FASTLYTICKSETTLE":"FALLBACKATTEMPT"}')
                                  const ackRecorded = await recordAck(ctx, ackKey, runId, scheduledForMs,
                                    beforeAckRecord.unixEpochMs + 0, clock.unixEpochMs + requestWorkBudgetMs - 500)
                                  if (ackRecorded === 'stored') ctx.log.info('{"FASTLYTICKSETTLE":"FALLBACKSTORED"}')
                                  else if (ackRecorded === 'present') ctx.log.info('{"FASTLYTICKSETTLE":"FALLBACKPRESENT"}')
                                  else ctx.log.info('{"FASTLYTICKSETTLE":"FALLBACKUNCONFIRMED"}')
                                }
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
            if (traceDecisions) {
              // Short worker IDs can redact lowercase decision text in Native logs.
              if (retryEligible === 1) ctx.log.info('{"FASTLYTICKRETRY":' + clock.unixEpochMs +
                ',"INDEX":' + second + ',"POSITION":2,"RESERVED":' + retryReserved + ',"SENT":' + retrySent + '}')
              if (writeFence !== 'none') ctx.log.info('{"FASTLYTICKWRITEFENCE":' + clock.unixEpochMs +
                ',"INDEX":' + second + ',"POSITION":2,"REASON":"' + writeFence + '"}')
              ctx.log.info('fastly_tick.decision atMs=' + clock.unixEpochMs + ' workerIndex=' + second +
                ' position=2 targetSlotMs=' + (clock.unixEpochMs - clock.unixEpochMs % item.everyMs) +
                ' deliveryRead=' + readStatus + ' observedSlotMs=' + observedSlotMs +
                ' generationTag=' + generationTag + ' inFlightUntilMs=' + observedLeaseMs +
                ' ack=' + ackCheck + ' reservation=' + reservation +
                ' elapsedMs=' + elapsedMs + ' cutoffMs=' + preparationCutoffMs)
            }
          }

        }
      }
    }
    // A failed fetch has unknown delivery. Keep the complete-outcome stream
    // scoped to fully observed sweeps and expose the last dispatch independently.
    if (dispatchError !== '') {
      if (traceDecisions) {
        const finished = await ctx.time.now()
        const elapsed = finished.status === 'ok' && finished.unixEpochMs >= clock.unixEpochMs ? finished.unixEpochMs - clock.unixEpochMs : -1
        ctx.log.info(trace + ' exit=' + dispatchError + ' dispatch=' + dispatch + ' sends=' + sends + ' elapsedMs=' + elapsed)
      }
      if (redeliveries === 0) return ctx.text('healthy', { headers: {
        'cache-control': 'no-store', 'x-tick-admission': admission,
        'x-tick-dispatch': dispatch, 'x-tick-dispatch-error': dispatchError,
      } })
      return ctx.text('healthy', { headers: {
        'cache-control': 'no-store', 'x-tick-admission': admission,
        'x-tick-dispatch': dispatch, 'x-tick-dispatch-error': dispatchError,
        'x-tick-redeliveries': '' + redeliveries,
      } })
    }
    const afterWork = await ctx.time.now()
    const responseElapsedMs = afterWork.status === 'ok' && afterWork.unixEpochMs >= clock.unixEpochMs ?
      afterWork.unixEpochMs - clock.unixEpochMs : -1
    if (traceDecisions) ctx.log.info(trace + ' exit=' + dispatch + ' registry=' + registryStatus + ' sends=' + sends +
      ' elapsedMs=' + responseElapsedMs)
    // Best-effort, closed observations only. Failed log delivery never gates work.
    ctx.log.info(ctx.encodeJson({
      event: 'fastly_tick.outcome', receiver: 'fastly-tick', kind: probeKind, atMs: clock.unixEpochMs,
      popMode, receiverPop: 'unavailable', admission, registry: registryStatus,
      considered, selected, sends, acks, ackTimeouts, invalidAcks, redeliveries, exhausted, dropped,
      ackLatencyOneMs, ackLatencyTwoMs, dispatchLatenessMs, responseElapsedMs,
    }, 'tick.Observation'))
    if (ackLatencyMs >= 0) {
      return ctx.text('healthy', { headers: {
        'cache-control': 'no-store', 'x-tick-admission': admission,
        'x-tick-next-sweep-at-ms': '' + nextSweepAtMs,
        'x-tick-dispatch': dispatch, 'x-tick-ack-latency-ms': '' + ackLatencyMs,
        'x-tick-registry': registryStatus, 'x-tick-workers-considered': '' + considered,
        'x-tick-workers-selected': '' + selected, 'x-tick-sends': '' + sends,
        'x-tick-redeliveries': '' + redeliveries, 'x-tick-exhausted': '' + exhausted, 'x-tick-dropped': '' + dropped,
        'x-tick-acks': '' + acks, 'x-tick-ack-timeouts': '' + ackTimeouts, 'x-tick-invalid-acks': '' + invalidAcks,
        'x-tick-ack-latency-one-ms': '' + ackLatencyOneMs, 'x-tick-ack-latency-two-ms': '' + ackLatencyTwoMs,
        'x-tick-dispatch-lateness-ms': '' + dispatchLatenessMs, 'x-tick-response-elapsed-ms': '' + responseElapsedMs,
        'x-tick-observed-at-ms': '' + clock.unixEpochMs, 'x-tick-probe-kind': probeKind,
        'x-tick-pop-mode': popMode, 'x-tick-receiver-pop': 'unavailable',
      } })
    }
    return ctx.text('healthy', { headers: {
      'cache-control': 'no-store', 'x-tick-admission': admission,
      'x-tick-next-sweep-at-ms': '' + nextSweepAtMs,
      'x-tick-dispatch': dispatch,
      'x-tick-registry': registryStatus, 'x-tick-workers-considered': '' + considered,
      'x-tick-workers-selected': '' + selected, 'x-tick-sends': '' + sends,
      'x-tick-redeliveries': '' + redeliveries, 'x-tick-exhausted': '' + exhausted, 'x-tick-dropped': '' + dropped,
      'x-tick-acks': '' + acks, 'x-tick-ack-timeouts': '' + ackTimeouts, 'x-tick-invalid-acks': '' + invalidAcks,
      'x-tick-ack-latency-one-ms': '' + ackLatencyOneMs, 'x-tick-ack-latency-two-ms': '' + ackLatencyTwoMs,
      'x-tick-dispatch-lateness-ms': '' + dispatchLatenessMs, 'x-tick-response-elapsed-ms': '' + responseElapsedMs,
      'x-tick-observed-at-ms': '' + clock.unixEpochMs, 'x-tick-probe-kind': probeKind,
      'x-tick-pop-mode': popMode, 'x-tick-receiver-pop': 'unavailable',
    } })
  }
  const afterSkip = await ctx.time.now()
  const responseElapsedMs = afterSkip.status === 'ok' && afterSkip.unixEpochMs >= clock.unixEpochMs ?
    afterSkip.unixEpochMs - clock.unixEpochMs : -1
  if (traceDecisions) ctx.log.info(trace + ' exit=' + admission + ' sends=0 elapsedMs=' + responseElapsedMs)
  ctx.log.info(ctx.encodeJson({
    event: 'fastly_tick.outcome', receiver: 'fastly-tick', kind: probeKind, atMs: clock.unixEpochMs,
    popMode, receiverPop: 'unavailable', admission, registry: 'not-read',
    considered: 0, selected: 0, sends: 0, acks: 0, ackTimeouts: 0, invalidAcks: 0,
    redeliveries: 0, exhausted: 0, dropped: 0, ackLatencyOneMs: -1, ackLatencyTwoMs: -1,
    dispatchLatenessMs: -1, responseElapsedMs,
  }, 'tick.Observation'))
  return ctx.text('healthy', {
    status: 200,
    headers: { 'cache-control': 'no-store', 'x-tick-admission': admission,
      'x-tick-observed-at-ms': '' + clock.unixEpochMs, 'x-tick-probe-kind': probeKind,
      'x-tick-pop-mode': popMode, 'x-tick-receiver-pop': 'unavailable',
      'x-tick-response-elapsed-ms': '' + responseElapsedMs,
    },
  })
})

// The slot layout needs the worker cadence to address its current claim.
async function currentWorkerSlot(ctx: PulseContext, workerId: string, nowMs: number): Promise<number> {
  const registryStore = ctx.kv<Registry>('tick')
  const seen = await registryStore.getVersioned('fastly-tick-v1/workers')
  if (seen.status !== 'found') return -1
  ctx.state.set('tickPhase', 'status-delivery')
  ctx.encodeJson(seen.value, 'tick.Registry')
  const registry = seen.value
  if (registry.schema !== 'fastly-tick.registry.v1' || registry.workers.length > 8) return -1
  let slot = -1
  let matches = 0
  for (let i = 0; i < 8 && i < registry.workers.length; i++) {
    const item = registry.workers[i]
    if (item.id === workerId && item.everyMs >= 5000 && item.everyMs <= 86400000 && item.everyMs % 5000 === 0) {
      matches++
      slot = nowMs - nowMs % item.everyMs
    }
  }
  return matches === 1 ? slot : -1
}

// Read-only status. The legacy selector reads the latest delivery; the slot
// selector reads the configured worker's current UTC slot, with no history scan.
app.get('/__tick/status', async (ctx) => {
  const traceDecisions = /* @build traceDecisions */ false
  const headers = ctx.req.headers
  let supplied = ''
  let matches = 0
  let workerId = ''
  let workerMatches = 0
  if (headers.length > 64) {
    if (traceDecisions) ctx.log.info('fastly_tick.admission route=status auth=rejected exit=outside-admission')
    return ctx.text('unauthorized', { status: 401 })
  }
  for (let i = 0; i < 64 && i < headers.length; i++) {
    const pair = headers[i]
    if (pair[0] === 'x-tick-probe-token') { supplied = pair[1]; matches++ }
    if (pair[0] === 'x-tick-worker-id') { workerId = pair[1]; workerMatches++ }
  }
  if (matches !== 1 || !supplied) {
    if (traceDecisions) ctx.log.info('fastly_tick.admission route=status auth=rejected exit=outside-admission')
    return ctx.text('unauthorized', { status: 401 })
  }
  const expected = await ctx.secret.get('TICK_PROBE_TOKEN')
  if (!expected || supplied !== expected) {
    if (traceDecisions) ctx.log.info('fastly_tick.admission route=status auth=rejected exit=outside-admission')
    return ctx.text('unauthorized', { status: 401 })
  }
  if (traceDecisions) ctx.log.info('fastly_tick.admission route=status auth=accepted exit=outside-admission')
  let validWorker = workerMatches <= 1 && (workerMatches === 0 || (workerId.length >= 1 && workerId.length <= 32))
  for (let i = 0; i < 32 && i < workerId.length; i++) {
    const char = workerId[i]
    if (!((char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') || char === '-' || char === '_')) validWorker = false
  }
  if (!validWorker) return ctx.text('invalid worker', { status: 400, headers: { 'cache-control': 'no-store' } })
  const clock = await ctx.time.now()
  if (clock.status !== 'ok') return ctx.text('status unavailable', { status: 503, headers: { 'cache-control': 'no-store' } })
  let sweepRead = 'failed'
  let nextSweepAtMs = -1
  const sweeps = ctx.kv<Sweep>('tick')
  const sweep = await sweeps.getVersioned('fastly-tick-v1/sweep')
  sweepRead = sweep.status
  if (sweep.status === 'found') {
    ctx.state.set('tickPhase', 'status-sweep')
    ctx.encodeJson(sweep.value, 'tick.Sweep')
    if (sweep.value.version !== 1 || sweep.value.nextSweepAtMs < 0 ||
        sweep.value.nextSweepAtMs > 253402300799999 || sweep.value.nextSweepAtMs % 1 !== 0 ||
        (sweep.value.nextWorkerIndex !== undefined && (sweep.value.nextWorkerIndex < 0 ||
         sweep.value.nextWorkerIndex > 7 || sweep.value.nextWorkerIndex % 1 !== 0)) ||
        (sweep.value.rotation !== undefined && (sweep.value.rotation < 0 ||
         sweep.value.rotation > 839 || sweep.value.rotation % 1 !== 0))) sweepRead = 'invalid'
    else nextSweepAtMs = sweep.value.nextSweepAtMs
  }
  let deliveryRead = 'not-requested'
  let deliveryStatus = 'unknown'
  let scheduledForMs = -1
  let attempts = -1
  let nextAttemptAtMs = -1
  let inFlightUntilMs = -1
  let droppedScheduledForMs = -1
  const slotClaims = /* @build slotClaims */ false
  if (workerMatches === 1) {
    let targetSlot = -1
    if (slotClaims) {
      const beforeRegistry = await ctx.time.now()
      if (beforeRegistry.status === 'ok' && beforeRegistry.unixEpochMs >= clock.unixEpochMs &&
          beforeRegistry.unixEpochMs - clock.unixEpochMs < 1500) {
        const currentSlot = await currentWorkerSlot(ctx, workerId, clock.unixEpochMs + 0)
        targetSlot = currentSlot
      } else deliveryRead = 'budget-exhausted'
    }
    const beforeRead = await ctx.time.now()
    if (beforeRead.status !== 'ok' || beforeRead.unixEpochMs < clock.unixEpochMs ||
        beforeRead.unixEpochMs - clock.unixEpochMs >= 1500) deliveryRead = 'budget-exhausted'
    else if (slotClaims && targetSlot < 0) {
      if (deliveryRead !== 'budget-exhausted') deliveryRead = 'slot-unavailable'
    } else {
      const deliveries = ctx.kv<Delivery>('tick')
      const runId = workerId + ':slot:' + targetSlot
      const deliveryKey = slotClaims ? 'fastly-tick-v2/claim/' + runId : 'fastly-tick-v1/delivery/' + workerId
      const ackKey = slotClaims ? 'fastly-tick-v2/ack/' + runId : 'fastly-tick-v1/ack/' + workerId
      const delivery = await deliveries.getVersioned(deliveryKey)
      deliveryRead = delivery.status
      if (delivery.status === 'found') {
        ctx.state.set('tickPhase', 'status-delivery')
        ctx.encodeJson(delivery.value, 'tick.Delivery')
        const value = delivery.value
        if ((slotClaims && value.scheduledForMs !== targetSlot) || value.version !== 1 || value.scheduledForMs < 0 || value.scheduledForMs > 253402300799999 ||
            value.scheduledForMs % 1 !== 0 || value.runId !== workerId + ':slot:' + value.scheduledForMs ||
            value.everyMs < 5000 || value.everyMs > 86400000 || value.everyMs % 5000 !== 0 ||
            value.scheduledForMs % value.everyMs !== 0 ||
            (value.status !== 'pending' && value.status !== 'acked' && value.status !== 'exhausted') ||
            value.attempts < 0 || value.attempts > 3 || value.attempts % 1 !== 0 ||
            (value.status === 'acked' && value.attempts === 0) ||
            value.nextAttemptAtMs < 0 || value.nextAttemptAtMs > 253402300799999 || value.nextAttemptAtMs % 1 !== 0 ||
            value.inFlightUntilMs < 0 || value.inFlightUntilMs > 253402300799999 || value.inFlightUntilMs % 1 !== 0 ||
            (value.droppedScheduledForMs !== undefined && (value.droppedScheduledForMs < -1 ||
             value.droppedScheduledForMs >= value.scheduledForMs || value.droppedScheduledForMs % 1 !== 0))) deliveryRead = 'invalid'
        else {
          deliveryStatus = value.status
          // An attempted pending record may hold an ACK whose settlement was
          // throttled; report the ACK record's outcome for that same invocation.
          if ((slotClaims || value.status === 'pending') && value.attempts > 0) {
            if (slotClaims) deliveryStatus = 'unknown'
            const beforeAckRead = await ctx.time.now()
            if (beforeAckRead.status === 'ok' && beforeAckRead.unixEpochMs >= beforeRead.unixEpochMs &&
                beforeAckRead.unixEpochMs - clock.unixEpochMs < 1500) {
              const ackRecords = ctx.kv<Ack>('tick')
              const ack = await ackRecords.getVersioned(ackKey)
              if (ack.status === 'found') {
                ctx.encodeJson(ack.value, 'tick.Ack')
                if (ack.value.version === 1 && ack.value.runId === value.runId &&
                    ack.value.scheduledForMs === value.scheduledForMs) deliveryStatus = 'acked'
              } else if (slotClaims && ack.status === 'not-found') deliveryStatus = value.status
            }
          }
          scheduledForMs = value.scheduledForMs
          attempts = value.attempts
          nextAttemptAtMs = value.nextAttemptAtMs
          inFlightUntilMs = value.inFlightUntilMs
          if (value.droppedScheduledForMs !== undefined) droppedScheduledForMs = value.droppedScheduledForMs
        }
      }
    }
  }
  const resolutionMs = /* @build resolutionMs */ 15000
  const dispatchEnabled = /* @build dispatchEnabled */ false
  const responseReserveMs = /* @build responseReserveMs */ 1000
  const healthcheckTimeoutMs = /* @build healthcheckTimeoutMs */ 5000
  return ctx.json({
    schema: 'fastly-tick.status.v1', timingProfile: /* @build timingProfile */ "standard", observedAtMs: clock.unixEpochMs, scope: slotClaims ? 'current-slot' : 'current-persisted-records',
    dispatch: dispatchEnabled ? 'enabled' : 'disabled', popMode: 'all', receiverPop: 'unavailable',
    logging: 'stdio', liveGate: 'deferred', resolutionMs, kvBudgetMs: 1500, requestWorkBudgetMs: 4000,
    responseReserveMs, healthcheckTimeoutMs, ackTimeoutCapMs: 1000, maxSends: 2,
    sweepRead, nextSweepAtMs, workerId, deliveryRead, deliveryStatus, scheduledForMs,
    attempts, nextAttemptAtMs, inFlightUntilMs, droppedScheduledForMs,
  }, { schema: 'tick.Status', headers: { 'cache-control': 'no-store' } })
})

app.error(async (error, ctx, next) => {
  if ((error as { code?: string }).code === 'PULSE_SCHEMA_ENCODE') {
    const phase = ctx.state.get('tickPhase')
    if (phase === 'status-sweep' || phase === 'status-delivery') {
      return ctx.text('status unavailable', { status: 503, headers: { 'cache-control': 'no-store' } })
    }
    const traceDecisions = /* @build traceDecisions */ false
    if (phase === 'registry' || phase === 'delivery') {
      if (traceDecisions) ctx.log.info('' + ctx.state.get('tickAdmissionTrace') + ' exit=invalid-' + phase)
      return ctx.text('healthy', { headers: {
        'cache-control': 'no-store', 'x-tick-admission': 'admitted',
        'x-tick-registry': phase === 'registry' ? 'invalid' : 'invalid-delivery',
      } })
    }
    if (traceDecisions) ctx.log.info('' + ctx.state.get('tickAdmissionSchemaTrace'))
    return ctx.text('healthy', { headers: {
      'cache-control': 'no-store', 'x-tick-admission': 'invalid-state',
    } })
  }
  return next(error)
})

export default app
