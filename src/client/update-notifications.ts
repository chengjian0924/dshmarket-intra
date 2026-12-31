/** One local snapshot shared by the market page, settings and sidebar. */
import { useSyncExternalStore } from 'react'
import type { UpdateNotificationSnapshot as ServerUpdateNotificationSnapshot } from '../update-notifications.ts'
import { DEFAULT_UPDATE_CHECK_INTERVAL_HOURS, isUpdateCheckIntervalHours, type UpdateCheckIntervalHours } from '../update-notification-settings.ts'
import { api, offeredUpdateVersion, readSession, type Translate } from './market-data.ts'
import type { UpdateSkip } from '../update-notifications.ts'

// Older hot-loaded servers have no configurable interval. Keep their results
// without presenting a setting they cannot save.
export interface UpdateNotificationSnapshot extends Omit<ServerUpdateNotificationSnapshot, 'intervalHours'> {
  intervalHours: UpdateCheckIntervalHours | null
}

const IGNORED_UPDATES_SESSION_KEY = 'dshm-updates-ignored'
const RESTART_SESSION_KEY = 'dshm-restart'
const SEEN_UPDATES_KEY_PREFIX = 'dshm-updates-seen:'
const POLL_MS = 30_000

export interface UpdateNotificationsState extends UpdateNotificationSnapshot {
  /** False until the local notification endpoint has answered successfully. */
  loaded: boolean
  /** The last local request failed; retained data is not a fresh server sample. */
  readFailed: boolean
}

const initialState = (): UpdateNotificationsState => ({
  enabled: false, intervalHours: DEFAULT_UPDATE_CHECK_INTERVAL_HOURS, checking: false, checkedAt: null, lastSuccessAt: null,
  nextCheckAt: null, stale: false, error: null, updates: {}, boot: '',
  updateExempt: [], updateSkips: [], disabled: [], blocked: [], loaded: false, readFailed: false,
})

function readIgnoredUpdates(boot: string, clearStale: boolean): string[] {
  if (boot === '') return []
  const saved = readSession(IGNORED_UPDATES_SESSION_KEY)
  if (saved === null || typeof saved !== 'object' || Array.isArray(saved)
    || saved.boot !== boot || !Array.isArray(saved.names)
    || !saved.names.every((name: unknown) => typeof name === 'string' && name !== '')) {
    if (clearStale) {
      try { sessionStorage.removeItem(IGNORED_UPDATES_SESSION_KEY) } catch { /* Storage can be unavailable; reminders remain visible. */ }
    }
    return []
  }
  return [...new Set(saved.names as string[])]
}

/** Called after the host reports its current boot; retire old dismissals then. */
export function ignoredUpdatesForBoot(boot: string): string[] {
  return readIgnoredUpdates(boot, true)
}

/**
 * The update a muted-version entry currently silences, or null.
 *
 * A skip names ONE release, so it matches only while that release is still
 * what the plugin would be offered: the moment a newer version appears the
 * entry stops matching and the reminder comes back by itself. That is the
 * whole difference from `updateExempt`, which is a plugin-level "never again".
 *
 * `until` is compared here as well as on the server: the server prunes expired
 * entries when it reads state, but a page can be holding a snapshot from
 * before the deadline, and a reminder that stays quiet past its own promise
 * reads as a broken switch.
 */
export function updateSkipFor(snapshot: UpdateNotificationSnapshot, name: string, offered: string | null, now = Date.now()): UpdateSkip | null {
  if (offered === null) return null
  const skips = snapshot.updateSkips
  if (!Array.isArray(skips)) return null
  return skips.find(skip => skip !== null && typeof skip === 'object'
    && skip.name === name && skip.version === offered && (skip.until === null || skip.until > now)) ?? null
}

/** Whether THIS plugin's pending update is muted right now. */
export function isUpdateSkipped(snapshot: UpdateNotificationSnapshot, name: string, now = Date.now()): boolean {
  const status = snapshot.updates[name]
  return status !== undefined && updateSkipFor(snapshot, name, offeredUpdateVersion(status), now) !== null
}

/** Attention and the expanded review both respect quiet rows. */
function quietNames(snapshot: UpdateNotificationSnapshot): Set<string> {
  const restart = readSession(RESTART_SESSION_KEY)
  const updated: string[] = restart?.boot === snapshot.boot && Array.isArray(restart.updated)
    ? restart.updated.filter((name: unknown): name is string => typeof name === 'string') : []
  return new Set([
    ...snapshot.updateExempt, ...snapshot.disabled, ...snapshot.blocked,
    // Per-version mutes, resolved against what each plugin is being offered —
    // the name alone is not enough, and matching on the name alone would
    // silence a NEWER release the user never skipped.
    ...skippedUpdateNames(snapshot),
    // A cached sidebar snapshot can lag behind the page's newer boot. Reading
    // its count must never erase a dismissal already saved for that new boot.
    ...readIgnoredUpdates(snapshot.boot, false), ...updated,
  ])
}

/**
 * Plugins whose currently-offered release is muted.
 *
 * Exported for the reminder surfaces that are not the notification panel — the
 * Installed header's "N updatable" count and Update-all offer read a quiet set
 * of their own, and a build the user just said "not this one" about must not be
 * counted there a second later. The row itself keeps its Update button: a muted
 * reminder is not a disabled action (the #728 rule).
 */
export function skippedUpdateNames(snapshot: UpdateNotificationSnapshot, now = Date.now()): string[] {
  const skips = snapshot.updateSkips
  if (!Array.isArray(skips) || skips.length === 0) return []
  return Object.keys(snapshot.updates).filter(name => isUpdateSkipped(snapshot, name, now))
}

/** The attention count excludes dismissed, disabled and already-completed updates. */
/**
 * The releases this user is actually reminded about.
 *
 * One definition feeds the count, the review rows and the installed-card menu, so
 * a mute is only ever offered where there is a nag to mute: a release the Host
 * blocked, or a package this market does not manage, quiets nothing. Both status
 * shapes — the server snapshot's and the client catalog's — satisfy this subset.
 */
export function isUpdateOffer(status: {
  notAPlugin?: boolean, updateAvailable?: boolean, kind?: string, latest?: string | null,
} | undefined): boolean {
  return status !== undefined && status.notAPlugin !== true
    && (status.updateAvailable === true || (status.kind === 'generation' && status.latest != null))
}

export function notificationNames(snapshot: UpdateNotificationSnapshot): string[] {
  const quiet = quietNames(snapshot)
  return Object.entries(snapshot.updates).filter(([name, status]) => !quiet.has(name) && isUpdateOffer(status))
    .map(([name]) => name).sort()
}

/** These releases need a different host, not a badge or an update action. */
export function hostBlockedNotificationNames(snapshot: UpdateNotificationSnapshot): string[] {
  const quiet = quietNames(snapshot)
  return Object.entries(snapshot.updates).filter(([name, status]) => !quiet.has(name)
    && status.hostUpdateBlocked !== undefined && status.updateAvailable !== true).map(([name]) => name).sort()
}

interface SeenScope { key: string; persistent: boolean }
// Storage can be unavailable in a restricted webview. Keep acknowledgements
// effective for this client lifetime; readable invalid records still fail open.
const seenInMemory = new Map<string, Set<string>>()
const unpersistedSeen = new Set<string>()

function seenScope(snapshot: UpdateNotificationSnapshot): SeenScope | null {
  const persistent = typeof snapshot.profileKey === 'string' && snapshot.profileKey !== ''
  if (!persistent && snapshot.boot === '') return null
  // The endpoint separates reverse-proxy deployments on the same origin;
  // profileKey is opaque and never stores the host's filesystem path here.
  return {
    key: SEEN_UPDATES_KEY_PREFIX + JSON.stringify([api('/dsh-market/update-notifications'),
      persistent ? 'profile' : 'boot', persistent ? snapshot.profileKey : snapshot.boot]),
    persistent,
  }
}

function seenStorage(scope: SeenScope): Storage {
  return scope.persistent ? localStorage : sessionStorage
}

function readSeen(scope: SeenScope): Set<string> {
  if (unpersistedSeen.has(scope.key)) return seenInMemory.get(scope.key) ?? new Set()
  try {
    const raw = seenStorage(scope).getItem(scope.key)
    if (raw === null) {
      seenInMemory.delete(scope.key)
      return new Set()
    }
    const saved: unknown = JSON.parse(raw)
    if (!isRecord(saved) || saved.version !== 1 || !Array.isArray(saved.fingerprints)
      || !saved.fingerprints.every(value => typeof value === 'string' && value !== '')) {
      seenInMemory.delete(scope.key)
      return new Set()
    }
    const fingerprints = new Set<string>(saved.fingerprints)
    seenInMemory.set(scope.key, fingerprints)
    return fingerprints
  } catch (error) {
    // A malformed JSON record is not evidence that an update was seen.
    if (error instanceof SyntaxError) {
      seenInMemory.delete(scope.key)
      return new Set()
    }
    return seenInMemory.get(scope.key) ?? new Set()
  }
}

function updateFingerprint(snapshot: UpdateNotificationSnapshot, name: string): string {
  const status = snapshot.updates[name]!
  const migration = status.sourceMigration
  return JSON.stringify([
    name, status.kind ?? null, status.current ?? null, status.version ?? null,
    offeredUpdateVersion(status), status.restoreRequired === true,
    migration?.kind === 'git-to-npm'
      ? [migration.kind, migration.repo, migration.target]
      : migration?.kind === 'npm-rename' ? [migration.kind, migration.from, migration.target] : null,
  ])
}

/** Sidebar attention is unread state; the pending update list stays intact. */
export function unseenNotificationNames(snapshot: UpdateNotificationSnapshot): string[] {
  const names = notificationNames(snapshot)
  const scope = seenScope(snapshot)
  if (scope === null) return names
  const seen = readSeen(scope)
  return names.filter(name => !seen.has(updateFingerprint(snapshot, name)))
}

/** Returns true only when the visit acknowledged at least one new update. */
function acknowledgeSnapshot(snapshot: UpdateNotificationSnapshot): boolean {
  const scope = seenScope(snapshot)
  if (scope === null) return false
  const saved = readSeen(scope)
  const seen = new Set(saved)
  for (const name of notificationNames(snapshot)) seen.add(updateFingerprint(snapshot, name))
  if (seen.size === saved.size) return false
  seenInMemory.set(scope.key, seen)
  try {
    seenStorage(scope).setItem(scope.key, JSON.stringify({ version: 1, fingerprints: [...seen] }))
    unpersistedSeen.delete(scope.key)
  } catch {
    // A full quota can block writes while reads still work. Remember that
    // the in-memory receipt is newer than the unchanged stored record.
    unpersistedSeen.add(scope.key)
  }
  return true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isUpdateStatus(value: unknown): boolean {
  return isRecord(value)
    && ['updateAvailable', 'notAPlugin', 'restoreRequired'].every(key => value[key] === undefined || typeof value[key] === 'boolean')
    && ['current', 'latest', 'version'].every(key => value[key] === undefined || value[key] === null || typeof value[key] === 'string')
    && ['kind', 'eligibleVersion', 'compatibleVersion'].every(key => value[key] === undefined || typeof value[key] === 'string')
    && (value.hostUpdateBlocked === undefined || (isRecord(value.hostUpdateBlocked)
      && typeof value.hostUpdateBlocked.version === 'string' && typeof value.hostUpdateBlocked.hostVersion === 'string'
      && (typeof value.hostUpdateBlocked.requirement === 'string' || value.hostUpdateBlocked.requirement === null)))
    && (value.checkError === undefined || value.checkError === 'unavailable')
    && (value.checkFailed === undefined || value.checkFailed === true)
}

/** Reject a malformed local response instead of replacing a useful cached result. */
function readSnapshot(value: unknown): UpdateNotificationSnapshot {
  if (!isRecord(value) || typeof value.enabled !== 'boolean' || (value.intervalHours !== undefined && !isUpdateCheckIntervalHours(value.intervalHours)) || typeof value.checking !== 'boolean'
    || (value.profileKey !== undefined && (typeof value.profileKey !== 'string' || value.profileKey === ''))
    || typeof value.stale !== 'boolean' || typeof value.boot !== 'string'
    || !(value.error === null || typeof value.error === 'string')
    || !['checkedAt', 'lastSuccessAt', 'nextCheckAt'].every(key => value[key] === null || (typeof value[key] === 'number' && Number.isFinite(value[key])))
    || !['updateExempt', 'disabled', 'blocked'].every(key => Array.isArray(value[key]) && value[key].every((name: unknown) => typeof name === 'string'))
    || !isRecord(value.updates) || !Object.values(value.updates).every(isUpdateStatus)) {
    throw new Error('The update notification response was incomplete. Try checking again.')
  }
  // `updateSkips` is re-derived, not copied, and its problems do NOT throw:
  // a bad mute costs one quiet row, while throwing here would discard a
  // perfectly good update list (and the badge built on it) because of an entry
  // the user cannot even see. An older server simply omits the field.
  return { ...value, updateSkips: readUpdateSkips(value.updateSkips), intervalHours: value.intervalHours ?? null } as unknown as UpdateNotificationSnapshot
}

/**
 * Well-formed, live muted-version entries.
 *
 * Expired deadlines are dropped on the way in, so every reader — the attention
 * count, the sidebar, the expanded review — sees one live list instead of each
 * having to remember the deadline rule.
 */
function readUpdateSkips(value: unknown, now = Date.now()): UpdateSkip[] {
  if (!Array.isArray(value)) return []
  const out: UpdateSkip[] = []
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.name !== 'string' || raw.name === '' || typeof raw.version !== 'string' || raw.version === '') continue
    // Absent or null means "until a newer release appears"; a number has to be
    // a real instant in the future or the entry is already expired.
    const until = raw.until === undefined || raw.until === null ? null : raw.until
    if (!(until === null || (typeof until === 'number' && Number.isFinite(until) && until > now))) continue
    if (out.some(other => other.name === raw.name && other.version === raw.version)) continue
    out.push({ name: raw.name as string, version: raw.version as string, until: until === null ? null : until as number })
  }
  return out
}

export interface UpdateNotificationsStore {
  getSnapshot(): UpdateNotificationsState
  subscribe(listener: () => void): () => void
  /** Acquire the local poller; the final disposer aborts requests and clears it. */
  start(): () => void
  /** Read cached host data only; this never starts a registry check. */
  refresh(): Promise<UpdateNotificationsState>
  /** Read after a local preference change, following any read already in flight. */
  refreshAfterChange(): Promise<UpdateNotificationsState>
  /** An explicit user action starts or joins the host's check. */
  check(): Promise<UpdateNotificationsState>
  setEnabled(enabled: boolean): Promise<UpdateNotificationsState>
  setIntervalHours(intervalHours: UpdateCheckIntervalHours): Promise<UpdateNotificationsState>
  /** Acknowledge the updates visible when the host's Plugins page was entered. */
  acknowledge(snapshot?: UpdateNotificationSnapshot): void
  preferencesChanged(): void
}

/** The injectable transport keeps request ordering and teardown independently testable. */
export function createUpdateNotificationsStore(request: typeof fetch = (...args) => fetch(...args)): UpdateNotificationsStore {
  let state = initialState()
  const listeners = new Set<() => void>()
  let owners = 0
  let timer: ReturnType<typeof setInterval> | undefined
  let read: Promise<UpdateNotificationsState> | undefined
  let command: Promise<UpdateNotificationsState> | undefined
  let afterChange: Promise<UpdateNotificationsState> | undefined
  let changeRevision = 0
  let lifecycle = 0
  let requestSequence = 0
  const controllers = new Set<AbortController>()

  const publish = (next: UpdateNotificationsState): void => {
    state = next
    for (const listener of [...listeners]) listener()
  }
  const run = async (body?: { enabled?: boolean; intervalHours?: UpdateCheckIntervalHours; check?: true }): Promise<UpdateNotificationsState> => {
    const generation = lifecycle
    const sequence = ++requestSequence
    const controller = new AbortController()
    controllers.add(controller)
    try {
      const response = await request(api('/dsh-market/update-notifications'), {
        cache: 'no-store', signal: controller.signal,
        ...(body === undefined ? {} : {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        }),
      })
      if (!response.ok) throw new Error(`Update check unavailable (${response.status}). Try again.`)
      const next = readSnapshot(await response.json())
      if (generation === lifecycle && sequence === requestSequence) publish({ ...next, loaded: true, readFailed: false })
    } catch (error) {
      if (generation !== lifecycle || controller.signal.aborted) return state
      if (sequence === requestSequence) publish({ ...state, readFailed: true, stale: true, error: error instanceof Error ? error.message : String(error) })
      if (body !== undefined) throw error
    } finally {
      controllers.delete(controller)
    }
    return state
  }
  const refresh = (): Promise<UpdateNotificationsState> => {
    if (command !== undefined) return command.catch(() => state)
    if (read === undefined) {
      const pending = run()
      read = pending
      void pending.finally(() => { if (read === pending) read = undefined })
    }
    return read
  }
  const mutate = (body: { enabled?: boolean; intervalHours?: UpdateCheckIntervalHours; check?: true }): Promise<UpdateNotificationsState> => {
    const previous = command
    const generation = lifecycle
    const pending = (previous === undefined ? Promise.resolve() : previous.catch(() => state))
      .then(() => generation === lifecycle ? run(body) : state)
    command = pending
    void pending.then(
      () => { if (command === pending) command = undefined },
      () => { if (command === pending) command = undefined },
    )
    return pending
  }
  const refreshAfterChange = (): Promise<UpdateNotificationsState> => {
    changeRevision += 1
    if (afterChange !== undefined) return afterChange
    const generation = lifecycle
    const pending = Promise.resolve().then(async () => {
      while (generation === lifecycle) {
        // A request already underway can have captured the preferences before
        // their save. Concurrent changes while waiting share the next read.
        await (command ?? read)?.catch(() => state)
        if (generation !== lifecycle) return state
        const revision = changeRevision
        await refresh()
        if (revision === changeRevision) return state
        // A save completed during that read: one further read answers it.
      }
      return state
    })
    afterChange = pending
    void pending.finally(() => { if (afterChange === pending) afterChange = undefined })
    return pending
  }
  const preferencesChanged = (): void => { publish({ ...state }) }
  const storageChanged = (event: StorageEvent): void => {
    if (event.key === null) {
      seenInMemory.clear()
      unpersistedSeen.clear()
    } else if (event.key.startsWith(SEEN_UPDATES_KEY_PREFIX)) {
      seenInMemory.delete(event.key)
      unpersistedSeen.delete(event.key)
    }
    if (event.key === null || event.key === IGNORED_UPDATES_SESSION_KEY || event.key === RESTART_SESSION_KEY
      || event.key.startsWith(SEEN_UPDATES_KEY_PREFIX)) preferencesChanged()
  }
  return {
    getSnapshot: () => state,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    start: () => {
      owners += 1
      if (owners === 1) {
        void refresh()
        timer = setInterval(() => { void refresh() }, POLL_MS)
        if (typeof window !== 'undefined') window.addEventListener('storage', storageChanged)
      }
      let released = false
      return () => {
        if (released) return
        released = true
        owners -= 1
        if (owners !== 0) return
        if (timer !== undefined) clearInterval(timer)
        timer = undefined
        if (typeof window !== 'undefined') window.removeEventListener('storage', storageChanged)
        lifecycle += 1
        requestSequence += 1
        for (const controller of controllers) controller.abort()
        controllers.clear()
        read = undefined
        command = undefined
        afterChange = undefined
        publish(initialState())
      }
    },
    refresh,
    refreshAfterChange,
    check: () => mutate({ check: true }),
    setEnabled: enabled => mutate({ enabled }),
    setIntervalHours: intervalHours => state.intervalHours === null
      ? Promise.reject(new Error('This server does not support changing the check interval. Restart Harness to use this setting.'))
      : mutate({ intervalHours }),
    acknowledge: (snapshot = state) => { if (acknowledgeSnapshot(snapshot)) preferencesChanged() },
    preferencesChanged,
  }
}

export const updateNotifications = createUpdateNotificationsStore()
export const getUpdateNotificationsSnapshot = updateNotifications.getSnapshot
export const subscribeUpdateNotifications = updateNotifications.subscribe
export const refreshUpdateNotifications = updateNotifications.refresh
export const refreshUpdateNotificationsAfterChange = updateNotifications.refreshAfterChange
export const checkUpdateNotifications = updateNotifications.check
export const setUpdateNotificationsEnabled = updateNotifications.setEnabled
export const setUpdateNotificationsIntervalHours = updateNotifications.setIntervalHours
export const notifyUpdatePreferencesChanged = updateNotifications.preferencesChanged
export const acknowledgeUpdateNotifications = updateNotifications.acknowledge

export function useUpdateNotifications(): UpdateNotificationsState {
  return useSyncExternalStore(subscribeUpdateNotifications, getUpdateNotificationsSnapshot, getUpdateNotificationsSnapshot)
}

/**
 * Mute reminders for ONE release of one plugin.
 *
 * `days === null` is the permanent form: quiet until the catalog offers a
 * NEWER release than the one skipped, at which point the entry stops matching
 * by itself. A number is "remind me later"; the server bounds it, so a
 * deadline cannot drift further out than the feature promises.
 *
 * The reply's list is not adopted into local state on purpose. The snapshot is
 * the only copy of these entries, so the change asks for one fresh read — and
 * a read that was already in flight may have captured the older preferences,
 * which is exactly what `refreshAfterChange` waits out.
 *
 * A result value rather than a throw, because each entry point names the
 * failure in its own language but keeps the server's own words when the server
 * has something more specific to say (a limit reached, a version that is not a
 * release).
 */
export type UpdateSkipResult = { ok: true } | { ok: false; error: string | null }

/**
 * The one "not now" delay both entry points offer.
 *
 * Shared because the installed card and the update panel are the same switch
 * seen from two places: two different answers to "later" would read as two
 * different features. A picker would hand the user a calculation to get wrong;
 * a week answers the actual request, and the server bounds whatever arrives.
 */
export const UPDATE_REMIND_LATER_DAYS = 7

export type UpdateSkipNoticeKind = 'skip' | 'later' | 'undo'

/**
 * The single wording for a mute change, no matter which control made it.
 *
 * Same fact, same sentence: the panel and the card menu are one feature, and
 * `target` is the version for a mute (what stops being reminded about) or the
 * number of days for a delay.
 */
export function updateSkipNoticeText(t: Translate, kind: UpdateSkipNoticeKind, target: string): string {
  if (kind === 'undo') return t('updateSkipUndoDone')
  return t(kind === 'later' ? 'updateRemindLaterDone' : 'updateSkipVersionDone').replace('{0}', target)
}

async function postUpdateSkip(body: { name: string; version: string; days?: number; action?: 'clear' }): Promise<UpdateSkipResult> {
  let parsed: { ok?: unknown; error?: unknown } | null = null
  let status = 0
  try {
    const response = await fetch(api('/dsh-market/update-skip'), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    status = response.status
    const text = await response.text()
    if (text !== '') {
      try { parsed = JSON.parse(text) as { ok?: unknown; error?: unknown } } catch { /* a proxy error page is not JSON */ }
    }
  } catch {
    return { ok: false, error: null }
  }
  if (status !== 200 || parsed?.ok !== true) {
    return { ok: false, error: typeof parsed?.error === 'string' && parsed.error !== '' ? parsed.error : null }
  }
  await refreshUpdateNotificationsAfterChange()
  notifyUpdatePreferencesChanged()
  return { ok: true }
}

/** Quiet this release: forever (`days === null`) or for `days` days. */
export function skipUpdateVersion(name: string, version: string, days: number | null): Promise<UpdateSkipResult> {
  return postUpdateSkip(days === null ? { name, version } : { name, version, days })
}

/** Take the mute back off — the undo for both forms above. */
export function clearUpdateSkip(name: string, version: string): Promise<UpdateSkipResult> {
  return postUpdateSkip({ name, version, action: 'clear' })
}

/**
 * The last mute change, shared by every entry point that can change one.
 *
 * The installed card menu and the update panel offer the same switch and
 * neither owns a toast: a menu closes the moment it is used, and the panel is a
 * collapsed `<details>` most of the time. So the answer lives next to the data
 * it changed and is read wherever it can still be seen. An action the user
 * cannot confirm — and cannot take back from the same place — is the failure
 * this feature would otherwise have shipped with.
 */
let skipNotice: string | null = null
const skipNoticeListeners = new Set<() => void>()

const publishSkipNotice = (): void => {
  for (const listener of [...skipNoticeListeners]) listener()
}

export function reportUpdateSkip(text: string): void {
  skipNotice = text
  publishSkipNotice()
}

export function clearUpdateSkipNotice(): void {
  if (skipNotice === null) return
  skipNotice = null
  publishSkipNotice()
}

export function useUpdateSkipNotice(): string | null {
  return useSyncExternalStore(
    listener => { skipNoticeListeners.add(listener); return () => { skipNoticeListeners.delete(listener) } },
    () => skipNotice,
    () => skipNotice,
  )
}
