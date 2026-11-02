// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect, afterEach } from 'vitest'
import { resize, removeObject } from './resize.js'
import { carve, packImage, MASK_PROTECT, MASK_REMOVE } from './seamCarver.js'
import { regionMask } from './seamPipeline.js'

/** Deterministic photo-like RGBA bytes, with an optional speckled object (only 20 / 240). */
function photo(width, height, rect = null) {
  let seed = 7
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let v = 110 + Math.round(30 * Math.sin(x / 9) + 20 * Math.cos(y / 7) + rnd() * 6)
    if (rect && x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h) v = rnd() < 0.5 ? 20 : 240
    data.set([v, v, v, 255], (y * width + x) * 4)
  }
  return { data, width, height }
}

const objectPixels = ({ data }) => {
  let n = 0
  for (let i = 0; i < data.length; i += 4) if (data[i] === 20 || data[i] === 240) n++
  return n
}

describe('resize', () => {
  afterEach(() => { delete globalThis.ImageData })

  it('at full resolution gives exactly the one-shot carve (width, then height)', async () => {
    const img = photo(60, 40)
    const out = await resize(img, { width: 45, height: 32 })
    expect([out.width, out.height]).toEqual([45, 32])
    const ref = carve({ image: packImage(photo(60, 40)), targetW: 45, targetH: 32 }).image
    expect(Array.from(new Uint32Array(out.data.buffer, out.data.byteOffset, 45 * 32))).toEqual(Array.from(ref.data))
  })

  it('never modifies its input', async () => {
    const img = photo(30, 20)
    const before = Array.from(img.data)
    await resize(img, { width: 40 })
    expect(Array.from(img.data)).toEqual(before)
  })

  it('enlarges, and keeps a dimension that is not given', async () => {
    const out = await resize(photo(40, 30), { width: 52 })
    expect([out.width, out.height]).toEqual([52, 30])
    expect(out.data).toHaveLength(52 * 30 * 4)
  })

  it('with maxCarvePixels carves a proxy and still lands on the exact target size', async () => {
    const out = await resize(photo(300, 200), { width: 210, height: 230, maxCarvePixels: 10_000 })
    expect([out.width, out.height]).toEqual([210, 230])
  })

  it('a protect mask keeps an object whole through a 50 % shrink, also via a proxy', async () => {
    const rect = { x: 30, y: 20, w: 60, h: 40 }
    const img = photo(200, 100, rect)
    const mask = regionMask(rect, 'protect', 200, 100, 200, 100)
    for (const maxCarvePixels of [Infinity, 5_000]) {
      const out = await resize(img, { width: 100, mask, maxCarvePixels })
      expect(out.width).toBe(100)
      expect(objectPixels(out)).toBe(60 * 40)
    }
  })

  it('reports progress up to 1', async () => {
    const seen = []
    await resize(photo(60, 40), { width: 40, onProgress: (f) => seen.push(f) })
    expect(seen.length).toBeGreaterThan(0)
    expect(seen[seen.length - 1]).toBe(1)
  })

  it('refuses more than ±50 % per axis with a RangeError', async () => {
    await expect(resize(photo(40, 20), { width: 10 })).rejects.toMatchObject({ name: 'RangeError', code: 'too-large' })
  })

  it('stops when its signal aborts', async () => {
    // Aborted mid-carve (from a progress callback)…
    const controller = new AbortController()
    const mid = resize(photo(400, 300), { width: 220, signal: controller.signal, onProgress: () => controller.abort() })
    await expect(mid).rejects.toMatchObject({ name: 'AbortError' })
    // …after the call…
    const late = new AbortController()
    const running = resize(photo(400, 300), { width: 220, signal: late.signal })
    late.abort()
    await expect(running).rejects.toMatchObject({ name: 'AbortError' })
    // …or before it.
    await expect(resize(photo(10, 10), { width: 8, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('accepts pixels at any byte offset and validates its input', async () => {
    const img = photo(20, 10)
    const buffer = new ArrayBuffer(img.data.length + 1)
    const shifted = new Uint8ClampedArray(buffer, 1, img.data.length)
    shifted.set(img.data)
    const out = await resize({ data: shifted, width: 20, height: 10 }, { width: 16 })
    expect(out.width).toBe(16)
    await expect(resize({ data: new Uint8ClampedArray(4), width: 2, height: 2 }, { width: 1 })).rejects.toThrow(TypeError)
  })

  it('returns an ImageData where the constructor exists', async () => {
    globalThis.ImageData = class ImageData {
      constructor(data, width, height) { Object.assign(this, { data, width, height }) }
    }
    const out = await resize(photo(20, 10), { width: 15 })
    expect(out).toBeInstanceOf(globalThis.ImageData)
    expect(out.width).toBe(15)
  })
})

describe('removeObject', () => {
  it('carves a tall object away with vertical seams, or grows back with keepSize', async () => {
    const rect = { x: 50, y: 10, w: 12, h: 60 }
    const img = photo(160, 80, rect)
    const mask = regionMask(rect, 'remove', 160, 80, 160, 80)
    const out = await removeObject(img, mask)
    expect([out.width, out.height]).toEqual([148, 80])
    expect(objectPixels(out)).toBe(0)
    const kept = await removeObject(img, mask, { keepSize: true })
    expect([kept.width, kept.height]).toEqual([160, 80])
    expect(objectPixels(kept)).toBe(0)
  })

  it('picks horizontal seams for a wide object, and works through a proxy', async () => {
    const rect = { x: 20, y: 40, w: 100, h: 10 }
    const img = photo(160, 120, rect)
    const mask = regionMask(rect, 'remove', 160, 120, 160, 120)
    const out = await removeObject(img, mask, { maxCarvePixels: 6_000 })
    expect(out.width).toBe(160)
    expect(out.height).toBeLessThan(120)
    expect(objectPixels(out)).toBe(0)
  })

  it('leaves the image as it is when the mask marks nothing for removal', async () => {
    const img = photo(30, 20)
    const mask = new Uint8Array(30 * 20).fill(MASK_PROTECT)
    const out = await removeObject(img, mask)
    expect(Array.from(out.data)).toEqual(Array.from(img.data))
  })

  it('refuses an object wider than half the image along both axes', async () => {
    const mask = new Uint8Array(40 * 40)
    for (let y = 0; y < 30; y++) mask.fill(MASK_REMOVE, y * 40, y * 40 + 30)
    await expect(removeObject(photo(40, 40), mask)).rejects.toMatchObject({ code: 'too-large' })
  })
})

describe('removeObject through a proxy (maxCarvePixels)', () => {
  // The proxy's mask used to be sampled nearest-neighbour, so a thin object
  // could vanish from it (nothing removed) or come out narrower (a column
  // of the object left in every row) — while the call still succeeded.
  it('removes a 1- or 3-pixel-wide object completely', async () => {
    for (const w of [1, 3]) {
      const rect = { x: 100, y: 0, w, h: 400 }
      const img = photo(400, 400, rect)
      const mask = regionMask(rect, 'remove', 400, 400, 400, 400)
      const out = await removeObject(img, mask, { axis: 'x', maxCarvePixels: 40_000 })
      expect(out.width).toBeLessThan(400)
      expect(objectPixels(out)).toBe(0)
    }
  })

  it('also when the object is thin along the other axis', async () => {
    const rect = { x: 0, y: 150, w: 400, h: 1 }
    const img = photo(400, 300, rect)
    const mask = regionMask(rect, 'remove', 400, 300, 400, 300)
    const out = await removeObject(img, mask, { axis: 'y', maxCarvePixels: 30_000 })
    expect(out.height).toBeLessThan(300)
    expect(objectPixels(out)).toBe(0)
  })
})

describe('bad input', () => {
  /** The call's result, or the error if it threw synchronously. */
  const call = (fn) => { try { return fn() } catch (e) { return e } }

  it('rejects the returned promise with the documented TypeError instead of throwing at the call', async () => {
    for (const fn of [
      () => resize(undefined, { width: 100 }),
      () => resize(null),
      () => removeObject(undefined, new Uint8Array(4)),
      () => removeObject({ width: 2, height: 2 }, new Uint8Array(4)),
    ]) {
      const result = call(fn)
      expect(result).toBeInstanceOf(Promise)
      await expect(result).rejects.toThrow(/expected \{data: Uint8ClampedArray, width, height\}/)
    }
    const shortMask = call(() => removeObject(photo(10, 10), new Uint8Array(5).fill(MASK_REMOVE)))
    expect(shortMask).toBeInstanceOf(Promise)
    await expect(shortMask).rejects.toThrow(/mask must have one entry per pixel/)
  })
})
