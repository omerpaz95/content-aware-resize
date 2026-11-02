// SPDX-License-Identifier: Apache-2.0
/**
 * Size maths for content-aware resizing. Pure.
 *
 * Sizes are fractions of the image's width / height, capped at
 * ±MAX_CHANGE per carve. An aspect preset resolves to the smallest change
 * that reaches it: shrink the axis that is too long when that stays within
 * the cap (carving away is cleaner than inserting), else grow the other one.
 */
import { MAX_CHANGE } from './seamPipeline.js'

export const MIN_FRAC = 1 - MAX_CHANGE
export const MAX_FRAC = 1 + MAX_CHANGE

/** Numeric ratio (width / height) of a "W:H" label; 1 when unreadable. */
export function ratioForLabel(label) {
  const [w, h] = String(label).split(':').map(Number)
  return w > 0 && h > 0 ? w / h : 1
}

/** Common aspect ratios, as `{ id, label, ratio }`. */
export const ASPECT_PRESETS = ['1:1', '4:5', '3:4', '3:2', '16:9', '9:16']
  .map((label) => ({ id: label, label, ratio: ratioForLabel(label) }))

/** A fraction clamped to the cap and rounded to 0.1 %. */
export function clampFrac(f) {
  if (!Number.isFinite(f)) return 1
  return Math.round(Math.min(MAX_FRAC, Math.max(MIN_FRAC, f)) * 1000) / 1000
}

/** Pixel size of `size` at `frac`. */
export const pxAt = (size, frac) => Math.max(1, Math.round(size * frac))

/**
 * The fractions that turn a `width × height` image into aspect `r` (width /
 * height), or null when neither shrinking nor growing one axis within the
 * cap gets there.
 */
export function fracsForAspect(width, height, r) {
  const a = width / height
  // Already there to the pixel (not merely close: 3000 × 1990 is not 3:2).
  if (Math.round(height * r) === width || Math.round(width / r) === height) return { fw: 1, fh: 1 }
  // A hair of slack: pixel sizes rarely give an exact 3:2, and 3:2 → 3:4 is exactly the cap.
  const ok = (f) => f >= MIN_FRAC - 0.002 && f <= MAX_FRAC + 0.002
  // Too wide → narrower, or taller; too tall → shorter, or wider. Each is
  // the exact pixel count over the size (not rounded to 0.1 % like
  // `clampFrac`), so `pxAt` lands on the ratio: 1:1 of 3000 × 2000 is 2000 wide, not 2001.
  const narrower = { fw: Math.round(height * r) / width, fh: 1 }
  const shorter = { fw: 1, fh: Math.round(width / r) / height }
  const [shrink, grow] = r < a ? [narrower, shorter] : [shorter, narrower]
  for (const c of [shrink, grow]) {
    if (ok(c.fw) && ok(c.fh)) return { fw: Math.min(MAX_FRAC, Math.max(MIN_FRAC, c.fw)), fh: Math.min(MAX_FRAC, Math.max(MIN_FRAC, c.fh)) }
  }
  return null
}

/** The preset the current target matches (within 0.5 %), or null. */
export function matchingAspect(width, height, fw, fh) {
  const r = pxAt(width, fw) / pxAt(height, fh)
  return ASPECT_PRESETS.find((p) => Math.abs(r - p.ratio) / p.ratio < 0.005)?.id ?? null
}

/**
 * Which way to carve a removal: along the rect's short side (fewer seams),
 * and whether that fits the cap. `rect` and the size are in the same pixels.
 */
export function removalAxis(rect, width, height) {
  if (!rect) return null
  const axis = rect.w <= rect.h ? 'x' : 'y'
  const seams = axis === 'x' ? rect.w : rect.h
  const size = axis === 'x' ? width : height
  return { axis, seams, fits: seams <= Math.floor(size * MAX_CHANGE) }
}
