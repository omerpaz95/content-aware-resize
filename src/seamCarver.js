// SPDX-License-Identifier: Apache-2.0
/**
 * Seam carving (Avidan & Shamir 2007) with forward energy (Rubinstein,
 * Shamir & Avidan 2008). Pure and DOM-free, so it runs unchanged in a Web
 * Worker, on the main thread or in Node.
 *
 * Images are `{ data: Uint32Array, width, height }` — one packed pixel per
 * element, the little-endian view of canvas RGBA bytes (`packImage`), so a
 * pixel moves as one 32-bit copy. Everything works on VERTICAL seams (one
 * pixel per row, 8-connected); height changes transpose first.
 *
 * The workhorse is `createSeamCarver`: it removes seams one at a time from
 * a private copy and records each seam's path in the ORIGINAL column
 * coordinates. Those paths are all anything downstream needs:
 *
 *   - shrinking by k = drop the pixels of the first k seams,
 *   - enlarging by k = duplicate them (the k seams that would be removed,
 *     each inserted once — never the same seam k times),
 *   - and `applySeams` projects the same paths onto a copy of the image at
 *     ANOTHER resolution (each seam becomes a band of target columns), which
 *     is how a proxy's seams drive a full-size result.
 *
 * Per seam only the DP values that can have changed are recomputed (a band
 * around the removed seam plus the front below changed values — see
 * `createSeamCarver`); costs are computed from the intensities where the DP
 * reads them, so no cost plane has to be kept up to date. Buffers are
 * allocated once per carver.
 *
 * Masks are Uint8Array per pixel: `MASK_PROTECT` pixels get a huge positive
 * bias (seams go around them), `MASK_REMOVE` a huge negative one (seams go
 * through them first, so carving until none are left removes the object).
 */

export const MASK_NONE = 0
export const MASK_PROTECT = 1
export const MASK_REMOVE = 2

/**
 * Bias per mask value (MASK_NONE, MASK_PROTECT, MASK_REMOVE) for a carver
 * whose seams are `height` pixels long. One Remove pixel outweighs any
 * energy sum along a seam (every cost is ≤ 510 per pixel), and one Protect
 * pixel outweighs Remove pixels on every row, so a seam never crosses a
 * protected pixel to collect more of the object. The DP runs in Float64,
 * where these sums are exact for seams up to ~20 000 pixels long (beyond
 * that, only seams that cross many protected pixels lose precision).
 */
function biasTable(height) {
  const remove = 1024 * height
  return new Float64Array([0, remove * (height + 1), -remove])
}

/** A canvas `{ data: Uint8ClampedArray, width, height }` as packed pixels (a view — no copy). */
export function packImage({ data, width, height }) {
  return { data: new Uint32Array(data.buffer, data.byteOffset, width * height), width, height }
}


/**
 * The single channel energy is measured on: luminance, premultiplied by
 * alpha, plus a share of alpha itself — so a transparent area is flat (it
 * attracts seams, which is what a cutout wants) and its edge is not.
 */
export function intensity(v) {
  const a = v >>> 24
  if (a === 0) return 0
  const l = 0.299 * (v & 255) + 0.587 * ((v >>> 8) & 255) + 0.114 * ((v >>> 16) & 255)
  return (l * a) / 255 * 0.8 + a * 0.2
}

/** Transpose a row-major `width × height` typed array (same constructor out). */
export function transpose(arr, width, height) {
  const out = new arr.constructor(arr.length)
  // In 64×64 tiles, so neither the reads nor the strided writes leave the cache.
  const T = 64
  for (let y0 = 0; y0 < height; y0 += T) {
    const y1 = Math.min(height, y0 + T)
    for (let x0 = 0; x0 < width; x0 += T) {
      const x1 = Math.min(width, x0 + T)
      for (let x = x0; x < x1; x++) {
        const o = x * height
        for (let y = y0; y < y1; y++) out[o + y] = arr[y * width + x]
      }
    }
  }
  return out
}

/** Transpose a packed image. */
export function transposeImage(img) {
  return { data: transpose(img.data, img.width, img.height), width: img.height, height: img.width }
}

/** Average two packed pixels, colour weighted by alpha so a transparent neighbour doesn't darken it. */
export function blendPixels(p, q) {
  if (p === q) return p
  const pa = p >>> 24, qa = q >>> 24
  const a = (pa + qa + 1) >> 1
  const wsum = pa + qa
  if (wsum === 0) return 0
  let out = 0
  for (let shift = 0; shift < 24; shift += 8) {
    const c = Math.round((((p >>> shift) & 255) * pa + ((q >>> shift) & 255) * qa) / wsum)
    out |= c << shift
  }
  return (out | (a << 24)) >>> 0
}

/**
 * Gradient energy `|∂I/∂x| + |∂I/∂y|` (central differences, clamped at the
 * border) of a packed image, as a Float32Array.
 */
export function energy(img) {
  const { width: W, height: H } = img
  const lum = lumOf(img.data)
  const out = new Float32Array(W * H)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) out[y * W + x] = gradientAt(lum, W, W, H, x, y)
  return out
}

/**
 * Forward-energy transition costs of a packed image: for every pixel the
 * cost `cu` of arriving from straight above, and the EXTRA cost of arriving
 * diagonally from the upper left (`cl`) or upper right (`cr`), i.e.
 * C_U = |I(y,x+1) − I(y,x−1)|, C_L = C_U + cl, C_R = C_U + cr.
 */
export function forwardEnergy(img) {
  const { width: W, height: H } = img
  const lum = lumOf(img.data)
  const cu = new Float32Array(W * H), cl = new Float32Array(W * H), cr = new Float32Array(W * H)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) forwardAt(lum, cu, cl, cr, W, W, x, y)
  return { cu, cl, cr }
}

/**
 * The minimum vertical seam of an energy grid (Float32Array/Array, row
 * major), by dynamic programming: M(y,x) = e(y,x) + min(M(y−1,x−1..x+1)).
 * Ties prefer straight up, then left. Returns Int32Array(height) of columns.
 */
export function minSeam(grid, width, height) {
  const M = new Float64Array(width * height)
  for (let x = 0; x < width; x++) M[x] = grid[x]
  for (let y = 1; y < height; y++) {
    const r = y * width, p = r - width
    for (let x = 0; x < width; x++) {
      let best = M[p + x]
      if (x > 0 && M[p + x - 1] < best) best = M[p + x - 1]
      if (x < width - 1 && M[p + x + 1] < best) best = M[p + x + 1]
      M[r + x] = grid[r + x] + best
    }
  }
  const seam = new Int32Array(height)
  let x = 0
  const last = (height - 1) * width
  for (let i = 1; i < width; i++) if (M[last + i] < M[last + x]) x = i
  seam[height - 1] = x
  for (let y = height - 1; y > 0; y--) {
    const p = (y - 1) * width
    let nx = x
    if (x > 0 && M[p + x - 1] < M[p + nx]) nx = x - 1
    if (x < width - 1 && M[p + x + 1] < M[p + nx]) nx = x + 1
    x = nx
    seam[y - 1] = x
  }
  return seam
}

/** A copy of a packed image with one vertical seam removed (width − 1). */
export function removeSeam(img, seam) {
  const { width: W, height: H } = img
  const out = new Uint32Array((W - 1) * H)
  for (let y = 0; y < H; y++) {
    const s = seam[y], r = y * W, o = y * (W - 1)
    out.set(img.data.subarray(r, r + s), o)
    out.set(img.data.subarray(r + s + 1, r + W), o + s)
  }
  return { data: out, width: W - 1, height: H }
}

/**
 * Insert `seams` (each Int32Array(height) of ORIGINAL columns, as
 * `createSeamCarver` records them) into a packed image: every seam pixel is
 * followed by the average of itself and its right neighbour.
 */
export function insertSeams(img, seams) {
  const { width: W, height: H } = img
  const k = seams.length
  const paths = new Int32Array(k * H)
  seams.forEach((s, i) => paths.set(s, i * H))
  return applySeams(img, { paths, count: k, width: W, height: H }, W + k).image
}

// ─── The incremental carver ────────────────────────────────────────────────

/** Intensity per pixel, rounded to a byte (energy is a difference of these). */
function lumOf(data) {
  const lum = new Uint8Array(data.length)
  for (let i = 0; i < data.length; i++) lum[i] = Math.round(intensity(data[i]))
  return lum
}

/** Gradient energy at (x, y) of a `cw`-wide image stored with row stride `W`. */
function gradientAt(lum, W, cw, H, x, y) {
  const i = y * W + x
  const l = x > 0 ? lum[i - 1] : lum[i]
  const r = x < cw - 1 ? lum[i + 1] : lum[i]
  const u = y > 0 ? lum[i - W] : lum[i]
  const d = y < H - 1 ? lum[i + W] : lum[i]
  return Math.abs(r - l) + Math.abs(d - u)
}

/** Forward costs at (x, y), same storage convention. */
function forwardAt(lum, cu, cl, cr, W, cw, x, y) {
  const i = y * W + x
  const l = x > 0 ? lum[i - 1] : lum[i]
  const r = x < cw - 1 ? lum[i + 1] : lum[i]
  cu[i] = Math.abs(r - l)
  if (y > 0) {
    const u = lum[i - W]
    cl[i] = Math.abs(u - l)
    cr[i] = Math.abs(u - r)
  } else {
    cl[i] = 0
    cr[i] = 0
  }
}

/**
 * An incremental vertical-seam carver over a private copy of `img`'s
 * intensities (it never touches pixels: `applySeams` builds images from
 * the recorded paths).
 *
 * Per seam: each row drops the seam pixel by shifting whichever side of it
 * is shorter (`rb[y]` is where the row's live pixels start in its W-wide
 * slot), and the DP table `M` — kept for the whole image — is updated only
 * where a value can have changed: a ±3 band around the seam, plus the
 * columns under a changed value in the row above (widened by one each row,
 * narrowed again wherever a recomputed value comes out equal). The result
 * is exactly a full recomputation's (pinned by seamCarver.test.js against a
 * from-scratch reference).
 *
 * Speed comes from moving few bytes (profiled: the per-row shift
 * and the DP were ~50 % / ~40 % of the time, and ~98 % of the DP front's
 * cells really do change, so narrowing it cannot help):
 *   - no cost planes — the DP computes costs from `lum` where it reads
 *     them (a pure function of lum and cw, so they are the from-scratch
 *     values by construction);
 *   - no mask plane without a mask, and M in Int32 then (every cost is an
 *     integer ≤ 510, so M ≤ 510·H is exact); the mask biases need Float64;
 *   - a branchless integer min in the unmasked DP (which side wins is
 *     data-dependent, so compare-and-branch mispredicts) and `Math.abs`,
 *     not a ternary, for the same reason.
 * ≈ 7 bytes per pixel unmasked (+ 4 per pixel per recorded seam row);
 * ~0.35 ms/seam at 1 MP, ~1.1 ms/seam at 4 MP (Node; ~3× faster than the
 * first, straightforward version of this carver).
 *
 * @param {{data: Uint32Array, width: number, height: number}} img
 * @param {object} [opts]
 * @param {Uint8Array|null} [opts.mask] - MASK_* per pixel
 * @param {boolean} [opts.forward=true] - forward energy (else gradient energy)
 * @param {number} [opts.maxSeams] - most seams this carver will ever compute (≤ width − 1)
 * @returns {{
 *   advance(n: number, shouldStop?: () => boolean): number,
 *   seams(): {paths: Int32Array, count: number, width: number, height: number},
 *   readonly count: number, readonly limit: number, readonly removeLeft: number,
 *   readonly goneAt: number,
 * }}
 *   `advance(n)` computes seams until `count ≥ n` (or the limit, or
 *   `shouldStop()`), returning the new count. `removeLeft` is how many
 *   MASK_REMOVE pixels remain; `goneAt` the seam count at which it first
 *   reached 0 (−1 while some remain).
 */
export function createSeamCarver(img, { mask = null, forward = true, maxSeams } = {}) {
  const W = img.width, H = img.height, N = W * H
  const limit = Math.max(0, Math.min(maxSeams ?? W - 1, W - 1))
  const lum = lumOf(img.data)
  const src = W <= 65536 ? new Uint16Array(N) : new Int32Array(N)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) src[y * W + x] = x
  const msk = mask ? new Uint8Array(mask) : null
  const BIAS_TABLE = biasTable(H)
  let removeLeft = 0
  if (msk) for (let i = 0; i < N; i++) if (msk[i] === MASK_REMOVE) removeLeft++
  let goneAt = removeLeft === 0 ? 0 : -1

  // Exact integer arithmetic either way: Int32 holds 510·H; the mask biases (`biasTable`) need Float64.
  const M = msk ? new Float64Array(N) : new Int32Array(N)
  const seam = new Int32Array(H)
  const paths = new Int32Array(Math.max(1, limit * H))
  const planes = msk ? [lum, src, msk, M] : [lum, src, M]
  let cw = W
  let count = 0
  // Row y's live pixels are [rb[y], rb[y] + cw) inside its W-wide slot: a removal shifts whichever side of the seam is shorter.
  const rb = new Int32Array(H)
  for (let y = 0; y < H; y++) rb[y] = y * W

  /** Row-0 value. */
  const m0 = (r0, x, last) => {
    const i = r0 + x
    const l = x > 0 ? lum[i - 1] : lum[i]
    const r = x < last ? lum[i + 1] : lum[i]
    let c = Math.abs(r - l)
    if (!forward) { const d = H > 1 ? lum[rb[1] + x] : lum[i], u = lum[i]; c += Math.abs(d - u) }
    return msk ? c + BIAS_TABLE[msk[i]] : c
  }

  /** M at (x, y) from the row above (y ≥ 1). */
  const mAt = forward && !msk
    ? (i, q, x, last) => {
      // Exact integers (Int32 M, |d| < 2^30): branchless min, since which side wins is data-dependent.
      const c = lum[i], u = lum[q]
      const l = x > 0 ? lum[i - 1] : c
      const r = x < last ? lum[i + 1] : c
      let best = M[q]
      if (x > 0) { const d = M[q - 1] + Math.abs(u - l) - best; best += d & (d >> 31) }
      if (x < last) { const d = M[q + 1] + Math.abs(u - r) - best; best += d & (d >> 31) }
      return best + Math.abs(r - l)
    }
    : forward ? (i, q, x, last) => {
      const c = lum[i], u = lum[q]
      const l = x > 0 ? lum[i - 1] : c
      const r = x < last ? lum[i + 1] : c
      let best = M[q]
      if (x > 0) { const v = M[q - 1] + Math.abs(u - l); if (v < best) best = v }
      if (x < last) { const v = M[q + 1] + Math.abs(u - r); if (v < best) best = v }
      best += Math.abs(r - l)
      return msk ? best + BIAS_TABLE[msk[i]] : best
    }
    : (i, q, x, last, y) => {
      const c = lum[i]
      const l = x > 0 ? lum[i - 1] : c
      const r = x < last ? lum[i + 1] : c
      const u = lum[q]
      const d = y < H - 1 ? lum[rb[y + 1] + x] : c
      let best = M[q]
      if (msk) {
        if (x > 0 && M[q - 1] < best) best = M[q - 1]
        if (x < last && M[q + 1] < best) best = M[q + 1]
        return best + Math.abs(r - l) + Math.abs(d - u) + BIAS_TABLE[msk[i]]
      }
      if (x > 0) { const e = M[q - 1] - best; best += e & (e >> 31) }
      if (x < last) { const e = M[q + 1] - best; best += e & (e >> 31) }
      return best + Math.abs(r - l) + Math.abs(d - u)
    }

  // Initial DP, whole image.
  for (let x = 0; x < W; x++) M[x] = m0(0, x, W - 1)
  for (let y = 1; y < H; y++) for (let x = 0; x < W; x++) M[y * W + x] = mAt(y * W + x, (y - 1) * W + x, x, W - 1, y)

  function updateDP() {
    const last = cw - 1
    let pLo = 1, pHi = 0
    // Row 0.
    {
      const s = seam[0]
      const lo = s - 3 < 0 ? 0 : s - 3, hi = s + 3 > last ? last : s + 3
      const r0 = rb[0]
      for (let x = lo; x <= hi; x++) {
        const v = m0(r0, x, last)
        if (v !== M[r0 + x]) { M[r0 + x] = v; if (pLo > pHi) { pLo = x; pHi = x } else pHi = x }
      }
    }
    for (let y = 1; y < H; y++) {
      const r = rb[y], dq = r - rb[y - 1], s = seam[y]
      let lo = s - 3, hi = s + 3
      if (pLo <= pHi) { if (pLo - 1 < lo) lo = pLo - 1; if (pHi + 1 > hi) hi = pHi + 1 }
      if (lo < 0) lo = 0
      if (hi > last) hi = last
      let cLo = 1, cHi = 0
      for (let x = lo; x <= hi; x++) {
        const i = r + x
        const v = mAt(i, i - dq, x, last, y)
        if (v !== M[i]) {
          M[i] = v
          if (cLo > cHi) { cLo = x; cHi = x } else cHi = x
        }
      }
      pLo = cLo; pHi = cHi
    }
  }

  function findSeam() {
    const lastRow = rb[H - 1]
    let x = 0
    for (let i = 1; i < cw; i++) if (M[lastRow + i] < M[lastRow + x]) x = i
    seam[H - 1] = x
    const last = cw - 1
    for (let y = H - 1; y > 0; y--) {
      const i = rb[y] + x, q = rb[y - 1] + x
      let best = M[q], nx = x
      if (forward) {
        const u = lum[q]
        if (x > 0) { const v = M[q - 1] + Math.abs(u - lum[i - 1]); if (v < best) { best = v; nx = x - 1 } }
        if (x < last && M[q + 1] + Math.abs(u - lum[i + 1]) < best) nx = x + 1
      } else {
        if (x > 0 && M[q - 1] < best) { best = M[q - 1]; nx = x - 1 }
        if (x < last && M[q + 1] < best) nx = x + 1
      }
      x = nx
      seam[y - 1] = x
    }
  }

  function removeCurrentSeam() {
    const base = count * H
    for (let y = 0; y < H; y++) {
      const r = rb[y], s = seam[y]
      paths[base + y] = src[r + s]
      if (msk && msk[r + s] === MASK_REMOVE) removeLeft--
      if (2 * s < cw - 1) {
        for (let a = 0; a < planes.length; a++) planes[a].copyWithin(r + 1, r, r + s)
        rb[y] = r + 1
      } else {
        for (let a = 0; a < planes.length; a++) planes[a].copyWithin(r + s, r + s + 1, r + cw)
      }
    }
    cw--
    count++
    if (removeLeft === 0 && goneAt < 0) goneAt = count
    updateDP()
  }

  return {
    advance(n, shouldStop) {
      const target = Math.min(n, limit)
      while (count < target) {
        if (shouldStop && shouldStop()) break
        findSeam()
        removeCurrentSeam()
      }
      return count
    },
    seams() {
      return { paths, count, width: W, height: H }
    },
    get count() { return count },
    get limit() { return limit },
    get removeLeft() { return removeLeft },
    get goneAt() { return goneAt },
  }
}

// ─── Applying seams, at the carver's resolution or any other ───────────────

/**
 * Apply the first seams of a carver's paths to `target` — the same image the
 * carver ran on, or the same picture at another resolution — so its width
 * becomes `newWidth`. Each target row drops (or duplicates) pixels for
 * seams 0, 1, 2… until exactly |newWidth − width| are taken. At the
 * carver's own resolution a seam is one pixel per row, so shrinking by k is
 * exactly the carved image after k seams. At another resolution a seam is a
 * band ≈ width / carver width columns wide, centred on the seam's position
 * interpolated between carver rows (so a proxy's seams stay smooth, not
 * stepped, on a bigger image). If a row runs out of recorded seams it takes
 * evenly spaced pixels for the rest (only at large scale mismatches).
 *
 * Enlarging keeps every pixel and follows each taken one with the average
 * of itself and its right neighbour.
 *
 * @param {{data: Uint32Array, width: number, height: number}} target
 * @param {{paths: Int32Array, count: number, width: number, height: number}} seams
 * @param {number} newWidth - 0 to 2 × the target's width (each column is
 *   duplicated at most once); anything else throws a RangeError
 * @param {object} [opts]
 * @param {Array<Int32Array|Uint8Array|Uint32Array>} [opts.carry] - per-pixel planes of
 *   the target to carry through the same edit (an inserted pixel copies its
 *   left neighbour's value)
 * @param {boolean} [opts.marks] - also return a Uint8Array over the TARGET
 *   marking the taken pixels (which source pixels a seam removed or duplicated)
 * @param {Uint8Array|null} [opts.mask] - MASK_* per TARGET pixel. Only used
 *   when projecting onto another resolution, where a band can straddle a
 *   mask edge: a row takes its MASK_REMOVE pixels first (so a removal leaves
 *   no remnant at any size), and a band steers around MASK_PROTECT pixels
 *   while any unprotected column is left in the row.
 * @returns {{image: object, carried: Array, marks: Uint8Array|null}}
 */
export function applySeams(target, seams, newWidth, { carry = [], marks = false, mask = null } = {}) {
  const Wt = target.width, Ht = target.height
  const K = Math.abs(newWidth - Wt)
  const enlarge = newWidth > Wt
  // Each column is duplicated at most once (and a shrink can't go below 0).
  if (K > Wt || !(newWidth >= 0)) {
    throw new RangeError(`content-aware-resize: cannot make a ${Wt}-wide image ${newWidth} wide (0 to ${2 * Wt})`)
  }
  const outW = newWidth
  const out = new Uint32Array(outW * Ht)
  const carried = carry.map((plane) => new plane.constructor(outW * Ht))
  const markPlane = marks ? new Uint8Array(Wt * Ht) : null
  if (K === 0) {
    out.set(target.data)
    carry.forEach((plane, i) => carried[i].set(plane))
    return { image: { data: out, width: outW, height: Ht }, carried, marks: markPlane }
  }

  const { paths, count, width: w, height: h } = seams
  const same = w === Wt && h === Ht
  const r = Wt / w // target columns per carver column
  const taken = new Uint8Array(Wt)
  let rowMask = null

  /**
   * Take the untaken target column nearest to `X` (searching outward); false
   * when none is left. With a mask, the nearest UNPROTECTED one wins however
   * far it is — a bounded reach still lost protected pixels next to a dense
   * run of seams (12 of 240 000 at a 50 % shrink), and the unbounded search
   * costs ~0.1 s at 24 MP.
   */
  const takeNear = (X) => {
    if (rowMask) {
      for (let d = 0; d < Wt; d++) {
        const a = X - d, b = X + d
        if (a >= 0 && a < Wt && !taken[a] && rowMask[a] !== MASK_PROTECT) { taken[a] = 1; return true }
        if (d > 0 && b < Wt && !taken[b] && rowMask[b] !== MASK_PROTECT) { taken[b] = 1; return true }
      }
    }
    for (let d = 0; d < Wt; d++) {
      const a = X - d, b = X + d
      if (a >= 0 && a < Wt && !taken[a]) { taken[a] = 1; return true }
      if (d > 0 && b >= 0 && b < Wt && !taken[b]) { taken[b] = 1; return true }
    }
    return false
  }

  for (let Y = 0; Y < Ht; Y++) {
    taken.fill(0)
    let n = 0
    rowMask = !same && mask ? mask.subarray(Y * Wt, (Y + 1) * Wt) : null
    if (rowMask && !enlarge) {
      for (let X = 0; X < Wt && n < K; X++) if (rowMask[X] === MASK_REMOVE) { taken[X] = 1; n++ }
    }
    if (same) {
      for (let s = 0; s < count && n < K; s++) {
        const X = paths[s * h + Y]
        if (!taken[X]) { taken[X] = 1; n++ }
      }
    } else {
      // Between carver rows, a seam's position is interpolated (else every
      // carver row would shift it by a whole band: a staircase on vertical
      // edges). Seam s takes the next slice of an exact running total,
      // round((s+1)·r) − round(s·r) columns, nearest its centre.
      const yf = Math.min(h - 1, Math.max(0, ((Y + 0.5) * h) / Ht - 0.5))
      const y0 = Math.floor(yf), y1 = Math.min(h - 1, y0 + 1), t = yf - y0
      for (let s = 0; s < count && n < K; s++) {
        const x = paths[s * h + y0] * (1 - t) + paths[s * h + y1] * t
        const centre = (x + 0.5) * r - 0.5
        let quota = Math.min(K - n, Math.round((s + 1) * r) - Math.round(s * r))
        const start = Math.round(centre - (quota - 1) / 2)
        for (let j = 0; quota > 0; j++, quota--) {
          if (!takeNear(Math.min(Wt - 1, Math.max(0, start + j)))) break
          n++
        }
      }
    }
    if (n < K) {
      // Out of recorded seams: spread the rest evenly over what's left.
      const rest = K - n
      for (let j = 0; j < rest; j++) {
        let X = Math.min(Wt - 1, Math.floor(((j + 0.5) * Wt) / rest))
        while (taken[X]) X = (X + 1) % Wt
        taken[X] = 1
      }
    }

    const row = Y * Wt
    let o = Y * outW
    if (enlarge) {
      for (let X = 0; X < Wt; X++) {
        const p = target.data[row + X]
        out[o] = p
        for (let c = 0; c < carry.length; c++) carried[c][o] = carry[c][row + X]
        o++
        if (taken[X]) {
          out[o] = blendPixels(p, target.data[row + Math.min(X + 1, Wt - 1)])
          for (let c = 0; c < carry.length; c++) carried[c][o] = carry[c][row + X]
          o++
        }
      }
    } else if (carry.length === 0) {
      // Branchless: every pixel is written and a taken one is overwritten by the
      // next (which pixels are taken is data-dependent, so a branch mispredicts);
      // the row ends once its outW pixels are written.
      const src = target.data, end = o + outW
      for (let X = 0; o < end; X++) {
        out[o] = src[row + X]
        o += 1 - taken[X]
      }
    } else {
      for (let X = 0; X < Wt; X++) {
        if (taken[X]) continue
        out[o] = target.data[row + X]
        for (let c = 0; c < carry.length; c++) carried[c][o] = carry[c][row + X]
        o++
      }
    }
    if (markPlane) for (let X = 0; X < Wt; X++) if (taken[X]) markPlane[row + X] = 1
  }
  return { image: { data: out, width: outW, height: Ht }, carried, marks: markPlane }
}

/**
 * One-shot convenience: carve a packed image to `targetW × targetH` (width
 * first, then height), shrinking or enlarging each axis, at its own
 * resolution. `seamPipeline.js` (used by the worker engine and `resize`)
 * caches carvers and projects onto other resolutions; this is the plain
 * version for tests and small images.
 *
 * With MASK_REMOVE pixels and no explicit targets it carves vertical seams
 * until none are left.
 */
export function carve({ image, mask = null, targetW, targetH, forward = true, onProgress }) {
  let img = image
  let msk = mask
  const hasRemove = !!msk && msk.includes(MASK_REMOVE)
  const tw = targetW ?? (hasRemove ? null : img.width)
  const th = targetH ?? img.height
  const kx = tw == null ? null : Math.abs(tw - img.width)
  const ky = Math.abs(th - img.height)
  const total = (kx ?? img.width) + ky || 1
  let done = 0

  // Width.
  {
    const k = kx
    if (k == null || k > 0) {
      const carver = createSeamCarver(img, { mask: msk, forward, maxSeams: k ?? img.width - 1 })
      if (k == null) {
        while (carver.removeLeft > 0 && carver.count < carver.limit) {
          carver.advance(carver.count + 1)
          onProgress?.(Math.min(1, ++done / total))
        }
      } else {
        for (let i = 0; i < k; i++) { carver.advance(i + 1); onProgress?.(Math.min(1, ++done / total)) }
      }
      const newW = k == null ? img.width - carver.count : tw
      const res = applySeams(img, carver.seams(), newW, { carry: msk ? [msk] : [] })
      img = res.image
      msk = msk ? res.carried[0] : null
    }
  }
  // Height, on the transpose.
  if (ky > 0) {
    const t = transposeImage(img)
    const tm = msk ? transpose(msk, img.width, img.height) : null
    const carver = createSeamCarver(t, { mask: tm, forward, maxSeams: ky })
    for (let i = 0; i < ky; i++) { carver.advance(i + 1); onProgress?.(Math.min(1, ++done / total)) }
    const res = applySeams(t, carver.seams(), th, { carry: tm ? [tm] : [] })
    img = transposeImage(res.image)
    msk = tm ? transpose(res.carried[0], res.image.width, res.image.height) : null
  }
  return { image: img, mask: msk }
}
