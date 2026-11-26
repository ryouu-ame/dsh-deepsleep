import z from '@deepseek-ai/schemastery'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import * as dslUtils from './src/utils.js'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { appendFileSync } from 'node:fs'
import { readdir, stat, unlink, readFile, writeFile, rename } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const DEBUG_LOG = fileURLToPath(new URL('./.debug.log', import.meta.url))

export function trace(message) {
  const line = `[${new Date().toISOString()}] [pid:${process.pid}] ${String(message)}\n`

  try {
    appendFileSync(DEBUG_LOG, line, 'utf8')
  } catch (error) {
    console.error('[dsh-deepsleep] write debug log failed:', error)
  }
}

const SYSTEM_TIME_ZONE = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
})()

// File names cannot contain path separators; keep the system zone readable but safe.
const TIME_ZONE_PREFIX = SYSTEM_TIME_ZONE.replace(/[^A-Za-z0-9._-]/g, '-')

const ENTRY_ID = 'dsh-deepsleep'
const PRODUCER_KIND = `plugin:${ENTRY_ID}`
const PRUNE_INTERVAL_MS = 30 * 60 * 1000
// A full session listing is only needed to detect ids that disappeared from
// storage. Keep it rare; archive/restore itself is event-driven.
const PRUNE_SAMPLE_PROBABILITY = 0.1
const TICK_INTERVAL_MS = 10 * 60 * 1000
const SLEEP_REQUEST_POLL_MS = 500
const SLEEP_TICK_INTERVAL_MS = 60 * 1000
const WRITE_MAX_ATTEMPTS = 40
const READ_SESSION_TIMEOUT_MS = 15_000
const READ_SESSION_ATTEMPTS = 3
const COMPACTION_WAIT_TIMEOUT_MS = 5 * 60 * 1000
const SLEEP_PROMPT_SNOOZE_MS = 30 * 60 * 1000
const SANITY_BOUNDARY = 8 // TODO tune against real KRD traces
const DROWSY_BOUNDARY = 8 // TODO tune against real KRD traces
const SANITY_SPAN = 8
const DROWSY_SPAN = 8
const CONTEXT_LOW = 0.6
const CONTEXT_HARD = 0.95
const CONTEXT_K = 0.5
// Provider-side compression (bili or another request-rewriting proxy) has no
// DSH session event. A drop below this floor is treated as tokenizer/cache
// noise rather than information loss.
const PROVIDER_DROP_MIN_TOKENS = 1024
const PROVIDER_DROP_MIN_RATIO = 0.03

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const clamp01 = (value) => Math.min(1, Math.max(0, value))

// One-sided saturation: S is the valve signal (0 at the boundary, 1 at the
// far edge). C only accelerates saturation; it is not a multiplier, so a high
// S can still approach 1 even when context pressure is moderate.
const saturationProbability = (signal, context) => {
  if (!(signal > 0)) return 0
  if (context >= 1) return 1
  const g = 1 + (CONTEXT_K * context) / (1 - context)
  return 1 - Math.pow(1 - clamp01(signal), g)
}

// Every displayed metric is normalized to 0..1 for the UI. `sanity` has a
// different natural scale, so it uses twice SAN_CONST as its denominator.
const normalizeUnit = (value) =>
  Number.isFinite(value) ? value / (value + 1) : 0

const normalizeSanity = (value) =>
  Number.isFinite(value) ? value / (dslUtils.SAN_CONST * 2) : 0

const withTimeout = (promise, timeoutMs, label) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`dsh-deepsleep: ${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    )
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })

const isHmrBusy = (error) =>
  error?.message === 'HMR transactions cannot be nested'

const isRetryableWrite = (error) =>
  error?.code === 'SETTINGS_CONFLICT' || isHmrBusy(error)

const retryDelay = (attempt) =>
  Math.min(1000, 100 * 2 ** attempt) + Math.floor(Math.random() * 100)

function renderPrompt(template, sessionId) {
  if (typeof template !== 'string') return ''
  return template
    .replaceAll('{{SESSION_ID}}', sessionId)
    .replaceAll('{{TIME_ZONE}}', TIME_ZONE_PREFIX)
}

/**
 * AsyncLocalStorage context is captured when a timer/promise is created.
 * `apply()` runs inside HMR's `runExclusive()` transaction, so timers created
 * there keep seeing `getStore() === true` even after the transaction commits.
 * Running the write through `executing.exit()` gives it a clean context;
 * `runExclusive()` will then queue it after the active transaction instead of
 * rejecting it as nested.
 */
const outsideHmr = (scope, fn) => {
  const hmr = scope.get('hmr')
  if (!hmr?.executing?.getStore?.()) return fn()
  return hmr.executing.exit(fn)
}

/**
 * Every field is `.volatile()` so the Host settings service can edit it
 * without restarting the plugin.
 */
export const Config = z.object({
  live: z.boolean().default(false).volatile(),
  // Enabled sessions. Archived sessions are moved here so they can be restored
  // to `activeSessions` without re-toggling the plugin.
  activeSessions: z.array(z.string()).default([]).volatile(),
  // Enabled sessions whose conversation is currently archived.
  archivedSessions: z.array(z.string()).default([]).volatile(),
})

/** The timer service is required; the rest are declared by the consuming scopes. */
export const inject = ['timer']

function getLocalHour() {
  return new Date().getHours()
}

function readSessionId(session) {
  return session?.header?.id ?? session?.id
}

function measureTokens(ctx, session) {
  try {
    const value = ctx.tokenMeter.measure(session)?.totalTokens
    return Number.isFinite(value) && value > 0 ? value : 0
  } catch {
    return 0
  }
}

function measureSurfaceTokens(ctx, session) {
  try {
    const value = ctx.tokenMeter.measure(session)?.surfaceTokens
    return Number.isFinite(value) && value > 0 ? value : 0
  } catch {
    return 0
  }
}

function providerPromptTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0
  const input = Number(usage.inputTokens)
  const cacheRead = Number(usage.cacheReadTokens ?? 0)
  const cacheWrite = Number(usage.cacheWriteTokens ?? 0)
  if (!Number.isFinite(input) || input < 0) return 0
  if (!Number.isFinite(cacheRead) || cacheRead < 0) return 0
  if (!Number.isFinite(cacheWrite) || cacheWrite < 0) return 0
  const total = input + cacheRead + cacheWrite
  return Number.isFinite(total) && total > 0 ? total : 0
}

function providerUsageFromEvent(event) {
  if (event.data?.usage !== undefined) return event.data.usage
  const stream = event.data?.stream
  if (!Array.isArray(stream)) return undefined
  for (let i = stream.length - 1; i >= 0; i--) {
    const chunk = stream[i]
    if (chunk?.type === 'usage' && chunk.usage !== undefined) return chunk.usage
  }
  return undefined
}

function providerRouteKey(header) {
  const config = header?.config
  const provider = typeof config?.provider === 'string' ? config.provider : ''
  const model = typeof config?.model === 'string' ? config.model : ''
  // Tool-schema changes alter the provider prompt without changing the DSH
  // message surface; treat them as a new route so they cannot look like a
  // compression drop.
  const tools = JSON.stringify(header?.tools ?? [])
  return `${provider}\u0000${model}\u0000${tools}`
}

function waitForTurnStart(scope, agent, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer = null
    let off = null

    const finish = (error) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      off?.()
      if (error) reject(error)
      else resolve()
    }

    // Register before the status check: if followup() has already started the
    // turn and the event fires while we are still checking, the listener wins.
    off = scope.on('session/event', (session, event) => {
      const sessionId = session?.id ?? session?.header?.id
      if (sessionId !== agent.id) return
      if (event.type !== 'turn/start') return
      finish()
    })

    if (agent.status === 'running') {
      finish()
      return
    }

    // The listener may already have settled synchronously.
    if (settled) return

    timer = setTimeout(() => {
      finish(new Error('dsh-deepsleep: turn did not start'))
    }, timeoutMs)
  })
}

function extractAssistantText(data) {
  const content = data?.message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text')
    .map((block) => block.text ?? '')
    .join('')
}

function msgWrapper(text, role = 'user', source = { kind: 'user' }) {
  return {
    id: crypto.randomUUID(),
    role,
    source,
    content: [{ type: 'text', text }],
  }
}

/**
 * Host-to-Client communication lives on this Remote service, not in the
 * Cordis config. Config changes are persisted and HMR-transacted; runtime
 * state such as "this session is asleep" is neither.
 */
const REMOTE_METHOD_DESCRIPTOR =
  '@deepseek-ai/dsh-typert-protocol/remote-methods'

class DeepSleepRemote extends TypertRemoteService {
  constructor(ctx, runtime) {
    super(ctx, 'deepsleepRemote', { namespace: 'deepsleep' })
    this.runtime = runtime
  }

  snapshot() {
    return this.runtime.snapshot()
  }

  requestSleep(sessionId) {
    return this.runtime.requestSleep(sessionId)
  }

  dismissSleepPrompt() {
    return this.runtime.dismissSleepPrompt()
  }
}

// The Host has no generated Typert artifact for this plain-JS bundle, so mark
// the SRC fallback methods explicitly. Gateway parses the parameter names from
// the method source; keep them simple identifiers.
Object.defineProperty(DeepSleepRemote.prototype, REMOTE_METHOD_DESCRIPTOR, {
  configurable: true,
  value: {
    version: 1,
    methods: [
      { method: 'snapshot', invocation: { kind: 'direct' } },
      { method: 'requestSleep', invocation: { kind: 'direct' } },
      { method: 'dismissSleepPrompt', invocation: { kind: 'direct' } },
    ],
  },
})

export async function apply(ctx) {
  
  trace('apply: start')
  
  const sleeping = new Set()
  const blocked = new Set()
  const sleepQueue = []
  let sleepPrompt = null // { sessionId } | null
  const snoozeUntil = new Map() // sessionId -> timestamp

  // Runtime-only accounting for native DSH compaction. None of this is
  // persisted: after a restart there is no reliable way to reconstruct a
  // half-finished compaction transaction.
  const compactionBefore = new Map() // compactionId -> { sessionId, before }
  const activeCompactions = new Map() // sessionId -> Set<compactionId>
  const compactionWaiters = new Map() // sessionId -> Set<resolve>
  const turnBefore = new Map() // sessionId -> tokens at turn/start
  const turnCompacted = new Map() // sessionId -> net tokens removed this turn
  const turnPruned = new Map() // sessionId -> tokens pruned this turn

  // Provider-side compression is invisible to the DSH surface. These maps
  // compare the provider's reported prompt pressure against the pressure DSH
  // itself would predict after the previous assistant message.
  const providerBaseline = new Map() // sessionId -> { pressure, surface, route }
  const providerPending = new Map() // sessionId -> { expected, route }
  const providerRoute = new Map() // sessionId -> latest request route
  
  const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
  const stateObjUrl = pathToFileURL(
    join(DSH_HOME, 'plugin-data', ENTRY_ID, 'krd', 'state.json'),
  )

  const logicUrl = new URL('./.data/logic.json', import.meta.url)
  let logicObj
  try {
    logicObj = await dslUtils.readLogicObj(logicUrl)
  } catch (error) {
    trace(`apply: logic load failed: ${error}`)
    throw new Error(`dsh-deepsleep: failed to load .data/logic.json: ${error.message}`, {
      cause: error,
    })
  }

  let stateObj = {}

  try {
    stateObj = await dslUtils.readJsonObj(stateObjUrl)
    if (!stateObj || typeof stateObj !== 'object' || Array.isArray(stateObj)) {
      stateObj = {}
    }
    trace('apply: state loaded')
  } catch (error) {
    ctx.logger?.warn?.('[dsh-deepsleep] failed to read state.json', error)
    stateObj = {}
    trace(`apply: state load failed: ${error}`)
  }

  // Snapshot metrics are keyed by session id so the client can display only
  // the current session. Only the normalized value is sent: the UI never uses
  // the raw counters, and keeping them out of every poll keeps the snapshot
  // payload small. Until the settings scope is ready, fall back to every state
  // already loaded from disk.
  let collectMetricSessionIds = () => Object.keys(stateObj)
  // Replaced inside the settings scope. Until then no archive metadata is
  // available; the fallback is safe because nothing has started yet.
  let isArchivedSession = () => false

  const buildSessionMetrics = (sessionId) => {
    const state = dslUtils.ensureState(stateObj, sessionId)
    const fatigue = Number.isFinite(state.fatigue) ? state.fatigue : 0
    const alert = Number.isFinite(state.alert) ? state.alert : 0
    const stayUp = Number.isFinite(state.stayUp) ? state.stayUp : 0
    const sanityValue = dslUtils.sanity(fatigue, alert)
    const drowsyValue = dslUtils.drowsy(fatigue, alert, stayUp)

    return {
      fatigue: clamp01(normalizeUnit(fatigue)),
      alert: clamp01(normalizeUnit(alert)),
      stayUp: clamp01(normalizeUnit(stayUp)),
      sanity: clamp01(normalizeSanity(sanityValue)),
      drowsy: clamp01(normalizeUnit(drowsyValue)),
    }
  }

  const buildMetrics = () => {
    const ids = new Set(collectMetricSessionIds())
    for (const id of sleeping) ids.add(id)
    for (const id of blocked) ids.add(id)

    const metrics = {}
    for (const sessionId of ids) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) continue
      if (isArchivedSession(sessionId)) continue
      metrics[sessionId] = buildSessionMetrics(sessionId)
    }
    return metrics
  }

  ctx.plugin(DeepSleepRemote, {
    snapshot: () => ({
      blocked: [...blocked],
      sleeping: [...sleeping],
      sleepPrompt,
      metrics: buildMetrics(),
    }),
    requestSleep: (sessionId) => {
      if (isArchivedSession(sessionId)) return false
      if (
        typeof sessionId === 'string' &&
        sessionId.length > 0 &&
        !sleepQueue.includes(sessionId)
      ) {
        sleepQueue.push(sessionId)
      }
      // Confirming a prompt is not a snooze: requestSleep clears it first, so the
      // following dismissSleepPrompt call sees no pending prompt.
      if (sleepPrompt?.sessionId === sessionId) sleepPrompt = null
      return true
    },
    dismissSleepPrompt: () => {
      const sessionId = sleepPrompt?.sessionId
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        snoozeUntil.set(sessionId, Date.now() + SLEEP_PROMPT_SNOOZE_MS)
      }
      sleepPrompt = null
      return true
    },
  })

  const hasActiveCompaction = (sessionId) =>
    (activeCompactions.get(sessionId)?.size ?? 0) > 0

  const notifyCompactionIdle = (sessionId) => {
    if (hasActiveCompaction(sessionId)) return
    const waiters = compactionWaiters.get(sessionId)
    if (!waiters || waiters.size === 0) return
    compactionWaiters.delete(sessionId)
    for (const resolve of waiters) resolve()
  }

  const waitForCompactionIdle = (
    sessionId,
    timeoutMs = COMPACTION_WAIT_TIMEOUT_MS,
  ) => {
    if (!hasActiveCompaction(sessionId)) return Promise.resolve()

    return new Promise((resolve, reject) => {
      let settled = false
      let timer = null
      let waiters = compactionWaiters.get(sessionId)
      if (!waiters) {
        waiters = new Set()
        compactionWaiters.set(sessionId, waiters)
      }

      const finish = () => {
        if (settled) return
        settled = true
        if (timer !== null) clearTimeout(timer)
        waiters.delete(finish)
        if (waiters.size === 0) compactionWaiters.delete(sessionId)
        resolve()
      }

      waiters.add(finish)
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        waiters.delete(finish)
        if (waiters.size === 0) compactionWaiters.delete(sessionId)
        reject(
          new Error(
            `dsh-deepsleep: compaction did not finish within ${timeoutMs}ms`,
          ),
        )
      }, timeoutMs)

      // The compaction may have ended between the initial check and the
      // waiter registration.
      if (!hasActiveCompaction(sessionId)) finish()
    })
  }

  const isOccupied = (sessionId, agent) =>
    hasActiveCompaction(sessionId) ||
    agent?.status === 'running' ||
    sleeping.has(sessionId)

  ctx.inject(
    ['settings', 'sessionQuery', 'sessions', 'agents', 'tokenMeter', 'workspaceRegistry'],
    (scope) => {
    trace('inject: entered')
    
    scope.effect(
      () => scope.settings.configure({ auto: false }, ctx.fiber),
      'dsh-deepsleep: settings presentation',
    )
    
    trace('inject: settings configured')

    const warn = scope.logger?.warn?.bind(scope.logger)

    const descriptor = () =>
      scope.settings.describe().find((item) => item.ns === ENTRY_ID)

    const readIds = (value, key) => {
      const ids = value?.[key]
      return Array.isArray(ids)
        ? [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))]
        : []
    }

    isArchivedSession = (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return false
      try {
        return scope.workspaceRegistry.archivedSessionIds.includes(sessionId)
      } catch {
        return false
      }
    }

    collectMetricSessionIds = () =>
      readIds(descriptor()?.value, 'activeSessions').filter(
        (id) => !isArchivedSession(id),
      )

    const sameIds = (left, right) =>
      left.length === right.length &&
      left.every((id, index) => id === right[index])

    /**
     * Read-modify-write the two session arrays atomically. Both are volatile,
     * so this changes preference metadata without restarting the plugin.
     */
    const patchSessionSets = (change, maxAttempts = WRITE_MAX_ATTEMPTS) =>
      outsideHmr(scope, async () => {
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          const current = descriptor()
          if (!current) return false

          const beforeActive = readIds(current.value, 'activeSessions')
          const beforeArchived = readIds(current.value, 'archivedSessions')
          const next = change({
            active: beforeActive,
            archived: beforeArchived,
          })
          const afterActive = readIds(
            { activeSessions: next?.active },
            'activeSessions',
          )
          const afterArchived = readIds(
            { archivedSessions: next?.archived },
            'archivedSessions',
          )
          if (
            sameIds(beforeActive, afterActive) &&
            sameIds(beforeArchived, afterArchived)
          ) {
            return true
          }

          try {
            await scope.settings.update(
              ENTRY_ID,
              {
                activeSessions: afterActive,
                archivedSessions: afterArchived,
              },
              current.revision,
            )
            return true
          } catch (error) {
            if (!isRetryableWrite(error)) throw error
            trace(`patchSessionSets: retry ${attempt + 1} after ${error?.message}`)
            await wait(retryDelay(attempt))
          }
        }

        throw new Error(
          `dsh-deepsleep: failed to update session sets after ${maxAttempts} attempts`,
        )
      })

    // Archive and restore are dispatched in order by the workspace registry.
    // Serialize the config writes too, otherwise a quick archive/unarchive
    // pair can apply the second change against the first change's old array.
    let sessionMoveTail = Promise.resolve()
    const queueSessionMove = (label, task) => {
      sessionMoveTail = sessionMoveTail
        .then(task, task)
        .catch((error) => {
          warn?.(`[dsh-deepsleep] failed to ${label}`, error)
        })
    }

    const archiveSessionId = (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return
      queueSessionMove('archive session', () =>
        patchSessionSets(({ active, archived }) => {
          if (!active.includes(sessionId) && !archived.includes(sessionId)) {
            return { active, archived }
          }
          return {
            active: active.filter((id) => id !== sessionId),
            archived: archived.includes(sessionId)
              ? archived
              : [...archived, sessionId],
          }
        }),
      )
    }

    const restoreSessionId = (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return
      queueSessionMove('restore session', () =>
        patchSessionSets(({ active, archived }) => {
          if (!archived.includes(sessionId)) {
            return { active, archived }
          }
          return {
            active: active.includes(sessionId)
              ? active
              : [...active, sessionId],
            archived: archived.filter((id) => id !== sessionId),
          }
        }),
      )
    }

    scope.effect(() => {
      const offArchived = scope.on(
        'workspace/session-archived',
        ({ sessionId }) => {
          archiveSessionId(sessionId)
        },
      )
      const offUnarchiving = scope.on(
        'workspace/session-unarchiving',
        ({ sessionId }) => {
          restoreSessionId(sessionId)
        },
      )
      return () => {
        offArchived?.()
        offUnarchiving?.()
      }
    }, 'dsh-deepsleep: track session archive state')

    const setBlocked = (sessionId, value) => {
      if (value) blocked.add(sessionId)
      else blocked.delete(sessionId)
    }

    const readSessionWithRetry = async (sessionId) => {
      let lastError
      for (let attempt = 0; attempt < READ_SESSION_ATTEMPTS; attempt++) {
        try {
          return await withTimeout(
            scope.sessionQuery.readSession(sessionId),
            READ_SESSION_TIMEOUT_MS,
            'readSession',
          )
        } catch (error) {
          lastError = error
          trace(
            `readSession(${sessionId}): attempt ${attempt + 1}/${READ_SESSION_ATTEMPTS} failed: ${error?.message}`,
          )
          if (attempt + 1 < READ_SESSION_ATTEMPTS) {
            await wait(500 * (attempt + 1))
          }
        }
      }
      throw lastError
    }

    const sleep = async (sessionId) => {

      if (typeof sessionId !== 'string' || sessionId.length === 0) return
      if (sleeping.has(sessionId)) return
      if (isArchivedSession(sessionId)) {
        trace(`sleep: ${sessionId} is archived; skip`)
        return
      }

      // Any real sleep supersedes a pending suggestion for this session.
      if (sleepPrompt?.sessionId === sessionId) sleepPrompt = null
      snoozeUntil.delete(sessionId)

      sleeping.add(sessionId)
      let completed = false
      try {
        const agent = scope.agents.get(sessionId)
        if (!agent) return

        // Occupy the composer immediately, then wait for both the agent and
        // any native DSH compaction to finish before injecting a followup.
        setBlocked(sessionId, true)
        await agent.whenIdle()
        await waitForCompactionIdle(sessionId)
        if (hasActiveCompaction(sessionId)) {
          trace(`sleep: ${sessionId} is still compacting; abort`)
          return
        }
        if (isArchivedSession(sessionId)) {
          trace(`sleep: ${sessionId} was archived while waiting; abort`)
          return
        }

        const trigger = renderPrompt(logicObj.sleepTrigger, sessionId).trim()
        const awaken = renderPrompt(logicObj.awakenSeq, sessionId).trim()

        if (!trigger || !awaken) {
          trace('sleep: sleepTrigger/awakenSeq is empty; skip')
          return
        }

        agent.followup(msgWrapper(trigger, 'user', { kind: PRODUCER_KIND }))
        await waitForTurnStart(scope, agent)
        await agent.whenIdle()
        await waitForCompactionIdle(sessionId)
        if (hasActiveCompaction(sessionId)) {
          trace(`sleep: ${sessionId} is still compacting after summary; abort`)
          return
        }

        const sessionSnapshot = await readSessionWithRetry(sessionId)
        const events = sessionSnapshot?.events
        if (!Array.isArray(events) || events.length === 0) {
          trace('sleep: readSession returned no events; abort')
          return
        }

        let summaryText = ''
        for (let i = events.length - 1; i >= 0; i--) {
          if (events[i]?.type === 'assistant/message') {
            summaryText = extractAssistantText(events[i].data)
            break
          }
        }
        if (typeof summaryText !== 'string' || summaryText.trim().length === 0) {
          trace('sleep: no assistant summary text; abort')
          return
        }

        const session = scope.sessions.get(sessionId)
        if (!session) {
          trace(`sleep: session ${sessionId} is not live; abort`)
          return
        }

        const nodes = Array.from(session.surface?.nodes ?? [])
        if (nodes.length === 0) {
          trace('sleep: surface has no nodes; abort')
          return
        }
        const startSeqIdx = nodes.findIndex((seq) => {
          return session.eventAt(seq)?.type === 'user/message'
        })
        if (startSeqIdx === -1) {
          trace('sleep: surface has no user/message node; abort')
          return
        }

        const start = nodes[startSeqIdx]
        const end = nodes[nodes.length - 1]
        if (typeof start !== 'number' || typeof end !== 'number') {
          trace('sleep: invalid surface range; abort')
          return
        }
        const sourceEventSeqs = nodes.slice(startSeqIdx)
        if (sourceEventSeqs.length === 0) {
          trace('sleep: no source events to shadow; abort')
          return
        }
        // ToolHistoryProjection folds developer/message additions from the full
        // log, not from the model-visible surface. Shadowing those nodes does
        // not remove their tool definitions from the next request header, so no
        // re-append workaround is needed here.
        if (
          sourceEventSeqs.some(
            (seq) => typeof seq !== 'number' || !nodes.includes(seq),
          )
        ) {
          trace('sleep: source event range is not a subset of the surface; abort')
          return
        }

        // A compaction may have started between the summary turn and this
        // replace. Never interleave the two replace operations.
        await waitForCompactionIdle(sessionId)
        if (hasActiveCompaction(sessionId)) {
          trace(`sleep: ${sessionId} started compacting before replace; abort`)
          return
        }
        if (isArchivedSession(sessionId)) {
          trace(`sleep: ${sessionId} was archived before replace; abort`)
          return
        }

        session.append(
          'user/message',
          msgWrapper(summaryText, 'user', { kind: PRODUCER_KIND }),
          {
            surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
            sourceEventSeqs,
          },
        )
        session.append(
          'user/message',
          msgWrapper(awaken, 'user', { kind: PRODUCER_KIND }),
          { surfaceOp: 'append' },
        )

        completed = true
        // Only a successful internalization clears the accumulated fatigue.
        // Failed or aborted sleeps must remain eligible for a retry.
        dslUtils.reset(stateObj, sessionId)
      } catch (error) {
        warn?.('[dsh-deepsleep] sleep failed', error)
      } finally {
        setBlocked(sessionId, false)
        sleeping.delete(sessionId)
      }

      trace(`sleep: ${sessionId} completed=${completed}`)
    }

    const takeSleepRequest = () => sleepQueue.shift() ?? null

    let draining = false
    let ready = false
    const drainSleepRequests = async () => {
      if (!ready || draining) return
      draining = true

      try {
        for (;;) {
          const sessionId = await takeSleepRequest()
          if (!sessionId) break

          await sleep(sessionId)
        }
      } catch (error) {
        warn?.('[dsh-deepsleep] failed to drain sleep requests', error)
      } finally {
        draining = false
      }
    }

    // Session ids in the config can outlive the sessions themselves. State is
    // only deleted here, and only for ids that no longer exist at all; merely
    // inactive or archived sessions keep their accumulated KRD state.
    let pruning = false
    const prune = async () => {
      if (pruning) return
      pruning = true
      try {
        const current = descriptor()
        if (!current) return

        const active = readIds(current.value, 'activeSessions')
        const archived = readIds(current.value, 'archivedSessions')
        const tracked = new Set([...active, ...archived])

        const cleanRuntimeMaps = (valid) => {
          for (const id of [...providerBaseline.keys()]) {
            if (valid.has(id) && !isArchivedSession(id)) continue
            providerBaseline.delete(id)
            providerPending.delete(id)
            providerRoute.delete(id)
          }
          for (const id of [...snoozeUntil.keys()]) {
            if (valid.has(id) && !isArchivedSession(id)) continue
            snoozeUntil.delete(id)
          }
          if (
            sleepPrompt &&
            (!valid.has(sleepPrompt.sessionId) ||
              isArchivedSession(sleepPrompt.sessionId))
          ) {
            sleepPrompt = null
          }
          for (let i = sleepQueue.length - 1; i >= 0; i--) {
            const id = sleepQueue[i]
            if (!valid.has(id) || isArchivedSession(id)) sleepQueue.splice(i, 1)
          }
          for (const id of [...sleeping]) {
            if (!valid.has(id)) sleeping.delete(id)
          }
          for (const id of [...blocked]) {
            if (!valid.has(id)) blocked.delete(id)
          }
        }

        // Cheap legacy cleanup on every run; the full session listing below is
        // intentionally sampled.
        cleanRuntimeMaps(tracked)
        if (Math.random() >= PRUNE_SAMPLE_PROBABILITY) return

        const records = await scope.sessionQuery.listSessions()
        const known = new Set(
          records
            .map((record) => record?.header?.id)
            .filter((id) => typeof id === 'string'),
        )
        if (known.size === 0) return

        let liveArchived = new Set()
        let archiveStateLoaded = false
        try {
          liveArchived = new Set(
            scope.workspaceRegistry.archivedSessionIds.filter((id) =>
              known.has(id),
            ),
          )
          archiveStateLoaded = true
        } catch {
          // The registry is authoritative when available; if it cannot be
          // read, leave archive membership unchanged.
        }

        const nextActive = active.filter((id) => known.has(id))
        const nextArchivedSet = new Set(
          archived.filter((id) => known.has(id)),
        )
        if (archiveStateLoaded) {
          for (let i = nextActive.length - 1; i >= 0; i--) {
            const id = nextActive[i]
            if (!liveArchived.has(id)) continue
            nextActive.splice(i, 1)
            nextArchivedSet.add(id)
          }
          // A restore event can be missed while the plugin is disabled; move
          // the enabled archived id back instead of leaving it stranded.
          for (const id of [...nextArchivedSet]) {
            if (liveArchived.has(id)) continue
            nextArchivedSet.delete(id)
            if (!nextActive.includes(id)) nextActive.push(id)
          }
        }
        const nextArchived = [...nextArchivedSet]

        if (
          !sameIds(active, nextActive) ||
          !sameIds(archived, nextArchived)
        ) {
          await patchSessionSets(() => ({
            active: nextActive,
            archived: nextArchived,
          }))
        }

        const valid = new Set([...nextActive, ...nextArchived])
        cleanRuntimeMaps(valid)
        // `known` deliberately includes every existing session, not just the
        // enabled ones: existing state must survive inactivity and archiving.
        // Do not wipe everything when a transient empty listing is returned.
        if (known.size > 0) dslUtils.cleanUp(stateObj, [...known])
      } catch (error) {
        warn?.('[dsh-deepsleep] failed to prune session ids', error)
      } finally {
        pruning = false
      }
    }

    const EVENT_FILE_RE = /^(.+)-(\d{14})(?:-T\d+)?\.json$/
    const EVENT_AGE_BOUNDARY_SECONDS = 30 * 24 * 60 * 60
    const EVENT_AGE_SCORE_SECONDS = 7 * 24 * 60 * 60

    const parseEventTimestamp = (fileName) => {
      const match = EVENT_FILE_RE.exec(fileName)
      if (!match) return null
      const stamp = match[2]
      const year = Number(stamp.slice(0, 4))
      const month = Number(stamp.slice(4, 6))
      const day = Number(stamp.slice(6, 8))
      const hour = Number(stamp.slice(8, 10))
      const minute = Number(stamp.slice(10, 12))
      const second = Number(stamp.slice(12, 14))
      const date = new Date(year, month - 1, day, hour, minute, second)
      return Number.isFinite(date.getTime()) ? date.getTime() : null
    }

    /**
     * Probabilistic forgetting: an older event and a smaller file make deletion
     * more likely. The comparison is intentionally in seconds vs bytes, as
     * specified by the operator; tanh keeps the probability bounded before the
     * random scale is applied.
     */
    const forgetSessionEvents = async (sessionId, agent, tickStart) => {
      if (sleeping.has(sessionId)) return
      const cwd = agent?.session?.header?.cwd
      if (typeof cwd !== 'string' || cwd.length === 0) return

      const eventDir = join(cwd, '.deepsleep', sessionId, 'nk')
      let entries
      try {
        entries = await readdir(eventDir, { withFileTypes: true })
      } catch {
        return
      }

      for (const entry of entries) {
        if (!entry.isFile()) continue
        const eventTime = parseEventTimestamp(entry.name)
        if (eventTime === null) continue

        const filePath = join(eventDir, entry.name)
        let fileByteF
        try {
          fileByteF = (await stat(filePath)).size
        } catch {
          continue
        }

        const timestampDeltaF = (tickStart - eventTime) / 1000
        if (timestampDeltaF <= EVENT_AGE_BOUNDARY_SECONDS) continue

        // Normalize both factors before comparing them. Without this, an age in
        // seconds dwarfs a size in bytes and file size stops mattering.
        const ageScore = Math.min(2, timestampDeltaF / EVENT_AGE_SCORE_SECONDS)
        const sizeScore = Math.min(2, Math.log2(1 + fileByteF / 1024) / 2)
        const randomScaleF = Math.random() / 10
        const prop = Math.tanh(ageScore - sizeScore) * randomScaleF
        if (prop <= 0) continue
        if (Math.random() >= Math.min(1, prop)) continue

        try {
          await unlink(filePath)
          trace(`tick: forget event ${sessionId}/${entry.name}`)
        } catch (error) {
          trace(`tick: forget event failed ${sessionId}/${entry.name}: ${error?.message}`)
        }
      }
    }

    const KK_INDEX_SOFT_LIMIT = 256
    const KK_KEY_DEPTH_SCALE = 4
    const KK_FILE_SIZE_SCALE = 1024

    /**
     * Probabilistic knowledge-index forgetting.
     *
     * - A deeper knowledgeName (more '-'-separated segments) raises the
     *   deletion probability, because narrow branches are less likely to be
     *   revisited.
     * - A larger knowledge file lowers the deletion probability, because size
     *   is treated as a rough proxy for coverage and complexity.
     * - Only keys are removed from kk.json. The corresponding .txt files are
     *   kept, so a later entry with the same name can read and extend the old
     *   content.
     */
    const pruneKnowledgeIndex = async (sessionId, agent) => {
      if (sleeping.has(sessionId)) return

      const cwd = agent?.session?.header?.cwd
      if (typeof cwd !== 'string' || cwd.length === 0) return

      const kkDir = join(cwd, '.deepsleep', sessionId, 'kk')
      const indexPath = join(kkDir, 'kk.json')

      let index
      try {
        index = JSON.parse(await readFile(indexPath, 'utf8'))
      } catch {
        return
      }

      if (!index || typeof index !== 'object' || Array.isArray(index)) return

      const names = Object.keys(index)
      if (names.length <= KK_INDEX_SOFT_LIMIT) return

      const overflow = (names.length - KK_INDEX_SOFT_LIMIT) / KK_INDEX_SOFT_LIMIT
      const overflowScale = Math.min(1, overflow)

      let removed = 0

      for (const name of names) {
        // knowledgeName is constrained by the prompt, but prune defensively.
        if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) continue

        let fileBytes = 0
        try {
          fileBytes = (await stat(join(kkDir, `${name}.txt`))).size
        } catch {
          // Missing file: treat it as zero-size, making the key easier to drop.
        }

        // Depth = number of '-'-separated classification segments.
        const keyDepth = name.split('-').filter(Boolean).length
        const keyScore = keyDepth / KK_KEY_DEPTH_SCALE

        // Larger files lower the deletion probability.
        const sizeScore = Math.log2(1 + fileBytes / KK_FILE_SIZE_SCALE) / 2

        const randomScale = Math.random() / 10
        const prop = Math.tanh(keyScore - sizeScore) * overflowScale * randomScale

        if (prop <= 0) continue
        if (Math.random() >= prop) continue

        delete index[name]
        removed += 1
      }

      if (removed === 0) return

      const payload = `${JSON.stringify(index, null, 2)}\n`
      const tempPath = `${indexPath}.tmp`

      try {
        await writeFile(tempPath, payload, 'utf8')
        await rename(tempPath, indexPath)
        trace(`tick: pruned ${removed} kk keys for ${sessionId}`)
      } catch (error) {
        trace(`tick: prune kk failed for ${sessionId}: ${error?.message}`)
      }
    }

    // Periodically decays recent alert intensity and advances night-time
    // stayUp; fatigue is event-driven by native compaction instead.
    let tickRunning = false
    const tick = async () => {
      if (tickRunning) return
      tickRunning = true
      try {
        const current = descriptor()
        if (!current) return

        const tickStart = Date.now()
        const tickHour = getLocalHour()
        const ids = readIds(current.value, 'activeSessions')
        const agents = scope.agents
        if (!agents) return

        for (const sessionId of ids) {
          if (isArchivedSession(sessionId)) continue
          const agent = agents.get(sessionId)
          if (!agent) continue

          if (tickHour < 7) dslUtils.stayUpStep(stateObj, sessionId)
          dslUtils.alertDecay(stateObj, sessionId)
          await forgetSessionEvents(sessionId, agent, tickStart)
          await pruneKnowledgeIndex(sessionId, agent)
        }
      } catch (error) {
        warn?.('[dsh-deepsleep] failed to step', error)
      } finally {
        tickRunning = false
      }
    }

    // Automatic sleep policy: one-sided sanity/drowsy signals are accelerated
    // by context pressure. A nearly full context is a hard safety valve.
    let sleepTickRunning = false
    const sleepTick = async () => {
      if (!ready) return
      if (sleepTickRunning) return
      sleepTickRunning = true

      try {
        const current = descriptor()
        if (!current || current.value?.live !== true) {
          // Turning the feature off must not leave a stale question behind.
          sleepPrompt = null
          return
        }

        const ids = readIds(current.value, 'activeSessions')
        const agents = scope.agents
        if (!agents) return

        for (const sessionId of ids) {
          if (isArchivedSession(sessionId)) continue
          if (sleeping.has(sessionId)) continue

          const agent = agents.get(sessionId)
          if (!agent) continue
          if (isOccupied(sessionId, agent)) continue

          const state = dslUtils.ensureState(stateObj, sessionId)

          const tickFatigue = state.fatigue
          const tickAlert = state.alert
          const tickStayUp = state.stayUp
          const tickSanity = dslUtils.sanity(tickFatigue, tickAlert)
          const tickDrowsy = dslUtils.drowsy(tickFatigue, tickAlert, tickStayUp)

          const contextWindow = (() => {
            try {
              const value = agent.session?.requestContext?.()?.contextWindow
              return Number.isFinite(value) && value > 0 ? value : null
            } catch {
              return null
            }
          })()
          const usedTokens = measureTokens(scope, agent.session)
          const occupancy =
            contextWindow == null ? 0 : clamp01(usedTokens / contextWindow)
          const contextFactor = clamp01(
            (occupancy - CONTEXT_LOW) / (CONTEXT_HARD - CONTEXT_LOW),
          )

          // Exactly full context is a hard safety valve. DSH normally
          // compacts around 80%, so this should be rare, but a stalled or
          // disabled compaction must not let the request fail outright.
          if (contextWindow != null && occupancy >= CONTEXT_HARD) {
            if (sleepPrompt?.sessionId === sessionId) sleepPrompt = null
            trace(
              `sleepTick: forcing sleep for ${sessionId} (context ${occupancy.toFixed(3)})`,
            )
            await sleep(sessionId)
            continue
          }

          const sanitySignal = clamp01(
            (SANITY_BOUNDARY - tickSanity) / SANITY_SPAN,
          )
          if (sanitySignal > 0) {
            const probability = saturationProbability(
              sanitySignal,
              contextFactor,
            )
            trace(
              `sleepTick: sanity ${tickSanity.toFixed(3)} signal ${sanitySignal.toFixed(3)} ` +
                `context ${occupancy.toFixed(3)} p ${probability.toFixed(3)}`,
            )
            if (Math.random() < probability) {
              if (sleepPrompt?.sessionId === sessionId) sleepPrompt = null
              trace(`sleepTick: forcing sleep for ${sessionId}`)
              await sleep(sessionId)
            }
            continue
          }

          const drowsySignal = clamp01(
            (tickDrowsy - DROWSY_BOUNDARY) / DROWSY_SPAN,
          )
          if (drowsySignal <= 0) continue

          const snoozed = (snoozeUntil.get(sessionId) ?? 0) > Date.now()
          if (snoozed || sleepPrompt != null) continue

          const probability = saturationProbability(drowsySignal, contextFactor)
          trace(
            `sleepTick: drowsy ${tickDrowsy.toFixed(3)} signal ${drowsySignal.toFixed(3)} ` +
              `context ${occupancy.toFixed(3)} p ${probability.toFixed(3)}`,
          )
          if (Math.random() >= probability) continue

          sleepPrompt = { sessionId }
          trace(`sleepTick: prompting sleep for ${sessionId}`)
        }
      } catch (error) {
        warn?.('[dsh-deepsleep] failed to run sleep tick', error)
      } finally {
        sleepTickRunning = false
      }
    }

    const start = () => {
      ready = true
      trace('start: ready = true')
      void prune()
      void drainSleepRequests()
    }

    start()

    scope.interval(() => {
      void prune()
    }, PRUNE_INTERVAL_MS)

    scope.interval(() => {
      void tick()
    }, TICK_INTERVAL_MS)

    scope.interval(() => {
      void drainSleepRequests()
    }, SLEEP_REQUEST_POLL_MS)

    scope.interval(() => {
      void sleepTick()
    }, SLEEP_TICK_INTERVAL_MS)
    
    trace('intervals registered')
    
  })
  

  // Native DSH compaction accounting. `alert` is a leaky integrator of turn
  // intensity; `fatigue` is the cumulative net compression ratio.
  ctx.inject(['tokenMeter'], (scope) => {
    scope.on('session/event', (session, event) => {
      const sessionId = readSessionId(session)
      if (typeof sessionId !== 'string' || sessionId.length === 0) return

      switch (event.type) {
        case 'compaction/start': {
          const compactionId = event.data?.compactionId
          if (typeof compactionId !== 'string' || compactionId.length === 0) {
            return
          }

          if (!compactionBefore.has(compactionId)) {
            compactionBefore.set(compactionId, {
              sessionId,
              before: measureTokens(scope, session),
            })
          }

          let active = activeCompactions.get(sessionId)
          if (!active) {
            active = new Set()
            activeCompactions.set(sessionId, active)
          }
          active.add(compactionId)
          return
        }

        case 'compaction/end': {
          const compactionId = event.data?.compactionId
          if (typeof compactionId !== 'string' || compactionId.length === 0) {
            return
          }

          const entry = compactionBefore.get(compactionId)
          const ownerSessionId = entry?.sessionId ?? sessionId
          compactionBefore.delete(compactionId)

          const active = activeCompactions.get(ownerSessionId)
          active?.delete(compactionId)
          if (active && active.size === 0) {
            activeCompactions.delete(ownerSessionId)
          }

          if (entry && !event.data?.error && entry.before > 0) {
            const after = measureTokens(scope, session)
            const delta = Math.max(0, entry.before - after)
            if (delta > 0) {
              trace(`fatigue step, sessionId: ${ownerSessionId.slice(8, 16)}, raw: ${delta / entry.before}, fatigueBefore: ${stateObj[ownerSessionId]?.fatigue}`)
              dslUtils.fatigueStep(
                stateObj,
                ownerSessionId,
                entry.before,
                delta,
              )
              trace(`fatigue stepped, sessionId: ${ownerSessionId.slice(8, 16)}, fatigueAfter: ${stateObj[ownerSessionId]?.fatigue}`)
              if (turnBefore.has(ownerSessionId)) {
                turnCompacted.set(
                  ownerSessionId,
                  (turnCompacted.get(ownerSessionId) ?? 0) + delta,
                )
              }
            }
          }

          notifyCompactionIdle(ownerSessionId)
          return
        }

        case 'compaction/prune': {
          // Tool-result truncation is not information loss; it only needs to
          // be added back to this turn's gross token growth for alert.
          if (!turnBefore.has(sessionId)) return
          const pruned = Number(event.data?.shadowedTokenCount)
          if (!Number.isFinite(pruned) || pruned <= 0) return
          turnPruned.set(sessionId, (turnPruned.get(sessionId) ?? 0) + pruned)
          return
        }

        case 'request/header': {
          const header = event.data?.header
          const route = providerRouteKey(header)
          providerRoute.set(sessionId, route)

          const baseline = providerBaseline.get(sessionId)
          if (!baseline || baseline.route !== route) {
            providerPending.delete(sessionId)
            return
          }

          const surface = measureSurfaceTokens(scope, session)
          if (surface <= 0) {
            providerPending.delete(sessionId)
            return
          }
          const expected = baseline.pressure + (surface - baseline.surface)
          if (!Number.isFinite(expected) || expected <= 0) {
            providerPending.delete(sessionId)
            return
          }

          providerPending.set(sessionId, { expected, route })
          return
        }

        case 'assistant/message': {
          const pending = providerPending.get(sessionId)
          providerPending.delete(sessionId)

          const actual = providerPromptTokens(providerUsageFromEvent(event))
          if (actual <= 0) {
            // Without provider usage there is no trustworthy anchor. Forget the
            // baseline rather than turning the next turn's growth into a false
            // "drop".
            providerBaseline.delete(sessionId)
            return
          }

          const route = pending?.route ?? providerRoute.get(sessionId) ?? ''
          if (
            pending &&
            !(activeCompactions.get(sessionId)?.size) &&
            actual < pending.expected
          ) {
            const drop = Math.min(
              pending.expected - actual,
              pending.expected,
            )
            const ratio = drop / pending.expected
            if (
              drop >= PROVIDER_DROP_MIN_TOKENS &&
              ratio >= PROVIDER_DROP_MIN_RATIO
            ) {
              // Native compaction is already accounted for by
              // compaction/start|end. This branch is only for a request-side
              // rewrite that leaves the DSH surface unchanged (e.g. bili).
              dslUtils.fatigueStep(
                stateObj,
                sessionId,
                pending.expected,
                drop,
              )
              trace(
                `provider: external compression for ${sessionId} ` +
                  `expected ${Math.round(pending.expected)} actual ${actual} ` +
                  `drop ${Math.round(drop)} (${(ratio * 100).toFixed(1)}%)`,
              )
            }
          }

          const surface = measureSurfaceTokens(scope, session)
          if (surface <= 0) {
            providerBaseline.delete(sessionId)
            return
          }
          providerBaseline.set(sessionId, {
            pressure: actual,
            surface,
            route,
          })
          return
        }

        case 'turn/start': {
          turnBefore.set(sessionId, measureTokens(scope, session))
          turnCompacted.set(sessionId, 0)
          turnPruned.set(sessionId, 0)
          return
        }

        case 'turn/end': {
          const before = turnBefore.get(sessionId)
          if (!Number.isFinite(before)) return

          const after = measureTokens(scope, session)
          const compacted = turnCompacted.get(sessionId) ?? 0
          const pruned = turnPruned.get(sessionId) ?? 0
          const grossGrowth = Math.max(0, after - before) + compacted + pruned

          trace(`alert grow, sessionId: ${sessionId.slice(8, 16)}, tokenNum: ${grossGrowth}, delta: ${Math.trunc(grossGrowth / 256) / 256}, facBefore: ${stateObj[sessionId]?.alert}`)
          dslUtils.alertGrowth(stateObj, sessionId, grossGrowth)
          trace(`alert grew, sessionId: ${sessionId.slice(8, 16)}, facAfter: ${stateObj[sessionId]?.alert}`)

          turnBefore.delete(sessionId)
          turnCompacted.delete(sessionId)
          turnPruned.delete(sessionId)
          return
        }

        default:
          return
      }
    })
  })

  trace('tokenMeter registered')

  ctx.effect(() => {
    return async () => {
      sleeping.clear()
      providerBaseline.clear()
      providerPending.clear()
      providerRoute.clear()
      try {
        await dslUtils.writeJsonObj(stateObjUrl, stateObj)
      } catch (error) {
        ctx.logger?.warn?.('[dsh-deepsleep] failed to write state.json', error)
      }
    }
  }, 'dsh-deepsleep: persist state')

  trace('apply end')

}
