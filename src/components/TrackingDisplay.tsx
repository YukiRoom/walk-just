import { formatTime } from '../lib/format'
import type { GpsDebugInfo, GpsReadiness, GpsSignal, TrackerStatus } from '../hooks/useWalkTracker'
import type { WakeLockInfo } from '../hooks/useScreenWakeLock'
import { GpsTestTools } from './GpsTestTools'
import type { ChallengeMode } from '../types'

type Props = {
  mode: ChallengeMode
  distanceM: number
  targetDistanceM: number
  elapsedMs: number
  error: string | null
  debugInfo?: GpsDebugInfo
  wakeLock: WakeLockInfo
  status: TrackerStatus
  readiness: GpsReadiness
  signal: GpsSignal
  onBegin: () => void
  /** ゴール後の記録保存中 */
  saving?: boolean
  /** ゴール後に保存が失敗した場合の再試行 */
  onRetrySave?: () => void
  onCancel: () => void
}

function value(value: number | null, digits: number, suffix = ''): string {
  return value === null ? '—' : `${value.toFixed(digits)}${suffix}`
}

const WAKE_LOCK_STATE_LABEL: Record<WakeLockInfo['state'], string> = {
  unsupported: '非対応', idle: '未取得', requesting: '取得中…', active: '取得中（有効）', released: '解除済み', failed: '取得失敗',
}

// この秒数以上受信がなければ「受信できていません」と表示する
const SIGNAL_STALE_MS = 15000

function GpsDebugPanel({ info, wakeLock, elapsedMs }: { info: GpsDebugInfo; wakeLock: WakeLockInfo; elapsedMs: number }) {
  return (
    <aside className="gps-debug" aria-label="GPSデバッグ情報">
      <strong>GPS DEBUG</strong>
      <dl>
        <div><dt>経過時間</dt><dd>{formatTime(elapsedMs)}</dd></div>
        <div><dt>accuracy</dt><dd>{value(info.accuracyM, 1, ' m')}</dd></div>
        <div><dt>緯度 / 経度</dt><dd>{value(info.latitude, 6)} / {value(info.longitude, 6)}</dd></div>
        <div><dt>採用 / 除外</dt><dd>{info.acceptedPoints} / {info.rejectedPoints}</dd></div>
        <div><dt>最新区間</dt><dd>{value(info.latestSegmentM, 2, ' m')}</dd></div>
        <div><dt>累積距離</dt><dd>{value(info.cumulativeDistanceM, 2, ' m')}</dd></div>
        <div><dt>現在速度</dt><dd>{value(info.speedMps, 2, ' m/s')}</dd></div>
        <div><dt>取得時刻</dt><dd>{info.timestamp === null ? '—' : new Date(info.timestamp).toLocaleTimeString('ja-JP')}</dd></div>
        <div><dt>精度 平/最大/最小</dt><dd>{value(info.averageAccuracyM, 1)} / {value(info.maximumAccuracyM, 1)} / {value(info.minimumAccuracyM, 1)} m</dd></div>
        <div><dt>表示状態変化</dt><dd>{info.visibilityChanges}</dd></div>
        <div><dt>準備 受信数</dt><dd>{info.warmupFixes}</dd></div>
        <div><dt>準備OKまで</dt><dd>{info.warmupReadyMs === null ? '—' : `${(info.warmupReadyMs / 1000).toFixed(1)} s`}</dd></div>
        <div><dt>計測開始まで</dt><dd>{info.warmupTotalMs === null ? '—' : `${(info.warmupTotalMs / 1000).toFixed(1)} s`}{info.startedWhenReady === false ? '（準備OK前に開始）' : ''}</dd></div>
        <div><dt>開始時accuracy</dt><dd>{value(info.startAccuracyM, 1, ' m')}</dd></div>
        <div><dt>BG回数/時間</dt><dd>{info.backgroundCount} / {(info.backgroundTotalMs / 1000).toFixed(1)} s</dd></div>
        <div><dt>補完 回数/距離</dt><dd>{info.bridgeCount} / {info.bridgedDistanceM.toFixed(1)} m{info.bridgeRejectedCount > 0 ? `（不採用 ${info.bridgeRejectedCount}）` : ''}</dd></div>
        <div><dt>計測方式</dt><dd>{info.quality.algorithm}</dd></div>
        <div><dt>受信間隔 最新/平均/最大</dt><dd>{value(info.quality.lastIntervalMs === null ? null : info.quality.lastIntervalMs / 1000, 1)} / {value(info.quality.averageIntervalMs === null ? null : info.quality.averageIntervalMs / 1000, 1)} / {value(info.quality.maxIntervalMs === null ? null : info.quality.maxIntervalMs / 1000, 1)} s</dd></div>
        <div><dt>最新判定</dt><dd>{info.quality.lastReason ?? '—'}</dd></div>
        <div><dt>連続非加算 / 最大</dt><dd>{info.quality.consecutiveRejected} / {info.quality.maxConsecutiveRejected}</dd></div>
        <div><dt>判定内訳</dt><dd>{Object.entries(info.quality.reasonCounts).map(([reason, count]) => `${reason}: ${count}`).join(' / ') || '—'}</dd></div>
        <div><dt>再起点 / 欠測時間</dt><dd>{info.quality.recoveryCount} / {(info.quality.omittedGapMs / 1000).toFixed(1)} s</dd></div>
        <div><dt>除外区間の直線変位（参考）</dt><dd>{info.quality.omittedDisplacementM.toFixed(1)} m（加算なし）</dd></div>
        <div><dt>最新の欠測</dt><dd>{info.lastBridgeM === null ? '—' : `${info.lastBridgeM.toFixed(1)} m / ${((info.lastBridgeGapMs ?? 0) / 1000).toFixed(1)} s`}</dd></div>
        <div><dt>一時GPSエラー</dt><dd>{info.softErrorCount}</dd></div>
        <div><dt>WakeLock対応</dt><dd>{wakeLock.supported ? 'あり' : 'なし'}</dd></div>
        <div><dt>WakeLock状態</dt><dd>{WAKE_LOCK_STATE_LABEL[wakeLock.state]}</dd></div>
        <div><dt>WakeLock取得/解除</dt><dd>{wakeLock.acquireCount} / {wakeLock.releaseCount}</dd></div>
        {wakeLock.lastError && <div><dt>WakeLockエラー</dt><dd>{wakeLock.lastError}</dd></div>}
      </dl>
    </aside>
  )
}

export function TrackingDisplay({ mode, distanceM, targetDistanceM, elapsedMs, error, debugInfo, wakeLock, status, readiness, signal, onBegin, saving, onRetrySave, onCancel }: Props) {
  const preparing = status === 'preparing'
  const finished = status === 'finished'
  // elapsedMsは200msごとに更新されるため、受信が途絶えたかどうかの判定もそれに合わせて再評価される
  const signalStale = signal.lastFixAt === null || Date.now() - signal.lastFixAt > SIGNAL_STALE_MS
  const wakeLockUnavailable = !wakeLock.supported || wakeLock.state === 'failed'
  return (
    <section className="panel tracking" aria-live="polite">
      <div className="eyebrow">{mode === 'time' ? 'TIME CHALLENGE' : 'STEP CHALLENGE'}</div>
      {finished ? (
        <div className="goal-saving">
          <h2>GOAL!</h2>
          <p>{saving || !onRetrySave ? '記録を保存しています…' : '記録を保存できませんでした。'}</p>
          {onRetrySave && !saving && <button className="primary" onClick={onRetrySave}>もう一度保存する</button>}
        </div>
      ) : preparing ? (
        <div className="gps-prepare">
          <h2>{readiness.ready ? '準備OK' : 'GPS準備中…'}</h2>
          <div className={`gps-prepare-status${readiness.ready ? ' ready' : ''}`} role="status">
            <span className="gps-prepare-dots" aria-hidden="true">
              {[0, 1, 2].map((index) => <i key={index} className={index < readiness.stableFixes || readiness.ready ? 'on' : ''} />)}
            </span>
            <strong>{readiness.accuracyM === null ? '位置情報を取得しています' : `現在の精度 ±${readiness.accuracyM.toFixed(1)}m`}</strong>
          </div>
          <p>{readiness.ready
            ? 'スタート地点で「計測スタート」を押してから歩き始めてください。タイマーはここから始まります。'
            : 'スタート地点で立ち止まったままお待ちください。GPSの位置が安定すると「準備OK」になります。'}</p>
          {signal.warning && <p className="screen-warning" role="status">{signal.warning}</p>}
          <button className="primary" disabled={!readiness.ready || !readiness.canStart} onClick={onBegin}>計測スタート</button>
          {!readiness.ready && readiness.canStart && readiness.fixes >= 3 && (
            <button className="text-button gps-prepare-force" onClick={onBegin}>精度が安定しないまま開始する</button>
          )}
        </div>
      ) : (
        <>
          <h2>チャレンジ中</h2>
          {/* 距離・タイムを当てるゲームのため、途中経過（現在距離・進捗・経過時間）は表示しない */}
          <div className="secret-card">
            <span className="secret-walker" aria-hidden="true">🚶</span>
            <strong>距離とタイムはゴールまでヒミツ！</strong>
            <small>目標 {(targetDistanceM / 1000).toFixed(2)} km に着くと自動でゴールします</small>
          </div>
          <div className={`gps-signal${signal.resuming ? ' resuming' : signalStale || signal.warning ? ' stale' : ''}`} role="status">
            <i aria-hidden="true" />
            <span>{signal.resuming
              ? 'GPSの位置を再確認しています…'
              : signalStale
                ? 'GPSを受信できていません。空が開けた場所で位置を確認してください。'
                : signal.warning ?? 'GPS受信中'}</span>
          </div>
          {signal.interrupted && <p className="screen-warning" role="status">一部のGPS区間を計測できませんでした。未取得の移動は加算していないため、記録に誤差が出る場合があります。</p>}
          <p className="background-note">📷 他のアプリへの切り替えや画面ロック中はGPSが止まる場合があります。歩くときはこの画面を開いたままにしてください。</p>
        </>
      )}
      {finished ? null : wakeLockUnavailable ? (
        <p className="screen-warning" role="alert">計測中は画面を消さないでください。<br />画面がロックされるとGPS計測が停止する場合があります。</p>
      ) : wakeLock.state === 'active' && (
        <p className="screen-note">画面の自動スリープを防止しています。</p>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {debugInfo && <><GpsDebugPanel info={debugInfo} wakeLock={wakeLock} elapsedMs={elapsedMs} /><GpsTestTools mode={mode} targetDistanceM={targetDistanceM} measuredDistanceM={distanceM} elapsedMs={elapsedMs} debugInfo={debugInfo} wakeLock={wakeLock} /></>}
      {!finished && <button className="danger" onClick={onCancel}>チャレンジを中止</button>}
    </section>
  )
}
