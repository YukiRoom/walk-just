import { useCallback, useEffect, useRef, useState } from 'react'
import { crossingElapsedMs, type GeoPoint } from '../lib/distance'
import { GpsMeter, GpsWarmup, GPS_WARNING_ACCURACY_M, validPoint } from '../lib/gpsMeter'
import { EMPTY_DIAGNOSTICS, recordFix, type GpsDiagnostics } from '../lib/gpsDiagnostics'

export type TrackerStatus = 'idle' | 'preparing' | 'tracking' | 'finished' | 'error'

/**
 * START後、計測開始前のGPS準備（ウォームアップ）状態。
 * 準備中に受信した位置は距離に加算せず、取得状態の判定だけに使う。
 */
export type GpsReadiness = {
  /** 準備開始以降に受信した位置の数 */
  fixes: number
  /** 最新のaccuracy（m） */
  accuracyM: number | null
  /** 準備完了条件を満たした連続受信数（READY_CONSECUTIVE_FIXESで準備OK） */
  stableFixes: number
  /** 準備OK（精度・安定性の条件を満たした） */
  ready: boolean
  /** 準備OKでなくても開始可能（既存フィルターで採用できる位置を受信済み） */
  canStart: boolean
}

/** 計測中のGPS受信状況（距離・タイムを見せずに受信状態だけを表示するため） */
export type GpsSignal = {
  /** 最後に位置を受信した時刻（Date.now基準） */
  lastFixAt: number | null
  /** 他アプリ等から戻った後、位置を再確認中 */
  resuming: boolean
  /** 一時的なGPSエラー（計測は継続） */
  warning: string | null
  /** 一度でも不連続な区間を除外した（距離を推測していない） */
  interrupted: boolean
}

const EMPTY_SIGNAL: GpsSignal = { lastFixAt: null, resuming: false, warning: null, interrupted: false }

const EMPTY_READINESS: GpsReadiness = { fixes: 0, accuracyM: null, stableFixes: 0, ready: false, canStart: false }

export type GpsDebugInfo = {
  accuracyM: number | null
  latitude: number | null
  longitude: number | null
  acceptedPoints: number
  rejectedPoints: number
  latestSegmentM: number
  cumulativeDistanceM: number
  speedMps: number
  timestamp: number | null
  averageAccuracyM: number | null
  maximumAccuracyM: number | null
  minimumAccuracyM: number | null
  visibilityChanges: number
  /** START（準備開始）から準備OKまでの時間。未達ならnull */
  warmupReadyMs: number | null
  /** START（準備開始）から計測開始までの時間 */
  warmupTotalMs: number | null
  /** 準備中に受信した位置の数 */
  warmupFixes: number
  /** 計測開始時のaccuracy */
  startAccuracyM: number | null
  /** 計測開始時に準備OKだったか */
  startedWhenReady: boolean | null
  /** バックグラウンド（非表示）になった回数（計測中） */
  backgroundCount: number
  /** 非表示だった合計時間 */
  backgroundTotalMs: number
  /** 直線補完した回数 / 合計距離 */
  bridgeCount: number
  bridgedDistanceM: number
  /** 速度超過などで補完せず起点を置き直した回数 */
  bridgeRejectedCount: number
  /** 最新の補完区間（距離・時間） */
  lastBridgeM: number | null
  lastBridgeGapMs: number | null
  /** 計測を止めなかったGPSエラーの回数 */
  softErrorCount: number
  quality: GpsDiagnostics
}

const EMPTY_DEBUG_INFO: GpsDebugInfo = {
  accuracyM: null,
  latitude: null,
  longitude: null,
  acceptedPoints: 0,
  rejectedPoints: 0,
  latestSegmentM: 0,
  cumulativeDistanceM: 0,
  speedMps: 0,
  timestamp: null,
  averageAccuracyM: null,
  maximumAccuracyM: null,
  minimumAccuracyM: null,
  visibilityChanges: 0,
  warmupReadyMs: null,
  warmupTotalMs: null,
  warmupFixes: 0,
  startAccuracyM: null,
  startedWhenReady: null,
  backgroundCount: 0,
  backgroundTotalMs: 0,
  bridgeCount: 0,
  bridgedDistanceM: 0,
  bridgeRejectedCount: 0,
  lastBridgeM: null,
  lastBridgeGapMs: null,
  softErrorCount: 0,
  quality: EMPTY_DIAGNOSTICS,
}

function geolocationErrorMessage(error: GeolocationPositionError): string {
  if (error.code === error.PERMISSION_DENIED) return '位置情報の利用が許可されていません。端末の設定から許可してください。'
  if (error.code === error.TIMEOUT) return 'GPSの取得がタイムアウトしました。空が見える場所で再度お試しください。'
  return 'GPS情報を取得できませんでした。通信・位置情報設定をご確認ください。'
}

export function useWalkTracker(targetDistanceM: number, debugEnabled = false) {
  const [status, setStatus] = useState<TrackerStatus>('idle')
  const [distanceM, setDistanceM] = useState(0)
  const [elapsedMs, setElapsedMs] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [debugInfo, setDebugInfo] = useState<GpsDebugInfo>(EMPTY_DEBUG_INFO)
  const [readiness, setReadiness] = useState<GpsReadiness>(EMPTY_READINESS)
  const [signal, setSignal] = useState<GpsSignal>(EMPTY_SIGNAL)

  const meterRef = useRef<GpsMeter | null>(null)
  const warmupRef = useRef<GpsWarmup | null>(null)
  const distanceRef = useRef(0)
  const watchId = useRef<number | null>(null)
  const watchGeneration = useRef(0)
  const lastCallbackAt = useRef(0)
  const lastWatchStartAt = useRef(0)
  const timerId = useRef<number | null>(null)
  const startedAt = useRef<number | null>(null)
  const finishedRef = useRef(false)
  const accuracySumRef = useRef(0)
  const accuracySamplesRef = useRef(0)
  const phaseRef = useRef<'idle' | 'preparing' | 'tracking'>('idle')
  const prepareStartedAt = useRef<number | null>(null)
  const prepareReadyAt = useRef<number | null>(null)
  const hiddenAtRef = useRef<number | null>(null)

  const stopInternals = useCallback(() => {
    watchGeneration.current++
    if (watchId.current !== null && 'geolocation' in navigator) {
      navigator.geolocation.clearWatch(watchId.current)
      watchId.current = null
    }
    if (timerId.current !== null) {
      window.clearInterval(timerId.current)
      timerId.current = null
    }
  }, [])

  const finish = useCallback((preciseElapsedMs?: number) => {
    if (finishedRef.current) return
    finishedRef.current = true
    phaseRef.current = 'idle'
    stopInternals()
    const elapsed = preciseElapsedMs ?? (startedAt.current === null ? 0 : Date.now() - startedAt.current)
    setElapsedMs(Math.max(0, elapsed))
    setDistanceM(targetDistanceM)
    setStatus('finished')
  }, [stopInternals, targetDistanceM])

  const cancel = useCallback(() => {
    finishedRef.current = true
    phaseRef.current = 'idle'
    stopInternals()
    setReadiness(EMPTY_READINESS)
    setSignal(EMPTY_SIGNAL)
    hiddenAtRef.current = null
    setStatus('idle')
    setError(null)
    meterRef.current = null
    warmupRef.current = null
    distanceRef.current = 0
    startedAt.current = null
    setDistanceM(0)
    setElapsedMs(0)
    setDebugInfo(EMPTY_DEBUG_INFO)
    accuracySumRef.current = 0
    accuracySamplesRef.current = 0
  }, [stopInternals])

  const handleTrackingPoint = useCallback((next: GeoPoint) => {
    const meter = meterRef.current
    if (!meter) return
    const update = meter.push(next, Date.now())
    const accepted = update.reason === 'movement' || update.reason === 'anchor' || update.reason === 'reanchored'
    const usableAccuracy = validPoint(next) ? next.accuracy : null
    const segment = update.segment
    const beforeM = distanceRef.current
    const updatedM = beforeM + (segment?.meters ?? 0)
    distanceRef.current = updatedM

    const interrupted = meter.resuming || update.reason === 'reanchored'
    const warning = meter.resuming
      ? 'GPSの位置を再確認しています。受信できなかった区間は加算しません。'
      : update.reason === 'stale' || update.reason === 'invalid'
        ? '新しいGPS位置を取得できていません。'
        : usableAccuracy === null || usableAccuracy > GPS_WARNING_ACCURACY_M
          ? 'GPSの精度が低下しています。空が開けた場所に移動してください。'
          : null
    setSignal((current) => ({
      lastFixAt: update.reason === 'invalid' || update.reason === 'stale' ? current.lastFixAt : Date.now(),
      resuming: meter.resuming,
      warning,
      interrupted: current.interrupted || interrupted,
    }))
    if (debugEnabled) {
      if (usableAccuracy !== null) {
        accuracySumRef.current += usableAccuracy
        accuracySamplesRef.current += 1
      }
      const averageAccuracyM = accuracySamplesRef.current > 0 ? accuracySumRef.current / accuracySamplesRef.current : null
      setDebugInfo((current) => ({
        ...current,
        accuracyM: usableAccuracy,
        latitude: usableAccuracy === null ? null : next.lat,
        longitude: usableAccuracy === null ? null : next.lng,
        acceptedPoints: current.acceptedPoints + (accepted ? 1 : 0),
        rejectedPoints: current.rejectedPoints + (accepted ? 0 : 1),
        latestSegmentM: segment?.meters ?? 0,
        cumulativeDistanceM: updatedM,
        speedMps: segment ? segment.meters / Math.max(0.001, (segment.to.timestamp - segment.from.timestamp) / 1000) : 0,
        timestamp: usableAccuracy === null ? null : next.timestamp,
        averageAccuracyM,
        maximumAccuracyM: usableAccuracy === null ? current.maximumAccuracyM : Math.max(current.maximumAccuracyM ?? usableAccuracy, usableAccuracy),
        minimumAccuracyM: usableAccuracy === null ? current.minimumAccuracyM : Math.min(current.minimumAccuracyM ?? usableAccuracy, usableAccuracy),
        // Obsolete bridge fields remain for compatibility with saved v1 logs.
        // A new v2 recovery always omits the unobserved displacement.
        bridgeRejectedCount: current.bridgeRejectedCount + (update.reason === 'reanchored' ? 1 : 0),
        lastBridgeM: update.omittedDisplacementM ?? current.lastBridgeM,
        lastBridgeGapMs: update.omittedDisplacementM !== null ? update.gapMs : current.lastBridgeGapMs,
        quality: recordFix(current.quality, update, usableAccuracy === null ? null : next.timestamp, usableAccuracy, updatedM),
      }))
    }
    if (!segment) return
    if (updatedM >= targetDistanceM) {
      // Only interpolate a short confirmed segment. Never backdate a goal
      // across prolonged uncertain motion, a missing path or a recovery.
      const start = startedAt.current ?? next.timestamp
      const preciseMs = segment.interpolate
        ? crossingElapsedMs(start, segment.from, segment.to, beforeM, targetDistanceM, segment.meters)
        : Math.max(0, next.timestamp - start)
      finish(preciseMs)
    } else setDistanceM(updatedM)
  }, [debugEnabled, finish, targetDistanceM])

  const handlePreparingPoint = useCallback((next: GeoPoint) => {
    const warmup = warmupRef.current
    if (!warmup) return
    const now = Date.now()
    warmup.push(next, now)
    setSignal((current) => ({ ...current, warning: null }))
    const state = warmup.state(now)
    if (state.ready && prepareReadyAt.current === null) prepareReadyAt.current = now
    setReadiness(state)
    if (debugEnabled) setDebugInfo((current) => ({
      ...current,
      accuracyM: state.accuracyM,
      latitude: validPoint(next) ? next.lat : null,
      longitude: validPoint(next) ? next.lng : null,
      timestamp: validPoint(next) ? next.timestamp : null,
      warmupFixes: state.fixes,
      warmupReadyMs: prepareReadyAt.current !== null && prepareStartedAt.current !== null ? prepareReadyAt.current - prepareStartedAt.current : null,
    }))
  }, [debugEnabled])

  const handlePosition = useCallback((position: GeolocationPosition) => {
    if (finishedRef.current) return
    const next: GeoPoint = {
      lat: position.coords.latitude,
      lng: position.coords.longitude,
      accuracy: position.coords.accuracy,
      timestamp: position.timestamp,
    }
    if (validPoint(next) && Date.now() - next.timestamp <= 15000) lastCallbackAt.current = Date.now()
    if (phaseRef.current === 'preparing') handlePreparingPoint(next)
    else if (phaseRef.current === 'tracking') handleTrackingPoint(next)
  }, [handlePreparingPoint, handleTrackingPoint])

  const handlePositionError = useCallback((geoError: GeolocationPositionError) => {
    if (finishedRef.current) return
    if (geoError.code !== geoError.PERMISSION_DENIED) {
      // タイムアウト等は一時的なものとして計測を続ける（他アプリから戻った直後などに発生しうる）
      if (phaseRef.current === 'preparing' && warmupRef.current) {
        warmupRef.current.invalidate()
        setReadiness(warmupRef.current.state(Date.now()))
      }
      setSignal((current) => ({ ...current, warning: geolocationErrorMessage(geoError) }))
      if (debugEnabled) setDebugInfo((current) => ({ ...current, softErrorCount: current.softErrorCount + 1 }))
      return
    }
    finishedRef.current = true
    phaseRef.current = 'idle'
    setError(geolocationErrorMessage(geoError))
    stopInternals()
    setStatus('error')
  }, [debugEnabled, stopInternals])

  const handlePositionRef = useRef(handlePosition)
  const handlePositionErrorRef = useRef(handlePositionError)
  handlePositionRef.current = handlePosition
  handlePositionErrorRef.current = handlePositionError

  const startWatch = useCallback(() => {
    if (watchId.current !== null) navigator.geolocation.clearWatch(watchId.current)
    const generation = ++watchGeneration.current
    lastWatchStartAt.current = Date.now()
    watchId.current = navigator.geolocation.watchPosition(
      (position) => { if (generation === watchGeneration.current) handlePositionRef.current(position) },
      (geoError) => { if (generation === watchGeneration.current) handlePositionErrorRef.current(geoError) },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 },
    )
  }, [])

  // Some browsers stop delivering watch callbacks without a terminal error.
  // Re-register at most once per 20s while visible, preserving the meter state.
  const recoverSilentWatch = useCallback(() => {
    const now = Date.now()
    if (!document.hidden && !finishedRef.current && watchId.current !== null &&
        now - Math.max(lastCallbackAt.current, lastWatchStartAt.current) >= 20_000) {
      startWatch()
    }
  }, [startWatch])

  /** START：GPSの受信を開始し準備中にする。タイマーはまだ動かさない */
  const prepare = useCallback(() => {
    stopInternals()
    setError(null)

    if (!('geolocation' in navigator)) {
      setError('この端末またはブラウザではGPSを利用できません。')
      setStatus('error')
      return
    }

    finishedRef.current = false
    phaseRef.current = 'preparing'
    meterRef.current = null
    warmupRef.current = null
    distanceRef.current = 0
    prepareStartedAt.current = Date.now()
    warmupRef.current = new GpsWarmup(prepareStartedAt.current)
    prepareReadyAt.current = null
    startedAt.current = null
    setDistanceM(0)
    setElapsedMs(0)
    setDebugInfo(EMPTY_DEBUG_INFO)
    setReadiness(EMPTY_READINESS)
    setSignal(EMPTY_SIGNAL)
    hiddenAtRef.current = null
    accuracySumRef.current = 0
    accuracySamplesRef.current = 0
    setStatus('preparing')

    lastCallbackAt.current = 0
    startWatch()
    timerId.current = window.setInterval(() => {
      if (phaseRef.current === 'preparing' && warmupRef.current) setReadiness(warmupRef.current.state(Date.now()))
      recoverSilentWatch()
    }, 500)
  }, [recoverSilentWatch, startWatch, stopInternals])

  /** 準備完了後、実際のチャレンジ（タイマー・距離計測）を開始する */
  const begin = useCallback(() => {
    if (phaseRef.current !== 'preparing' || finishedRef.current) return
    const now = Date.now()
    const warmup = warmupRef.current
    const state = warmup?.state(now)
    const fix = warmup?.latest
    if (!fix || !state?.canStart || (!state.ready && state.fixes < 3)) {
      if (state) setReadiness(state)
      return
    }
    if (timerId.current !== null) window.clearInterval(timerId.current)
    phaseRef.current = 'tracking'
    meterRef.current = new GpsMeter({ ...fix, timestamp: now })
    setSignal({ ...EMPTY_SIGNAL, lastFixAt: now, warning: state.ready ? null : 'GPSの精度が低下しています。' })
    distanceRef.current = 0
    startedAt.current = now
    accuracySumRef.current = 0
    accuracySamplesRef.current = 0
    setDistanceM(0)
    setElapsedMs(0)
    if (debugEnabled) {
      setDebugInfo((current) => ({
        ...EMPTY_DEBUG_INFO,
        accuracyM: current.accuracyM,
        latitude: current.latitude,
        longitude: current.longitude,
        timestamp: current.timestamp,
        visibilityChanges: current.visibilityChanges,
        warmupFixes: state.fixes,
        warmupReadyMs: prepareReadyAt.current !== null && prepareStartedAt.current !== null ? prepareReadyAt.current - prepareStartedAt.current : null,
        warmupTotalMs: prepareStartedAt.current !== null ? now - prepareStartedAt.current : null,
        startAccuracyM: fix.accuracy,
        startedWhenReady: state.ready,
      }))
    }
    setStatus('tracking')

    timerId.current = window.setInterval(() => {
      if (startedAt.current !== null && !finishedRef.current) setElapsedMs(Date.now() - startedAt.current)
      recoverSilentWatch()
    }, 200)
  }, [debugEnabled, recoverSilentWatch])

  useEffect(() => stopInternals, [stopInternals])

  // 他アプリへの切り替え・画面ロック（非表示）からの復帰：GPSの受信を張り直し、計測中なら位置を再確認する
  useEffect(() => {
    if (status !== 'tracking' && status !== 'preparing') return
    const handleVisibilityChange = () => {
      if (finishedRef.current) return
      const now = Date.now()
      if (document.visibilityState === 'hidden') {
        if (hiddenAtRef.current === null) hiddenAtRef.current = now
        return
      }
      const hiddenAt = hiddenAtRef.current
      hiddenAtRef.current = null
      if (hiddenAt === null) return
      if (phaseRef.current === 'tracking') {
        meterRef.current?.resume(now, hiddenAt)
        if (meterRef.current?.resuming) setSignal((current) => ({
          ...current, resuming: true, interrupted: true,
          warning: 'GPSの位置を再確認しています。受信できなかった区間は加算しません。',
        }))
        if (debugEnabled) {
          setDebugInfo((current) => ({ ...current, backgroundCount: current.backgroundCount + 1, backgroundTotalMs: current.backgroundTotalMs + (now - hiddenAt) }))
        }
      } else if (warmupRef.current) {
        warmupRef.current.invalidate()
        setReadiness(warmupRef.current.state(now))
      }
      if (watchId.current !== null) startWatch()
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange)
  }, [debugEnabled, startWatch, status])

  useEffect(() => {
    if (!debugEnabled || (status !== 'tracking' && status !== 'preparing')) return
    const handleVisibilityChange = () => {
      setDebugInfo((current) => ({ ...current, visibilityChanges: current.visibilityChanges + 1 }))
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange)
  }, [debugEnabled, status])

  return { status, distanceM, elapsedMs, error, debugInfo, readiness, signal, prepare, begin, cancel }
}
