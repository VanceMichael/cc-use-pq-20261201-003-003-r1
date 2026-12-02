import type { Action, VenueState } from '../service-state.js'
import type { Closure } from '../planning/agenda.js'
import { roleIs } from '../turnover/handoff.js'
import { acceptFitout, freshFitout, logReport, startFitout, type FitoutReport, type FitoutSubject } from '../turnover/fitout.js'
import type { Ticket } from './tickets.js'
import type { Relocation, RelocationPlanInput } from './relocation.js'
import {
  acceptRelocation, closeRelocation, closeRelocationGate, declineRelocation, finalizeRelocation,
  markExpired, markSourceExit, openRelocationGate, planRelocation, relocationSubject, relocationTotals,
  scanRelocation,
} from './relocation.js'

export class RelocationDesk {
  constructor(private readonly service: VenueState) {}

  plan(action: Action, input: RelocationPlanInput) {
    return this.service.run(action, 'relocation-plan', input, db => {
      const source = this.service.event(db, input.sourceEventId)
      this.service.requireOrganizer(action.actor, source)
      const destination = this.service.agenda.zone(input.destinationZoneId)
      const record = planRelocation(input, source, destination, this.service.events(db),
        [...db.list<Closure>('closures').values()],
        [...db.list<Relocation>('relocations').values()], action.minute)
      db.set('relocations', record.id, record)
      db.set('fitouts', record.id, freshFitout(relocationSubject(record)))
      db.emit('relocation.planned', source.id, {
        relocationId: record.id, zoneId: record.destinationZoneId, offeredSeats: record.offeredSeats,
        responseDeadline: record.responseDeadline, window: record.window,
      })
      return { relocation: record }
    })
  }

  accept(action: Action, relocationId: string, ticketId: string) {
    return this.service.run(action, 'relocation-accept', { relocationId, ticketId }, db => {
      const record = this.service.relocation(db, relocationId)
      const source = this.service.event(db, record.sourceEventId)
      this.requireRelocationAccess(action, source)
      const ticket = this.service.ticket(db, ticketId)
      const updated = acceptRelocation(record, ticket, source, db.list<Ticket>('tickets').values(), action.minute)
      db.set('relocations', record.id, updated)
      db.emit('relocation.accepted', source.id, {
        relocationId: record.id, ticket: ticketId, party: ticket.party,
        requiresExit: updated.responses.find(item => item.ticketId === ticketId)?.requiresExit ?? false,
        remaining: relocationTotals(updated, db.list<Ticket>('tickets').values()).remaining,
      })
      return { relocation: updated, totals: relocationTotals(updated, db.list<Ticket>('tickets').values()) }
    })
  }

  decline(action: Action, relocationId: string, ticketId: string) {
    return this.service.run(action, 'relocation-decline', { relocationId, ticketId }, db => {
      const record = this.service.relocation(db, relocationId)
      const source = this.service.event(db, record.sourceEventId)
      this.requireRelocationAccess(action, source)
      const ticket = this.service.ticket(db, ticketId)
      const updated = declineRelocation(record, ticket, source, action.minute)
      db.set('relocations', record.id, updated)
      db.emit('relocation.declined', source.id, { relocationId: record.id, ticket: ticketId, party: ticket.party })
      return { relocation: updated }
    })
  }

  finalize(action: Action, relocationId: string) {
    return this.service.run(action, 'relocation-finalize', { relocationId }, db => {
      const record = this.service.relocation(db, relocationId)
      const source = this.service.event(db, record.sourceEventId)
      this.service.requireOrganizer(action.actor, source)
      const checked = finalizeRelocation(record, action.minute)
      const tickets = db.list<Ticket>('tickets')
      const updated = markExpired(checked, tickets, action.minute)
      db.set('relocations', record.id, updated)
      this.service.sendRelocation(db, source, updated, 'relocation-finalized', action.minute,
        'The alternative arrangement confirmation window has closed')
      db.emit('relocation.finalized', source.id, { relocationId: record.id, totals: relocationTotals(updated, tickets.values()) })
      return { relocation: updated, totals: relocationTotals(updated, tickets.values()) }
    })
  }

  openGate(action: Action, relocationId: string) {
    return this.service.run(action, 'relocation-open', { relocationId }, db => {
      const record = this.service.relocation(db, relocationId)
      const source = this.service.event(db, record.sourceEventId)
      roleIs(action.actor, 'gate')
      const updated = openRelocationGate(record, action.minute)
      db.set('relocations', record.id, updated)
      this.service.sendRelocation(db, source, updated, 'relocation-open', action.minute,
        'Alternative indoor admission is available')
      db.emit('relocation.gate-opened', source.id, { relocationId: record.id, minute: action.minute })
      return { relocation: updated }
    })
  }

  closeGate(action: Action, relocationId: string) {
    return this.service.run(action, 'relocation-gate-close', { relocationId }, db => {
      const record = this.service.relocation(db, relocationId)
      roleIs(action.actor, 'gate')
      const updated = closeRelocationGate(record, action.minute)
      db.set('relocations', record.id, updated)
      db.emit('relocation.gate-closed', record.sourceEventId, { relocationId: record.id, minute: action.minute })
      return { relocation: updated }
    })
  }

  startFitout(action: Action, relocationId: string) {
    return this.service.run(action, 'relocation-fitout-start', { relocationId }, db => {
      const record = this.service.relocation(db, relocationId)
      const current = this.service.relocationFitout(db, record)
      const subject: FitoutSubject = relocationSubject(record)
      const updated = startFitout(current, subject, action.actor, action.minute, null)
      db.emit('relocation.fitout-started', record.sourceEventId, { relocationId: record.id, minute: action.minute })
      return db.set('fitouts', record.id, updated)
    })
  }

  measure(action: Action, relocationId: string, report: FitoutReport) {
    return this.service.run(action, 'relocation-fitout-measure', { relocationId, report }, db => {
      const record = this.service.relocation(db, relocationId)
      const current = this.service.relocationFitout(db, record)
      const updated = logReport(current, relocationSubject(record), action.actor, action.minute, report)
      db.emit('relocation.fitout-measurement', record.sourceEventId, { relocationId: record.id })
      return db.set('fitouts', record.id, updated)
    })
  }

  acceptFitout(action: Action, relocationId: string) {
    return this.service.run(action, 'relocation-fitout-accept', { relocationId }, db => {
      const record = this.service.relocation(db, relocationId)
      const current = this.service.relocationFitout(db, record)
      const updated = acceptFitout(current, relocationSubject(record), action.actor, action.minute)
      db.emit('relocation.fitout-accepted', record.sourceEventId,
        { relocationId: record.id, minute: action.minute, actor: action.actor.id })
      return db.set('fitouts', record.id, updated)
    })
  }

  scan(action: Action, relocationId: string, ticketId: string) {
    return this.service.run(action, 'relocation-scan', { relocationId, ticketId }, db => {
      roleIs(action.actor, 'gate')
      const record = this.service.relocation(db, relocationId)
      const ticket = this.service.ticket(db, ticketId)
      const fitout = this.service.relocationFitout(db, record)
      const updated = scanRelocation(record, ticket, fitout.stage === 'accepted', action.minute)
      db.set('relocations', record.id, updated)
      const totals = relocationTotals(updated, db.list<Ticket>('tickets').values())
      db.emit('relocation.check-in', record.sourceEventId,
        { relocationId: record.id, ticket: ticketId, party: ticket.party, inside: totals.destinationInside })
      return { relocationId, inside: totals.destinationInside, totals }
    })
  }

  /** A departure at the original zone clears the indoor hold while keeping the original ticket's own records intact. */
  sourceExit(action: Action, relocationId: string, ticketId: string) {
    return this.service.run(action, 'relocation-source-exit', { relocationId, ticketId }, db => {
      roleIs(action.actor, 'gate')
      const record = this.service.relocation(db, relocationId)
      const ticket = this.service.ticket(db, ticketId)
      const updated = markSourceExit(record, ticket, action.minute)
      db.set('relocations', record.id, updated)
      db.emit('relocation.source-exit', record.sourceEventId, { relocationId: record.id, ticket: ticketId })
      return { relocationId, awaitingExit: relocationTotals(updated).awaitingExit }
    })
  }

  close(action: Action, relocationId: string) {
    return this.service.run(action, 'relocation-close', { relocationId }, db => {
      const record = this.service.relocation(db, relocationId)
      const source = this.service.event(db, record.sourceEventId)
      this.service.requireOrganizer(action.actor, source)
      const updated = closeRelocation(record, action.minute)
      db.set('relocations', record.id, updated)
      this.service.sendRelocation(db, source, updated, 'relocation-closed', action.minute,
        'Alternative indoor admission has ended')
      db.emit('relocation.closed', source.id, { relocationId: record.id, totals: relocationTotals(updated) })
      return { relocation: updated, totals: relocationTotals(updated) }
    })
  }

  /** Organizer operators and gate staff handle a holder's choice; other roles cannot touch responses. */
  private requireRelocationAccess(action: Action, source: { organizerId: string }): void {
    if (action.actor.role === 'organizer') {
      this.service.requireOrganizer(action.actor, source)
      return
    }
    roleIs(action.actor, 'gate')
  }
}
