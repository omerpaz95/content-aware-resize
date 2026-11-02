# content-aware-resize

**Content-aware image resize (seam carving) for JavaScript** — shrink or stretch photos without squashing what matters, remove objects, protect regions. Forward energy, an incremental dynamic-programming carver, and a Web Worker runner; zero dependencies, works in the browser and in Node.

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Tests](https://github.com/omerpaz95/content-aware-resize/actions/workflows/test.yml/badge.svg)](https://github.com/omerpaz95/content-aware-resize/actions/workflows/test.yml)

**[Try it live in Reimagine.AI →](https://www.reimagine-ai.space/tools/content-aware-scale?utm_source=github&utm_medium=readme&utm_campaign=content-aware-resize)** — this package powers the Smart Resize tool of Reimagine.AI, an AI image editor in the browser.

| Original (480 × 270) | Plain resize to 336 × 270 | `resize(image, { width: 336 })` |
| :---: | :---: | :---: |
| ![original](docs/scene.png) | ![scaled](docs/scene-scaled.png) | ![seam carved](docs/scene-carved.png) |

The plain resize squeezes the trees and turns the sun into an ellipse; seam carving takes the width out of the empty sky and grass instead. Object removal (`removeObject` with `keepSize: true`) takes out the left tree and grows the picture back to 480 × 270:

![object removed](docs/scene-removed.png)

## Features

- **Seam carving with forward energy** (Rubinstein, Shamir & Avidan 2008), the variant that keeps straight lines and edges intact; classic gradient energy (Avidan & Shamir 2007) is available too.
- **Shrink and enlarge** along either axis, up to ±50 % per call. Enlarging inserts *k distinct* seams, never one seam *k* times.
- **Fast incremental carver**: after each seam only the part of the dynamic-programming table that can have changed is recomputed — and the result is **bit-identical** to a full recomputation (the tests check it seam for seam). About 0.3 ms per seam on a 1-megapixel image in Node.
- **Carve once, apply at any resolution**: seams are recorded in the image's *original* columns, so one carve drives shrinking, enlarging, and projection onto the same picture at another resolution (carve a 1 MP proxy, apply to a 24 MP original).
- **Protect and remove masks**: seams go around protected pixels whenever they can; removal masks attract seams until the object is gone — optionally growing the image back to its original size (*object removal*).
- **Aspect-ratio presets** that land on the exact pixel ratio (3000 × 2000 → 1:1 is 2000 × 2000, not 2001 × 2000).
- **Off the main thread**: a DOM-free message engine, a Web Worker shell, and a runner with live previews, cancellation, carve-ahead while idle, and an automatic in-process fallback when workers are unavailable.
- **Alpha-aware**: transparent areas are cheap to carve and blending never darkens edges.
- Plain ES modules, no dependencies, no build step. Runs in browsers, Web Workers and Node ≥ 18.

## Install

Not on npm yet — install from GitHub:

```bash
npm install github:omerpaz95/content-aware-resize
```

## Quick start

```js
import { resize } from 'content-aware-resize'

// RGBA pixels: an ImageData, or any { data: Uint8ClampedArray, width, height }.
const image = { data: new Uint8ClampedArray(640 * 400 * 4).fill(200), width: 640, height: 400 }

const narrower = await resize(image, { width: 480 })
console.log(narrower.width, narrower.height) // 480 400

const taller = await resize(image, { height: 520 })
console.log(taller.width, taller.height) // 640 520
```

### In the browser, with a canvas

```js browser
import { resize } from 'content-aware-resize'

const ctx = canvas.getContext('2d')
const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height)

const out = await resize(pixels, {
  width: Math.round(canvas.width * 0.75),
  maxCarvePixels: 1_000_000, // carve a ≤ 1 MP copy, apply the seams to the full image
})
canvas.width = out.width
canvas.height = out.height
ctx.putImageData(out, 0, 0) // `out` is an ImageData in the browser
```

`resize` runs on the thread that calls it (it yields between slices only when you pass a `signal`). For interactive use, run it in a worker with [`createSeamRunner`](#createseamrunneroptions).

### Protect a region, or remove an object

```js
import { resize, removeObject, regionMask } from 'content-aware-resize'

const image = { data: new Uint8ClampedArray(400 * 300 * 4).fill(180), width: 400, height: 300 }

// A rectangle (in the image's pixels) that must survive untouched.
const keep = regionMask({ x: 100, y: 50, w: 120, h: 200 }, 'protect', 400, 300, 400, 300)
const out = await resize(image, { width: 260, mask: keep })
console.log(out.width) // 260

// Carve an object away, then grow the image back to its original size.
const object = regionMask({ x: 300, y: 40, w: 30, h: 220 }, 'remove', 400, 300, 400, 300)
const cleaned = await removeObject(image, object, { keepSize: true })
console.log(cleaned.width, cleaned.height) // 400 300
```

Masks are plain `Uint8Array`s with one entry per pixel (`MASK_NONE` = 0, `MASK_PROTECT` = 1, `MASK_REMOVE` = 2), so you can also paint them yourself — from a brush, a segmentation model, anything.

### Node: resize a PNG file

[`examples/node/resize.mjs`](examples/node/resize.mjs) reads and writes PNGs with `pngjs` (a dev dependency):

```bash
node examples/node/resize.mjs                       # draws a test scene, writes out-input.png and out-resized.png
node examples/node/resize.mjs photo.png out.png --width 800
node examples/node/resize.mjs photo.png out.png --height 600 --protect 120,40,200,300
node examples/node/resize.mjs photo.png out.png --remove 300,80,60,240 --keep-size
```

### Browser demo

[`examples/browser/index.html`](examples/browser/index.html) is a small editor: live preview while you drag the sliders (carved in a Web Worker on a 1 MP proxy), Apply at up to 4 MP, and a rectangle you drag to protect or remove. Serve the repository root over HTTP (module workers do not load from `file://`):

```bash
npx serve .            # or: python3 -m http.server
# open http://localhost:3000/examples/browser/   (or :8000 for Python)
```

## API

Everything is exported from the package root. Pixels come in two shapes:

- **RGBA** — `{ data: Uint8ClampedArray, width, height }`, e.g. an `ImageData`.
- **Packed** — `{ data: Uint32Array, width, height }`, one 32-bit word per pixel (the little-endian view of the same RGBA bytes, made by `packImage` without copying). The lower-level functions use this, so a pixel moves as a single 32-bit copy.

### High level

#### `resize(image, options) → Promise<ImageData>`

Resizes `image` (RGBA) to `options.width × options.height`.

| Option | Type | Default | |
| --- | --- | --- | --- |
| `width`, `height` | `number` | unchanged | Target size; each within ±50 % of the original (`MAX_CHANGE`). |
| `mask` | `Uint8Array \| null` | `null` | `MASK_*` per pixel. Protected pixels are kept, `MASK_REMOVE` pixels are carved first. |
| `maxCarvePixels` | `number` | `Infinity` | Carve a downscaled copy of at most this many pixels and project its seams onto the full image. |
| `onProgress` | `(fraction) => void` | | Called with 0…1 while carving. |
| `signal` | `AbortSignal` | | Abort; the promise rejects with an `AbortError`. |

Resolves with an `ImageData` where that constructor exists (browsers, workers) and a plain `{ data, width, height }` elsewhere (Node). Rejects with a `RangeError` whose `code` is `'too-large'` when an axis changes by more than 50 %. The input is never modified.

#### `removeObject(image, mask, options?) → Promise<ImageData>`

Carves seams through the `MASK_REMOVE` pixels of `mask` until none are left. Options: `axis` (`'x'` = vertical seams, the image gets narrower; `'y'` = horizontal seams, shorter; default: across the object's shorter side, which needs fewer seams), `keepSize` (insert as many seams again afterwards, restoring the original size), plus `maxCarvePixels`, `onProgress` and `signal` as above. `MASK_PROTECT` pixels in the same mask take precedence: a seam goes around them whenever it can, even when crossing one would reach more of the object. Rejects with `code: 'too-large'` when the object is more than half the image along the chosen axis.

#### `regionMask(region, mode, fromW, fromH, width, height) → Uint8Array | null`

Rasterises a selection into a `MASK_*` plane of `width × height`. `region` is `{ x, y, w, h, mask? }` in `fromW × fromH` pixels; the optional `mask` is a coverage image `{ data, width, height }` (0–255 per pixel) stretched over the rectangle, for free-form selections — a pixel counts from half coverage at its centre (`MASK_THRESHOLD`). Scaled down (smaller than `fromW × fromH` along an axis), a pixel counts if any coverage in its footprint reaches half, so a thin selection never vanishes from a proxy. `mode` is `'protect'` or `'remove'`. Because it rasterises at any size, the same selection can be handed to a proxy carve and to the full-resolution projection. Returns `null` without a region or mode, or when nothing is covered.

### Off the main thread

#### `createSeamRunner(options?)`

Runs the engine in a module Web Worker when one can be created, and in-process otherwise (Node, a Content-Security-Policy without workers, a worker that crashed — it falls back by itself). The API is the same either way.

- `options.forceInProcess` — never use a worker.
- `options.createWorker` — `() => Worker | null`, to build the worker yourself (for example from a URL your bundler emits). The default is `new Worker(new URL('./seamWorker.js', import.meta.url), { type: 'module' })`, a form Vite and webpack 5 bundle automatically.

| Method | |
| --- | --- |
| `open({ getPixels, proxyMax?, carveMax?, idle? })` | Start a session. `getPixels()` returns RGBA pixels (its buffer is transferred — a copy of the pixels when they are a view into a larger buffer — so return a copy if you still need it); it is called again whenever the session must be re-sent. Previews carve a proxy of ≤ `proxyMax` pixels (default `DEFAULT_PROXY_MAX_PIXELS` = 1 000 000), `apply` carves at ≤ `carveMax` (default `DEFAULT_CARVE_MAX_PIXELS` = 4 000 000). `idle: false` disables carving ahead. |
| `configure({ region, mode })` | Set or clear the selection (`regionMask`'s `region`, in the session's pixels; `mode` `'protect' \| 'remove' \| null`). |
| `preview(plan, onProgress?)` | `Promise<RGBA \| null>`: the result at the session's size, carved on the proxy. A newer preview, a `configure`, an `apply` or a new `open` settles older ones with `null`. |
| `apply(plan, { original? }, onProgress?)` | `Promise<{ working, original }>`: carved at `carveMax` and projected onto the session's pixels and, optionally, onto `original` — RGBA pixels or a promise of them (carving starts before it arrives). |
| `cancel()` | Stop a running `apply` (it rejects with `SeamCancelledError`); the next call starts afresh. |
| `close()` / `dispose()` | End the session / release the worker for good. |
| `isOffThread` | `true` while a worker is in use. |

A **plan** is `{ mode: 'resize', fw, fh }` (target width and height as fractions of the session's size, 0.5 – 1.5) or `{ mode: 'remove', axis: 'x' | 'y', keepSize }`.

```js browser
import { createSeamRunner } from 'content-aware-resize'

const runner = createSeamRunner()
const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height)
runner.open({ getPixels: () => new ImageData(new Uint8ClampedArray(pixels.data), pixels.width, pixels.height) })
runner.configure({ region: { x: 40, y: 30, w: 100, h: 120 }, mode: 'protect' })

// While a slider moves: cheap previews, carved on the proxy.
const preview = await runner.preview({ mode: 'resize', fw: 0.7, fh: 1 })
if (preview) ctx.putImageData(new ImageData(preview.data, preview.width, preview.height), 0, 0)

// On "Apply": a higher-resolution carve.
const { working } = await runner.apply({ mode: 'resize', fw: 0.7, fh: 1 })
console.log(working.width === Math.round(pixels.width * 0.7)) // true
runner.dispose()
```

**Bundlers.** The default worker is created with `new Worker(new URL('./seamWorker.js', import.meta.url), { type: 'module' })`, the pattern webpack 5 and Vite recognise. If your bundler pre-bundles dependencies and rewrites `import.meta.url` (Vite's `optimizeDeps`), either exclude the package from pre-bundling or build the worker yourself:

```js bundler
// vite.config.js
export default { optimizeDeps: { exclude: ['content-aware-resize'] } }
```

```js bundler
// …or with Vite's worker import
import SeamWorker from 'content-aware-resize/worker?worker'
const runner = createSeamRunner({ createWorker: () => new SeamWorker() })
```

#### `createSeamEngine(post, { yieldNow? })`

The message-driven core the worker wraps — DOM-free, so it can run anywhere. `post(msg, transfer?)` receives replies; `engine.handle(msg)` takes requests. Use it to host the engine in your own worker, a `SharedWorker`, a Node `worker_thread`, etc. The protocol (`session`, `config`, `preview`, `apply`, `original`, `cancel`, `drop` → `progress`, `preview`, `applied`, `error`) is documented at the top of [`src/seamEngine.js`](src/seamEngine.js). The package's own worker is [`src/seamWorker.js`](src/seamWorker.js) (`content-aware-resize/worker`), four lines long.

### Pipeline: plans, stages and projection

#### `createPipeline({ image, mask?, forward? })`

Carves plans on a packed `image` (typically a proxy) and caches the carvers, so a second plan along the same axis — another slider position — usually needs no new seams at all.

- `pipeline.prepare(plan, { isStale?, yieldNow?, onProgress? }) → Promise<stages | null>` — carves what `plan` needs and returns the resolved **stages** (an axis, the fraction of the original size it ends at, and the recorded seams). Work runs in ~30 ms slices; `yieldNow` is awaited between them and `isStale()` returning true gives up (resolves `null`). Throws `Error('too-large')` beyond `MAX_CHANGE`.
- `pipeline.warm(plan, ctx)` — keep computing the first stage's seams in the background.

#### `projectStages(target, stages, { mask? }) → packed`

Applies stages to `target`: the carved image itself or **the same picture at any other resolution**. Pass the selection's mask *at the target's size* (`regionMask`) so a removal is complete and protected pixels stay intact there too.

```js
import { createPipeline, projectStages, downsample, fitPixels, packImage } from 'content-aware-resize'

const full = packImage({ data: new Uint8ClampedArray(2000 * 1000 * 4).fill(128), width: 2000, height: 1000 })
const size = fitPixels(full.width, full.height, 250_000) // a ≤ 0.25 MP proxy
const proxy = downsample(full, size.width, size.height)

const stages = await createPipeline({ image: proxy }).prepare({ mode: 'resize', fw: 0.6, fh: 1.2 })
const out = projectStages(full, stages)
console.log(out.width, out.height) // 1200 1200
```

Also exported: `planStages(plan)` (the stage list before carving), `downsample(packed, w, h)` (area average, alpha-weighted), `fitPixels(w, h, maxPixels)` (scale-down-only fit), `MAX_CHANGE` (0.5), `MASK_THRESHOLD` (128).

### The carver

#### `createSeamCarver(packed, { mask?, forward = true, maxSeams? })`

An incremental vertical-seam carver over a private copy of the image's intensities; it never touches pixels. For horizontal seams, carve the transpose (`transposeImage`).

- `carver.advance(n, shouldStop?) → count` — compute seams until `count ≥ n`, the limit, or `shouldStop()`.
- `carver.seams() → { paths, count, width, height }` — seam `s` is `paths[s * height + y]` for each row `y`, as a column of the **original** image.
- `carver.count`, `carver.limit` (≤ `maxSeams`, ≤ width − 1), `carver.removeLeft` (`MASK_REMOVE` pixels not yet carved), `carver.goneAt` (the seam count at which none were left, −1 until then).

#### `applySeams(target, seams, newWidth, { carry?, marks?, mask? }) → { image, carried, marks }`

Builds the result from recorded seams: drops the first `|newWidth − width|` seams to shrink, duplicates them to enlarge, or — when `target` has another size than the carver's image — projects them as bands. `carry` lists extra per-pixel planes edited the same way (e.g. a mask), `marks: true` returns which target pixels were taken, `mask` steers a projection around protected pixels. `newWidth` runs from 0 to twice the target's width (enlarging duplicates each column at most once); anything else throws a `RangeError`, as do `carve` and `insertSeams` asked for more.

```js
import { createSeamCarver, applySeams, packImage } from 'content-aware-resize'

const small = packImage({ data: new Uint8ClampedArray(100 * 60 * 4).fill(90), width: 100, height: 60 })
const carver = createSeamCarver(small, { maxSeams: 30 })
carver.advance(30)
const seams = carver.seams()

console.log(applySeams(small, seams, 80).image.width) // 80
console.log(applySeams(small, seams, 120).image.width) // 120

// The same seams on the picture at twice the resolution: each seam becomes a 2-px band.
const big = packImage({ data: new Uint8ClampedArray(200 * 120 * 4).fill(90), width: 200, height: 120 })
console.log(applySeams(big, seams, 160).image.width) // 160
```

#### Building blocks

`carve({ image, mask?, targetW?, targetH?, forward?, onProgress? }) → { image, mask }` (one-shot carve at the image's own resolution, width then height; with `MASK_REMOVE` pixels and no targets it removes the object), `energy(packed)` (gradient energy), `forwardEnergy(packed)` (the `{ cu, cl, cr }` forward-energy costs), `minSeam(grid, width, height)`, `removeSeam(packed, seam)`, `insertSeams(packed, seams)`, `intensity(pixel)`, `blendPixels(p, q)`, `transpose(array, width, height)`, `transposeImage(packed)`, `packImage(rgba)`, and the constants `MASK_NONE`, `MASK_PROTECT`, `MASK_REMOVE`.

### Sizing helpers

```js
import { fracsForAspect, pxAt, matchingAspect, removalAxis, ASPECT_PRESETS } from 'content-aware-resize'

// 3000 × 2000 to 1:1: shrink the width (carving away beats inserting).
const f = fracsForAspect(3000, 2000, 1)
console.log(pxAt(3000, f.fw), pxAt(2000, f.fh)) // 2000 2000
console.log(matchingAspect(3000, 2000, f.fw, f.fh)) // 1:1

// 16:9 to 9:16 needs more than ±50 % on either axis.
console.log(fracsForAspect(1600, 900, 9 / 16)) // null

console.log(removalAxis({ x: 0, y: 0, w: 30, h: 80 }, 200, 100).axis) // x
console.log(ASPECT_PRESETS.map((p) => p.label).join(' ')) // 1:1 4:5 3:4 3:2 16:9 9:16
```

`fracsForAspect(width, height, ratio)` → `{ fw, fh } | null` (exact pixel fractions, shrinking the long axis when that fits the cap, else growing the other), `clampFrac(f)` (clamp to 0.5 – 1.5, rounded to 0.1 %), `pxAt(size, frac)`, `matchingAspect(width, height, fw, fh)` (the preset id within 0.5 %, or `null`), `removalAxis(rect, width, height)` → `{ axis, seams, fits }`, `ratioForLabel('16:9')`, `MIN_FRAC`, `MAX_FRAC`.

## How it works

### Seams and energy

A **vertical seam** is a path of one pixel per row, each within one column of the one above (8-connected). Removing the seam with the lowest total *energy* narrows the image by one pixel while disturbing it as little as possible; repeating that is **seam carving** (Avidan & Shamir 2007). The minimum seam is found by dynamic programming over a cumulative cost table

  M(y, x) = e(y, x) + min( M(y−1, x−1), M(y−1, x), M(y−1, x+1) )

and a backtrack from the cheapest entry of the last row.

Energy is measured on one channel: luminance premultiplied by alpha, plus 20 % of alpha itself — so a fully transparent area is flat and attracts seams (useful for cut-outs) while the edge of an opaque shape is not.

The classic energy is the gradient magnitude `|∂I/∂x| + |∂I/∂y|`. It measures the energy *removed* with the seam, but not the energy the removal *creates*: once a seam pixel is gone, its left and right neighbours become adjacent, and if they differ, a new edge appears. On a straight line crossing textured ground, gradient energy happily cuts across the line in some rows and leaves it jagged. **Forward energy** (Rubinstein, Shamir & Avidan 2008) instead charges each step for the new edges it creates:

  C_U(y, x) = |I(y, x+1) − I(y, x−1)|
  C_L(y, x) = C_U(y, x) + |I(y−1, x) − I(y, x−1)|
  C_R(y, x) = C_U(y, x) + |I(y−1, x) − I(y, x+1)|

  M(y, x) = min( M(y−1, x−1) + C_L, M(y−1, x) + C_U, M(y−1, x+1) + C_R )

This package uses forward energy by default; the test suite includes the textbook case (a two-pixel vertical line over diagonal stripes: gradient energy breaks it, forward energy keeps it straight in every row).

### An incremental carver that is exactly a full recomputation

Recomputing the whole table after every seam costs O(width × height) per seam. But removing a seam only changes values *near* it: a pixel's costs depend on its immediate neighbours, which changed only next to the seam, and M(y, x) depends only on the three entries above it. So per seam the carver recomputes

- a ±3-column band around the removed seam in every row (where neighbours or costs changed), plus
- the **front** below changed values: the columns under any value that actually changed in the row above, widened by one per row — and narrowed again wherever a recomputed value comes out equal to the old one.

Values are compared exactly, so the propagation stops precisely where nothing changed and the table is **identical** to a from-scratch recomputation — the tests check every seam against a naive reference carver on noise and on a photo-like image (a narrower ±1 band passed the noise test and failed the photo-like one, which has long fronts; that is why both exist).

Profiling showed the time split between the per-row pixel shift (~50 %) and the DP update (~40 %), and that ~98 % of the cells in the DP front really do change — so narrowing the front further cannot help. The remaining speed came from moving fewer bytes and avoiding branch mispredictions:

- **No cost planes.** Forward costs are recomputed from the intensities where the DP reads them; they are a pure function of the intensities, so they equal the from-scratch values by construction.
- **Integer DP.** Intensities are rounded to bytes, every cost is an integer ≤ 510, so `M ≤ 510 · height` fits an `Int32Array` exactly. Only a masked carve needs a `Float64Array` (for the mask biases).
- **Branchless minimum.** Which neighbour wins is data-dependent, so compare-and-branch mispredicts; the unmasked DP uses `d & (d >> 31)` on the integer difference and `Math.abs` instead of a ternary.
- **Shift the shorter side.** Each row's live pixels sit at an offset `rb[y]` inside a fixed-width slot; removing a pixel shifts whichever side of it is shorter (`copyWithin`), halving the bytes moved on average.

Memory is about **7 bytes per pixel** without a mask (1 byte of intensity, 2 bytes of original column index, 4 bytes of DP) plus 4 bytes per recorded seam row. Together this made the carver about 3× faster than its first, straightforward version: ~0.35 ms per seam at 1 MP and ~1.1 ms at 4 MP (Node).

### One carve, many results

The carver never edits pixels. For every seam it records each row's pixel as a column of the **original** image (it carries a plane of original column indices through the removals). Those paths are all that anything downstream needs:

- **Shrink by k** = drop the pixels of the first k seams. At the carver's own resolution that is exactly the carved image after k seams.
- **Enlarge by k** = duplicate the pixels of the first k seams, each followed by the alpha-weighted average of itself and its right neighbour. These are k *distinct* seams — the ones that would be removed first — as Avidan & Shamir recommend; inserting the single best seam k times would just stretch one column.
- **Any width in between** comes from the same carver, so an interactive slider only re-projects after the first carve.
- **Another resolution.** Projected onto the same picture at another size, each seam becomes a *band* of ≈ target width ÷ carver width columns, centred on the seam's position **interpolated between carver rows**. Snapping each target row to its nearest carver row would shift a seam by a whole band at every carver row — a visible staircase on vertical edges at 2.5× (seen on a 3000 × 2000 photo); interpolating keeps the seams smooth. Band widths come from an exact running total, so the result is always exactly the requested width, and a row that runs out of recorded seams (only at large scale mismatches) takes evenly spaced pixels for the rest.

Height changes run the same code on the transpose (a 64 × 64-tiled transpose, so neither reads nor strided writes leave the cache). A two-axis plan is two **stages**: width first, then height carved on the width stage's output.

### Masks: protect and remove

A mask adds a bias to every DP cell: **−1024 · height** for pixels to remove (seams go through them first) and **+1024 · height · (height + 1)** for protected pixels (seams go around them while any alternative exists). One removal pixel outweighs any sum of real costs along a seam, and one protected pixel outweighs removal pixels on every row, so a seam never cuts through a protected pixel to collect more of the object. Object removal carves until no `MASK_REMOVE` pixel is left — the carver counts them down and records the seam count at which the last one went — and *keep size* then inserts as many seams again, carved on the result with the removal mask cleared.

Projection needs one more step. A band projected from a proxy can straddle a mask edge, so the projection gets the selection's mask **at the target's own size**: each row takes its `MASK_REMOVE` pixels first, and bands steer to the nearest unprotected column. Without this, an object removed via a 1.5–3× smaller proxy left 31–415 of its pixels behind and a protected region lost up to 1,828 pixels in the test images. The proxy's own mask has to be conservative too: `regionMask` (and `resize`'s `mask`) mark a proxy pixel if any part of it is selected, so the proxy carves at least as many seams as the full-size removal needs — a thin free-form selection sampled at pixel centres could vanish from the proxy, and then nothing was removed. With both, a removal is exact for rectangles and free-form masks alike, and a protected region stays intact (both pinned by tests).

### Pipeline, engine and worker

The **pipeline** turns a plan into stages, caches one carver per stage input, and records ~10 % more seams than a stage needs so a projection onto another resolution rarely runs short. Work is done in ~30 ms slices so the caller can yield, cancel or supersede it.

The **engine** is the message protocol for an interactive editor: previews carve a ≤ 1 MP proxy and project onto the full image; Apply carves at ≤ 4 MP and can project the same seams onto a separately-delivered full-resolution original (sent apart, so the carve starts while the original is still decoding). A newer preview makes an older one stale at its next slice. Between messages the engine **carves ahead** — both proxy axes after a new session, then the current plan, then Apply's own carve. Carvers are deterministic in (image, mask, energy), so carving ahead never changes a result (tested); it only moves the work earlier. Measured on a 3000 × 2000 photo: the first preview went from 577 ms to 41 ms after 1 s idle, and Apply from 4.2 s to 58 ms after ~3 s idle.

The **runner** puts the engine in a module Web Worker, transfers pixel buffers instead of copying them, cancels an Apply by terminating the worker, and transparently rebuilds the worker (re-sending the session and selection) on the next call. Without `Worker`, or if the worker fails, it runs the very same engine in-process.

## Performance

Measured by `npm run bench` (Node 22, Intel Core i9-12900K, WSL2; synthetic photo-like image of smooth shading plus noise):

| | |
| --- | --- |
| 1224 × 816 (1.0 MP) | carver setup 21 ms, **0.31 ms per seam** |
| 2448 × 1632 (4.0 MP) | carver setup ~80 ms, **1.5 ms per seam** |
| `resize` 3000 × 2000 → 2000 × 2000, `maxCarvePixels: 1e6` | 270 – 320 ms |
| `resize` 3000 × 2000 → 2000 × 2000, `maxCarvePixels: 4e6` | 1.55 – 1.65 s |

On the photographs it was profiled on, the carver measured ~0.35 ms per seam at 1 MP and ~1.1 ms at 4 MP. Per-seam cost grows a little faster than the pixel count because a larger image has longer DP fronts; carving a proxy and projecting (`maxCarvePixels`) is the main lever for large images.

## Requirements and browser support

- ES2021 modules; no dependencies, no DOM required by the core.
- `createSeamRunner` uses **module workers** (`new Worker(url, { type: 'module' })`): Chrome/Edge 80+, Safari 15+, Firefox 114+. Elsewhere it runs in-process.
- Node ≥ 18 for `resize`, the pipeline, the carver and the engine (`resize` returns a plain `{ data, width, height }` there).
- The packed pixel format assumes a little-endian platform, which covers every mainstream browser and Node platform.

## Limitations

- Changes are capped at ±50 % per axis per call (`MAX_CHANGE`); beyond that seam carving visibly degrades. Chain calls for more, at your own risk.
- `resize` and the carver are CPU-bound and run synchronously in slices on the calling thread — use the runner (a worker) to keep a UI responsive.
- Masks are binary per pixel (soft selections are thresholded at half coverage).
- Seam carving can't invent structure: images without low-energy regions (dense texture edge to edge, faces filling the frame) will show artifacts — protect what matters, or resize less.
- Two-axis resizes carve width first, then height; the optimal seam order of the original paper (a transport map over both directions) is not implemented.
- `resize`, the engine and the runner always use forward energy; gradient energy is available through `createSeamCarver`, `createPipeline` and `carve` (`forward: false`).

## Development

```bash
npm install
npm test          # vitest
npm run bench     # per-seam timings
```

Tests sit next to the code they test (`src/*.test.js`); `readme.test.js` runs every JavaScript example in this README (the browser ones against a minimal canvas stand-in) and checks each `console.log` against the value in its comment, so the examples cannot drift from the code. Only the two bundler-configuration snippets are not executed.

## References

- S. Avidan, A. Shamir. *Seam Carving for Content-Aware Image Resizing.* ACM Transactions on Graphics 26(3) (SIGGRAPH 2007).
- M. Rubinstein, A. Shamir, S. Avidan. *Improved Seam Carving for Video Retargeting.* ACM Transactions on Graphics 27(3) (SIGGRAPH 2008) — forward energy.

## License

[Apache License 2.0](LICENSE) — see also [NOTICE](NOTICE).

## Author

**Omer Paz** — [GitHub](https://github.com/omerpaz95) · [LinkedIn](https://www.linkedin.com/in/omer-paz-63b03120a)

Used in production in [Reimagine.AI](https://www.reimagine-ai.space/tools/content-aware-scale?utm_source=github&utm_medium=readme&utm_campaign=content-aware-resize).
