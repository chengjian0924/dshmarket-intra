/**
 * The version an e2e build lands as (tests/web/market-build.ts).
 *
 * Pinned here rather than left to the self-reload specs because the shape it
 * produces is a fact about npm and about the page's own version reading, not
 * about the browser — and both readings bit the internal line at once:
 *
 * 1. `base.split('.').map(Number)` on the prerelease `1.88.8-intra.1` gives
 *    NaN, `dsh plugin add` gets `dshmarket-1.88.NaN.tgz`, pnpm refuses it, and
 *    every case in those two specs dies at install with an error that says
 *    nothing about the version.
 * 2. Bumping only the tag (`1.88.8-intra.2`) installs, and then the banner the
 *    spec waits for never shows: the client compares `x.y.z` and ignores tags
 *    (compareMarketVersions, src/client/client-version.ts), so the new bundle
 *    reads as the version already running.
 *
 * Both are asserted below, so neither regresses quietly.
 */

import { describe, expect, it } from 'vitest'
import { compareMarketVersions } from '../src/client/client-version.ts'
import { compareVersions } from '../src/updates.ts'
import { nextVersion } from './web/market-build.ts'

describe('landBuild version (#1333)', () => {
  it('bumps the patch of a plain release', () => {
    expect(nextVersion('1.88.8', 1)).toBe('1.88.9')
    expect(nextVersion('1.88.8', 2)).toBe('1.88.10')
    expect(nextVersion('1.9.9', 3)).toBe('1.9.12')
  })

  it('keeps the prerelease tag it was given and moves the core above it', () => {
    // The intranet line is 1.88.8-intra.1. Dropping the tag jumps the build
    // onto plain releases; leaving the core alone leaves it invisible to the
    // page's x.y.z comparison.
    expect(nextVersion('1.88.8-intra.1', 1)).toBe('1.88.9-intra.1')
    expect(nextVersion('1.88.8-intra.1', 2)).toBe('1.88.10-intra.1')
    expect(nextVersion('1.88.8-rc.9', 1)).toBe('1.88.9-rc.9')
    expect(nextVersion('1.88.8-beta', 1)).toBe('1.88.9-beta')
  })

  it('drops build metadata, which no comparison can use', () => {
    expect(nextVersion('1.88.8+build7', 1)).toBe('1.88.9')
    expect(nextVersion('1.88.8-rc.1+build7', 1)).toBe('1.88.9-rc.1')
  })

  it('refuses to invent a version out of junk', () => {
    for (const bad of ['', '1.88', 'v1.88.8', '1.88.8.1', 'latest', '1.88.NaN']) {
      expect(() => nextVersion(bad, 1), bad).toThrow(/unrecognised market version/)
    }
  })

  it('lands above the base by both readings the market uses', () => {
    for (const base of ['1.88.8', '1.88.8-intra.1', '1.88.8-rc.1', '1.88.8-beta', '1.88.8+build7', '0.1.0']) {
      let previous = base
      for (const n of [1, 2, 3]) {
        const version = nextVersion(base, n)
        // Full semver, for the update check that offers the build.
        expect(compareVersions(version, previous), `${base} step ${String(n)}`).toBe(1)
        // Numeric x.y.z, for the page that has to notice the server is behind.
        expect(compareMarketVersions(version, previous), `${base} step ${String(n)} (core)`).toBe(1)
        previous = version
      }
    }
  })
})
