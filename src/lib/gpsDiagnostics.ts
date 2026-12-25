import type { MeterUpdate, FixReason } from './gpsMeter'

export const GPS_ALGORITHM = 'adaptive-v2'
export const GPS_TRACE_LIMIT = 4000

export type GpsTraceRow = {
  timestamp: number | null
  accuracyM: number | null
  intervalMs: number | null
  reason: FixReason
  rawSegmentM: number
  countedM: number
  segmentStartTimestamp: number | null
  segmentEndTimestamp: number | null
  interpolate: boolean | null
  cumulativeM: number
  uncertaintyM: number
  consecutiveRejected: number
  gapMs: number | null
  omittedDisplacementM: number | null
}

export type GpsQualityStats = {
  algorithm: string
  lastReason: FixReason | null
  lastIntervalMs: number | null
  averageIntervalMs: number | null
  maxIntervalMs: number | null
  intervalSamples: number
  consecutiveRejected: number
  maxConsecutiveRejected: number
  reasonCounts: Partial<Record<FixReason, number>>
  recoveryCount: number
  omittedDisplacementM: number
  omittedGapMs: number
  traceDropped: number
}
export type GpsDiagnostics = GpsQualityStats & { trace: GpsTraceRow[] }

export const EMPTY_DIAGNOSTICS: GpsDiagnostics = {
  algorithm: GPS_ALGORITHM, lastReason: null, lastIntervalMs: null,
  averageIntervalMs: null, maxIntervalMs: null, intervalSamples: 0,
  consecutiveRejected: 0, maxConsecutiveRejected: 0, reasonCounts: {},
  recoveryCount: 0, omittedDisplacementM: 0, omittedGapMs: 0,
  trace: [], traceDropped: 0,
}

export function recordFix(current: GpsDiagnostics, update: MeterUpdate, timestamp: number | null, accuracyM: number | null, cumulativeM: number): GpsDiagnostics {
  const accepted = update.reason === 'movement' || update.reason === 'anchor' || update.reason === 'reanchored'
  const consecutiveRejected = accepted ? 0 : current.consecutiveRejected + 1
  const interval = update.intervalMs !== null && update.intervalMs > 0 && update.reason !== 'stale' ? update.intervalMs : null
  const intervalSamples = current.intervalSamples + (interval === null ? 0 : 1)
  const trace: GpsTraceRow = {
    timestamp, accuracyM, intervalMs: update.intervalMs, reason: update.reason,
    rawSegmentM: update.rawSegmentM, countedM: update.segment?.meters ?? 0,
    segmentStartTimestamp: update.segment?.from.timestamp ?? null,
    segmentEndTimestamp: update.segment?.to.timestamp ?? null,
    interpolate: update.segment?.interpolate ?? null,
    cumulativeM, uncertaintyM: update.uncertaintyM, consecutiveRejected,
    gapMs: update.gapMs, omittedDisplacementM: update.omittedDisplacementM,
  }
  const recovered = update.reason === 'reanchored'
  return {
    ...current,
    lastReason: update.reason,
    lastIntervalMs: update.intervalMs,
    averageIntervalMs: interval === null ? current.averageIntervalMs : ((current.averageIntervalMs ?? 0) * current.intervalSamples + interval) / intervalSamples,
    maxIntervalMs: interval === null ? current.maxIntervalMs : Math.max(current.maxIntervalMs ?? 0, interval),
    intervalSamples, consecutiveRejected,
    maxConsecutiveRejected: Math.max(current.maxConsecutiveRejected, consecutiveRejected),
    reasonCounts: { ...current.reasonCounts, [update.reason]: (current.reasonCounts[update.reason] ?? 0) + 1 },
    recoveryCount: current.recoveryCount + (recovered ? 1 : 0),
    omittedDisplacementM: current.omittedDisplacementM + (recovered ? update.omittedDisplacementM ?? 0 : 0),
    omittedGapMs: current.omittedGapMs + (recovered ? update.gapMs ?? 0 : 0),
    trace: [...current.trace.slice(-(GPS_TRACE_LIMIT - 1)), trace],
    traceDropped: current.traceDropped + (current.trace.length >= GPS_TRACE_LIMIT ? 1 : 0),
  }
}

export function qualitySummary({ trace: _trace, ...summary }: GpsDiagnostics): GpsQualityStats {
  return summary
}
