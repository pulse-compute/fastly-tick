// These source fragments are compiled only in the isolated profile build.
// Never include raw headers, registry documents, tokens or KV generations.
export const decisionFields = {
  readFields: `let readStatus = 'not-read'
let generationTag = '-'`,
  reservation: `let reservation = 'skipped'`,
  retryFields: `let retryEligible = 0
let retryReserved = 0
let retrySent = 0
let elapsedMs = -1`,
  beforeRead: `if (beforeRead.status === 'ok') elapsedMs = beforeRead.unixEpochMs - clock.unixEpochMs`,
  readFence: `reservation = 'read-fence'`,
  deliveryRead: `readStatus = deliveryRead.status`,
  retry: `retryEligible = 1`,
  beforeWrite: `elapsedMs = beforeWrite.status === 'ok' ? beforeWrite.unixEpochMs - clock.unixEpochMs : -1`,
  writeFence: `reservation = 'write-fence'`,
  claim: `reservation = claimed
if (retry && claimed === 'stored') retryReserved = 1`,
  sent: `if (retry) retrySent = 1`,
}

export const stdout = {
  headerLimit: `ctx.log.info('fastly_tick.admission route=probe kind=unchecked auth=rejected read=unattempted write=unattempted exit=header-limit')`,
  badHeaders: `ctx.log.info('fastly_tick.admission route=probe kind=' + probeKind + ' auth=rejected read=unattempted write=unattempted exit=missing-or-duplicate')`,
  badToken: `ctx.log.info('fastly_tick.admission route=probe kind=' + probeKind + ' auth=rejected read=unattempted write=unattempted exit=secret-mismatch')`,
  clockFailure: `ctx.log.info('fastly_tick.admission route=probe kind=' + probeKind +
  ' auth=accepted atMs=-1 read=unattempted write=unattempted exit=clock-unavailable')`,
  popFilter: `ctx.log.info('fastly_tick.admission route=probe kind=' + probeKind + ' auth=accepted read=unattempted write=unattempted exit=pop-unavailable')`,
  earlyExit: `ctx.log.info('fastly_tick.admission route=probe kind=' + probeKind + ' auth=accepted read=unattempted write=unattempted atMs=' + clock.unixEpochMs + ' elapsedMs=' + responseElapsedMs + ' exit=' + admission)`,
  admissionFields: `let generationTag = '-'
let observedNextMs = -1
let write = 'unattempted'
let writeResult = 'unattempted'`,
  seen: `const gen = seen.generation
if (gen.length === 29) generationTag = gen[23] + gen[24] + gen[25] + gen[26] + gen[27] + gen[28]
ctx.state.set('tickAdmissionSchemaTrace', 'fastly_tick.admission route=probe kind=' + probeKind +
  ' auth=accepted atMs=' + clock.unixEpochMs + ' read=found generationTag=' + generationTag +
  ' write=unattempted exit=invalid-state')`,
  observedNext: `observedNextMs = value.nextSweepAtMs`,
  insert: `write = 'insert'
writeResult = claim.status
if (claim.status === 'not-stored') writeResult = claim.status + '/' + claim.reason`,
  cas: `write = 'cas'
writeResult = claim.status
if (claim.status === 'not-stored') writeResult = claim.status + '/' + claim.reason`,
  recheck: `ctx.log.info('fastly_tick.sweep_recheck atMs=' + clock.unixEpochMs +
  ' firstWrite=conflict read=' + fresh.status)`,
  recheckInvalid: `ctx.state.set('tickAdmissionSchemaTrace', 'fastly_tick.admission route=probe kind=' + probeKind +
  ' auth=accepted atMs=' + clock.unixEpochMs + ' read=found write=cas result=conflict recheck=invalid-state exit=invalid-state')`,
  casRetry: `write = 'cas-retry'
writeResult = retry.status
if (retry.status === 'not-stored') writeResult = retry.status + '/' + retry.reason`,
  admission: `  const dueDecision = due ? 'yes' : admission === 'not-due' ? 'no' : 'unknown'
  const trace = 'fastly_tick.admission route=probe kind=' + probeKind + ' auth=accepted atMs=' + clock.unixEpochMs +
    ' read=' + seen.status + ' generationTag=' + generationTag + ' observedNextMs=' + observedNextMs +
    ' due=' + dueDecision + ' write=' + write + ' result=' + writeResult + ' admission=' + admission
  ctx.state.set('tickAdmissionTrace', trace)`,
  spare: `ctx.log.info('{"FASTLYTICKSPARE":' + clock.unixEpochMs +
  ',"P1":' + first + ',"P2":' + second + '}')`,
  dispatchError: `const finished = await ctx.time.now()
const elapsed = finished.status === 'ok' && finished.unixEpochMs >= clock.unixEpochMs ? finished.unixEpochMs - clock.unixEpochMs : -1
ctx.log.info(trace + ' exit=' + dispatchError + ' dispatch=' + dispatch + ' sends=' + sends + ' elapsedMs=' + elapsed)`,
  finished: `ctx.log.info(trace + ' exit=' + dispatch + ' registry=' + registryStatus + ' sends=' + sends +
  ' elapsedMs=' + responseElapsedMs)`,
  notAdmitted: `ctx.log.info(trace + ' exit=' + admission + ' sends=0 elapsedMs=' + responseElapsedMs)`,
  statusHeader: `ctx.log.info('fastly_tick.admission route=status auth=rejected exit=outside-admission')`,
  statusAuth: `ctx.log.info('fastly_tick.admission route=status auth=accepted exit=outside-admission')`,
  invalidWorker: `ctx.log.info('' + ctx.state.get('tickAdmissionTrace') + ' exit=invalid-' + phase)`,
  invalidSweep: `ctx.log.info('' + ctx.state.get('tickAdmissionSchemaTrace'))`,
  generation: `const gen = deliveryRead.generation
// Low 24 bits of the Native provider's 16-hex-digit generation.
if (gen.length === 29) generationTag = gen[23] + gen[24] + gen[25] + gen[26] + gen[27] + gen[28]`,
  decision1: `// Short worker IDs can redact lowercase decision text in Native logs.
if (retryEligible === 1) ctx.log.info('{"FASTLYTICKRETRY":' + clock.unixEpochMs +
  ',"INDEX":' + first + ',"POSITION":1,"RESERVED":' + retryReserved + ',"SENT":' + retrySent + '}')
if (writeFence !== 'none') ctx.log.info('{"FASTLYTICKWRITEFENCE":' + clock.unixEpochMs +
  ',"INDEX":' + first + ',"POSITION":1,"REASON":"' + writeFence + '"}')
ctx.log.info('fastly_tick.decision atMs=' + clock.unixEpochMs + ' workerIndex=' + first +
  ' position=1 targetSlotMs=' + (clock.unixEpochMs - clock.unixEpochMs % item.everyMs) +
  ' deliveryRead=' + readStatus + ' observedSlotMs=' + observedSlotMs +
  ' generationTag=' + generationTag + ' inFlightUntilMs=' + observedLeaseMs +
  ' ack=' + ackCheck + ' reservation=' + reservation +
  ' elapsedMs=' + elapsedMs + ' cutoffMs=' + kvBudgetMs)`,
  decision2: `// Short worker IDs can redact lowercase decision text in Native logs.
if (retryEligible === 1) ctx.log.info('{"FASTLYTICKRETRY":' + clock.unixEpochMs +
  ',"INDEX":' + second + ',"POSITION":2,"RESERVED":' + retryReserved + ',"SENT":' + retrySent + '}')
if (writeFence !== 'none') ctx.log.info('{"FASTLYTICKWRITEFENCE":' + clock.unixEpochMs +
  ',"INDEX":' + second + ',"POSITION":2,"REASON":"' + writeFence + '"}')
ctx.log.info('fastly_tick.decision atMs=' + clock.unixEpochMs + ' workerIndex=' + second +
  ' position=2 targetSlotMs=' + (clock.unixEpochMs - clock.unixEpochMs % item.everyMs) +
  ' deliveryRead=' + readStatus + ' observedSlotMs=' + observedSlotMs +
  ' generationTag=' + generationTag + ' inFlightUntilMs=' + observedLeaseMs +
  ' ack=' + ackCheck + ' reservation=' + reservation +
  ' elapsedMs=' + elapsedMs + ' cutoffMs=' + preparationCutoffMs)`,
}
