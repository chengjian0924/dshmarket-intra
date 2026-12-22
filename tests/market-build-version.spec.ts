/**
 * The version an e2e build lands as (tests/web/market-build.ts).
 *
 * Pinned here rather than left to the self-reload specs because the shape it
 * produces is a fact about npm, not about the browser: hand `dsh plugin add`
 * `dshmarket-1.88.NaN.tgz` and every case in those two specs dies at once, with
 * errors that say nothing about the version. That is what happened to the
 * internal line — its version is a prerelease (`1.88.8-intra.1`), and the patch
 * arithmetic that read `Number('8-intra')` produced NaN.
 */

import { describe, expect, it } from 'vitest'
import { compareVersions } from '../src/updates.ts'
import { nextVersion } from './web/market-build.ts'

describe('landBuild version (#1333)', () => {
  it('bumps the patch of a plain release', () => {
    expect(nextVersion('1.88.8', 1)).toBe('1.88.9')
    expect(nextVersion('1.88.8', 2)).toBe('1.88.10')
    expect(nextVersion('1.9.9', 3)).toBe('1.9.12')
  })

  it('stays inside the prerelease channel it was given', () => {
    // The intranet line is 1.88.8-intra.1. A patch-only bump turns it into
    // NaN, and dropping the tag jumps to a release that no longer represents
    // the build under test.
    expect(nextVersion('1.88.8-intra.1', 1)).toBe('1.88.8-intra.2')
    expect(nextVersion('1.88.8-intra.1', 2)).toBe('1.88.8-intra.3')
    expect(nextVersion('1.88.8-rc.9', 1)).toBe('1.88.8-rc.10')
  })

  it('gives a tag with no number one', () => {
    expect(nextVersion('1.88.8-beta', 1)).toBe('1.88.8-beta.1')
  })

  it('drops build metadata, which no comparison can use', () => {
    expect(nextVersion('1.88.8+build7', 1)).toBe('1.88.9')
    expect(nextVersion('1.88.8-rc.1+build7', 1)).toBe('1.88.8-rc.2')
  })

  it('refuses to invent a version out of junk', () => {
    for (const bad of ['', '1.88', 'v1.88.8', '1.88.8.1', 'latest']) {
      expect(() => nextVersion(bad, 1), bad).toThrow(/unrecognised market version/)
    }
  })

  it('lands above the base, and above the previous build, for every shape', () => {
    for (const base of ['1.88.8', '1.88.8-intra.1', '1.88.8-rc.1', '1.88.8-beta', '0.1.0']) {
      let previous = base
      for (const n of [1, 2, 3]) {
        const version = nextVersion(base, n)
        expect(compareVersions(version, previous), `${base} step ${String(n)}`).toBe(1)
        previous = version
      }
    }
  })
})
