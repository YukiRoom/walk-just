import { useCallback, useEffect, useRef, useState } from 'react'
import { pendingResults, sendResult } from '../../lib/eventQueue'
import { eventErrorMessage, eventLog } from '../../lib/events'

export function RetryResults({ onSaved }: { onSaved: () => void }) {
  const [notice, setNotice] = useState('')
  const [canRetry, setCanRetry] = useState(false)
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  const retry = useCallback(async () => {
    if (running.current) return
    running.current = true
    setBusy(true)
    try {
      const items = pendingResults()
      if (!items.length) { setNotice(''); return }
      const results = await Promise.allSettled(items.map(sendResult))
      const failed = results.filter(r => r.status === 'rejected')
      if (failed.length < results.length) onSaved()
      setCanRetry(failed.length > 0)
      if (failed.length) {
        eventLog('retry', failed[0].reason)
        setNotice('未送信のイベント記録 ' + failed.length + '件。' + eventErrorMessage(failed[0].reason))
      } else setNotice('イベント記録を再送しました。')
    } catch (error) { eventLog('retry storage', error) }
    finally { running.current = false; setBusy(false) }
  }, [onSaved])

  useEffect(() => {
    void retry()
    const resume = () => { if (!document.hidden) void retry() }
    window.addEventListener('online', resume)
    document.addEventListener('visibilitychange', resume)
    return () => {
      window.removeEventListener('online', resume)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [retry])

  if (!notice) return null
  return <div className="event-banner" role="status">{notice}
    {canRetry && <button className="text-button" disabled={busy} onClick={retry}>再送する</button>}
  </div>
}