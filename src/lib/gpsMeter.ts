import { haversineMeters, type GeoPoint } from './distance'

// The browser's accuracy is an uncertainty radius, not a guarantee of actual error.
// Prefer omitting an unobserved interval to inventing a path or a crossing time.
export const GPS_MAX_ACCURACY_M = 35
export const GPS_WARNING_ACCURACY_M = 20
export const GPS_MAX_GAP_MS = 15_000
export const GPS_MAX_AGE_MS = 5_000
const MAX_SPEED_MPS = 4.5

export type FixReason = 'anchor' | 'movement' | 'uncertain-motion' | 'poor-accuracy' |
  'invalid' | 'stale' | 'jump' | 'gap' | 'reacquiring' | 'reanchored'
export type MeterUpdate = {
  reason: FixReason
  intervalMs: number | null
  rawSegmentM: number
  segment: { from: GeoPoint; to: GeoPoint; meters: number; interpolate: boolean } | null
  uncertaintyM: number
  gapMs: number | null
  omittedDisplacementM: number | null
}
export function validPoint(p: GeoPoint): boolean {
  return Number.isFinite(p.lat) && Math.abs(p.lat) <= 90 &&
    Number.isFinite(p.lng) && Math.abs(p.lng) <= 180 &&
    Number.isFinite(p.accuracy) && p.accuracy >= 0 &&
    Number.isFinite(p.timestamp) && p.timestamp > 0
}

function usable(p: GeoPoint): boolean {
  return validPoint(p) && p.accuracy <= GPS_MAX_ACCURACY_M
}

function compatible(a: GeoPoint, b: GeoPoint): boolean {
  const dt = b.timestamp - a.timestamp
  if (dt <= 0 || dt > GPS_MAX_GAP_MS) return false
  const d = haversineMeters(a, b)
  return d <= 100 && d <= MAX_SPEED_MPS * dt / 1000 + Math.min(20, a.accuracy + b.accuracy)
}

// Adaptive spatial filter. A stopped walker must first demonstrate sustained
// displacement beyond the accuracy envelope. While moving, use shorter chords
// (not every raw jittery fix), and require another confirmation after stopping.
// Anchor is never advanced on noise. No fixed multiplier is applied to distance.
export class GpsMeter {
  private anchor: GeoPoint | null
  private lastUsable: GeoPoint | null
  private filtered: GeoPoint | null
  private lastReceived: GeoPoint | null = null
  private candidate: GeoPoint | null = null
  private recoveryFrom: GeoPoint | null = null
  private recovering = false
  private visibleSince = 0
  private recoveryCandidate: GeoPoint | null = null
  private motion = false
  private lastMotionAt = 0

  constructor(anchor: GeoPoint | null) {
    this.anchor = anchor
    this.lastUsable = anchor
    this.filtered = anchor
  }

  get resuming(): boolean { return this.recovering }

  // When callbacks actually continued in the background, keep their continuity.
  // Otherwise break the path on the next fresh usable fix, not on visibility alone.
  resume(now: number, hiddenAt: number): void {
    if (this.lastUsable && (now - this.lastUsable.timestamp > GPS_MAX_GAP_MS ||
        (now - hiddenAt >= GPS_MAX_AGE_MS && this.lastUsable.timestamp < hiddenAt))) {
      this.breakPath()
      this.visibleSince = now - 2000
    }
  }

  private breakPath(): void {
    if (!this.recovering) this.recoveryFrom = this.lastUsable ?? this.anchor
    this.recovering = true
    this.recoveryCandidate = null
    this.candidate = null
    this.motion = false
  }

  push(next: GeoPoint, now = next.timestamp): MeterUpdate {
    const prev = this.lastReceived
    const intervalMs = prev && validPoint(next) ? next.timestamp - prev.timestamp : null
    const rawSegmentM = prev && validPoint(next) ? haversineMeters(prev, next) : 0
    const update: MeterUpdate = {
      reason: 'invalid', intervalMs, rawSegmentM, segment: null, uncertaintyM: 0,
      gapMs: null, omittedDisplacementM: null,
    }
    if (!validPoint(next)) return update
    if (next.timestamp < this.visibleSince || now - next.timestamp > GPS_MAX_GAP_MS || (prev && next.timestamp <= prev.timestamp) ||
        (this.lastUsable && next.timestamp <= this.lastUsable.timestamp)) {
      update.reason = 'stale'
      return update
    }
    this.lastReceived = next
    if (!usable(next)) {
      update.reason = 'poor-accuracy'
      this.candidate = null
      this.motion = false
      this.recoveryCandidate = null
      return update
    }

    if (!this.recovering && this.lastUsable) {
      const gap = next.timestamp - this.lastUsable.timestamp
      if (gap > GPS_MAX_GAP_MS || !compatible(this.lastUsable, next)) {
        this.breakPath()
        this.recoveryCandidate = next
        update.reason = gap > GPS_MAX_GAP_MS ? 'gap' : 'jump'
        update.gapMs = gap
        return update
      }
    }
    if (this.recovering) {
      const candidate = this.recoveryCandidate
      if (!candidate || !compatible(candidate, next)) {
        this.recoveryCandidate = next
        update.reason = 'reacquiring'
        return update
      }
      // Two locally compatible recent fixes establish a fresh origin.
      // Do not add the chord from the old origin, even if speed seems plausible.
      if (this.recoveryFrom) {
        update.gapMs = candidate.timestamp - this.recoveryFrom.timestamp
        update.omittedDisplacementM = haversineMeters(this.recoveryFrom, candidate)
      }
      this.anchor = candidate
      this.filtered = next
      this.lastUsable = next
      this.recoveryCandidate = null
      this.recoveryFrom = null
      this.recovering = false
      update.reason = 'reanchored'
      return update
    }

    const raw = next
    const prior = this.filtered
    // Exponential smoothing uses elapsed GPS time and reported uncertainty.
    // Sparse clean fixes are almost unchanged; high-frequency noisy fixes
    // receive less weight. Filter time with position to account for lag.
    if (prior) {
      const dt = (raw.timestamp - (this.lastUsable?.timestamp ?? prior.timestamp)) / 1000
      const tau = Math.min(3, Math.max(0.4, raw.accuracy / 4))
      const alpha = 1 - Math.exp(-Math.max(0.001, dt) / tau)
      const lngDelta = ((raw.lng - prior.lng + 540) % 360) - 180
      next = {
        ...raw,
        lat: prior.lat + alpha * (raw.lat - prior.lat),
        lng: ((prior.lng + alpha * lngDelta + 540) % 360) - 180,
        timestamp: prior.timestamp + alpha * (raw.timestamp - prior.timestamp),
      }
    }
    this.filtered = next
    const previousUsable = this.lastUsable
    this.lastUsable = raw
    if (!this.anchor) {
      this.anchor = next
      update.reason = 'anchor'
      return update
    }
    const from = this.anchor
    // Movement evidence expires during a stop. Use the uncertainty of BOTH endpoints.
    if (next.timestamp - this.lastMotionAt > 12_000) this.motion = false
    const radius = Math.max(2, Math.max(from.accuracy, next.accuracy))
    const threshold = this.motion ? Math.max(2, radius * 0.8) : Math.max(3, radius * 2.0)
    update.uncertaintyM = threshold
    const distance = haversineMeters(from, next)
    update.reason = 'uncertain-motion'
    if (distance < threshold) {
      // Refresh the time of a stationary origin without changing its spatial position.
      if (!this.motion && distance < radius * 0.4) this.anchor = { ...from, timestamp: next.timestamp }
      this.candidate = null
      return update
    }
    // A confirming fix should remain outside the envelope and in a consistent
    // direction. Large clean displacement is itself strong evidence.
    const candidate = this.candidate
    const corroborates = candidate !== null &&
      haversineMeters(candidate, next) <= Math.max(distance, haversineMeters(from, candidate)) &&
      distance >= haversineMeters(from, candidate) * 0.7
    if (!this.motion && distance < radius * 2.7 && !corroborates) {
      this.candidate = next
      return update
    }

    if (distance > MAX_SPEED_MPS * Math.max(0.001, (next.timestamp - from.timestamp) / 1000)) {
      this.lastUsable = previousUsable
      this.breakPath()
      this.recoveryCandidate = raw
      update.reason = 'jump'
      return update
    }
    // Chords between confirmed fixes suppress short oscillations; at low
    // uncertainty the short chord retains slow progress and bends.
    update.segment = { from, to: next, meters: distance, interpolate: next.timestamp - from.timestamp <= GPS_MAX_GAP_MS }
    update.reason = 'movement'
    this.anchor = next
    this.candidate = null
    this.motion = true
    this.lastMotionAt = next.timestamp
    return update
  }
}

// Warm-up readiness is not sticky: a stale/bad/jumping fix invalidates it.
export class GpsWarmup {
  fixes = 0
  stableFixes = 0
  latest: GeoPoint | null = null
  private lastTimestamp = 0
  constructor(private startedAt: number) {}
  push(next: GeoPoint, now: number): void {
    this.fixes++
    if (!validPoint(next) || next.timestamp <= this.lastTimestamp ||
        next.timestamp < this.startedAt - 2000 ||
        now - next.timestamp > GPS_MAX_AGE_MS) {
      this.stableFixes = 0
      this.latest = null
      return
    }
    this.lastTimestamp = next.timestamp
    const prior = this.latest
    this.latest = next
    const steady = prior === null || (
      next.timestamp - prior.timestamp <= GPS_MAX_AGE_MS &&
      haversineMeters(prior, next) <= Math.max(3, Math.min(20, Math.max(prior.accuracy, next.accuracy)))
    )
    this.stableFixes = next.accuracy <= GPS_WARNING_ACCURACY_M && steady
      ? this.stableFixes + 1 : 0
  }
  invalidate(): void {
    this.latest = null
    this.stableFixes = 0
  }
  state(now: number) {
    const fresh = this.latest !== null && now - this.latest.timestamp <= GPS_MAX_AGE_MS
    return {
      fixes: this.fixes,
      accuracyM: this.latest?.accuracy ?? null,
      stableFixes: fresh ? Math.min(3, this.stableFixes) : 0,
      ready: fresh && this.stableFixes >= 3,
      canStart: fresh && this.latest !== null && usable(this.latest),
    }
  }
}
