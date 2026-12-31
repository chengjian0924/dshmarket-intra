import { useState } from 'react'
import { Button, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import { hostUpdateBlockedText, offeredUpdateVersion, type Translate } from './market-data.ts'
import type { UpdateNotificationSnapshot } from './update-notifications.ts'
import { UPDATE_CHECK_INTERVAL_HOURS, isUpdateCheckIntervalHours, type UpdateCheckIntervalHours } from '../update-notification-settings.ts'
import { HostSwitch } from './optional-primitives.ts'
import {
  clearUpdateSkip, hostBlockedNotificationNames, ignoredUpdatesForBoot, isUpdateSkipped, notificationNames,
  reportUpdateSkip, skipUpdateVersion, UPDATE_REMIND_LATER_DAYS, updateSkipNoticeText, useUpdateSkipNotice,
} from './update-notifications.ts'
import css from './Market.module.css'

/** The same snapshot that drives the sidebar; actions keep their existing owner. */
export function UpdateNotificationsPanel({ snapshot, t, busy, onCheck, onEnabled, onIntervalHours, onUpdate, onOpenHost }: {
  snapshot: UpdateNotificationSnapshot
  t: Translate
  busy: boolean
  onCheck(): Promise<unknown>
  onEnabled(enabled: boolean): Promise<unknown>
  onIntervalHours(intervalHours: UpdateCheckIntervalHours): Promise<unknown>
  onUpdate(name: string, selectedCompatibleVersion: string | null): void
  onOpenHost?: (name: string) => void
}) {
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const [skipMenu, setSkipMenu] = useState<string | null>(null)
  const [skipBusy, setSkipBusy] = useState(false)
  const skipNotice = useUpdateSkipNotice()
  const run = async (action: () => Promise<unknown>): Promise<void> => {
    setPending(true)
    setFailed(false)
    try { await action() } catch { setFailed(true) } finally { setPending(false) }
  }
  const entries = notificationNames(snapshot).map(name => [name, snapshot.updates[name]] as const)
  // A muted release leaves the reminder list, so its way back has to be on
  // this page: a switch nobody can find again is a switch that gets asked
  // about. Rows quiet for some OTHER reason (blocked, disabled, permanently
  // exempted, dismissed for this boot) stay hidden — re-listing them here
  // would undo a choice the user already made.
  const dismissed = new Set(ignoredUpdatesForBoot(snapshot.boot))
  const skipped = Object.entries(snapshot.updates)
    .filter(([name, status]) => status.notAPlugin !== true && offeredUpdateVersion(status) !== null
      && !snapshot.disabled.includes(name) && !snapshot.blocked.includes(name)
      && !snapshot.updateExempt.includes(name) && !dismissed.has(name)
      && isUpdateSkipped(snapshot, name))
    .map(([name, status]) => [name, offeredUpdateVersion(status)] as const)
    .filter(([, offered]) => offered !== null)
  const mute = async (name: string, offered: string, later: boolean): Promise<void> => {
    setSkipBusy(true)
    try {
      const result = await skipUpdateVersion(name, offered, later ? UPDATE_REMIND_LATER_DAYS : null)
      reportUpdateSkip(result.ok
        ? updateSkipNoticeText(t, later ? 'later' : 'skip', later ? String(UPDATE_REMIND_LATER_DAYS) : offered)
        : result.error ?? t('updateSkipFailed'))
    } finally {
      setSkipBusy(false)
    }
  }
  const unmute = async (name: string, offered: string): Promise<void> => {
    setSkipBusy(true)
    try {
      const result = await clearUpdateSkip(name, offered)
      reportUpdateSkip(result.ok ? updateSkipNoticeText(t, 'undo', '') : result.error ?? t('updateSkipFailed'))
    } finally {
      setSkipBusy(false)
    }
  }
  // These are informational, not actionable reminders or part of the count.
  const waiting = hostBlockedNotificationNames(snapshot).map(name => [name, snapshot.updates[name]] as const)
  // `stale` alone does not mean a check failed: the monitor also raises it when
  // the local inventory changed under the last result (another client installed
  // or removed a plugin), and that path clears no error. Reporting it as
  // "information unavailable" told users a check had failed when nothing had.
  const failedNotice = failed || (snapshot.stale && snapshot.error !== null)
  const changedNotice = !failedNotice && snapshot.stale
  const state = failedNotice ? t('updateChecksFailed')
    : changedNotice ? t('updateChecksChanged')
      : snapshot.checking || pending ? t('updateChecksChecking')
        : snapshot.checkedAt === null ? t('updateChecksPending')
          : entries.length > 0 ? t('updateChecksFound').replace('{0}', String(entries.length))
            : t('updateChecksNone')

  return <details className={css.updateChecks} data-dsh-market-update-checks>
    <summary>{t('updateChecksTitle')} <span className={css.updateChecksSummary}>{state}</span></summary>
    <div className={css.updateChecksControls}>
      {HostSwitch !== null
        ? <span className={css.updateChecksToggle}>
            <HostSwitch checked={snapshot.enabled} disabled={pending} label={t('updateChecksAutomatic')}
              onChange={next => { void run(() => onEnabled(next)) }} />
            <span>{t('updateChecksAutomatic')}</span>
          </span>
        : <label><input type="checkbox" checked={snapshot.enabled} disabled={pending}
            onChange={event => { const next = event.target.checked; void run(() => onEnabled(next)) }} /> {t('updateChecksAutomatic')}</label>}
      {snapshot.intervalHours !== null && <label className={css.updateChecksInterval}>{t('updateChecksInterval')}
        <select aria-label={t('updateChecksInterval')} value={snapshot.intervalHours} disabled={pending}
          onChange={event => {
            const next = Number(event.target.value)
            if (isUpdateCheckIntervalHours(next)) void run(() => onIntervalHours(next))
          }}>
          {UPDATE_CHECK_INTERVAL_HOURS.map(hours => <option key={hours} value={hours}>
            {t(hours < 24 ? 'updateChecksEveryHours' : 'updateChecksEveryDays').replace('{0}', String(hours < 24 ? hours : hours / 24))}
          </option>)}
        </select>
      </label>}
      <Button variant="ghost" size="sm" disabled={pending || snapshot.checking}
        onClick={() => { void run(onCheck) }}>{t('updateChecksNow')}</Button>
    </div>
    <p className={css.updateChecksHint}>{t(snapshot.intervalHours === null ? 'updateChecksLegacyHint' : 'updateChecksHint')}</p>
    {(failedNotice || changedNotice) && <p role="status" className={css.updateChecksHint}>{t(failedNotice ? 'updateChecksFailedHint' : 'updateChecksChangedHint')}</p>}
    {skipNotice !== null && <p role="status" className={css.updateChecksHint}>{skipNotice}</p>}
    {snapshot.lastSuccessAt !== null && <p className={css.updateChecksHint}>
      {t('updateChecksLastSuccess').replace('{0}', new Date(snapshot.lastSuccessAt).toLocaleString())}
    </p>}
    {entries.length > 0 && <ul className={css.updateChecksList}>
      {entries.map(([name, status]) => <li key={name}>
        <div className={css.updateChecksPackage}>
          <b>{name}</b>
          <span>{status.version ?? status.current ?? '—'} → {offeredUpdateVersion(status)}</span>
          {status.kind === 'generation' && <span>{t('hostUpdateHint')}</span>}
        </div>
        {status.kind === 'generation'
          ? onOpenHost !== undefined && <Button variant="ghost" size="sm" onClick={() => onOpenHost(name)}>{t('updateChecksOpenHost')}</Button>
          : <Button variant="ghost" size="sm" disabled={busy || snapshot.disabled.includes(name)}
              onClick={() => onUpdate(name, status.compatibleVersion ?? null)}>{t(status.restoreRequired ? 'restoreOnline' : 'update')}</Button>}
        {/* Update stays the only primary verb. "Not this build" is the same kind
            of choice the card's ··· menu already makes, so it goes in a menu of
            the same shape rather than next to the button — and it is offered for
            a host-owned release too: the row's verb differs, the nag does not. */}
        {offeredUpdateVersion(status) !== null && <Menu
          open={skipMenu === name}
          onClose={() => { setSkipMenu(null) }}
          align="end"
          portal
          anchor={<Button variant="ghost" size="sm" disabled={busy || skipBusy} aria-label={t('groupMore')}
            aria-expanded={skipMenu === name}
            onClick={() => { setSkipMenu(open => open === name ? null : name) }}>···</Button>}
          items={[
            { id: 'skip', label: t('updateSkipVersion') },
            { id: 'later', label: t('updateRemindLater') },
          ]}
          onSelect={(id) => {
            const offered = offeredUpdateVersion(status)
            setSkipMenu(null)
            if (offered !== null && (id === 'skip' || id === 'later')) void mute(name, offered, id === 'later')
          }}
        />}
      </li>)}
    </ul>}
    {skipped.length > 0 && <ul className={css.updateChecksList}>
      {skipped.map(([name, offered]) => <li key={name}>
        <div className={css.updateChecksPackage}>
          <b>{name}</b>
          <span>{t('updateSkipMark').replace('{0}', offered ?? '—')}</span>
        </div>
        <Button variant="ghost" size="sm" disabled={skipBusy}
          onClick={() => { if (offered !== null) void unmute(name, offered) }}>{t('updateSkipUndo')}</Button>
      </li>)}
    </ul>}
    {waiting.length > 0 && <ul className={css.updateChecksList}>
      {waiting.map(([name, status]) => <li key={name}><div className={css.updateChecksPackage}>
        <b>{name}</b>
        <span>{hostUpdateBlockedText(status.hostUpdateBlocked!, t)}</span>
      </div></li>)}
    </ul>}
  </details>
}
