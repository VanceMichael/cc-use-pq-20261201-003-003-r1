import { BusinessError, clock, identifier, label, quantity, requireCondition } from '../domain.js'
import type { Interval } from '../domain.js'
import { roleIs, type Operator } from './handoff.js'

export const fitoutTests = ['power', 'layout', 'egress'] as const
export type FitoutTest = typeof fitoutTests[number]

/**
 * Anything that can be commissioned: a scheduled event or a relocation session.
 * The fit-out record only needs the timing window and the capacity/power targets.
 */
export interface FitoutSubject {
  id: string
  revision: number
  setup: Interval
  publicHours: Interval
  audienceLimit: number
  watts: number
}

type Report =
  | { type: 'power'; measuredWatts: number; circuit: string }
  | { type: 'layout'; installedPlaces: number; reference: string }
  | { type: 'egress'; clear: boolean; inspection: string }

interface Inspection {
  report: Report
  actor: string
  minute: number
  result: 'pass' | 'fail'
}

export interface Fitout {
  id: string
  revision: number
  stage: 'waiting' | 'working' | 'accepted'
  startedAt: number | null
  acceptedAt: number | null
  acceptedBy: string | null
  lastAction: number | null
  inspections: Inspection[]
}

export type FitoutReport = Report

export function freshFitout(subject: FitoutSubject): Fitout {
  return { id: subject.id, revision: subject.revision, stage: 'waiting', startedAt: null,
    lastAction: null, acceptedAt: null, acceptedBy: null, inspections: [] }
}

function consistent(record: Fitout, subject: FitoutSubject, minute: number): void {
  clock(minute)
  requireCondition(record.id === subject.id && record.revision === subject.revision,
    'STALE_FITOUT', 'Fit-out belongs to another subject revision')
  requireCondition(record.lastAction === null || minute >= record.lastAction, 'OUT_OF_ORDER', 'Fit-out cannot be backdated')
}

export function startFitout(record: Fitout, subject: FitoutSubject, actor: Operator, minute: number,
  previous: string | null): Fitout {
  roleIs(actor, 'facilities')
  consistent(record, subject, minute)
  requireCondition(record.stage === 'waiting', 'FITOUT_STARTED', 'Fit-out has already started')
  requireCondition(minute >= subject.setup.start && minute < subject.publicHours.end,
    'FITOUT_WINDOW', 'Work is outside the setup and public window')
  if (previous) throw new BusinessError('TURNOVER_PENDING', 'The prior event has not released the zone', { previous })
  return { ...record, stage: 'working', startedAt: minute, lastAction: minute }
}

function normalizeReport(report: Report, subject: FitoutSubject, actor: Operator): [Report, boolean] {
  switch (report.type) {
    case 'power': {
      roleIs(actor, 'electrical')
      const measuredWatts = quantity(report.measuredWatts, 'measured watts', 0)
      return [{ type: 'power', measuredWatts, circuit: identifier(report.circuit) }, measuredWatts <= subject.watts]
    }
    case 'layout': {
      roleIs(actor, 'facilities')
      const installedPlaces = quantity(report.installedPlaces, 'installed places', 0)
      return [{ type: 'layout', installedPlaces, reference: label(report.reference) }, installedPlaces === subject.audienceLimit]
    }
    case 'egress':
      roleIs(actor, 'inspector')
      return [{ type: 'egress', clear: report.clear, inspection: label(report.inspection) }, report.clear]
  }
}

export function logReport(record: Fitout, subject: FitoutSubject, actor: Operator,
  minute: number, report: Report): Fitout {
  consistent(record, subject, minute)
  requireCondition(record.stage === 'working', 'FITOUT_NOT_WORKING', 'Fit-out is not in progress')
  const [clean, passed] = normalizeReport(report, subject, actor)
  return { ...record, lastAction: minute, inspections: [...record.inspections,
    { report: clean, result: passed ? 'pass' : 'fail', actor: actor.id, minute }] }
}

export function pendingTests(record: Fitout): FitoutTest[] {
  const active = new Map<FitoutTest, Inspection>()
  for (const evidence of record.inspections) active.set(evidence.report.type, evidence)
  return fitoutTests.filter(type => active.get(type)?.result !== 'pass')
}

export function acceptFitout(record: Fitout, subject: FitoutSubject, actor: Operator, minute: number): Fitout {
  roleIs(actor, 'inspector')
  consistent(record, subject, minute)
  requireCondition(record.stage === 'working', 'FITOUT_NOT_WORKING', 'Fit-out is not in progress')
  const missing = pendingTests(record)
  if (missing.length) throw new BusinessError('FITOUT_TESTS_PENDING', 'Unresolved commissioning tests', { missing })
  return { ...record, stage: 'accepted', acceptedAt: minute, acceptedBy: actor.id, lastAction: minute }
}

