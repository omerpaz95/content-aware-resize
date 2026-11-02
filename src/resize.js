// SPDX-License-Identifier: Apache-2.0
/**
 * The high-level API: one call from RGBA pixels (an `ImageData`, or anything
 * shaped like one) to resized RGBA pixels. Built on `seamPipeline.js`, so it
 * can carve a smaller proxy of a big image and project the seams onto the
 * full-resolution pixels (`maxCarvePixels`).
 */
import { packImage, MASK_NONE, MASK_PROTECT, MASK_REMOVE } from './seamCarver.js'
import { createPipeline, projectStages, downsample, fitPixels } from './seamPipeline.js'
import { removalAxis } from './seamSizing.js'

/** Throws the documented TypeError unless `image` is `{data, width, height}` RGBA pixels. */
function checkImage(image) {
  const { data, width, height } = image ?? {}
  if (!data || !(width > 0) || !(height > 0) || data.length < width * height * 4) {
    throw new TypeError('content-aware-resize: expected {data: Uint8ClampedArray, width, height} RGBA pixels')
  }
}

/** Throws unless `mask` is null or has one entry per pixel of a `W × H` image. */
function checkMask(mask, W, H) {
  if (mask && mask.length !== W * H) throw new TypeError('content-aware-resize: mask must have one entry per pixel')
}

/** `{data: Uint8ClampedArray, width, height}` → packed pixels, copying only when the bytes can't be viewed as 32-bit words. */
function toPacked(image) {
  checkImage(image)
  const { data, width, height } = image
  const bytes = data.byteOffset % 4 === 0 ? data : new Uint8ClampedArray(data)
  return packImage({ data: bytes, width, height })
}

/** Packed pixels → an `ImageData` where the constructor exists (browsers, workers), else a plain `{data, width, height}`. */
function toImageData(img) {
  const data = new Uint8ClampedArray(img.data.buffer, img.data.byteOffset, img.width * img.height * 4)
  if (typeof ImageData === 'function') return new ImageData(data, img.width, img.height)
  return { data, width: img.width, height: img.height }
}

function abortError() {
  if (typeof DOMException === 'function') return new DOMException('The operation was aborted.', 'AbortError')
  const e = new Error('The operation was aborted.')
  e.name = 'AbortError'
  return e
}

/**
 * A MASK_* plane scaled down from `W × H` to `w × h`, conservatively: a
 * pixel takes the strongest value anywhere in its footprint (MASK_REMOVE,
 * then MASK_PROTECT), so a thin object or a thin protected line never
 * vanishes from the smaller plane. The proxy then carves at least as many
 * seams as the full-size removal needs.
 */
function scaleMask(mask, W, H, w, h) {
  if (!mask || (w === W && h === H)) return mask
  const rank = (v) => (v === MASK_REMOVE ? 2 : v === MASK_PROTECT ? 1 : 0)
  const out = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * H) / h), y1 = Math.max(y0 + 1, Math.min(H, Math.ceil(((y + 1) * H) / h)))
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * W) / w), x1 = Math.max(x0 + 1, Math.min(W, Math.ceil(((x + 1) * W) / w)))
      let best = MASK_NONE
      for (let yy = y0; yy < y1 && best !== MASK_REMOVE; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const v = mask[yy * W + xx]
          if (rank(v) > rank(best)) { best = v; if (best === MASK_REMOVE) break }
        }
      }
      out[y * w + x] = best
    }
  }
  return out
}

/** Bounding box `{x, y, w, h}` of the MASK_REMOVE pixels, or null. */
function removeBox(mask, W, H) {
  let x0 = W, y0 = H, x1 = -1, y1 = -1
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (mask[y * W + x] !== MASK_REMOVE) continue
      if (x < x0) x0 = x
      if (x > x1) x1 = x
      if (y < y0) y0 = y
      if (y > y1) y1 = y
    }
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 }
}

/** Carve `plan` on `image` (see `resize` for the options). */
async function run(image, mask, plan, { maxCarvePixels = Infinity, onProgress, signal } = {}) {
  if (signal?.aborted) throw abortError()
  const packed = toPacked(image)
  const { width: W, height: H } = packed
  checkMask(mask, W, H)
  const size = fitPixels(W, H, maxCarvePixels)
  const carveImage = downsample(packed, size.width, size.height)
  const pipeline = createPipeline({ image: carveImage, mask: scaleMask(mask, W, H, size.width, size.height) })
  let stages
  try {
    stages = await pipeline.prepare(plan, {
      isStale: () => !!signal?.aborted,
      // Yield between slices only when someone can abort; otherwise run straight through.
      yieldNow: signal ? () => new Promise((resolve) => setTimeout(resolve, 0)) : undefined,
      onProgress,
    })
  } catch (e) {
    if (e?.message === 'too-large') {
      const err = new RangeError('content-aware-resize: the change exceeds MAX_CHANGE (±50 %) along an axis')
      err.code = 'too-large'
      throw err
    }
    throw e
  }
  // An abort that arrived while the last slice ran still wins.
  if (!stages || signal?.aborted) throw abortError()
  return toImageData(projectStages(packed, stages, { mask }))
}

/**
 * Resize an image content-aware: seams of least importance are removed
 * (shrink) or duplicated (enlarge) until it is `width × height`.
 *
 * @param {{data: Uint8ClampedArray, width: number, height: number}} image - RGBA pixels (e.g. an ImageData)
 * @param {object} opts
 * @param {number} [opts.width] - target width (default: unchanged), within ±50 % of the original
 * @param {number} [opts.height] - target height (default: unchanged), within ±50 % of the original
 * @param {Uint8Array|null} [opts.mask] - MASK_* per pixel: MASK_PROTECT keeps pixels, MASK_REMOVE sends seams through them first
 * @param {number} [opts.maxCarvePixels=Infinity] - carve on a downscaled copy of at most this many
 *   pixels and project its seams onto the full image (much faster on big images)
 * @param {(fraction: number) => void} [opts.onProgress]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<ImageData|{data: Uint8ClampedArray, width: number, height: number}>}
 *   an `ImageData` where that constructor exists, else a plain object of the same shape
 */
export async function resize(image, { width, height, mask = null, ...opts } = {}) {
  checkImage(image)
  const tw = width ?? image.width
  const th = height ?? image.height
  return run(image, mask, { mode: 'resize', fw: tw / image.width, fh: th / image.height }, opts)
}

/**
 * Remove an object: carve seams through the MASK_REMOVE pixels until none
 * are left (the image gets narrower or shorter by about the object's size),
 * then optionally insert as many seams again to restore the original size.
 *
 * @param {{data: Uint8ClampedArray, width: number, height: number}} image - RGBA pixels
 * @param {Uint8Array} mask - MASK_* per pixel; MASK_REMOVE marks the object, MASK_PROTECT what must stay
 * @param {object} [opts]
 * @param {'x'|'y'} [opts.axis] - 'x' = vertical seams (narrower), 'y' = horizontal seams (shorter);
 *   default: across the object's shorter side, which needs fewer seams
 * @param {boolean} [opts.keepSize=false] - grow back to the original size afterwards
 * @param {number} [opts.maxCarvePixels=Infinity]
 * @param {(fraction: number) => void} [opts.onProgress]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<ImageData|{data: Uint8ClampedArray, width: number, height: number}>}
 */
export async function removeObject(image, mask, { axis, keepSize = false, ...opts } = {}) {
  checkImage(image)
  checkMask(mask, image.width, image.height)
  const box = mask ? removeBox(mask, image.width, image.height) : null
  if (!box) return run(image, mask, { mode: 'resize', fw: 1, fh: 1 }, opts)
  const chosen = axis ?? removalAxis(box, image.width, image.height).axis
  return run(image, mask, { mode: 'remove', axis: chosen, keepSize }, opts)
}
