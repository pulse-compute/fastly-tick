import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { parseEvent } from './observe.mjs'

// One fixed-cadence worker cohort, one log source, one KV key census.
// Use the same UTC alignment and half-open window as the receiver.
export async function qualifySlots({ startMs, endMs, everyMs, workers, receiptPrefix = 'receipt/' }, keys, lines, source) {
  const validTime = ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 253402300799999
  assert.ok(validTime(startMs) && validTime(endMs) && endMs > startMs, 'Invalid measurement window')
  assert.ok(Number.isInteger(everyMs) && everyMs >= 5000 && everyMs <= 86400000 && everyMs % 5000 === 0, 'Invalid worker period')
  assert.ok(Array.isArray(workers) && workers.length >= 1 && workers.length <= 8 &&
    workers.every(w => typeof w === 'string' && /^[a-z0-9_-]{1,32}$/.test(w)) &&
    new Set(workers).size === workers.length, 'Supply unique worker IDs for the measured cohort')
  assert.ok(['named-stdout', 'managed-tail'].includes(source), 'Specify one log source')
  assert.ok(Array.isArray(keys) && keys.every(k => typeof k === 'string'), 'Expected a JSON array of KV keys')

  assert.ok(typeof receiptPrefix === 'string' && receiptPrefix.length > 0, 'Invalid receipt prefix')
  const first = Math.ceil(startMs / everyMs) * everyMs
  const stop = Math.floor(endMs / everyMs) * everyMs
  const receipts = new Set(keys)
  const sweeps = new Map()
  for await (const line of lines) {
    const event = parseEvent(line)
    if (event?.kind !== 'healthcheck' || event.atMs < first || event.atMs >= stop) continue
    if (event.event === 'fastly_tick.outcome' && event.admission === 'admitted') {
      sweeps.set(event.atMs, event.sends)
    } else if (event.event === 'fastly_tick.admitted' && !sweeps.has(event.atMs)) {
      sweeps.set(event.atMs, null)
    }
  }

  const slots = []
  const perWorker = Object.fromEntries(workers.map(w => [w, { receipts: 0, longestMissedSlots: 0 }]))
  const gaps = new Map()
  let totalReceipts = 0
  for (let slotMs = first; slotMs < stop; slotMs += everyMs) {
    let count = 0
    for (const w of workers) {
      const received = slotMs > 0 && receipts.has(receiptPrefix + w + ':slot:' + slotMs)
      const missed = received ? 0 : (gaps.get(w) ?? 0) + 1
      gaps.set(w, missed)
      if (received) { perWorker[w].receipts++; count++ }
      perWorker[w].longestMissedSlots = Math.max(perWorker[w].longestMissedSlots, missed)
    }
    totalReceipts += count
    slots.push({ slotMs, receipts: count, admittedObserved: 0, bySendsObserved: [0, 0, 0], unknownSends: 0 })
  }
  for (const [atMs, sends] of sweeps) {
    const slot = slots[Math.floor((atMs - first) / everyMs)]
    slot.admittedObserved++
    if (sends === null) slot.unknownSends++
    else slot.bySendsObserved[sends]++
  }
  const requiredSweeps = Math.ceil(workers.length / 2)
  for (const slot of slots) {
    // Each observed zero/one-send outcome removes two/one possible deliveries
    // from the two-per-admission ceiling, including for partially captured logs.
    const [zeroSend, oneSend] = slot.bySendsObserved
    slot.minimumAdmissions = Math.max(slot.admittedObserved,
      Math.ceil((slot.receipts + 2 * zeroSend + oneSend) / 2))
  }
  const sweepTimes = [...sweeps.keys()].sort((a, b) => a - b)
  let longestObservedSweepSpacingMs = null
  for (let i = 1; i < sweepTimes.length; i++) {
    longestObservedSweepSpacingMs = Math.max(longestObservedSweepSpacingMs ?? 0, sweepTimes[i] - sweepTimes[i - 1])
  }
  const opportunities = slots.length * workers.length
  return { source, startMs, endMs, everyMs, receiptPrefix, requiredSweeps, completeSlots: slots.length, opportunities,
    totalReceipts, coverage: opportunities ? totalReceipts / opportunities : null, perWorker,
    allWorkersDeliveredSlots: slots.filter(slot => slot.receipts === workers.length).length,
    observedSweeps: sweepTimes.length,
    productiveSweepsObserved: [...sweeps.values()].filter(sends => sends > 0).length,
    slotsWithObservedSweeps: slots.filter(slot => slot.admittedObserved > 0).length,
    longestObservedSweepSpacingMs,
    slotsObservedWithRequiredSweeps: slots.filter(s => s.admittedObserved >= requiredSweeps).length,
    slotsWithRequiredSweepsProven: slots.filter(s => s.minimumAdmissions >= requiredSweeps).length,
    scope: 'Complete UTC slots and durable receipts. Log counts are observed lower bounds. Missing logs leave actual admissions and sends unknown.',
    slots }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [config, census, source] = process.argv.slice(2)
  assert.ok(process.argv.length === 5, 'Use qualify-slots.mjs WINDOW.json RECEIPT-KEYS.json named-stdout|managed-tail < receiver.log')
  const read = path => JSON.parse(readFileSync(path, 'utf8'))
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  console.log(JSON.stringify(await qualifySlots(read(config), read(census), lines, source)))
}
