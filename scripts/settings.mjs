const profiles = {
  standard: { resolutionMs: 15000, healthcheckTimeoutMs: 5000, responseReserveMs: 1000 },
  'five-second': { resolutionMs: 5000, healthcheckTimeoutMs: 4500, responseReserveMs: 500 },
}

export function timingSettings(timingProfile = 'standard') {
  if (typeof timingProfile !== 'string' || !Object.hasOwn(profiles, timingProfile)) {
    throw new Error('Choose standard or five-second for timingProfile')
  }
  return { timingProfile, ...profiles[timingProfile] }
}
