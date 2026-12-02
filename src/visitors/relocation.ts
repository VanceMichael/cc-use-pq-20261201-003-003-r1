import { at, BusinessError, clock, contains, identifier, interval, overlaps, quantity, requireCondition,
  textCompare, type Interval } from '../domain.js'
import type { Closure, ScheduledEvent, Zone } from '../planning/agenda.js'
import type { FitoutSubject } from '../turnover/fitout.js'
import type { Ticket } from './tickets.js'

export const relocationStages = ['candidate', 'open', 'closed'] as const
export type RelocationStage = typeof relocationStages[number]

export const relocationDecisions = ['accepted', 'declined', 'expired'] as const
export type RelocationDecision = typeof relocationDecisions[number]

export interface RelocationPlanInput {
  id: string
  sourceEventId: string
  destinationZoneId: string
  reason: string
  offeredSeats: number
  responseDeadline: number
  window: Interval
  destinationWatts: number
}

export interface RelocationResponse {
  ticketId: string
  decision: RelocationDecision
  party: number
  decidedAt: number
  requiresExit: boolean
  sourceExitedAt: number | null
  destinationEnteredAt: number | null
}

export interface Relocation {
  id: string
  sourceEventId: string
  sourceRevision: number
  destinationZoneId: string
  organizerId: string
  reason: string
  offeredSeats: number
  destinationWatts: number
  responseDeadline: number
  window: Interval
  stage: RelocationStage
  gate: 'locked' | 'open' | 'closed'
  openedAt: number | null
  closedAt: number | null
  finalizedAt: number | null
  created: number
  responses: RelocationResponse[]
}

export interface RelocationTotals {
  offered: number
  committed: number
  remaining: number
  accepted: number
  declined: number
  expired: number
  pending: number
  awaitingExit: number
  destinationInside: number
  destinationAdmitted: number
}

export function relocationSubject(record: Relocation): FitoutSubject {
  return {
    id: record.id,
    revision: 1,
    setup: record.window,
    publicHours: record.window,
    audienceLimit: record.offeredSeats,
    watts: record.destinationWatts,
  }
}

function activeRecord(records: Iterable<Relocation>, sourceEventId: string): Relocation | undefined {
  return [...records].find(item => item.sourceEventId === sourceEventId && item.stage !== 'closed')
}

export function planRelocation(input: RelocationPlanInput, source: ScheduledEvent,
  destination: Zone, events: ScheduledEvent[], closures: Closure[], records: Relocation[],
  minute: number): Relocation {
  clock(minute)
  const id = identifier(input.id)
  const window = interval(input.window.start, input.window.end)
  requireCondition(source.state === 'scheduled', 'BAD_EVENT', 'The outdoor activity is no longer scheduled')
  requireCondition(source.zoneId !== destination.id, 'RELOCATION_SAME_ZONE', 'The alternative zone must differ from the original')
  requireCondition(destination.kind === 'hall', 'RELOCATION_ZONE_KIND', 'Only an indoor hall can receive a weather relocation')
  requireCondition(contains(occupationOf(source), window), 'RELOCATION_WINDOW', 'The relocation window must stay inside the activity occupation')
  requireCondition(minute < window.start, 'RELOCATION_WINDOW', 'A relocation cannot start in the past')
  const deadline = quantity(input.responseDeadline, 'response deadline', minute + 1, window.end)
  requireCondition(deadline < window.end, 'RELOCATION_WINDOW', 'The response deadline must leave time for alternative admission')
  const offered = quantity(input.offeredSeats, 'offered seats', 1, destination.personLimit)
  quantity(input.destinationWatts, 'destination watts', 0)
  requireCondition(![...records].some(item => item.id === id), 'RELOCATION_EXISTS', 'Relocation identifier already exists')
  requireCondition(activeRecord(records, source.id) === undefined, 'RELOCATION_ACTIVE', 'An active relocation already covers this activity')
  for (const event of events) {
    if (event.state !== 'scheduled' || event.zoneId !== destination.id) continue
    if (overlaps(window, occupationOf(event))) {
      throw new BusinessError('ZONE_OCCUPIED', 'The indoor zone is already committed in that window',
        { eventId: event.id, zoneId: destination.id })
    }
  }
  for (const closure of closures) {
    if (closure.zoneId === destination.id && overlaps(window, closure)) {
      throw new BusinessError('ZONE_CLOSED', 'The indoor zone has a scheduled closure', { closureId: closure.id })
    }
  }
  return {
    id, sourceEventId: source.id, sourceRevision: source.revision, destinationZoneId: destination.id,
    organizerId: source.organizerId, reason: input.reason, offeredSeats: offered,
    destinationWatts: input.destinationWatts, responseDeadline: deadline, window,
    stage: 'candidate', gate: 'locked', openedAt: null, closedAt: null, finalizedAt: null,
    created: minute, responses: [],
  }
}

function findResponse(record: Relocation, ticketId: string): RelocationResponse | undefined {
  return record.responses.find(item => item.ticketId === ticketId)
}

/**
 * Accepting reserves the seats atomically. A party that was inside the original zone
 * only becomes admissible indoors after its departure from the original zone is logged.
 */
export function acceptRelocation(record: Relocation, ticket: Ticket, source: ScheduledEvent,
  tickets: Iterable<Ticket>, minute: number): Relocation {
  clock(minute)
  requireCondition(record.stage === 'candidate' && record.finalizedAt === null,
    'RELOCATION_NOT_OPEN', 'The relocation is no longer accepting choices')
  requireCondition(minute <= record.responseDeadline, 'RELOCATION_DEADLINE', 'The confirmation window has ended')
  requireCondition(ticket.eventId === record.sourceEventId && ticket.eventRevision === source.revision,
    'STALE_TICKET', 'Ticket does not match the current activity')
  requireCondition(!findResponse(record, ticket.id), 'RELOCATION_RESPONDED', 'The ticket already has a relocation decision')
  requireCondition(ticket.state === 'issued' || ticket.state === 'inside' || ticket.state === 'used',
    'TICKET_NOT_ELIGIBLE', 'Only valid, non-void tickets can accept a relocation')
  const totals = relocationTotals(record, tickets)
  if (ticket.party > totals.remaining) {
    throw new BusinessError('RELOCATION_FULL', 'The indoor zone has no remaining safe capacity',
      { remaining: totals.remaining })
  }
  // A party currently inside, or already departed after entering, must have its original-zone
  // departure registered before the alternative gate admits it.
  const requiresExit = ticket.state === 'inside' || ticket.state === 'used'
  const response: RelocationResponse = {
    ticketId: ticket.id, decision: 'accepted', party: ticket.party, decidedAt: minute,
    requiresExit, sourceExitedAt: null, destinationEnteredAt: null,
  }
  return { ...record, responses: [...record.responses, response] }
}

export function declineRelocation(record: Relocation, ticket: Ticket, source: ScheduledEvent, minute: number): Relocation {
  clock(minute)
  requireCondition(record.stage === 'candidate' && record.finalizedAt === null,
    'RELOCATION_NOT_OPEN', 'The relocation is no longer accepting choices')
  requireCondition(minute <= record.responseDeadline, 'RELOCATION_DEADLINE', 'The confirmation window has ended')
  requireCondition(ticket.eventId === record.sourceEventId && ticket.eventRevision === source.revision,
    'STALE_TICKET', 'Ticket does not match the current activity')
  requireCondition(!findResponse(record, ticket.id), 'RELOCATION_RESPONDED', 'The ticket already has a relocation decision')
  requireCondition(ticket.state !== 'void', 'TICKET_NOT_ELIGIBLE', 'A void ticket cannot decline a relocation')
  const response: RelocationResponse = {
    ticketId: ticket.id, decision: 'declined', party: ticket.party, decidedAt: minute,
    requiresExit: false, sourceExitedAt: null, destinationEnteredAt: null,
  }
  return { ...record, responses: [...record.responses, response] }
}

/** Once the deadline passes, every silent ticket is marked expired and never counts against capacity. */
export function finalizeRelocation(record: Relocation, minute: number): Relocation {
  clock(minute)
  requireCondition(record.stage === 'candidate', 'RELOCATION_NOT_OPEN', 'The relocation was already finalized')
  requireCondition(minute > record.responseDeadline, 'RELOCATION_DEADLINE', 'Confirmations are still being accepted')
  return { ...record, finalizedAt: minute }
}

export function markExpired(record: Relocation, tickets: Map<string, Ticket>, minute: number): Relocation {
  const decided = new Set(record.responses.map(item => item.ticketId))
  const expired: RelocationResponse[] = [...tickets.values()]
    .filter(ticket => ticket.eventId === record.sourceEventId && ticket.state !== 'void' && !decided.has(ticket.id))
    .map(ticket => ({
      ticketId: ticket.id, decision: 'expired' as const, party: ticket.party, decidedAt: minute,
      requiresExit: false, sourceExitedAt: null, destinationEnteredAt: null,
    }))
  return { ...record, responses: [...record.responses, ...expired] }
}

export function openRelocationGate(record: Relocation, minute: number): Relocation {
  clock(minute)
  requireCondition(record.gate === 'locked', 'RELOCATION_GATE_CHANGED', 'The alternative gate was already changed')
  requireCondition(at(record.window, minute), 'RELOCATION_WINDOW', 'Alternative admission is outside its window')
  return { ...record, stage: 'open', gate: 'open', openedAt: minute }
}

export function closeRelocationGate(record: Relocation, minute: number): Relocation {
  clock(minute)
  requireCondition(record.gate === 'open', 'RELOCATION_GATE_NOT_OPEN', 'The alternative gate is not open')
  return { ...record, gate: 'closed' }
}

export function scanRelocation(record: Relocation, ticket: Ticket, fitoutAccepted: boolean,
  minute: number): Relocation {
  clock(minute)
  requireCondition(fitoutAccepted, 'FITOUT_PENDING', 'The indoor zone has not passed its commissioning')
  requireCondition(record.gate === 'open', 'RELOCATION_GATE_NOT_OPEN', 'The alternative zone is not admitting yet')
  requireCondition(at(record.window, minute), 'RELOCATION_WINDOW', 'Alternative admission is outside its window')
  const response = findResponse(record, ticket.id)
  requireCondition(response, 'TICKET_NOT_ELIGIBLE', 'The ticket never accepted the relocation')
  requireCondition(response.decision === 'accepted', 'RELOCATION_NOT_ACCEPTED', 'The ticket did not accept the relocation')
  requireCondition(response.destinationEnteredAt === null, 'TICKET_ALREADY_USED', 'The alternative ticket was already scanned in')
  if (response.requiresExit) {
    requireCondition(response.sourceExitedAt !== null, 'SOURCE_EXIT_PENDING',
      'The party must register its departure from the original zone first')
  }
  const responses = record.responses.map(item =>
    item.ticketId === ticket.id ? { ...item, destinationEnteredAt: minute } : item)
  return { ...record, responses }
}

/** The original gate keeps its departure path; an exit clears the indoor admission hold. */
export function markSourceExit(record: Relocation, ticket: Ticket, minute: number): Relocation {
  clock(minute)
  const response = findResponse(record, ticket.id)
  requireCondition(response && response.decision === 'accepted', 'TICKET_NOT_ELIGIBLE',
    'The ticket has no accepted relocation')
  requireCondition(response.requiresExit, 'RELOCATION_EXIT_NOT_REQUIRED',
    'This ticket never entered the original zone and needs no departure')
  requireCondition(response.sourceExitedAt === null, 'RELOCATION_EXIT_RECORDED', 'The departure was already recorded')
  const responses = record.responses.map(item =>
    item.ticketId === ticket.id ? { ...item, sourceExitedAt: minute } : item)
  return { ...record, responses }
}

export function closeRelocation(record: Relocation, minute: number): Relocation {
  clock(minute)
  requireCondition(record.stage !== 'closed', 'RELOCATION_CLOSED', 'The relocation is already closed')
  requireCondition(minute >= record.window.end, 'RELOCATION_WINDOW', 'The relocation window has not ended')
  return { ...record, stage: 'closed', gate: 'closed', closedAt: minute }
}

export function relocationTotals(record: Relocation, tickets: Iterable<Ticket> = []): RelocationTotals {
  let committed = 0
  let accepted = 0
  let declined = 0
  let expired = 0
  let pending = 0
  let awaitingExit = 0
  let destinationInside = 0
  let destinationAdmitted = 0
  for (const response of record.responses) {
    if (response.decision === 'accepted') {
      accepted += response.party
      committed += response.party
      if (response.requiresExit && response.sourceExitedAt === null) awaitingExit += response.party
      if (response.destinationEnteredAt !== null) {
        destinationAdmitted += response.party
        destinationInside += response.party
      }
    } else if (response.decision === 'declined') {
      declined += response.party
    } else {
      expired += response.party
    }
  }
  const decided = new Set(record.responses.map(item => item.ticketId))
  for (const ticket of tickets) {
    if (ticket.eventId === record.sourceEventId && ticket.state !== 'void' && !decided.has(ticket.id)) {
      pending += ticket.party
    }
  }
  return {
    offered: record.offeredSeats,
    committed,
    remaining: record.offeredSeats - committed,
    accepted,
    declined,
    expired,
    pending,
    awaitingExit,
    destinationInside,
    destinationAdmitted,
  }
}

/** Public admission verdict for the original zone once a relocation is under way. */
export function sourceEntryBlocked(records: Iterable<Relocation>, sourceEventId: string, ticket: Ticket): string[] {
  const reasons: string[] = []
  const active = activeRecord(records, sourceEventId)
  if (active) reasons.push('RELOCATED')
  if (recordForTicket(records, ticket)?.decision === 'accepted') reasons.push('RELOCATED')
  return [...new Set(reasons)]
}

export function recordForTicket(records: Iterable<Relocation>, ticket: Ticket): RelocationResponse | undefined {
  for (const record of records) {
    const response = record.responses.find(item => item.ticketId === ticket.id)
    if (response) return response
  }
  return undefined
}

export function acceptedRelocation(records: Iterable<Relocation>, ticket: Ticket): Relocation | undefined {
  return [...records].find(record =>
    record.responses.some(item => item.ticketId === ticket.id && item.decision === 'accepted'))
}

function occupationOf(event: ScheduledEvent): Interval {
  return { start: event.setup.start, end: event.teardown.end }
}

export function sortRelocations(records: Iterable<Relocation>): Relocation[] {
  return [...records].sort((a, b) => a.window.start - b.window.start || textCompare(a.id, b.id))
}
