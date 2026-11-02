// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect } from 'vitest'
import { clampFrac, pxAt, fracsForAspect, matchingAspect, removalAxis, MIN_FRAC, MAX_FRAC } from './seamSizing.js'

describe('seamSizing', () => {
  it('clampFrac keeps a fraction inside ±50 %', () => {
    expect(clampFrac(0.2)).toBe(MIN_FRAC)
    expect(clampFrac(3)).toBe(MAX_FRAC)
    expect(clampFrac(0.8234)).toBe(0.823)
    expect(clampFrac(NaN)).toBe(1)
  })

  it('3:2 → 1:1 shrinks the width', () => {
    const f = fracsForAspect(3000, 2000, 1 / 1)
    expect(f.fh).toBe(1)
    expect(pxAt(3000, f.fw)).toBe(2000) // exactly square, not 2001 × 2000
    expect(matchingAspect(3000, 2000, f.fw, f.fh)).toBe('1:1')
  })

  it('a portrait target shrinks the height of a wide image only when that fits, else grows the other axis', () => {
    // 16:9 → 9:16 needs a 68 % cut: neither shrink nor grow stays within 50 %.
    expect(fracsForAspect(1600, 900, 9 / 16)).toBeNull()
    // 3:2 → 3:4: shrinking the width to 50 % fits exactly.
    expect(fracsForAspect(1500, 1000, 3 / 4)).toEqual({ fw: 0.5, fh: 1 })
    // …and so does a 3:2 whose pixels aren't exactly 3:2 (2048 × 1365 needs 49.99 %).
    expect(fracsForAspect(2048, 1365, 3 / 4)).toEqual({ fw: 0.5, fh: 1 })
    // 1:1 → 16:9: shrink height to 56 %.
    expect(fracsForAspect(1000, 1000, 16 / 9)).toEqual({ fw: 1, fh: 0.563 })
  })

  it('lands on the exact ratio at any size', () => {
    for (const [w, h, rw, rh] of [[6000, 4000, 1, 1], [1080, 1920, 1, 1], [6000, 4000, 4, 5], [4032, 3024, 16, 9]]) {
      const f = fracsForAspect(w, h, rw / rh)
      expect(Math.abs(pxAt(w, f.fw) / pxAt(h, f.fh) - rw / rh)).toBeLessThan(1 / Math.min(w, h))
    }
  })

  it('a size that is only close to the ratio still gets the one-axis adjustment', () => {
    const f = fracsForAspect(3000, 1990, 3 / 2)
    expect(f).not.toEqual({ fw: 1, fh: 1 })
    expect(pxAt(3000, f.fw) / pxAt(1990, f.fh)).toBeCloseTo(1.5, 3)
  })

  it('the current ratio is a no-op', () => {
    expect(fracsForAspect(1200, 1200, 1 / 1)).toEqual({ fw: 1, fh: 1 })
  })

  it('removalAxis carves along the selection’s short side and checks the cap', () => {
    expect(removalAxis({ x: 0, y: 0, w: 30, h: 80 }, 200, 100)).toEqual({ axis: 'x', seams: 30, fits: true })
    expect(removalAxis({ x: 0, y: 0, w: 150, h: 60 }, 200, 100)).toEqual({ axis: 'y', seams: 60, fits: false })
    expect(removalAxis(null, 1, 1)).toBeNull()
  })
})
