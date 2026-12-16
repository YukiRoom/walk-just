import { currentUserId, eventLog, isEventId, submitEventResult, type EventResult } from './events'
import type { ChallengeMode } from '../types'

export type Attempt = { eventId: string; uid: string; mode: ChallengeMode; attemptId: string }
type Pending = Attempt & Parameters<typeof submitEventResult>[0]
const prefix = 'walk-just:pending:v1:'
const sending = new Map<string, Promise<EventResult>>()

// One key per attempt, so acknowledging a result cannot overwrite another tab's queue.
export function queueResult(item: Pending): Pending {
  if (![item.uid, item.attemptId, item.eventId].every(isEventId)) throw new Error('walk_just:invalid_request')
  try {
    const key = prefix + item.attemptId
    const first = localStorage.getItem(key)
    if (first) return JSON.parse(first) as Pending
    localStorage.setItem(key, JSON.stringify(item))
    eventLog('queued ' + item.mode)
    return item
  } catch { throw new Error('walk_just:storage_error') }
}

export function pendingResults(): Pending[] {
  const items: Pending[] = []
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix)) continue
    try {
      const item = JSON.parse(localStorage.getItem(key) ?? 'null') as Pending
      if (item && prefix + item.attemptId === key && isEventId(item.attemptId)) items.push(item)
    } catch { eventLog('invalid queue record', true) }
  }
  return items
}

export function sendResult(item: Pending): Promise<EventResult> {
  const active = sending.get(item.attemptId)
  if (active) return active
  const job = (async () => {
    if (!item.uid || await currentUserId() !== item.uid) throw new Error('walk_just:session_changed')
    const saved = await submitEventResult(item)
    if (saved.attempt_id !== item.attemptId || saved.event_id !== item.eventId || saved.mode !== item.mode)
      throw new Error('walk_just:invalid_request')
    localStorage.removeItem(prefix + item.attemptId)
    eventLog('saved ' + item.mode)
    return saved
  })().finally(() => sending.delete(item.attemptId))
  sending.set(item.attemptId, job)
  return job
}