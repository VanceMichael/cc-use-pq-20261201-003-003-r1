import assert from 'node:assert/strict'
import test from 'node:test'
import { ground, plan } from './fixture.js'
import type { RelocationPlanInput } from '../src/visitors/relocation.js'

function relocationPlan(overrides: Partial<RelocationPlanInput> = {}): RelocationPlanInput {
  return {
    id: 'storm-move',
    sourceEventId: 'outdoor-fair',
    destinationZoneId: 'hall',
    reason: 'Thunderstorm safety evacuation',
    offeredSeats: 10,
    responseDeadline: 115,
    window: { start: 112, end: 122 },
    destinationWatts: 100,
    ...overrides,
  }
}

async function commissionRelocation(v: Awaited<ReturnType<typeof ground>>, relocationId: string,
  offeredSeats = 10, watts = 100) {
  await v.ok('crew', 'relocation-fitout-start', { relocationId })
  await v.ok('tech', 'relocation-fitout-measure', { relocationId,
    report: { type: 'power', measuredWatts: watts - 1, circuit: 'indoor' } })
  await v.ok('crew', 'relocation-fitout-measure', { relocationId,
    report: { type: 'layout', installedPlaces: offeredSeats, reference: 'relocation layout' } })
  await v.ok('examiner', 'relocation-fitout-measure', { relocationId,
    report: { type: 'egress', clear: true, inspection: 'indoor egress' } })
  await v.ok('examiner', 'relocation-fitout-accept', { relocationId })
}

test('full relocation: choices, capacity accounting, exit gating and indoor admission', async t => {
  const v = await ground(t)
  const source = plan('outdoor-fair', 100, 'yard', { audienceLimit: 20, publicHours: { start: 110, end: 120 } })
  await v.ok('org', 'schedule', source)
  await v.ok('org', 'ticket-issue', { id: 'inside-party', eventId: source.id, holder: 'Inside group', party: 4, ticketClass: 'standard' })
  await v.ok('org', 'ticket-issue', { id: 'outside-party', eventId: source.id, holder: 'Not arrived group', party: 3, ticketClass: 'standard' })
  await v.ok('org', 'ticket-issue', { id: 'late-party', eventId: source.id, holder: 'Late group', party: 2, ticketClass: 'standard' })
  v.time(100)
  await v.commission(source)
  v.time(110)
  await v.ok('gate', 'gate-open', { eventId: source.id })
  await v.ok('gate', 'gate-scan', { eventId: source.id, ticketId: 'inside-party' })
  v.time(111)
  const planned = await v.ok('org', 'relocation-plan', relocationPlan())
  assert.equal(planned.result.relocation.stage, 'candidate')
  assert.equal(planned.result.relocation.offeredSeats, 10)

  // An already-inside party accepts but remains blocked from the hall until its departure is registered.
  const insideAccept = await v.ok('gate', 'relocation-accept', { relocationId: 'storm-move', ticketId: 'inside-party' })
  assert.equal(insideAccept.result.totals.committed, 4)
  assert.equal(insideAccept.result.totals.remaining, 6)
  assert.equal(insideAccept.result.relocation.responses[0].requiresExit, true)
  // A ticket that never entered the original zone can accept with no departure obligation.
  const outsideAccept = await v.ok('gate', 'relocation-accept', { relocationId: 'storm-move', ticketId: 'outside-party' })
  assert.equal(outsideAccept.result.totals.awaitingExit, 4)
  assert.equal(outsideAccept.result.relocation.responses[1].requiresExit, false)
  // Declining and ignoring never consume indoor capacity.
  await v.ok('gate', 'relocation-decline', { relocationId: 'storm-move', ticketId: 'late-party' })
  await v.denied('RELOCATION_RESPONDED', 'gate', 'relocation-accept',
    { relocationId: 'storm-move', ticketId: 'outside-party' })

  // The original gate never re-admits once relocation starts, but the departure path stays open.
  await v.denied('ENTRY_BLOCKED', 'gate', 'gate-scan',
    { eventId: source.id, ticketId: 'outside-party' })
  await v.ok('gate', 'gate-exit', { eventId: source.id, ticketId: 'inside-party' })
  const detail = (await v.request('/v1/relocations/storm-move', 'gate')).data
  assert.equal(detail.totals.awaitingExit, 0)
  const insideRecord = detail.responses.find((r: { ticketId: string }) => r.ticketId === 'inside-party')
  assert.equal(insideRecord.sourceExitedAt, 111)
  assert.equal(insideRecord.originalExitedAt, 111)

  // The hall still runs its own commissioning; indoor entry is refused before acceptance.
  v.time(113)
  await v.ok('crew', 'relocation-fitout-start', { relocationId: 'storm-move' })
  await v.ok('tech', 'relocation-fitout-measure', { relocationId: 'storm-move',
    report: { type: 'power', measuredWatts: 99, circuit: 'indoor' } })
  await v.ok('crew', 'relocation-fitout-measure', { relocationId: 'storm-move',
    report: { type: 'layout', installedPlaces: 10, reference: 'relocation layout' } })
  await v.ok('examiner', 'relocation-fitout-measure', { relocationId: 'storm-move',
    report: { type: 'egress', clear: true, inspection: 'indoor egress' } })
  await v.denied('FITOUT_PENDING', 'gate', 'relocation-scan',
    { relocationId: 'storm-move', ticketId: 'outside-party' })
  await v.ok('examiner', 'relocation-fitout-accept', { relocationId: 'storm-move' })

  // After the deadline, silent tickets expire and do not occupy the remaining safe margin.
  v.time(116)
  const finalized = await v.ok('org', 'relocation-finalize', { relocationId: 'storm-move' })
  assert.equal(finalized.result.totals.committed, 7)
  assert.equal(finalized.result.totals.remaining, 3)
  assert.equal(finalized.result.totals.declined, 2)
  await v.denied('RELOCATION_NOT_OPEN', 'gate', 'relocation-accept',
    { relocationId: 'storm-move', ticketId: 'late-party' })

  v.time(117)
  await v.ok('gate', 'relocation-open', { relocationId: 'storm-move' })
  const firstScan = await v.ok('gate', 'relocation-scan', { relocationId: 'storm-move', ticketId: 'outside-party' })
  assert.equal(firstScan.result.inside, 3)
  // The alternative ticket cannot scan twice.
  await v.denied('TICKET_ALREADY_USED', 'gate', 'relocation-scan',
    { relocationId: 'storm-move', ticketId: 'outside-party' })
  // The original ticket still cannot re-enter the outdoor zone after holding an alternative seat.
  await v.denied('ENTRY_BLOCKED', 'gate', 'gate-scan', { eventId: source.id, ticketId: 'inside-party' })
  await v.ok('gate', 'relocation-scan', { relocationId: 'storm-move', ticketId: 'inside-party' })

  await v.ok('gate', 'relocation-gate-close', { relocationId: 'storm-move' })
  await v.denied('RELOCATION_GATE_NOT_OPEN', 'gate', 'relocation-scan',
    { relocationId: 'storm-move', ticketId: 'inside-party' })
  v.time(122)
  const closed = await v.ok('org', 'relocation-close', { relocationId: 'storm-move' })
  assert.equal(closed.result.totals.destinationAdmitted, 7)
  assert.equal(closed.result.relocation.stage, 'closed')

  // Public timetable carries aggregate timing only, never ticket ids or holder names.
  const pub = await v.request('/v1/public/schedule')
  const publicRelocation = pub.data.relocations.find((r: { id: string }) => r.id === 'storm-move')
  assert.equal(publicRelocation.committedSeats, 7)
  assert.equal(publicRelocation.remainingSeats, 3)
  assert.equal(pub.data.events.find((e: { id: string }) => e.id === source.id).state, 'relocated')
  assert(!JSON.stringify(pub.data).includes('inside-party'))
  assert(!JSON.stringify(pub.data).includes('Inside group'))
  const notices = await v.request('/v1/public/notices')
  const kinds = notices.data.entries.map((r: { kind: string }) => r.kind)
  assert.deepEqual(kinds, ['scheduled', 'admissions-open', 'relocation-finalized', 'relocation-open', 'relocation-closed'])
  assert(!JSON.stringify(notices.data).includes('Thunderstorm safety evacuation'))
  assert(!JSON.stringify(notices.data).includes('inside-party'))
})

test('parallel confirmations never overcommit the indoor safe margin', async t => {
  const v = await ground(t)
  const source = plan('outdoor-fair', 100, 'yard', { audienceLimit: 20, publicHours: { start: 110, end: 120 } })
  await v.ok('org', 'schedule', source)
  await v.ok('org', 'ticket-issue', { id: 'big-a', eventId: source.id, holder: 'Group A', party: 6, ticketClass: 'standard' })
  await v.ok('org', 'ticket-issue', { id: 'big-b', eventId: source.id, holder: 'Group B', party: 6, ticketClass: 'standard' })
  v.time(111)
  await v.ok('org', 'relocation-plan', relocationPlan({ offeredSeats: 10 }))
  const runs = await Promise.all([
    v.command('gate', 'relocation-accept', { relocationId: 'storm-move', ticketId: 'big-a' }),
    v.command('gate', 'relocation-accept', { relocationId: 'storm-move', ticketId: 'big-b' }),
  ])
  const statuses = runs.map(r => r.status).sort((a, b) => a - b)
  assert.deepEqual(statuses, [200, 409])
  const failure = runs.find(r => r.status === 409)
  assert.equal(failure?.data.error.code, 'RELOCATION_FULL')
  assert.equal(failure?.data.error.detail.remaining, 4)
  const board = (await v.request('/v1/relocations/storm-move', 'gate')).data
  assert.equal(board.totals.committed, 6)
  assert.equal(board.totals.remaining, 4)
})

test('a competing organizer cannot take the indoor zone while the relocation claim is active', async t => {
  const v = await ground(t)
  const source = plan('outdoor-fair', 100, 'yard', { audienceLimit: 20, publicHours: { start: 110, end: 120 } })
  await v.ok('org', 'schedule', source)
  v.time(111)
  await v.ok('org', 'relocation-plan', relocationPlan())
  const overlap = plan('rival', 115, 'hall', { publicHours: { start: 120, end: 126 }, setup: { start: 115, end: 120 }, teardown: { start: 126, end: 130 } })
  const denial = await v.denied('ZONE_OCCUPIED', 'org', 'schedule', overlap)
  assert.equal(denial.relocationId, 'storm-move')
  // A closure over the committed indoor window is rejected as well.
  await v.denied('ACTIVITY_BOOKED', 'crew', 'close-zone',
    { id: 'seal', zoneId: 'hall', start: 118, end: 120, reason: 'Floor work' })
  // An adjacent event that does not overlap the relocation window is still allowed.
  await v.ok('org', 'schedule', plan('after-storm', 130, 'hall'))
  // Once the relocation closes, the zone is available again.
  v.time(122)
  await v.ok('org', 'relocation-close', { relocationId: 'storm-move' })
  await v.ok('org', 'schedule', plan('late-hall', 160, 'hall'))
})

test('a previously inside ticket cannot reach the hall before its original-zone departure is registered', async t => {
  const v = await ground(t)
  const source = plan('outdoor-fair', 100, 'yard', { audienceLimit: 20, publicHours: { start: 110, end: 120 } })
  await v.ok('org', 'schedule', source)
  await v.ok('org', 'ticket-issue', { id: 'holdout', eventId: source.id, holder: 'Holdout', party: 5, ticketClass: 'standard' })
  v.time(100)
  await v.commission(source)
  v.time(110)
  await v.ok('gate', 'gate-open', { eventId: source.id })
  await v.ok('gate', 'gate-scan', { eventId: source.id, ticketId: 'holdout' })
  v.time(111)
  await v.ok('org', 'relocation-plan', relocationPlan({ offeredSeats: 8 }))
  await v.ok('gate', 'relocation-accept', { relocationId: 'storm-move', ticketId: 'holdout' })
  v.time(112)
  await commissionRelocation(v, 'storm-move', 8)
  v.time(116)
  await v.ok('org', 'relocation-finalize', { relocationId: 'storm-move' })
  v.time(117)
  await v.ok('gate', 'relocation-open', { relocationId: 'storm-move' })
  const blocked = await v.denied('SOURCE_EXIT_PENDING', 'gate', 'relocation-scan',
    { relocationId: 'storm-move', ticketId: 'holdout' })
  assert.equal(blocked, null)
  // Registering departure through the original gate clears the hold, and indoor admission then works.
  await v.ok('gate', 'gate-exit', { eventId: source.id, ticketId: 'holdout' })
  const admitted = await v.ok('gate', 'relocation-scan', { relocationId: 'storm-move', ticketId: 'holdout' })
  assert.equal(admitted.result.inside, 5)
})

test('void and stale tickets are ineligible, and an accepted seat cannot be silently voided', async t => {
  const v = await ground(t)
  const source = plan('outdoor-fair', 100, 'yard', { audienceLimit: 20, publicHours: { start: 110, end: 120 } })
  await v.ok('org', 'schedule', source)
  await v.ok('org', 'ticket-issue', { id: 'valid', eventId: source.id, holder: 'Valid', party: 2, ticketClass: 'standard' })
  await v.ok('org', 'ticket-issue', { id: 'gone', eventId: source.id, holder: 'Gone', party: 1, ticketClass: 'standard' })
  await v.ok('org', 'ticket-void', { ticketId: 'gone', reason: 'Refund' })
  v.time(111)
  await v.ok('org', 'relocation-plan', relocationPlan())
  await v.denied('TICKET_NOT_ELIGIBLE', 'gate', 'relocation-accept',
    { relocationId: 'storm-move', ticketId: 'gone' })
  await v.ok('gate', 'relocation-accept', { relocationId: 'storm-move', ticketId: 'valid' })
  await v.denied('RELOCATION_COMMITTED', 'org', 'ticket-void', { ticketId: 'valid', reason: 'Try to revoke' })
  // The committed alternative seat survives: closing still accounts for the accepted party.
  v.time(122)
  const closed = await v.ok('org', 'relocation-close', { relocationId: 'storm-move' })
  assert.equal(closed.result.totals.committed, 2)
})

test('the source activity cannot be revised or cancelled while a relocation is active', async t => {
  const v = await ground(t)
  const source = plan('outdoor-fair', 100, 'yard', { audienceLimit: 20, publicHours: { start: 110, end: 120 } })
  await v.ok('org', 'schedule', source)
  v.time(111)
  await v.ok('org', 'relocation-plan', relocationPlan())
  const later = plan('outdoor-fair', 200, 'yard', { publicHours: { start: 210, end: 220 } })
  await v.denied('RELOCATION_ACTIVE', 'org', 'revise', { proposal: later, revision: 1, reason: 'Move away' })
  await v.denied('RELOCATION_ACTIVE', 'org', 'cancel', { eventId: source.id, revision: 1, reason: 'Cancel instead' })
  v.time(122)
  await v.ok('org', 'relocation-close', { relocationId: 'storm-move' })
})

test('relocation planning enforces an indoor destination and a safe margin', async t => {
  const v = await ground(t)
  const source = plan('outdoor-fair', 100, 'yard', { audienceLimit: 20, publicHours: { start: 110, end: 120 } })
  await v.ok('org', 'schedule', source)
  v.time(111)
  await v.denied('RELOCATION_ZONE_KIND', 'org', 'relocation-plan',
    relocationPlan({ destinationZoneId: 'court' }))
  await v.denied('BAD_QUANTITY', 'org', 'relocation-plan',
    relocationPlan({ offeredSeats: 1000 }))
  await v.denied('RELOCATION_WINDOW', 'org', 'relocation-plan',
    relocationPlan({ window: { start: 130, end: 135 } }))
  await v.denied('RELOCATION_SAME_ZONE', 'org', 'relocation-plan',
    relocationPlan({ destinationZoneId: 'yard' }))
})

test('declined and unanswered parties never hold indoor capacity, so released seats stay bookable', async t => {
  const v = await ground(t)
  const source = plan('outdoor-fair', 100, 'yard', { audienceLimit: 20, publicHours: { start: 110, end: 120 } })
  await v.ok('org', 'schedule', source)
  await v.ok('org', 'ticket-issue', { id: 'first', eventId: source.id, holder: 'First', party: 4, ticketClass: 'standard' })
  await v.ok('org', 'ticket-issue', { id: 'refuser', eventId: source.id, holder: 'Refuser', party: 3, ticketClass: 'standard' })
  await v.ok('org', 'ticket-issue', { id: 'waiter', eventId: source.id, holder: 'Waiter', party: 4, ticketClass: 'standard' })
  v.time(111)
  await v.ok('org', 'relocation-plan', relocationPlan({ offeredSeats: 7 }))
  await v.ok('gate', 'relocation-accept', { relocationId: 'storm-move', ticketId: 'first' })
  // Three seats remain; a four-party acceptance would overrun the remaining safe margin.
  await v.denied('RELOCATION_FULL', 'gate', 'relocation-accept',
    { relocationId: 'storm-move', ticketId: 'waiter' })
  // Declining frees nothing new but keeps the refuser out of the committed count.
  await v.ok('gate', 'relocation-decline', { relocationId: 'storm-move', ticketId: 'refuser' })
  const mid = (await v.request('/v1/relocations/storm-move', 'gate')).data
  assert.equal(mid.totals.committed, 4)
  assert.equal(mid.totals.remaining, 3)
  assert.equal(mid.totals.pending, 4)
  // After the deadline the silent waiter expires and still does not consume the margin.
  v.time(116)
  const finalized = await v.ok('org', 'relocation-finalize', { relocationId: 'storm-move' })
  assert.equal(finalized.result.totals.committed, 4)
  assert.equal(finalized.result.totals.remaining, 3)
  assert.equal(finalized.result.totals.expired, 4)
  assert.equal(finalized.result.totals.pending, 0)
})

test('idempotent relocation retries return the original result across restart', async t => {
  const v = await ground(t)
  const source = plan('outdoor-fair', 100, 'yard', { audienceLimit: 20, publicHours: { start: 110, end: 120 } })
  await v.ok('org', 'schedule', source)
  await v.ok('org', 'ticket-issue', { id: 'stable', eventId: source.id, holder: 'Stable', party: 2, ticketClass: 'standard' })
  v.time(111)
  await v.ok('org', 'relocation-plan', relocationPlan(), { commandId: 'plan-cmd' })
  const payload = { commandId: 'accept-cmd', type: 'relocation-accept',
    data: { relocationId: 'storm-move', ticketId: 'stable' } }
  const first = await v.request('/v1/commands', 'gate', payload)
  assert.equal(first.status, 200)
  assert.equal(first.data.replayed, false)
  await v.reopen()
  const retried = await v.request('/v1/commands', 'gate', payload)
  assert.equal(retried.status, 200)
  assert.equal(retried.data.replayed, true)
  assert.deepEqual(retried.data.result, first.data.result)
  const board = (await v.request('/v1/relocations/storm-move', 'gate')).data
  assert.equal(board.relocation.responses.length, 1)
  assert.equal(board.totals.committed, 2)
})
