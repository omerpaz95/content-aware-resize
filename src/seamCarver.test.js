// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect } from 'vitest'
import { Worker } from 'node:worker_threads'
import {
  MASK_PROTECT, MASK_REMOVE,
  intensity, transpose, transposeImage, blendPixels,
  energy, forwardEnergy, minSeam, removeSeam, insertSeams,
  createSeamCarver, applySeams, carve,
} from './seamCarver.js'

const grey = (v) => ((255 << 24) | (v << 16) | (v << 8) | v) >>> 0
const valueOf = (p) => p & 255

function image(width, height, fn) {
  const data = new Uint32Array(width * height)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data[y * width + x] = fn(x, y)
  return { data, width, height }
}

/** Deterministic noise. */
function noiseImage(width, height, seed = 1, spread = 256) {
  let s = seed
  return image(width, height, () => {
    s = (s * 16807) % 2147483647
    return grey(Math.floor((s / 2147483647) * spread))
  })
}

const row = (img, y) => Array.from(img.data.subarray(y * img.width, (y + 1) * img.width))

/** Bounding box of pixels whose value is ≥ `min` (by the red channel). */
function boxOf(img, min) {
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1, n = 0
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
    if (valueOf(img.data[y * img.width + x]) < min) continue
    n++
    x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y)
  }
  return { w: x1 - x0 + 1, h: y1 - y0 + 1, n }
}

/** Reference carver: recompute everything from scratch for every seam. */
function naiveSeams(img, k, forward) {
  let cur = { data: new Uint32Array(img.data), width: img.width, height: img.height }
  let cols = image(img.width, img.height, (x) => x).data
  const out = []
  for (let s = 0; s < k; s++) {
    let seam
    if (forward) {
      const { cu, cl, cr } = forwardEnergy(cur)
      seam = forwardMinSeam(cu, cl, cr, cur.width, cur.height)
    } else {
      seam = minSeam(energy(cur), cur.width, cur.height)
    }
    out.push(Array.from(seam, (x, y) => cols[y * cur.width + x]))
    cols = removeSeam({ data: new Uint32Array(cols), width: cur.width, height: cur.height }, seam).data
    cur = removeSeam(cur, seam)
  }
  return out
}

function forwardMinSeam(cu, cl, cr, W, H) {
  const M = new Float64Array(W * H)
  for (let x = 0; x < W; x++) M[x] = cu[x]
  for (let y = 1; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, q = i - W
    let best = M[q]
    if (x > 0) best = Math.min(best, M[q - 1] + cl[i])
    if (x < W - 1) best = Math.min(best, M[q + 1] + cr[i])
    M[i] = best + cu[i]
  }
  let x = 0
  for (let i = 1; i < W; i++) if (M[(H - 1) * W + i] < M[(H - 1) * W + x]) x = i
  const seam = new Int32Array(H)
  seam[H - 1] = x
  for (let y = H - 1; y > 0; y--) {
    const i = y * W + x, q = i - W
    let best = M[q], nx = x
    if (x > 0 && M[q - 1] + cl[i] < best) { best = M[q - 1] + cl[i]; nx = x - 1 }
    if (x < W - 1 && M[q + 1] + cr[i] < best) nx = x + 1
    x = nx
    seam[y - 1] = x
  }
  return seam
}

describe('primitives', () => {
  it('minSeam follows the cheapest 8-connected path through a known grid', () => {
    const grid = [
      9, 1, 9, 9,
      9, 9, 1, 9,
      9, 9, 9, 1,
      9, 9, 1, 9,
    ]
    expect(Array.from(minSeam(grid, 4, 4))).toEqual([1, 2, 3, 2])
  })

  it('minSeam never jumps more than one column per row', () => {
    const grid = [1, 9, 9, 9, 9, 9, 9, 1]
    // Row 0 wants x=0, row 1 wants x=3: the path must pick one or the other.
    const seam = minSeam(grid, 4, 2)
    expect(Math.abs(seam[1] - seam[0])).toBeLessThanOrEqual(1)
  })

  it('removeSeam drops exactly one pixel per row, keeping order', () => {
    const img = image(4, 2, (x, y) => grey(y * 10 + x))
    const out = removeSeam(img, [1, 3])
    expect(out.width).toBe(3)
    expect(row(out, 0).map(valueOf)).toEqual([0, 2, 3])
    expect(row(out, 1).map(valueOf)).toEqual([10, 11, 12])
  })

  it('transpose is its own inverse', () => {
    const img = noiseImage(7, 5)
    const t = transposeImage(img)
    expect(t.width).toBe(5)
    expect(t.data[2 * 5 + 3]).toBe(img.data[3 * 7 + 2])
    expect(Array.from(transpose(t.data, 5, 7))).toEqual(Array.from(img.data))
  })

  it('intensity is flat on transparent pixels and blendPixels weights colour by alpha', () => {
    expect(intensity(0x00ffffff)).toBe(0)
    expect(intensity(grey(255))).toBeCloseTo(255, 5)
    const opaqueRed = 0xff0000ff >>> 0, clear = 0
    const mixed = blendPixels(opaqueRed, clear)
    expect(mixed & 255).toBe(255) // colour stays red…
    expect(mixed >>> 24).toBe(128) // …alpha halves
  })
})

describe('createSeamCarver', () => {
  it.each([false, true])('matches a from-scratch recomputation seam for seam (forward=%s)', (forward) => {
    const img = noiseImage(24, 18, 7, 200)
    const k = 12
    const carver = createSeamCarver(img, { forward, maxSeams: k })
    carver.advance(k)
    const { paths, count, height } = carver.seams()
    expect(count).toBe(k)
    const got = []
    for (let s = 0; s < k; s++) got.push(Array.from(paths.subarray(s * height, (s + 1) * height)))
    expect(got).toEqual(naiveSeams(img, k, forward))
  })

  it.each([false, true])('matches the reference on a photo-like image too (forward=%s)', (forward) => {
    // Smooth shading + noise + a speckled object: unlike pure noise, this has
    // long DP fronts, which is what an under-sized recompute band gets wrong
    // (a ±1 band passed the noise case above and failed here).
    let seed = 7
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
    const img = image(150, 100, (x, y) => {
      let v = 110 + Math.round(30 * Math.sin(x / 9) + 20 * Math.cos(y / 7) + rnd() * 6)
      if (x >= 60 && x < 83 && y >= 30 && y < 80) v = rnd() < 0.5 ? 20 : 240
      return grey(v)
    })
    const k = 50
    const carver = createSeamCarver(img, { forward, maxSeams: k })
    carver.advance(k)
    const { paths, height } = carver.seams()
    const got = []
    for (let s = 0; s < k; s++) got.push(Array.from(paths.subarray(s * height, (s + 1) * height)))
    expect(got).toEqual(naiveSeams(img, k, forward))
  })

  it('records every seam as one distinct pixel per row, 8-connected in original columns', () => {
    const img = noiseImage(30, 20, 3)
    const carver = createSeamCarver(img, { maxSeams: 10 })
    carver.advance(10)
    const { paths, height } = carver.seams()
    for (let y = 0; y < height; y++) {
      const cols = new Set()
      for (let s = 0; s < 10; s++) cols.add(paths[s * height + y])
      expect(cols.size).toBe(10)
    }
  })

  it('stops at its limit and can be advanced in steps', () => {
    const carver = createSeamCarver(noiseImage(10, 6), { maxSeams: 4 })
    expect(carver.advance(2)).toBe(2)
    expect(carver.advance(100)).toBe(4)
    expect(carver.limit).toBe(4)
  })
})

describe('acceptance', () => {
  it('shrinking a flat image with a high-contrast square by 30 % keeps the square exactly', () => {
    const W = 60, H = 40
    // A checkered square: high contrast inside as well as at its edge.
    const inSquare = (x, y) => x >= 25 && x < 37 && y >= 12 && y < 24
    const img = image(W, H, (x, y) => (inSquare(x, y) ? grey(200 + ((x * 37 + y * 17) % 53)) : grey(20)))
    const { image: out } = carve({ image: img, targetW: Math.round(W * 0.7) })
    expect(out.width).toBe(42)
    expect(boxOf(out, 200)).toEqual({ w: 12, h: 12, n: 144 })
    // …and it is the same square, pixel for pixel.
    const x0 = (() => { for (let x = 0; x < out.width; x++) if (valueOf(out.data[12 * out.width + x]) >= 200) return x; return -1 })()
    for (let y = 12; y < 24; y++) for (let i = 0; i < 12; i++) expect(out.data[y * out.width + x0 + i]).toBe(img.data[y * W + 25 + i])
  })

  it('forward energy keeps a straight vertical line straight where gradient energy breaks it', () => {
    // A 2-px line over diagonal stripes: gradient energy sees the stripes
    // as expensive everywhere and cuts through the line in some rows.
    const img = image(40, 30, (x, y) => (x === 20 || x === 21 ? grey(255) : grey((x + y) % 8 < 4 ? 40 : 120)))
    const linePositions = (out) => {
      const positions = new Set()
      for (let y = 0; y < out.height; y++) {
        const xs = row(out, y).map(valueOf).flatMap((v, x) => (v === 255 ? [x] : []))
        positions.add(xs.join(','))
      }
      return positions
    }
    const backward = carve({ image: img, targetW: 28, forward: false }).image
    const forward = carve({ image: img, targetW: 28, forward: true }).image
    expect(linePositions(backward).size).toBeGreaterThan(1)
    const straight = linePositions(forward)
    expect(straight.size).toBe(1)
    expect([...straight][0].split(',')).toHaveLength(2) // both line pixels survive in every row
  })

  it('enlarging by 20 % inserts distinct seams, not one seam repeated', () => {
    const img = noiseImage(50, 20, 11)
    const carver = createSeamCarver(img, { maxSeams: 10 })
    carver.advance(10)
    const { image: out, marks } = applySeams(img, carver.seams(), 60, { marks: true })
    expect(out.width).toBe(60)
    for (let y = 0; y < img.height; y++) {
      let taken = 0
      for (let x = 0; x < img.width; x++) taken += marks[y * img.width + x]
      expect(taken).toBe(10) // ten different source pixels duplicated per row
    }
    // The original pixels all survive, in order.
    for (let y = 0; y < img.height; y++) {
      const src = row(img, y)
      const got = row(out, y)
      let j = 0
      for (const p of got) if (j < src.length && p === src[j]) j++
      expect(j).toBe(src.length)
    }
  })

  it('insertSeams follows each seam pixel with the average of it and its right neighbour', () => {
    const img = image(4, 1, (x) => grey(x * 40))
    const out = insertSeams(img, [Int32Array.of(1)])
    expect(row(out, 0).map(valueOf)).toEqual([0, 40, 60, 80, 120])
  })

  it('a Remove mask carves the object away completely', () => {
    const W = 50, H = 30
    const img = image(W, H, (x, y) => (x >= 10 && x < 18 && y >= 5 && y < 25 ? grey(200) : grey(((x * 7 + y * 3) % 50) + 20)))
    const mask = new Uint8Array(W * H)
    for (let y = 5; y < 25; y++) mask.fill(MASK_REMOVE, y * W + 10, y * W + 18)
    const { image: out } = carve({ image: img, mask })
    expect(out.width).toBe(W - 8) // exactly the object's width in seams
    expect(boxOf(out, 200).n).toBe(0)
  })

  it('a Protect mask keeps its region pixel-identical', () => {
    const W = 48, H = 32
    const img = noiseImage(W, H, 5)
    const mask = new Uint8Array(W * H)
    for (let y = 8; y < 20; y++) mask.fill(MASK_PROTECT, y * W + 20, y * W + 32)
    const { image: out, mask: outMask } = carve({ image: img, mask, targetW: 34 })
    // The protected block is still there, intact, as one 12×12 block.
    const cols = []
    for (let x = 0; x < out.width; x++) if (outMask[8 * out.width + x] === MASK_PROTECT) cols.push(x)
    expect(cols).toHaveLength(12)
    for (let y = 8; y < 20; y++) {
      for (let i = 0; i < 12; i++) expect(out.data[y * out.width + cols[0] + i]).toBe(img.data[y * W + 20 + i])
    }
  })

  it('carving height equals carving the transpose’s width', () => {
    const img = noiseImage(20, 30, 9)
    const byHeight = carve({ image: img, targetH: 24 }).image
    const byWidth = carve({ image: transposeImage(img), targetW: 24 }).image
    expect(byHeight.height).toBe(24)
    expect(Array.from(transposeImage(byWidth).data)).toEqual(Array.from(byHeight.data))
  })
})

describe('applySeams at another resolution', () => {
  it('projects a proxy’s seams onto a 2× image: exact width, bands of the proxy seams removed', () => {
    const small = image(20, 10, (x, y) => (x >= 8 && x < 12 ? grey(200 + ((x * 37 + y * 17) % 53)) : grey(20 + ((x * 13 + y * 7) % 30))))
    const big = image(40, 20, (x, y) => small.data[Math.floor(y / 2) * 20 + Math.floor(x / 2)])
    const carver = createSeamCarver(small, { maxSeams: 8 })
    carver.advance(8)
    const out = applySeams(big, carver.seams(), 30).image
    expect(out.width).toBe(30)
    // The bright bar (4 proxy columns = 8 big columns) survives whole.
    expect(boxOf(out, 200)).toEqual({ w: 8, h: 20, n: 160 })
  })

  it('carries per-pixel planes through the same edit', () => {
    const img = noiseImage(12, 4)
    const index = new Int32Array(48).map((_, i) => i)
    const carver = createSeamCarver(img, { maxSeams: 3 })
    carver.advance(3)
    const { image: out, carried } = applySeams(img, carver.seams(), 9, { carry: [index] })
    for (let i = 0; i < out.data.length; i++) expect(out.data[i]).toBe(img.data[carried[0][i]])
  })
})

/**
 * Runs `body` (the source of a function taking the carver module) in a worker
 * thread, so a call that never returns fails the test after `ms` instead of
 * hanging the test runner. Resolves with what the function returned, or
 * `{ threw: name }`, or 'timeout'.
 */
function inWorker(body, ms = 2000) {
  return new Promise((resolve) => {
    const url = new URL('./seamCarver.js', import.meta.url).href
    const code = `
      const { parentPort, workerData } = require('node:worker_threads')
      import(workerData.url).then((m) => {
        try { parentPort.postMessage((${body})(m)) } catch (e) { parentPort.postMessage({ threw: e.name }) }
      })`
    const worker = new Worker(code, { eval: true, workerData: { url } })
    const timer = setTimeout(() => { worker.terminate(); resolve('timeout') }, ms)
    worker.once('message', (msg) => { clearTimeout(timer); worker.terminate(); resolve(msg) })
  })
}

describe('enlarging past 2× the width', () => {
  // Enlarging inserts at most one pixel per column, so newWidth > 2 × width
  // cannot be met; the fallback used to search for a free column forever.
  it('carve, insertSeams and applySeams throw a RangeError instead of hanging', async () => {
    const make = `(w, h) => ({ data: new Uint32Array(w * h).map((_, i) => (0xff000000 | (i * 2654435761 % 256)) >>> 0), width: w, height: h })`
    expect(await inWorker(`(m) => { const img = (${make})(10, 4); return m.carve({ image: img, targetW: 25 }).image.width }`)).toEqual({ threw: 'RangeError' })
    expect(await inWorker(`(m) => { const img = (${make})(4, 2); return m.insertSeams(img, [0, 1, 2, 3, 0].map(() => Int32Array.of(0, 0))).width }`)).toEqual({ threw: 'RangeError' })
    expect(await inWorker(`(m) => {
      const img = (${make})(10, 4)
      const c = m.createSeamCarver(img, { maxSeams: 9 }); c.advance(9)
      return m.applySeams(img, c.seams(), 25).image.width
    }`)).toEqual({ threw: 'RangeError' })
    // Exactly 2× still works: every column is duplicated once.
    expect(await inWorker(`(m) => m.carve({ image: (${make})(10, 4), targetW: 20 }).image.width`)).toBe(20)
  })
})

describe('mixed Protect / Remove masks', () => {
  it('a seam does not cut through a protected pixel to collect more of the object', () => {
    // The object (Remove) is column 20 on every row but row 20; a protected
    // rail crosses row 20 at columns 2..37. Going round the rail through
    // columns 0–1 or 38–39 costs about 16 Remove pixels, which must not buy
    // a path through the rail.
    const W = 40, H = 40
    const img = image(W, H, (x, y) => grey(((x * 7 + y * 3) % 50) + 20))
    const mask = new Uint8Array(W * H)
    for (let y = 0; y < H; y++) if (y !== 20) mask[y * W + 20] = MASK_REMOVE
    mask.fill(MASK_PROTECT, 20 * W + 2, 20 * W + 38)
    const carver = createSeamCarver(img, { mask })
    carver.advance(1)
    const { paths } = carver.seams()
    expect(mask[20 * W + paths[20]]).not.toBe(MASK_PROTECT)
    expect(carver.removeLeft).toBeLessThan(H - 1) // it still took some of the object
  })
})
