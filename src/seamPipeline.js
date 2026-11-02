// SPDX-License-Identifier: Apache-2.0
/**
 * The content-aware resize pipeline over `seamCarver.js`. DOM-free (the
 * worker engine runs it; so do the in-process runner and `resize`).
 *
 * A PLAN says what to do to the image:
 *
 *   { mode: 'resize', fw, fh }            width / height as fractions of the image's (0.5–1.5)
 *   { mode: 'remove', axis, keepSize }    carve seams through the MASK_REMOVE pixels until
 *                                         none are left, along 'x' (vertical seams) or 'y';
 *                                         keepSize inserts as many seams again afterwards
 *
 * It becomes one or two STAGES, each an axis plus the size that axis ends
 * at, as a fraction of the IMAGE's size along it (so the same stage
 * resizes a low-resolution proxy, a screen-sized copy and the full-resolution
 * original alike).
 * A stage is carved at the pipeline's (carve) resolution; its recorded seam
 * paths are then projected onto any target with `applySeams`.
 *
 * Carvers are cached per stage input: the first stage's carver serves every
 * width an interactive slider visits (shrink = drop its first k seams,
 * enlarge = duplicate them), so after the first render a slider drag only
 * re-projects.
 * A second stage (height after width, or the re-growth after a removal)
 * depends on the first stage's output size; only the carver for the most
 * recent one is kept.
 */
import {
  MASK_NONE, MASK_PROTECT, MASK_REMOVE,
  createSeamCarver, applySeams, transpose, transposeImage,
} from './seamCarver.js'

/**
 * Coverage (0–255) at or above which a pixel of a soft selection mask counts
 * as selected in `regionMask`: half, so a feathered edge counts up to its
 * midpoint.
 */
export const MASK_THRESHOLD = 128

/** Largest change per axis per Apply (quality falls apart beyond it). */
export const MAX_CHANGE = 0.5

/** Extra seams recorded past the ones a stage needs, so a projection onto another resolution rarely runs short. */
function seamMargin(k) {
  return Math.ceil(k * 0.1) + 2
}

/** Most seams a carver on a `size`-wide input may compute. */
function carverLimit(size) {
  const k = Math.floor(size * MAX_CHANGE)
  return Math.min(size - 1, k + seamMargin(k))
}

/** The stage list of a plan (before carving — a removal's size is found by carving). */
export function planStages(plan) {
  if (!plan) return []
  if (plan.mode === 'remove') {
    const axis = plan.axis === 'y' ? 'y' : 'x'
    const stages = [{ axis, remove: true }]
    if (plan.keepSize) stages.push({ axis, frac: 1 })
    return stages
  }
  const stages = []
  if (plan.fw !== 1) stages.push({ axis: 'x', frac: plan.fw })
  if (plan.fh !== 1) stages.push({ axis: 'y', frac: plan.fh })
  return stages
}

/** Size along `axis` of an image. */
const sizeAlong = (img, axis) => (axis === 'y' ? img.height : img.width)

/**
 * @param {object} args
 * @param {{data: Uint32Array, width: number, height: number}} args.image - the carve-resolution source (packed)
 * @param {Uint8Array|null} [args.mask] - MASK_* per pixel of `image`
 * @param {boolean} [args.forward=true]
 */
export function createPipeline({ image, mask = null, forward = true }) {
  const baseW = image.width, baseH = image.height
  // key → { carver, input: {img (axis-oriented), mask} }
  const carvers = new Map()

  const carverFor = (key, input, axis, inputMask, maxSeams = null) => {
    let entry = carvers.get(key)
    if (!entry) {
      // A later stage's input depends on the earlier stage's output size, so
      // a slider would leave one carver (~13 bytes per pixel) behind per
      // width it visits: keep only the newest per earlier stage.
      const parent = key.slice(0, key.lastIndexOf('|'))
      if (parent !== 'base') {
        for (const k of carvers.keys()) if (k.slice(0, k.lastIndexOf('|')) === parent) carvers.delete(k)
      }
      const img = axis === 'y' ? transposeImage(input) : input
      const msk = inputMask ? (axis === 'y' ? transpose(inputMask, input.width, input.height) : inputMask) : null
      entry = {
        carver: createSeamCarver(img, { mask: msk, forward, maxSeams: maxSeams ?? carverLimit(img.width) }),
        img,
        mask: msk,
      }
      carvers.set(key, entry)
    }
    return entry
  }

  /**
   * Advance `carver` to `n` seams in slices, yielding between them.
   * @returns {Promise<boolean>} false when `isStale()` said to stop
   */
  async function advanceTo(carver, n, ctx, until = null) {
    const target = Math.min(n, carver.limit)
    while (carver.count < target && !(until && until())) {
      if (ctx.isStale?.()) return false
      const t0 = Date.now()
      while (carver.count < target && !(until && until()) && Date.now() - t0 < 30) carver.advance(carver.count + 1)
      ctx.onSeams?.(carver.count)
      if (ctx.yieldNow && carver.count < target && !(until && until())) await ctx.yieldNow()
    }
    return !ctx.isStale?.()
  }

  /**
   * Carve what `plan` needs at the pipeline's resolution.
   *
   * @param {object} plan
   * @param {object} [ctx]
   * @param {() => boolean} [ctx.isStale] - checked between slices; true = give up (resolves null)
   * @param {() => Promise<void>} [ctx.yieldNow] - lets queued messages run between slices
   * @param {(fraction: number) => void} [ctx.onProgress]
   * @returns {Promise<Array<{axis, frac, seams}>|null>} the resolved stages, or null when
   *   stale. Throws `Error('too-large')` when a removal needs more than MAX_CHANGE.
   */
  async function prepare(plan, ctx = {}) {
    const specs = planStages(plan)
    const resolved = []
    let input = image
    let inputMask = mask
    let key = 'base'
    // Rough seam total for progress: resize stages know theirs up front; a removal is estimated from its mask.
    const estimate = specs.map((s) => {
      if (s.remove) return Math.max(1, Math.round(sizeAlong(image, s.axis) * 0.2))
      return Math.abs(Math.round(sizeAlong(image, s.axis) * s.frac) - sizeAlong(image, s.axis))
    })
    const total = Math.max(1, estimate.reduce((a, b) => a + b, 0))
    let doneBefore = 0

    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]
      key = `${key}|${spec.axis}:${input.width}x${input.height}`
      const imageSize = sizeAlong(image, spec.axis)
      const inSize = sizeAlong(input, spec.axis)
      // Growing back after a removal may need more than half the (shrunk) input.
      const growBack = !spec.remove && Math.round(imageSize * spec.frac) - inSize
      const entry = carverFor(key, input, spec.axis, inputMask,
        growBack > carverLimit(inSize) ? Math.min(inSize - 1, growBack + seamMargin(growBack)) : null)
      const { carver } = entry
      const onSeams = ctx.onProgress
        ? (count) => ctx.onProgress(Math.min(1, (doneBefore + Math.min(count, estimate[i])) / total))
        : undefined
      const stageCtx = { ...ctx, onSeams }

      let outSize, frac
      if (spec.remove) {
        const ok = await advanceTo(carver, carver.limit, stageCtx, () => carver.goneAt >= 0)
        if (!ok) return null
        // Two seams of slack: the rect is scaled to this resolution with floor/ceil,
        // so a selection that is exactly half the image (`removalAxis` accepts it)
        // can come out a hair wider here.
        if (carver.goneAt < 0 || carver.goneAt > Math.floor(imageSize * MAX_CHANGE) + 2) throw new Error('too-large')
        outSize = inSize - carver.goneAt
        frac = outSize / imageSize
      } else {
        // A re-growth (frac 1 after a removal) is exempt: it restores the image's own size.
        if (!(i > 0 && specs[i - 1].remove) && Math.abs(spec.frac - 1) > MAX_CHANGE + 1e-9) throw new Error('too-large')
        outSize = Math.round(imageSize * spec.frac)
        frac = spec.frac
        const k = Math.abs(outSize - inSize)
        if (k > carver.limit) throw new Error('too-large')
        const ok = await advanceTo(carver, k + seamMargin(k), stageCtx)
        if (!ok) return null
      }
      doneBefore += estimate[i]
      const seams = snapshot(carver.seams())
      resolved.push({ axis: spec.axis, frac, seams, remove: !!spec.remove })

      if (i < specs.length - 1) {
        // The next stage carves this stage's output.
        const out = applySeams(entry.img, seams, outSize, { carry: entry.mask ? [entry.mask] : [] })
        ;({ image: input, mask: inputMask } = stageOutput(out, spec.axis === 'y', entry.mask ? out.carried[0] : null, spec.remove))
      }
    }
    ctx.onProgress?.(1)
    return resolved
  }

  /**
   * Keep computing the first stage's seams in the background (so later
   * sizes render without waiting). Resolves when done or stale.
   */
  async function warm(plan, ctx) {
    const [first] = planStages(plan)
    if (!first || first.remove) return
    const entry = carverFor(`base|${first.axis}:${baseW}x${baseH}`, image, first.axis, mask)
    await advanceTo(entry.carver, entry.carver.limit, ctx)
  }

  return { prepare, warm, width: baseW, height: baseH }
}

/**
 * A stage's `applySeams` result back upright (a height stage ran on the
 * transpose), with the mask it carried ready for the next stage.
 */
function stageOutput(res, vertical, carriedMask, removed) {
  const image = vertical ? transposeImage(res.image) : res.image
  let mask = carriedMask && vertical ? transpose(carriedMask, res.image.width, res.image.height) : carriedMask
  // A removal has done its job; a later stage (the re-growth) must not chase leftovers.
  if (removed && mask) mask = mask.map((v) => (v === MASK_REMOVE ? MASK_NONE : v))
  return { image, mask }
}

/** Freeze a carver's seams (the carver keeps growing its own array). */
function snapshot({ paths, count, width, height }) {
  return { paths: paths.slice(0, count * height), count, width, height }
}

/**
 * Apply resolved stages to a target image (any resolution of the same picture).
 *
 * @param {{data: Uint32Array, width: number, height: number}} target
 * @param {Array<{axis, frac, seams, remove}>} stages - from `prepare`
 * @param {object} [opts]
 * @param {Uint8Array|null} [opts.mask] - the selection's MASK_* plane at the TARGET's
 *   size (see `regionMask`): keeps a removal complete and a protected region
 *   intact when the stages were carved at another resolution
 * @returns {{data: Uint32Array, width: number, height: number}}
 */
export function projectStages(target, stages, { mask = null } = {}) {
  const origW = target.width, origH = target.height
  let img = target
  // The selection mask at the TARGET's size, carried through the stages like the pixels.
  let msk = mask
  for (let si = 0; si < stages.length; si++) {
    const stage = stages[si]
    const orig = stage.axis === 'y' ? origH : origW
    const newSize = Math.max(1, Math.round(orig * stage.frac))
    const vertical = stage.axis === 'y'
    const more = si < stages.length - 1 // only a later stage reads the carried mask
    const t = vertical ? transposeImage(img) : img
    const tMask = msk ? (vertical ? transpose(msk, img.width, img.height) : msk) : null
    const carry = tMask && more ? [tMask] : []
    const res = applySeams(t, stage.seams, newSize, { carry, mask: tMask })
    ;({ image: img, mask: msk } = stageOutput(res, vertical, carry.length ? res.carried[0] : null, stage.remove))
  }
  return img === target ? { data: new Uint32Array(target.data), width: origW, height: origH } : img
}

/**
 * Area-average downscale of a packed image to `w × h` (alpha-weighted
 * colour), for the preview proxy and the carve-resolution source. Returns
 * the input itself when the size is unchanged.
 */
export function downsample(img, w, h) {
  const { width: W, height: H, data } = img
  if (w === W && h === H) return img
  const out = new Uint32Array(w * h)
  const sx = W / w, sy = H / h
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.min(H, Math.floor((y + 1) * sy)))
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.min(W, Math.floor((x + 1) * sx)))
      let r = 0, g = 0, b = 0, a = 0, n = 0
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const v = data[yy * W + xx], al = v >>> 24
          r += (v & 255) * al; g += ((v >>> 8) & 255) * al; b += ((v >>> 16) & 255) * al; a += al; n++
        }
      }
      out[y * w + x] = a === 0 ? 0 : (((Math.round(a / n) << 24) | (Math.round(b / a) << 16) | (Math.round(g / a) << 8) | Math.round(r / a)) >>> 0)
    }
  }
  return { data: out, width: w, height: h }
}

/** Dimensions scaled down (never up) to at most `maxPixels`. */
export function fitPixels(width, height, maxPixels) {
  if (width * height <= maxPixels) return { width, height }
  const s = Math.sqrt(maxPixels / (width * height))
  return { width: Math.max(1, Math.floor(width * s)), height: Math.max(1, Math.floor(height * s)) }
}

/**
 * A selection as a MASK_* plane at `width × height`. `region` is given in
 * `fromW × fromH` pixels as `{x, y, w, h, mask?}`, where `mask` is an
 * optional coverage image `{data, width, height}` (0–255 per pixel) stretched
 * over the rect — a free-form selection. At the same size or larger, a pixel
 * is in the selection where the coverage at its centre reaches
 * `MASK_THRESHOLD` (half), so a feathered edge counts up to its midpoint.
 * Along an axis it scales DOWN, a pixel is in the selection where any
 * coverage in its footprint reaches the threshold, so a thin selection never
 * vanishes from a proxy (and a proxy carve removes at least as much as the
 * full-size projection needs). `mode` is 'protect' or 'remove'.
 * Null without a region or a mode, or when the region covers no pixel.
 *
 * Because it rasterises at any size, the same selection can be handed to a
 * carver at proxy resolution and to `projectStages` at the target's.
 */
export function regionMask(region, mode, fromW, fromH, width, height) {
  if (!region || !mode) return null
  const value = mode === 'remove' ? MASK_REMOVE : MASK_PROTECT
  const sx = width / fromW, sy = height / fromH
  const x0 = Math.max(0, Math.floor(region.x * sx)), y0 = Math.max(0, Math.floor(region.y * sy))
  const x1 = Math.min(width, Math.ceil((region.x + region.w) * sx)), y1 = Math.min(height, Math.ceil((region.y + region.h) * sy))
  if (x1 <= x0 || y1 <= y0) return null
  const out = new Uint8Array(width * height)
  const cov = region.mask
  if (!cov) {
    for (let y = y0; y < y1; y++) out.fill(value, y * width + x0, y * width + x1)
    return out
  }
  /**
   * Target pixel i → the coverage pixels [lo[i], hi[i]) it reads along one
   * axis: the one under its centre, or (scaling down) all under its footprint.
   */
  const spans = (i0, i1, s, origin, extent, n) => {
    const lo = new Int32Array(i1 - i0), hi = new Int32Array(i1 - i0)
    const k = n / extent // coverage pixels per `from` pixel
    const clamp = (c) => Math.min(n - 1, Math.max(0, c))
    for (let i = i0; i < i1; i++) {
      if (s >= 1) {
        lo[i - i0] = clamp(Math.floor(((i + 0.5) / s - origin) * k))
        hi[i - i0] = lo[i - i0] + 1
      } else {
        lo[i - i0] = clamp(Math.floor((i / s - origin) * k))
        hi[i - i0] = Math.max(lo[i - i0] + 1, Math.min(n, Math.ceil(((i + 1) / s - origin) * k)))
      }
    }
    return { lo, hi }
  }
  const cols = spans(x0, x1, sx, region.x, region.w, cov.width)
  const rows = spans(y0, y1, sy, region.y, region.h, cov.height)
  // Per target row: which coverage columns are selected in any of its coverage
  // rows, as prefix sums (reused while consecutive rows read the same ones).
  const hits = new Int32Array(cov.width + 1)
  let any = false
  let pr0 = -1, pr1 = -1
  for (let Y = y0; Y < y1; Y++) {
    const r0 = rows.lo[Y - y0], r1 = rows.hi[Y - y0]
    if (r0 !== pr0 || r1 !== pr1) {
      pr0 = r0; pr1 = r1
      for (let c = 0; c < cov.width; c++) {
        let hit = 0
        for (let r = r0; r < r1 && !hit; r++) if (cov.data[r * cov.width + c] >= MASK_THRESHOLD) hit = 1
        hits[c + 1] = hits[c] + hit
      }
    }
    if (hits[cov.width] === 0) continue
    const o = Y * width
    for (let X = x0; X < x1; X++) {
      if (hits[cols.hi[X - x0]] > hits[cols.lo[X - x0]]) { out[o + X] = value; any = true }
    }
  }
  return any ? out : null
}
