/**
 * The deciding parts of "switch this installed plugin to another version".
 *
 * Kept out of the dialog because they are the only place in this flow where a
 * wrong answer costs the user a downgrade they did not ask for: which row is
 * older, and whether the plugin on disk is a registry install at all. Both are
 * worth naming, unit-testing, and reading without scrolling through 800 lines
 * of modal markup.
 */

/** Specs that name something on the machine instead of a release on a registry. */
const NON_REGISTRY_SPEC = /^(?:file:|link:|workspace:|catalog:|git:|git\+|github:|github>|bitbucket:|gitlab:|https?:|ssh:|\/|~\/|\.\/)/iu

/**
 * Order two release strings the way the market means it.
 *
 * This is a *direction* test for one user choice against one installed number,
 * not a semver implementation: dotted numeric cores, and a prerelease tag
 * making a release older than the same core without one (`1.2.3-beta` <
 * `1.2.3`). Anything it cannot read as numbers falls back to plain string
 * comparison, which is stable enough to keep two different values from
 * registering as equal — the one case that must not silently flip a button.
 */
export function compareRelease(a: string, b: string): number {
  const left = splitRelease(a)
  const right = splitRelease(b)
  if (left.numeric && right.numeric) {
    // Short cores are zero-padded, so `1.2` and `1.2.0` are the same release —
    // the market's own rows can show either spelling.
    const length = Math.max(left.core.length, right.core.length)
    for (let index = 0; index < length; index += 1) {
      const x = left.core[index] ?? 0
      const y = right.core[index] ?? 0
      if (x !== y) return x < y ? -1 : 1
    }
    if (left.tag === right.tag) return 0
    if (left.tag === '') return 1
    if (right.tag === '') return -1
    return left.tag < right.tag ? -1 : 1
  }
  if (!left.numeric && !right.numeric) return a === b ? 0 : (a < b ? -1 : 1)
  // One side reads as a release and the other does not (a branch, a commit):
  // they are different things, and saying so beats calling them equal.
  return left.numeric ? 1 : -1
}

/** Numeric core plus the first prerelease/build tag, and whether it read as numbers. */
function splitRelease(value: string): { core: number[]; tag: string; numeric: boolean } {
  const raw = value.trim().replace(/^v/iu, '')
  const [head = '', ...rest] = raw.split(/[-+]/u)
  const parts = head.split('.').map(part => Number.parseInt(part, 10))
  const numeric = parts.length > 0 && parts.every(part => Number.isFinite(part))
  return { core: numeric ? parts : [], tag: rest.join('-'), numeric }
}

/** Which way one release sits relative to the version that is installed. */
export type SwitchDirection = 'same' | 'up' | 'down' | 'unknown'

export function switchDirection(target: string, current: string | null): SwitchDirection {
  const want = target.trim()
  const have = current === null ? '' : current.trim()
  if (want === '') return 'unknown'
  if (have === '') return 'up'
  if (want === have) return 'same'
  const order = compareRelease(want, have)
  if (order === 0) return 'same'
  return order < 0 ? 'down' : 'up'
}

/**
 * The version an install spec points at, when it points at exactly one.
 *
 * A range (`^1.0.0`) does: its lower bound is what npm resolved at install
 * time and what the row shows. `>=1 <2` names two bounds, so it answers with
 * null rather than guessing which half the user is standing on.
 */
export function releaseFromSpec(spec: string | null | undefined): string | null {
  if (spec === undefined || spec === null) return null
  const raw = spec.trim()
  if (raw === '') return null
  // `npm:other-pkg@1.2.3` — the alias target's version, if the spec carries one.
  const source = raw.startsWith('npm:') ? raw.slice(4) : raw
  const at = source.lastIndexOf('@')
  const tail = at > 0 ? source.slice(at + 1) : source
  // A range pins a floor, and that floor is the release installed: `^1.0.0`
  // means 1.0.0 is on disk. Operators only come off the front, so a range with
  // two bounds keeps its space and is rejected below instead of guessed at.
  const candidate = tail.replace(/^(?:>=|<=|\^|~|>|<|=|\bus\b|\bv)/iu, '')
  if (/^\d[^\s|<>=^~]*$/u.test(candidate)) return candidate
  return null
}

export interface SwitchEligibility {
  /** The profile's install spec for this plugin (`installed` map value). */
  spec: string | undefined
  /** `kind` from the update check: `npm` | `github` | `linked` | `generation`. */
  kind?: string
  /** The catalog entry's npm package name, if it has one. */
  npmName: string | null | undefined
  /** An organization pin is in force for this plugin. */
  pinned: boolean
}

/**
 * Whether a version list is something this plugin could actually be switched
 * with. Every no here is a control that would lie: a git checkout, a linked
 * working copy, or a bundle-carried plugin has no releases to pick, and an
 * organization pin is not the user's choice to overrule from a dialog.
 */
export function canSwitchInstalledVersion({ spec, kind, npmName, pinned }: SwitchEligibility): boolean {
  if (pinned) return false
  if (spec === undefined || NON_REGISTRY_SPEC.test(spec)) return false
  if (kind !== undefined && kind !== 'npm') return false
  const name = typeof npmName === 'string' ? npmName.trim() : ''
  return name !== ''
}
