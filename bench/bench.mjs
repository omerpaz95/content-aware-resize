// SPDX-License-Identifier: Apache-2.0
/**
 * Micro-benchmark: per-seam cost of the incremental carver and end-to-end
 * `resize` times on a synthetic photo-like image (smooth shading + noise).
 *
 *   npm run bench
 */
import { createSeamCarver, packImage, resize } from '../src/index.js'

function photo(width, height) {
  let seed = 7
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const v = 110 + Math.round(30 * Math.sin(x / 40) + 20 * Math.cos(y / 33) + rnd() * 12)
    data.set([v, (v * 0.9) | 0, (v * 0.8) | 0, 255], (y * width + x) * 4)
  }
  return { data, width, height }
}

const ms = (t0) => performance.now() - t0

for (const [w, h] of [[1224, 816], [2448, 1632]]) {
  const img = photo(w, h)
  const mp = ((w * h) / 1e6).toFixed(1)
  let t0 = performance.now()
  const carver = createSeamCarver(packImage(img), { maxSeams: 300 })
  const init = ms(t0)
  carver.advance(5) // warm up the JIT
  t0 = performance.now()
  carver.advance(305)
  const perSeam = ms(t0) / (carver.count - 5)
  console.log(`${w}×${h} (${mp} MP): carver setup ${init.toFixed(0)} ms, ${perSeam.toFixed(2)} ms/seam over ${carver.count - 5} seams`)
}

{
  const img = photo(3000, 2000)
  let t0 = performance.now()
  await resize(img, { width: 2000, maxCarvePixels: 1_000_000 })
  console.log(`3000×2000 → 2000×2000, carved on a 1 MP proxy: ${ms(t0).toFixed(0)} ms`)
  t0 = performance.now()
  await resize(img, { width: 2000, maxCarvePixels: 4_000_000 })
  console.log(`3000×2000 → 2000×2000, carved on a 4 MP copy: ${ms(t0).toFixed(0)} ms`)
}
