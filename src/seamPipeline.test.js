// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect, vi } from 'vitest'
import { carve, createSeamCarver } from './seamCarver.js'
import {
  MAX_CHANGE, planStages, createPipeline, projectStages, downsample, fitPixels, regionMask,
} from './seamPipeline.js'

// The real carver, counted: lets a test see which carvers the pipeline builds.
vi.mock('./seamCarver.js', async (importOriginal) => {
  const mod = await importOriginal()
  return { ...mod, createSeamCarver: vi.fn(mod.createSeamCarver) }
})

const grey = (v) => ((255 << 24) | (v << 16) | (v << 8) | v) >>> 0

function noiseImage(width, height, seed = 1) {
  let s = seed
  const data = new Uint32Array(width * height)
  for (let i = 0; i < data.length; i++) { s = (s * 16807) % 2147483647; data[i] = grey(Math.floor((s / 2147483647) * 200)) }
  return { data, width, height }
}

/** Nearest-neighbour 2× of a packed image. */
function double(img) {
  const W = img.width * 2, H = img.height * 2
  const data = new Uint32Array(W * H)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) data[y * W + x] = img.data[(y >> 1) * img.width + (x >> 1)]
  return { data, width: W, height: H }
}

describe('planStages', () => {
  it('skips an axis left at 100 %', () => {
    expect(planStages({ mode: 'resize', fw: 0.8, fh: 1 })).toEqual([{ axis: 'x', frac: 0.8 }])
    expect(planStages({ mode: 'resize', fw: 1, fh: 1.2 })).toEqual([{ axis: 'y', frac: 1.2 }])
    expect(planStages({ mode: 'resize', fw: 0.9, fh: 1.1 })).toHaveLength(2)
  })

  it('a removal carves, then grows back when keepSize', () => {
    expect(planStages({ mode: 'remove', axis: 'y', keepSize: false })).toEqual([{ axis: 'y', remove: true }])
    expect(planStages({ mode: 'remove', axis: 'x', keepSize: true })).toEqual([{ axis: 'x', remove: true }, { axis: 'x', frac: 1 }])
  })
})

describe('createPipeline + projectStages', () => {
  it('at the pipeline’s own resolution matches a one-shot carve (width, then height)', async () => {
    const img = noiseImage(30, 24, 4)
    const stages = await createPipeline({ image: img }).prepare({ mode: 'resize', fw: 0.8, fh: 0.75 })
    const out = projectStages(img, stages)
    const ref = carve({ image: img, targetW: 24, targetH: 18 }).image
    expect([out.width, out.height]).toEqual([24, 18])
    expect(Array.from(out.data)).toEqual(Array.from(ref.data))
  })

  it('projects the same stages onto a 2× target at exactly twice the size', async () => {
    const img = noiseImage(30, 20, 8)
    const stages = await createPipeline({ image: img }).prepare({ mode: 'resize', fw: 0.7, fh: 1.2 })
    const out = projectStages(double(img), stages)
    expect([out.width, out.height]).toEqual([42, 48])
  })

  it('reuses the first stage’s carver across widths: a smaller shrink needs no new seams', async () => {
    const img = noiseImage(40, 20, 2)
    const pipe = createPipeline({ image: img })
    let seams = 0
    await pipe.prepare({ mode: 'resize', fw: 0.6, fh: 1 }, { onProgress: () => { seams++ } })
    const calls = []
    await pipe.prepare({ mode: 'resize', fw: 0.8, fh: 1 }, { onProgress: (f) => calls.push(f) })
    expect(calls).toEqual([1]) // straight to done: nothing left to compute
    expect(seams).toBeGreaterThan(0)
  })

  it('removes a masked object, and grows back to the original width with keepSize', async () => {
    const W = 40, H = 24
    const img = noiseImage(W, H, 3)
    for (let y = 4; y < 20; y++) for (let x = 10; x < 16; x++) img.data[y * W + x] = grey(250)
    const mask = regionMask({ x: 10, y: 4, w: 6, h: 16 }, 'remove', W, H, W, H)
    const pipe = createPipeline({ image: img, mask })
    const count250 = (o) => Array.from(o.data).filter((p) => (p & 255) === 250).length

    const shrunk = projectStages(img, await pipe.prepare({ mode: 'remove', axis: 'x', keepSize: false }))
    expect(shrunk.width).toBe(W - 6)
    expect(count250(shrunk)).toBe(0)

    const kept = projectStages(img, await pipe.prepare({ mode: 'remove', axis: 'x', keepSize: true }))
    expect([kept.width, kept.height]).toEqual([W, H])
    expect(count250(kept)).toBe(0)
  })

  it('refuses a change past MAX_CHANGE', async () => {
    const img = noiseImage(20, 10)
    await expect(createPipeline({ image: img }).prepare({ mode: 'resize', fw: 1 - MAX_CHANGE - 0.1, fh: 1 }))
      .rejects.toThrow('too-large')
    const mask = regionMask({ x: 2, y: 0, w: 14, h: 10 }, 'remove', 20, 10, 20, 10)
    await expect(createPipeline({ image: img, mask }).prepare({ mode: 'remove', axis: 'x' })).rejects.toThrow('too-large')
  })

  it('accepts a removal of exactly half the image even when scaling widens the rect a pixel', async () => {
    // 1401 wide, a 700-wide rect: removalAxis's cap check passes (700 ≤ 700);
    // regionMask's floor / ceil at the carve size makes it 701 there.
    const img = noiseImage(467, 20)
    const mask = regionMask({ x: 100, y: 0, w: 233.4, h: 20 }, 'remove', 467, 20, 467, 20)
    const stages = await createPipeline({ image: img, mask }).prepare({ mode: 'remove', axis: 'x' })
    expect(stages[0].seams.count).toBeGreaterThanOrEqual(234)
  })

  it('gives up (null) as soon as the caller says the job is stale', async () => {
    const img = noiseImage(60, 40)
    const stages = await createPipeline({ image: img }).prepare(
      { mode: 'resize', fw: 0.6, fh: 1 },
      { isStale: () => true, yieldNow: () => Promise.resolve() },
    )
    expect(stages).toBeNull()
  })
})

describe('projecting onto a bigger image honours the selection', () => {
  // A smooth "photo" with a speckled object (only 20 / 240 — the background
  // never reaches either), carved on a 2.5× smaller proxy, as live previews are.
  function photo(W, H, rect) {
    let seed = 7
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
    const data = new Uint32Array(W * H)
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let v = 110 + Math.round(30 * Math.sin(x / 40) + 20 * Math.cos(y / 33) + rnd() * 6)
      if (x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h) v = rnd() < 0.5 ? 20 : 240
      data[y * W + x] = grey(v)
    }
    return { data, width: W, height: H }
  }
  const objectPixels = (img) => Array.from(img.data).filter((p) => (p & 255) === 20 || (p & 255) === 240).length

  async function carveAtProxy(img, rect, mode, plan) {
    const { width, height } = fitPixels(img.width, img.height, Math.floor((img.width * img.height) / 6.25))
    const proxy = downsample(img, width, height)
    const pipe = createPipeline({ image: proxy, mask: regionMask(rect, mode, img.width, img.height, width, height) })
    const stages = await pipe.prepare(plan)
    return projectStages(img, stages, { mask: regionMask(rect, mode, img.width, img.height, img.width, img.height) })
  }

  it.each([
    ['a tall object, vertical seams', { x: 200, y: 75, w: 30, h: 150 }, 'x'],
    ['a wide object, horizontal seams', { x: 50, y: 150, w: 200, h: 21 }, 'y'],
  ])('Remove leaves no remnant of %s', async (_, rect, axis) => {
    const img = photo(450, 300, rect)
    expect(objectPixels(img)).toBe(rect.w * rect.h)
    const out = await carveAtProxy(img, rect, 'remove', { mode: 'remove', axis, keepSize: false })
    expect(objectPixels(out)).toBe(0)
    const kept = await carveAtProxy(img, rect, 'remove', { mode: 'remove', axis, keepSize: true })
    expect([kept.width, kept.height]).toEqual([450, 300])
    expect(objectPixels(kept)).toBe(0)
  })

  it('Protect keeps every protected pixel through a 50 % shrink', async () => {
    const rect = { x: 0, y: 0, w: 400, h: 600 }
    const img = photo(900, 600, rect)
    const out = await carveAtProxy(img, rect, 'protect', { mode: 'resize', fw: 0.5, fh: 1 })
    expect(out.width).toBe(450)
    expect(objectPixels(out)).toBe(400 * 600)
  })
})

describe('helpers', () => {
  it('downsample averages areas, weighting colour by alpha', () => {
    const img = { data: Uint32Array.of(grey(0), grey(100), grey(200), 0), width: 2, height: 2 }
    const out = downsample(img, 1, 1)
    expect(out.data[0] & 255).toBe(100) // (0 + 100 + 200) / 3 — the transparent pixel adds no colour
    expect(out.data[0] >>> 24).toBe(191)
  })

  it('fitPixels only ever scales down', () => {
    expect(fitPixels(800, 600, 1_000_000)).toEqual({ width: 800, height: 600 })
    const { width, height } = fitPixels(4000, 3000, 1_000_000)
    expect(width * height).toBeLessThanOrEqual(1_000_000)
    expect(width / height).toBeCloseTo(4 / 3, 2)
  })

  it('regionMask follows a coverage mask (a mask selection), counting a pixel from half coverage', () => {
    // A 4 × 2 region at (2, 1) whose coverage is an L: full, half, a quarter.
    const cov = { data: Uint8ClampedArray.of(255, 255, 128, 64, 255, 0, 0, 0), width: 4, height: 2 }
    const m = regionMask({ x: 2, y: 1, w: 4, h: 2, mask: cov }, 'remove', 8, 4, 8, 4)
    const row = (y) => Array.from(m.subarray(y * 8, y * 8 + 8))
    expect(row(0)).toEqual([0, 0, 0, 0, 0, 0, 0, 0])
    expect(row(1)).toEqual([0, 0, 2, 2, 2, 0, 0, 0])
    expect(row(2)).toEqual([0, 0, 2, 0, 0, 0, 0, 0])
    // …scaled 2× it covers twice the pixels each way.
    const big = regionMask({ x: 2, y: 1, w: 4, h: 2, mask: cov }, 'protect', 8, 4, 16, 8)
    expect(big.reduce((n, v) => n + (v === 1 ? 1 : 0), 0)).toBe(4 * 4)
    // A mask with nothing at or above half is no selection at all.
    expect(regionMask({ x: 0, y: 0, w: 2, h: 1, mask: { data: Uint8ClampedArray.of(10, 100), width: 2, height: 1 } }, 'protect', 4, 4, 4, 4)).toBeNull()
  })

  it('regionMask keeps a thin free-form selection when it scales it down (any covered pixel counts)', () => {
    // A 1-px column of a 20-wide free-form region at x = 91 of a 400 × 400 image,
    // at an even and an odd column: halved, both must still be selected.
    for (const col of [100, 101]) {
      const cov = { data: new Uint8Array(20 * 400), width: 20, height: 400 }
      for (let y = 0; y < 400; y++) cov.data[y * 20 + (col - 91)] = 255
      const m = regionMask({ x: 91, y: 0, w: 20, h: 400, mask: cov }, 'remove', 400, 400, 200, 200)
      expect(m).not.toBeNull()
      for (let y = 0; y < 200; y++) expect(m[y * 200 + (col >> 1)]).toBe(2)
      expect(m.reduce((n, v) => n + (v ? 1 : 0), 0)).toBe(200) // nothing beyond its footprint
    }
    // The same along the other axis, and for a protected selection.
    const row = { data: new Uint8Array(400 * 20), width: 400, height: 20 }
    row.data.fill(255, 4 * 400, 5 * 400)
    const p = regionMask({ x: 0, y: 50, w: 400, h: 20, mask: row }, 'protect', 400, 400, 100, 100)
    expect(p.reduce((n, v) => n + (v === 1 ? 1 : 0), 0)).toBe(100)
  })

  it('regionMask at the same size or larger still counts a pixel from its own (centre) coverage', () => {
    // Coverage at twice the working resolution: working px 3 spans coverage
    // px 0 (full) and 1 (none); its centre samples px 1, so it is not selected.
    const cov = { data: Uint8ClampedArray.of(255, 0, 0, 0), width: 4, height: 1 }
    const same = regionMask({ x: 3, y: 0, w: 2, h: 1, mask: cov }, 'remove', 8, 1, 8, 1)
    expect(same).toBeNull()
    const big = regionMask({ x: 3, y: 0, w: 2, h: 1, mask: cov }, 'remove', 8, 1, 16, 1)
    expect(Array.from(big.subarray(6, 10))).toEqual([2, 0, 0, 0])
  })

  it('regionMask scales a working-px rect to the target and clips it', () => {
    const mask = regionMask({ x: 10, y: 0, w: 20, h: 10 }, 'protect', 40, 20, 20, 10)
    const set = []
    for (let i = 0; i < mask.length; i++) if (mask[i]) set.push(i)
    expect(set[0]).toBe(5)
    expect(set.length).toBe(10 * 5)
    expect(regionMask(null, 'protect', 1, 1, 1, 1)).toBeNull()
    expect(regionMask({ x: 50, y: 50, w: 5, h: 5 }, 'remove', 40, 20, 40, 20)).toBeNull()
  })
})

describe('createPipeline carver cache', () => {
  it('keeps one second-stage carver, not one per width a slider visits', async () => {
    const pipeline = createPipeline({ image: noiseImage(60, 40, 3) })
    const at = (fw) => pipeline.prepare({ mode: 'resize', fw, fh: 0.8 })
    await at(0.9) // builds the width carver and a height carver for 54-wide input
    await at(0.8) // a height carver for 48-wide input
    createSeamCarver.mockClear()
    // Back to 0.9: with every height carver kept, nothing would be built again.
    await at(0.9)
    expect(createSeamCarver).toHaveBeenCalledTimes(1)
    // First-stage carvers (one per axis) are all kept: a slider drag only re-projects.
    await pipeline.prepare({ mode: 'resize', fw: 1, fh: 0.7 })
    createSeamCarver.mockClear()
    await pipeline.prepare({ mode: 'resize', fw: 0.7, fh: 1 })
    await pipeline.prepare({ mode: 'resize', fw: 1, fh: 0.6 })
    expect(createSeamCarver).not.toHaveBeenCalled()
  })
})
