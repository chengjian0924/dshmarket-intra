// @vitest-environment jsdom
/**
 * The choose-version field, tested as the field the install dialog hands over,
 * not as a generic combobox.
 *
 * What has to hold, in the order it costs something:
 *
 * 1. Typing is never trapped. A dist-tag (`next`) or a release the registry
 *    list is not allowed to show must survive the filter and reach `doInstall`
 *    untouched — if this control could only ever submit a listed version, it
 *    would be a regression dressed as an improvement.
 * 2. The registry is asked once per opened fold. The reply costs a round trip;
 *    keystrokes filter what is already in hand.
 * 3. One keypress, one consequence. Escape closes the list, not the dialog;
 *    Enter picks a row, not the Install button. Both handlers are attached to
 *    the dialog's side of the same event, so this is about real bubbling.
 * 4. Every state the server can answer with has a face: loading, empty,
 *    no-match, error with a retry, pinned, unfiltered, truncated.
 *
 * Keys are asserted as dictionary keys (the market-wide convention here) and
 * templates where the copy carries a `{0}`, so the substitution is exercised too.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { VersionPicker } from '../../src/client/VersionPicker.tsx'

const t = (key: string): string => key

/** Only the templated entries differ from the key; see the header note. */
const TEMPLATES: Record<string, string> = {
  versionListNoMatch: 'nothing matches {0}',
  versionListPinned: 'locked to {0}',
  versionListTruncated: 'showing {0} releases',
}
const label = (key: string): string => TEMPLATES[key] ?? key

interface Reply {
  versions: Array<{ version: string, published: string | null, newest: boolean }>
  reason: string | null
  pinned: string | null
  truncated: boolean
  limit: number
}

/** Server order is semver-descending with `newest` on the first row. */
const RELEASES: Reply = {
  versions: [
    { version: '3.1.0', published: '2026-05-01T08:00:00.000Z', newest: true },
    { version: '3.0.0', published: '2026-02-11T08:00:00.000Z', newest: false },
    { version: '2.4.0', published: null, newest: false },
  ],
  reason: null,
  pinned: null,
  truncated: false,
  limit: 20,
}

let reply: Reply
let replyOk: boolean
let requests: Array<{ url: string; body: Record<string, unknown>; signal: AbortSignal }>

beforeEach(() => {
  reply = { ...RELEASES }
  replyOk = true
  requests = []
  vi.stubGlobal('fetch', async (input: string, init?: { body?: string; signal?: AbortSignal }) => {
    requests.push({
      url: String(input),
      body: init?.body === undefined ? {} : JSON.parse(init.body) as Record<string, unknown>,
      signal: init?.signal ?? new AbortController().signal,
    })
    return { ok: replyOk, json: async () => reply }
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  cleanup()
})

/** The field is controlled by its caller, so the test needs a caller. */
function Harness({ npmName = 'acme-plugin', active = true, initial = '' }: {
  npmName?: string
  active?: boolean
  initial?: string
}) {
  const [value, setValue] = useState(initial)
  return (
    <VersionPicker
      npmName={npmName}
      value={value}
      onChange={setValue}
      active={active}
      t={label}
      ariaLabel="installVersion"
      placeholder="installVersionHint"
    />
  )
}

const field = () => screen.getByRole('combobox') as HTMLInputElement
const type = (text: string) => fireEvent.change(field(), { target: { value: text } })
const rows = () => screen.queryAllByRole('option')
/** The version string alone: the first span of a row is the release, the rest are annotations. */
const names = () => rows().map(row => row.querySelector('span')?.textContent ?? '')
const openList = async () => {
  fireEvent.focus(field())
  await waitFor(() => expect(rows().length).toBeGreaterThan(0))
}

describe('the request', () => {
  it('asks once when the fold opens and never again while typing', async () => {
    render(<Harness />)
    await openList()
    expect(requests).toHaveLength(1)
    type('3.')
    type('3.1')
    expect(requests).toHaveLength(1)
  })

  it('posts the shape find-compatible promises', async () => {
    render(<Harness npmName="acme-plugin" />)
    await openList()
    expect(requests[0].url).toBe('/dsh-market/find-compatible')
    expect(requests[0].body).toEqual({ npmName: 'acme-plugin', list: true })
  })

  it('stays silent until the fold is opened, and aborts what a closed fold no longer needs', async () => {
    const { rerender } = render(<Harness active={false} />)
    expect(requests).toHaveLength(0)
    rerender(<Harness active />)
    await openList()
    expect(requests).toHaveLength(1)
    rerender(<Harness active={false} />)
    expect(requests[0].signal.aborted).toBe(true)
  })

  it('aborts the in-flight lookup of a package the dialog has moved on from', async () => {
    const { rerender } = render(<Harness npmName="first" />)
    fireEvent.focus(field())
    rerender(<Harness npmName="second" />)
    await waitFor(() => expect(requests).toHaveLength(2))
    expect(requests[0].signal.aborted).toBe(true)
    expect(requests[1].body).toEqual({ npmName: 'second', list: true })
  })
})

describe('the list', () => {
  it('shows the releases in the order the server settled and flags the newest', async () => {
    render(<Harness />)
    await openList()
    expect(names()).toEqual(['3.1.0', '3.0.0', '2.4.0'])
    expect(rows()[0].textContent).toContain('versionListNewest')
    expect(rows()[0].textContent).toContain('2026-05-01')
    // A release with no reported date gets no invented one.
    expect(rows()[2].textContent).toBe('2.4.0')
  })

  it('narrows on a case-insensitive fragment, locally', async () => {
    render(<Harness />)
    await openList()
    type('2.4')
    expect(names()).toEqual(['2.4.0'])
    type('3.')
    expect(names()).toEqual(['3.1.0', '3.0.0'])
    expect(requests).toHaveLength(1)
  })

  it('leaves hand-typed text alone when nothing matches it', async () => {
    render(<Harness />)
    await openList()
    type('next')
    expect(rows()).toHaveLength(0)
    expect(field().value).toBe('next')
    expect(screen.getByText('nothing matches next')).toBeTruthy()
    expect(requests).toHaveLength(1)
  })

  it('keeps the one release an organization pinned even when the box contradicts it', async () => {
    reply = { ...RELEASES, versions: [RELEASES.versions[0]], pinned: '3.1.0', limit: 1 }
    render(<Harness initial='2.4.0' />)
    await openList()
    expect(names()).toEqual(['3.1.0'])
    expect(screen.getByText('locked to 3.1.0')).toBeTruthy()
  })

  it('says which conditions the whole list came with', async () => {
    // `limit` is the server's cap, not the number of rows it sent, so a reply
    // with three rows under a 200 cap has to announce three — the row count, not
    // the ceiling the user never saw.
    reply = { ...RELEASES, truncated: true, limit: 200, reason: 'host-version-unknown' }
    render(<Harness />)
    await openList()
    expect(screen.getByText('showing 3 releases')).toBeTruthy()
    expect(screen.getByText('versionListUnfiltered')).toBeTruthy()
  })
})

describe('the keyboard', () => {
  it('moves a highlight with the arrows and writes the picked release back on Enter', async () => {
    render(<Harness />)
    await openList()
    fireEvent.keyDown(field(), { key: 'ArrowDown' })
    fireEvent.keyDown(field(), { key: 'Enter' })
    expect(field().value).toBe('3.0.0')
    expect(rows()).toHaveLength(0)
  })

  it('wraps past both ends and points aria-activedescendant at the row it moved to', async () => {
    render(<Harness />)
    await openList()
    const listId = field().getAttribute('aria-controls') ?? ''
    expect(field().getAttribute('aria-activedescendant')).toBe(`${listId}-0`)
    fireEvent.keyDown(field(), { key: 'ArrowUp' })
    expect(field().getAttribute('aria-activedescendant')).toBe(`${listId}-2`)
    expect(rows()[2].getAttribute('id')).toBe(`${listId}-2`)
    fireEvent.keyDown(field(), { key: 'ArrowDown' })
    expect(field().getAttribute('aria-activedescendant')).toBe(`${listId}-0`)
  })

  it('closes on Escape without taking the dialog with it', async () => {
    render(<div><Harness /></div>)
    await openList()
    let reached = ''
    const listener = (event: Event) => { reached = event.type }
    document.addEventListener('keydown', listener)
    document.addEventListener('keyup', listener)
    try {
      fireEvent.keyDown(field(), { key: 'Escape' })
    } finally {
      document.removeEventListener('keydown', listener)
      document.removeEventListener('keyup', listener)
    }
    expect(reached).toBe('')
    expect(rows()).toHaveLength(0)
    expect(field().getAttribute('aria-expanded')).toBe('false')
  })

  it('does not let the Enter that chose a row reach the Install button', async () => {
    render(<div><Harness /></div>)
    await openList()
    let nativeKeyup = false
    const listener = () => { nativeKeyup = true }
    document.addEventListener('keyup', listener)
    try {
      fireEvent.keyDown(field(), { key: 'Enter' })
    } finally {
      document.removeEventListener('keyup', listener)
    }
    expect(nativeKeyup).toBe(false)
    expect(field().value).toBe('3.1.0')
  })
})

describe('the states', () => {
  it('says it is loading rather than showing an empty box', async () => {
    render(<Harness />)
    fireEvent.focus(field())
    expect(screen.getByText('versionListLoading')).toBeTruthy()
    await waitFor(() => expect(rows()).toHaveLength(3))
  })

  it('shows a package with no releases as empty, not as an error', async () => {
    reply = { ...RELEASES, versions: [], reason: 'no-versions' }
    render(<Harness />)
    fireEvent.focus(field())
    await waitFor(() => expect(screen.getByText('versionListEmpty')).toBeTruthy())
    expect(rows()).toHaveLength(0)
  })

  it('fails in three parts: what happened, and a retry that asks again', async () => {
    replyOk = false
    render(<Harness />)
    fireEvent.focus(field())
    await waitFor(() => expect(screen.getByText('versionListError')).toBeTruthy())
    replyOk = true
    fireEvent.click(screen.getByRole('button', { name: 'versionListRetry' }))
    await waitFor(() => expect(rows()).toHaveLength(3))
    expect(requests).toHaveLength(2)
  })

  it('treats an unreachable registry as the failure it is, not as a short list', async () => {
    reply = { ...RELEASES, reason: 'registry-unreachable' }
    render(<Harness />)
    fireEvent.focus(field())
    await waitFor(() => expect(screen.getByText('versionListError')).toBeTruthy())
    expect(rows()).toHaveLength(0)
  })
})

describe('the wiring', () => {
  it('describes the field as a combobox attached to a listbox', async () => {
    render(<Harness />)
    expect(field().getAttribute('aria-expanded')).toBe('false')
    expect(field().getAttribute('aria-controls')).toBeNull()
    await openList()
    expect(field().getAttribute('aria-expanded')).toBe('true')
    const listId = field().getAttribute('aria-controls') ?? ''
    expect(document.getElementById(listId)?.getAttribute('role')).toBe('listbox')
    expect(rows().every(row => row.getAttribute('id')?.startsWith(listId))).toBe(true)
    // Nothing in the box, so nothing is "selected" — and selection is about the
    // box value, not about whichever row the arrows last passed over.
    expect(rows().map(row => row.getAttribute('aria-selected'))).toEqual(['false', 'false', 'false'])
    type('3.0.0')
    expect(names()).toEqual(['3.0.0'])
    expect(rows()[0].getAttribute('aria-selected')).toBe('true')
  })

  it('keeps aria-controls pointing at something when the filter empties the list', async () => {
    render(<Harness initial='3.1.0' />)
    await openList()
    type('zzz')
    expect(rows()).toHaveLength(0)
    expect(document.getElementById(field().getAttribute('aria-controls') ?? '')).not.toBeNull()
  })

  it('closes on a mouse click and puts the version in the box', async () => {
    render(<Harness />)
    await openList()
    fireEvent.mouseDown(rows()[1])
    fireEvent.click(rows()[1])
    expect(field().value).toBe('3.0.0')
    expect(rows()).toHaveLength(0)
  })
})
