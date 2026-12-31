/**
 * The install dialog's "choose version" field: a text box plus a scrollable
 * list of the versions that can actually be installed.
 *
 * As a bare input the field asked for something the user had to already know
 * or go and look up on npm — the one control in this dialog whose answer was
 * not in the dialog. The registry list closes that gap: type and the list
 * narrows, or just pick a row.
 *
 * Two constraints shape everything below.
 *
 * - **The list assists, it never gates.** npm takes dist-tags (`next`, `beta`)
 *   and any published release, including ones this list is not allowed to
 *   know about. So the field stays free text in every state — including error
 *   and "no match" — and what reaches `doInstall` is whatever is typed or
 *   picked, never something the list substituted behind the user's back.
 * - **One request per opened fold.** The reply costs a registry round trip,
 *   so it is fetched the first time the fold is open and cached; keystrokes
 *   only filter what is already in hand. A field that refetched per
 *   character would be slower than the page it is meant to speed up.
 *
 * Order is the server's business (`find-compatible` returns semver-descending,
 * newest first). Re-sorting here would mean the market and the install path
 * disagree about which release is "the new one", so the list is rendered as
 * received and filtering only removes rows.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { FocusEvent as ReactFocusEvent, KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './Market.module.css'
import { api } from './market-data.ts'
import { IconChevronDownOutline14 } from './icons.ts'
import type { Translate } from './market-data.ts'

/** One installable release, as returned by `find-compatible` with `list: true`. */
export interface InstallableVersion {
  version: string
  /** ISO publish timestamp, or null when the registry did not report one. */
  published: string | null
  newest: boolean
}

/** Why the server could not answer with a host-filtered list. */
export type VersionListReason = 'host-version-unknown' | 'registry-unreachable' | 'no-versions'

/** The reply as it arrives: produced by a server, so nothing in it is trusted. */
interface FindCompatibleListReply {
  versions?: unknown
  reason?: unknown
  pinned?: unknown
  truncated?: unknown
  limit?: unknown
}

type VersionListState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error' }
  | {
      status: 'ready'
      versions: InstallableVersion[]
      reason: VersionListReason | null
      pinned: string | null
      truncated: boolean
      limit: number
    }

/**
 * Widened for the `{0}` slots the dictionaries carry. `Translate` is
 * single-argument on purpose (the host's `locale.bind` takes a key), so a
 * function of that type is assignable here and substitution still happens
 * locally in `msg` — the extra argument is passed on for a host that does
 * interpolate, and dropped without breaking anything on one that does not.
 */
type TranslateWithArgs = (key: string, ...args: string[]) => string

export interface VersionPickerProps {
  /** The npm package whose releases are listed. Empty = no list to ask for. */
  npmName: string
  /** The field's text, owned by the caller: it is what `doInstall` receives. */
  value: string
  onChange: (version: string) => void
  /** Whether the fold holding this field is open. Nothing is fetched before it is. */
  active: boolean
  t: TranslateWithArgs
  /** Passed through from the dialog so its labels stay in one place. */
  ariaLabel?: string
  placeholder?: string
  /**
   * The release that is on disk right now, when this picker is choosing a
   * replacement rather than a first install. It gets a plain statement above
   * the list ("installed now: X") and a tick on its own row, so switching
   * versions never asks the user to remember which number they started from.
   */
  currentVersion?: string
  /** Show the list as soon as `active` turns true instead of waiting for focus. */
  defaultOpen?: boolean
}

const REASONS: VersionListReason[] = ['host-version-unknown', 'registry-unreachable', 'no-versions']

/** Reads one reply entry, dropping what is not a usable version row. */
function toVersion(entry: unknown): InstallableVersion | null {
  if (entry === null || typeof entry !== 'object') return null
  const row = entry as { version?: unknown; published?: unknown; newest?: unknown }
  if (typeof row.version !== 'string' || row.version === '') return null
  return {
    version: row.version,
    published: typeof row.published === 'string' ? row.published : null,
    newest: row.newest === true,
  }
}

function toListState(payload: FindCompatibleListReply): VersionListState {
  const raw = Array.isArray(payload.versions) ? payload.versions : []
  const versions = raw.map(toVersion).filter((row): row is InstallableVersion => row !== null)
  const value = payload.reason
  const reason = REASONS.includes(value as VersionListReason) ? value as VersionListReason : null
  // "The registry could not be reached" is not a list with a caveat on it —
  // the registry is the only source of these rows. It gets the error state,
  // which is the one state with a retry button.
  if (reason === 'registry-unreachable') return { status: 'error' }
  return {
    status: 'ready',
    versions,
    reason,
    pinned: typeof payload.pinned === 'string' && payload.pinned !== '' ? payload.pinned : null,
    truncated: payload.truncated === true,
    limit: typeof payload.limit === 'number' && Number.isFinite(payload.limit) ? payload.limit : 0,
  }
}

/** `2026-05-01T08:00:00.000Z` is noise next to a version number; the day is the
 * part that helps someone choose. Anything undated is left as it came. */
function publishedDay(published: string): string {
  return /^\d{4}-\d{2}-\d{2}/u.test(published) ? published.slice(0, 10) : published
}

export function VersionPicker({ npmName, value, onChange, active, t, ariaLabel, placeholder, currentVersion, defaultOpen }: VersionPickerProps) {
  const baseId = useId()
  const listId = `${baseId}-versions`
  const optionId = (index: number) => `${listId}-${index}`
  /** `{0}` slots are filled here rather than trusted to the host binder. */
  const msg = (key: string, ...args: string[]) => {
    let out = t(key, ...args)
    for (let i = 0; i < args.length; i += 1) out = out.replace(`{${i}}`, args[i] ?? '')
    return out
  }
  const [list, setList] = useState<VersionListState>({ status: 'idle' })
  const [retry, setRetry] = useState(0)
  const [open, setOpen] = useState(false)
  const [highlight, setHighlight] = useState(-1)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  // Which npmName+retry this mount has a live request (or a kept reply) for.
  const asked = useRef<string | null>(null)

  const canList = npmName !== ''

  useEffect(() => {
    if (!active) { setOpen(false); return }
    // A field that exists to be answered (the switch-version section) shows its
    // list at once; the install dialog's optional field still opens on demand,
    // because there the box is one preference among several in a fold.
    if (defaultOpen === true && canList) setOpen(true)
    if (!canList) return
    const key = `${npmName}\u0000${retry}`
    if (asked.current === key) return
    asked.current = key
    const controller = new AbortController()
    setList({ status: 'loading' })
    fetch(api('/dsh-market/find-compatible'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ npmName, list: true }),
      signal: controller.signal,
    })
      .then(async response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return await response.json() as FindCompatibleListReply
      })
      .then(payload => { if (!controller.signal.aborted) setList(toListState(payload)) })
      .catch(() => { if (!controller.signal.aborted) setList({ status: 'error' }) })
    return () => {
      controller.abort()
      // A cancelled attempt must be askable again. Without this, the second run
      // of React's development double-effect — or a fold closed and reopened by
      // a host that keeps this mounted — would sit on "loading" for a request
      // nobody has in flight anymore.
      if (asked.current === key) asked.current = null
    }
  }, [active, canList, npmName, retry, defaultOpen])

  const needle = value.trim().toLowerCase()
  const options = useMemo(() => {
    if (list.status !== 'ready') return []
    // A pinned release is not a choice to make, so it is not subject to the
    // filter: hiding the one version the organization allows because the old
    // text in the box does not match it would leave nothing but a dead end.
    if (list.pinned !== null || needle === '') return list.versions
    return list.versions.filter(row => row.version.toLowerCase().includes(needle))
  }, [list, needle])

  // The cursor follows the list, not the mouse: every new filter result starts
  // on its best match, so Enter after typing means "the top one", and a filter
  // that empties the list leaves nothing highlighted.
  useEffect(() => {
    setHighlight(open && options.length > 0 ? 0 : -1)
  }, [open, options])

  useEffect(() => {
    if (highlight < 0) return
    const row = listRef.current?.querySelector(`[data-index="${highlight}"]`)
    // jsdom has no scrollIntoView; a control that throws where the layout
    // engine is absent is worse than one that simply does not scroll.
    if (row instanceof HTMLElement && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest' })
    }
  }, [highlight, open])

  const current = value.trim()
  /** The row that holds what is on disk, not merely what is typed in the box. */
  const isCurrent = (version: string) => currentVersion !== undefined && version === currentVersion
  const choose = (version: string) => {
    onChange(version)
    // No focus juggling here: rows and the toggle both prevent their mousedown,
    // so focus never left the field to begin with, and chasing it would reopen
    // the list through the focus handler that just closed it.
    setOpen(false)
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    // An Enter that confirms an IME composition must not also pick a row.
    if (event.key === 'Escape') {
      // The dialog closes on Escape as well. While this list is up, Escape
      // belongs to the list, and stopping here is what keeps the two from
      // firing on one keypress.
      if (open) {
        event.preventDefault()
        event.stopPropagation()
        setOpen(false)
      }
      return
    }
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    const isArrow = event.key === 'ArrowDown' || event.key === 'ArrowUp'
    if (isArrow) {
      event.preventDefault()
      event.stopPropagation()
      if (!open) { setOpen(true); return }
      if (options.length === 0) return
      const step = event.key === 'ArrowDown' ? 1 : -1
      setHighlight(index => {
        const from = index >= 0 ? index : step === 1 ? -1 : 0
        return (from + step + options.length) % options.length
      })
      return
    }
    if (!open) return
    if (event.key === 'Enter') {
      const picked = highlight >= 0 ? options[highlight] : undefined
      if (picked === undefined) return
      event.preventDefault()
      // An Enter that only narrowed a list must not also press Install: the
      // user was still choosing.
      event.stopPropagation()
      choose(picked.version)
      return
    }
    if (event.key === 'Tab') setOpen(false)
  }

  const onBlur = (event: ReactFocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget
    if (next instanceof Node && rootRef.current?.contains(next)) return
    setOpen(false)
  }

  const ready = list.status === 'ready' ? list : null
  // Nothing is asked for until the fold is open, so the first paint of an open
  // fold has no reply yet; showing an empty box for one frame reads as a bug.
  const loading = !ready && list.status !== 'error'
  // The list has releases, just none that match what is typed — a different
  // dead end from a package with no releases at all, and it says so.
  const noMatch = options.length === 0 && ready !== null && ready.versions.length > 0

  const notices: string[] = []
  // Stated as a fact, not as a row decoration: the number the user is
  // standing on has to survive filtering (type "3." and the current row may
  // scroll out of sight, but the line above the list stays).
  if (currentVersion !== undefined && currentVersion !== '') notices.push(msg('switchVersionCurrent', currentVersion))
  if (ready !== null && ready.versions.length > 0) {
    if (ready.pinned !== null) notices.push(msg('versionListPinned', ready.pinned))
    if (ready.reason === 'host-version-unknown') notices.push(msg('versionListUnfiltered'))
    if (ready.truncated) notices.push(msg('versionListTruncated', String(ready.versions.length || ready.limit)))
  }

  return (
    <div className={css.versionPicker} ref={rootRef} onBlur={onBlur}>
      <Input
        className={css.versionField}
        aria-label={ariaLabel}
        placeholder={placeholder}
        // The role moves this off `textbox` on purpose: it is a combobox, and
        // assistive tech only announces the list as an attached popup that way.
        role="combobox"
        aria-expanded={canList && open}
        aria-haspopup="listbox"
        aria-controls={canList && open ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={canList && open && highlight >= 0 && highlight < options.length ? optionId(highlight) : undefined}
        spellCheck={false}
        autoComplete="off"
        value={value}
        onChange={event => {
          onChange(event.target.value)
          // Typing reopens what Escape closed: the list is meant to narrow under
          // the text as it changes, so a second keystroke with nothing on screen
          // would look like the control had gone dead.
          if (canList) setOpen(true)
        }}
        onFocus={() => { if (canList) setOpen(true) }}
        onKeyDown={onKeyDown}
      />
      {canList && (
        <button
          type="button"
          tabIndex={-1}
          className={css.versionToggle}
          aria-label={msg('chooseVersion')}
          // Focus never leaves the field, so the popup is not closed by the
          // blur that a real button press would otherwise cause mid-click.
          onMouseDown={event => event.preventDefault()}
          onClick={() => setOpen(isOpen => !isOpen)}
        >
          <IconChevronDownOutline14 size={14} className={open ? `${css.versionChevron} ${css.versionChevronOn}` : css.versionChevron} />
        </button>
      )}
      {canList && open && (
        <div className={css.versionPopup}>
          {notices.length > 0 && (
            <div className={css.versionNotices}>
              {notices.map(notice => <p key={notice} className={css.versionNotice}>{notice}</p>)}
            </div>
          )}
          {options.length > 0 ? (
            <div
              className={css.versionList}
              ref={listRef}
              id={listId}
              role="listbox"
              aria-label={ariaLabel ?? msg('chooseVersion')}
            >
              {options.map((option, index) => {
                const marked = option.version === current || isCurrent(option.version)
                const rowClass = [
                  css.versionOption,
                  index === highlight ? css.versionOptionOn : '',
                  marked ? css.versionOptionSel : '',
                ].filter(Boolean).join(' ')
                return (
                  <button
                    type="button"
                    key={option.version}
                    id={optionId(index)}
                    role="option"
                    // The value the box already holds, not the keyboard cursor:
                    // `aria-activedescendant` carries the cursor separately.
                    aria-selected={marked}
                    data-index={index}
                    className={rowClass}
                    onMouseDown={event => event.preventDefault()}
                    onMouseEnter={() => setHighlight(index)}
                    onClick={() => choose(option.version)}
                  >
                    <span className={css.versionOptionName}>{option.version}</span>
                    {option.newest && <span className={css.versionOptionFlag}>{msg('versionListNewest')}</span>}
                    {option.published !== null && (
                      <span className={css.versionOptionDate}>{publishedDay(option.published)}</span>
                    )}
                    {marked && <span className={css.versionOptionTick} aria-hidden="true">✓</span>}
                  </button>
                )
              })}
            </div>
          ) : (
            // Same id, same box: `aria-controls` has to keep pointing here when
            // the list has nothing in it, and the height is kept so the popup
            // does not jump between states.
            <div className={css.versionList} id={listId} role="presentation">
              {loading && <p className={css.versionStatus}>{msg('versionListLoading')}</p>}
              {list.status === 'error' && (
                <div className={`${css.versionStatus} ${css.versionStatusBox}`}>
                  <p className={css.versionStatusError}>{msg('versionListError')}</p>
                  <Button variant="outline" size="sm" onClick={() => setRetry(count => count + 1)}>
                    {msg('versionListRetry')}
                  </Button>
                </div>
              )}
              {ready !== null && ready.versions.length === 0 && (
                <p className={css.versionStatus}>{msg('versionListEmpty')}</p>
              )}
              {noMatch && <p className={css.versionStatus}>{msg('versionListNoMatch', current)}</p>}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
