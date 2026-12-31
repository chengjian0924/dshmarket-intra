// @vitest-environment jsdom
/**
 * "Switch this installed plugin to another version".
 *
 * Two layers, because the two ways this can be wrong are very different:
 *
 * - The deciding helpers (`market-switch-version.ts`) — a wrong direction turns
 *   an upgrade into a rollback the user did not ask for, and a wrong source
 *   check puts a version list next to a git checkout.
 * - The dialog flow, run through the real `MarketSection` with the four
 *   endpoints stubbed. What has to hold here is the request body: the flag
 *   rides along **only** when the chosen release is older, because the host
 *   treats an unflagged downgrade as a refusal rather than a request. And the
 *   success line is only allowed to appear on evidence that something landed.
 *
 * Copy is asserted through the dictionary (`en.key` with its `{0}` filled in
 * the same way the component fills it), so a reworded string cannot quietly
 * make this spec green-or-red for the wrong reason.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MarketSection, resetHostCompatibilityCache, resetThemePreviewCache,
} from '../../src/client/MarketSection.tsx'
import { resetGithubRouting, resetScreenshotsCache } from '../../src/client/market-data.ts'
import { en } from '../../src/client/locales.ts'
import {
  canSwitchInstalledVersion, compareRelease, releaseFromSpec, switchDirection,
} from '../../src/client/market-switch-version.ts'

// ------------------------------------------------------------- the helpers

describe('the deciding helpers', () => {
  it.each([
    ['1.2.0', '1.10.0', -1],
    ['1.10.0', '1.9.9', 1],
    ['1.2.3', '1.2.3', 0],
    ['1.2', '1.2.0', 0],
    ['1.2.3-beta', '1.2.3', -1],
    ['1.2.3', '1.2.3-beta', 1],
    ['v2.0.0', '1.9.9', 1],
    // An unreadable pair must still tell two values apart: equal-by-accident
    // would silently disable the confirm button.
    ['main', 'dev', 1],
    ['dev', 'main', -1],
  ])('compareRelease(%s, %s) === %s', (a, b, want) => {
    expect(compareRelease(a, b)).toBe(want)
  })

  it.each([
    ['0.9.0', '1.0.0', 'down'],
    ['1.1.0', '1.0.0', 'up'],
    ['1.0.0', '1.0.0', 'same'],
    ['', '1.0.0', 'unknown'],
    // Nothing to compare against: refuse to call it either direction, but a
    // chosen release still reads as a move, never as "same".
    ['1.1.0', null, 'up'],
  ])('switchDirection(%s, %s) === %s', (target, current, want) => {
    expect(switchDirection(target, current)).toBe(want)
  })

  it.each([
    ['^1.0.0', '1.0.0'],
    ['~1.4.2', '1.4.2'],
    ['1.0.0', '1.0.0'],
    ['npm:other-pkg@2.3.4', '2.3.4'],
    ['>=1.0.0 <2.0.0', null],
    ['github:alice/dsh-loop', null],
    [undefined, null],
  ])('releaseFromSpec(%s) === %s', (spec, want) => {
    expect(releaseFromSpec(spec)).toBe(want)
  })

  it('offers the list only where a list exists', () => {
    const base = { spec: '^1.0.0', kind: 'npm', npmName: 'dsh-loop', pinned: false }
    expect(canSwitchInstalledVersion(base)).toBe(true)
    // Org pin, no catalog package name, no profile entry, and every spec that
    // points at a working copy instead of a release.
    expect(canSwitchInstalledVersion({ ...base, pinned: true })).toBe(false)
    expect(canSwitchInstalledVersion({ ...base, npmName: null })).toBe(false)
    expect(canSwitchInstalledVersion({ ...base, npmName: '  ' })).toBe(false)
    expect(canSwitchInstalledVersion({ ...base, spec: undefined })).toBe(false)
    expect(canSwitchInstalledVersion({ ...base, kind: 'github' })).toBe(false)
    expect(canSwitchInstalledVersion({ ...base, kind: 'linked' })).toBe(false)
    for (const spec of [
      'file:/Users/me/dsh-loop', 'link:../dsh-loop', 'github:alice/dsh-loop',
      'git+https://github.com/alice/dsh-loop.git', '/Users/me/dsh-loop', './dsh-loop',
    ]) {
      expect(canSwitchInstalledVersion({ ...base, spec })).toBe(false)
    }
  })
})

// ------------------------------------------------------------ the dialog flow

const REGISTRY = {
  updated: '', count: 1,
  categories: { tools: { en: 'Tools', zh: '工具' } },
  plugins: [
    {
      name: 'dsh-loop', owner: 'alice', url: 'https://github.com/alice/dsh-loop',
      category: 'tools', npm: 'dsh-loop', stars: 50, added: '2026-08-01',
      description: { en: 'Loop task runner', zh: '循环执行' }, install: '',
    },
  ],
}

/** What the registry says can be installed, newest first (the server's order). */
const COMPATIBLE = {
  versions: [
    { version: '1.2.0', published: '2026-06-01T08:00:00.000Z', newest: true },
    { version: '1.1.0', published: '2026-04-02T08:00:00.000Z', newest: false },
    { version: '1.0.0', published: '2026-01-09T08:00:00.000Z', newest: false },
    { version: '0.9.0', published: '2025-09-11T08:00:00.000Z', newest: false },
  ],
  reason: null, pinned: null, truncated: false, limit: 20,
}

let fetchCalls: Array<{ path: string; method: string; body: Record<string, unknown> | undefined }> = []
let updateReply: Record<string, unknown>

function stubFetch(overrides: Record<string, unknown> = {}) {
  fetchCalls = []
  const mock = vi.fn((input: unknown, init?: RequestInit) => {
    const path = String(input).split('?')[0]
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
    fetchCalls.push({ path, method: (init?.method ?? 'GET').toUpperCase(), body })
    const payload = path === '/dsh-market/registry'
      ? { source: 'live', registry: REGISTRY, hostVersion: '0.1.2-alpha.2' }
      : path === '/dsh-market/discovery-compatibility'
        ? { hostVersion: '0.1.2-alpha.2', plugins: {} }
        : path === '/dsh-market/installed'
          ? { profile: 'desktop', installed: { 'dsh-loop': '^1.0.0' }, live: ['dsh-loop'] }
          : path === '/dsh-market/status'
            ? { active: false, pnpm: true, boot: 'boot-1', restart: false, installed: {} }
            : path === '/dsh-market/updates'
              ? { updates: { 'dsh-loop': { kind: 'npm', current: '1.0.0', latest: '1.2.0', updateAvailable: true } } }
              : path === '/dsh-market/find-compatible'
                ? COMPATIBLE
                : path === '/dsh-market/update'
                  ? updateReply
                  : path === '/dsh-market/groups'
                    ? { ok: true, groups: {}, groupOrder: [], disabled: [] }
                    : path === '/dsh-market/toggle'
                      ? { ok: true, disabled: [], live: [], activation: {} }
                      : null
    const merged = overrides[path] ?? payload
    if (merged === null) return Promise.reject(new Error(`unstubbed fetch: ${path}`))
    const result = typeof merged === 'function' ? (merged as (b?: unknown) => unknown)(body) : merged
    const status = result !== null && typeof result === 'object' && '__status' in (result as object)
      ? (result as { __status: number }).__status
      : 200
    return Promise.resolve(new Response(JSON.stringify(result), { status }))
  })
  vi.stubGlobal('fetch', mock)
  return mock
}

const LOCALE_SNAPSHOT = { active: 'en' }
const props = () => ({
  t: (key: string) => (en as Record<string, string>)[key] ?? key,
  locale: { subscribe: () => () => {}, getSnapshot: () => LOCALE_SNAPSHOT },
  theme: { setTheme: () => {} },
  themeStore: { subscribe: () => () => {}, getSnapshot: () => null },
})

const updateBodies = () => fetchCalls
  .filter(call => call.path === '/dsh-market/update')
  .map(call => call.body)

/** Discover's card title is the only way into the installed detail dialog. */
async function openDetail() {
  await screen.findByText('Loop task runner')
  const nameButton = document.querySelector('button[class*="nmButton"]') as HTMLElement
  fireEvent.click(nameButton)
  // By text, not by role: the modal frame has its own icon button that reads
  // as "Close" too.
  return screen.findByText(en.detailClose)
}

/** Open the section and wait until the registry's list is on screen. */
async function openSwitchSection() {
  fireEvent.click(await screen.findByRole('button', { name: en.switchVersion }))
  await screen.findByRole('option', { name: new RegExp('^0\\.9\\.0') })
}

async function pickRow(version: string) {
  fireEvent.click(await screen.findByRole('option', { name: new RegExp(`^${version.replace(/\./gu, '\\.')}`) }))
}

beforeEach(() => {
  vi.stubGlobal('localStorage', {
    get length() { return 0 },
    clear: () => {},
    getItem: () => null,
    key: () => null,
    removeItem: () => {},
    setItem: () => {},
  })
  updateReply = { ok: true }
  stubFetch()
  resetGithubRouting()
  resetScreenshotsCache()
  resetThemePreviewCache()
  resetHostCompatibilityCache()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  sessionStorage.clear()
  resetGithubRouting()
})

describe('the installed detail dialog', () => {
  it('asks for the release list once, and says which release is on disk', async () => {
    stubFetch()
    render(<MarketSection {...props()} />)
    await openDetail()
    await openSwitchSection()
    expect(fetchCalls.filter(call => call.path === '/dsh-market/find-compatible').map(call => call.body))
      .toEqual([{ npmName: 'dsh-loop', list: true }])
    // Not as a row decoration the filter can scroll away, but as a line.
    expect(screen.getByText(en.switchVersionPick)).toBeTruthy()
    expect(screen.getByText(en.switchVersionCurrent.replace('{0}', '1.0.0'))).toBeTruthy()
    // And that release carries the tick, so "you are here" is visible in the list.
    const here = await screen.findByRole('option', { name: new RegExp('^1\\.0\\.0') })
    expect(here.getAttribute('aria-selected')).toBe('true')
  })

  it('sends allowDowngrade with an older target, and the confirm says so first', async () => {
    stubFetch()
    render(<MarketSection {...props()} />)
    await openDetail()
    await openSwitchSection()
    await pickRow('0.9.0')
    const warn = await screen.findByText(en.switchVersionDowngrade
      .replace('{0}', '0.9.0')
      .replace('{1}', '1.0.0'))
    // The consequence and the action are one step apart, never one click.
    expect(warn).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.switchVersionDowngradeConfirm.replace('{0}', '0.9.0') }))
    await waitFor(() => expect(updateBodies()).toEqual([
      { name: 'dsh-loop', compatVersion: '0.9.0', allowDowngrade: true },
    ]))
    expect(await screen.findByText(en.switchVersionDone.replace('{0}', '0.9.0'))).toBeTruthy()
  })

  it('leaves allowDowngrade out when the target is newer', async () => {
    stubFetch()
    render(<MarketSection {...props()} />)
    await openDetail()
    await openSwitchSection()
    await pickRow('1.1.0')
    expect(screen.queryByText(en.switchVersionDowngrade
      .replace('{0}', '1.1.0')
      .replace('{1}', '1.0.0'))).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.switchVersionConfirm.replace('{0}', '1.1.0') }))
    await waitFor(() => expect(updateBodies()).toEqual([
      { name: 'dsh-loop', compatVersion: '1.1.0' },
    ]))
  })

  it('does not send anything when the pick is the version already installed', async () => {
    stubFetch()
    render(<MarketSection {...props()} />)
    await openDetail()
    await openSwitchSection()
    await pickRow('1.0.0')
    expect(await screen.findByText(en.switchVersionSame)).toBeTruthy()
    const confirm = screen.getByRole('button', { name: en.confirm })
    expect(confirm.disabled).toBe(true)
    fireEvent.click(confirm)
    expect(updateBodies()).toEqual([])
  })

  it('hands a refusal to the host wording and re-reads the list it chose from', async () => {
    const reason = '该版本仍在发布等待期 / That release is still inside its waiting window'
    stubFetch({ '/dsh-market/update': { __status: 409, staleTarget: true, error: reason } })
    render(<MarketSection {...props()} />)
    await openDetail()
    await openSwitchSection()
    await pickRow('0.9.0')
    fireEvent.click(screen.getByRole('button', { name: en.switchVersionDowngradeConfirm.replace('{0}', '0.9.0') }))
    await waitFor(() => expect(updateBodies().length).toBe(1))
    // The host's own sentence, not a paraphrase of it — and not the generic
    // line as well: one answer, taken from whoever actually knows why.
    await waitFor(() => expect(document.body.textContent).toContain('That release is still inside its waiting window'))
    expect(screen.queryByText(en.switchVersionFailed)).toBeNull()
    expect(document.body.textContent).not.toContain(en.switchVersionDone.replace('{0}', '0.9.0'))
    // The stale list is gone and asked again; the first request plus this one.
    await waitFor(() => expect(fetchCalls.filter(call => call.path === '/dsh-market/find-compatible').length)
      .toBeGreaterThanOrEqual(2))
  })

  it('says so inside the dialog when the host only logged the failure', async () => {
    // 409 AGENT_BARRIER_LOST is the refusal that never reaches the error
    // banner — it lands on the Tasks row. The section still has to answer, or
    // the user pressed a button and nothing moved.
    stubFetch({
      '/dsh-market/update': {
        __status: 409,
        failureCode: 'AGENT_BARRIER_LOST',
        error: 'An Agent became active before the update; nothing was changed.',
      },
    })
    render(<MarketSection {...props()} />)
    await openDetail()
    await openSwitchSection()
    await pickRow('0.9.0')
    fireEvent.click(screen.getByRole('button', { name: en.switchVersionDowngradeConfirm.replace('{0}', '0.9.0') }))
    await waitFor(() => expect(updateBodies().length).toBe(1))
    expect(await screen.findByText(en.switchVersionFailed)).toBeTruthy()
    expect(document.body.textContent).not.toContain(en.switchVersionDone.replace('{0}', '0.9.0'))
  })

  it.each([
    ['a git checkout', 'github:alice/dsh-loop'],
    ['a linked working copy', 'link:../dsh-loop'],
    ['a local file', 'file:/Users/me/dsh-loop'],
  ])('offers nothing for %s', async (_label, spec) => {
    stubFetch({ '/dsh-market/installed': { profile: 'desktop', installed: { 'dsh-loop': spec }, live: ['dsh-loop'] } })
    render(<MarketSection {...props()} />)
    await openDetail()
    expect(screen.queryByRole('button', { name: en.switchVersion })).toBeNull()
  })

  it('closes the section again from its own header, leaving the entry behind', async () => {
    stubFetch()
    render(<MarketSection {...props()} />)
    await openDetail()
    await openSwitchSection()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: en.switchVersionTitle }))
    })
    expect(screen.queryByRole('option', { name: new RegExp('^0\\.9\\.0') })).toBeNull()
    expect(screen.getByRole('button', { name: en.switchVersion })).toBeTruthy()
  })
})
