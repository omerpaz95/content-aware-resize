// SPDX-License-Identifier: Apache-2.0
/**
 * Content-aware resize of a PNG in Node.
 *
 *   node examples/node/resize.mjs photo.png out.png --width 800
 *   node examples/node/resize.mjs photo.png out.png --height 600 --protect 120,40,200,300
 *   node examples/node/resize.mjs photo.png out.png --remove 300,80,60,240 --keep-size
 *
 * Without an input file it draws a small synthetic scene, saves it as
 * out-input.png and resizes that to 70 % of its width (out-resized.png).
 * Rects are x,y,w,h in pixels of the input. Uses `pngjs` (a dev dependency)
 * only for reading and writing PNG files; the library itself has no dependencies.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { PNG } from 'pngjs'
import { resize, removeObject, regionMask, MASK_PROTECT, MASK_REMOVE } from '../../src/index.js'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    width: { type: 'string' },
    height: { type: 'string' },
    protect: { type: 'string' },
    remove: { type: 'string' },
    'keep-size': { type: 'boolean', default: false },
    'max-carve-pixels': { type: 'string' },
  },
})

const readPng = (path) => {
  const png = PNG.sync.read(readFileSync(path))
  return { data: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), width: png.width, height: png.height }
}
const writePng = (path, { data, width, height }) => {
  const png = new PNG({ width, height })
  png.data = Buffer.from(data.buffer, data.byteOffset, data.length)
  writeFileSync(path, PNG.sync.write(png))
}

/** A sky, a horizon, a sun and three trees: lots of flat area for seams to take. */
function scene(width, height) {
  const data = new Uint8ClampedArray(width * height * 4)
  const trees = [0.18, 0.5, 0.8].map((f) => f * width)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let rgb = y < height * 0.65
      ? [90 + (y / height) * 120, 150 + (y / height) * 80, 235]
      : [70, 120 + ((x * 7 + y * 3) % 11), 60]
    if ((x - width * 0.75) ** 2 + (y - height * 0.2) ** 2 < (height * 0.08) ** 2) rgb = [255, 220, 90]
    for (const tx of trees) {
      if (Math.abs(x - tx) < width * 0.012 && y > height * 0.45 && y < height * 0.7) rgb = [90, 60, 30]
      if ((x - tx) ** 2 + (y - height * 0.42) ** 2 < (height * 0.09) ** 2) rgb = [30, 100 + ((x + y) % 9), 40]
    }
    data.set([...rgb, 255], (y * width + x) * 4)
  }
  return { data, width, height }
}

const rectOf = (s) => {
  const [x, y, w, h] = s.split(',').map(Number)
  return { x, y, w, h }
}

let [input, output = 'out-resized.png'] = positionals
let image
if (input) image = readPng(input)
else {
  image = scene(480, 270)
  writePng('out-input.png', image)
  console.log('wrote out-input.png (480×270 synthetic scene)')
}

const { width: W, height: H } = image
let mask = null
if (values.protect || values.remove) {
  mask = new Uint8Array(W * H)
  for (const [spec, mode, value] of [[values.protect, 'protect', MASK_PROTECT], [values.remove, 'remove', MASK_REMOVE]]) {
    const m = spec ? regionMask(rectOf(spec), mode, W, H, W, H) : null
    if (m) for (let i = 0; i < m.length; i++) if (m[i]) mask[i] = value
  }
}

const maxCarvePixels = values['max-carve-pixels'] ? Number(values['max-carve-pixels']) : 2_000_000
const t0 = performance.now()
const out = values.remove
  ? await removeObject(image, mask, { keepSize: values['keep-size'], maxCarvePixels })
  : await resize(image, {
    width: values.width ? Number(values.width) : (input || values.height ? W : Math.round(W * 0.7)),
    height: values.height ? Number(values.height) : H,
    mask,
    maxCarvePixels,
  })
writePng(output, out)
console.log(`${W}×${H} → ${out.width}×${out.height} in ${Math.round(performance.now() - t0)} ms, wrote ${output}`)
