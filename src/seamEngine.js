// SPDX-License-Identifier: Apache-2.0
/**
 * The message-driven core of the seam-carving worker, DOM-free so
 * `seamRunner.js` can also run it in-process (Node, JSDOM, a CSP without
 * workers, a crashed worker). `seamWorker.js` is just `onmessage → handle`.
 *
 * It is built for an interactive editor: a cheap low-resolution PROXY is
 * carved for live previews, whose seams are projected onto the full-size
 * "working" image; Apply carves at a higher resolution and can project the
 * same seams onto a separate, even larger original.
 *
 * Protocol (buffers are packed RGBA — see `seamCarver.packImage`):
 *
 *   → { type: 'session', buffer, width, height, proxyMax, carveMax, idle }
 *       The working pixels (e.g. the image as shown on screen). A
 *       ≤ proxyMax-pixel proxy is derived here; Apply carves at ≤ carveMax pixels. idle: what to carve ahead while
 *       nothing is asked — 'none', 'proxy' (both axes of the proxy, so the
 *       FIRST preview only projects) or 'all' (also Apply's carve).
 *   → { type: 'config', region, mode }
 *       region: the selection in working px — {x, y, w, h, mask?} with `mask`
 *       an optional coverage image {data, width, height} over the rect — or
 *       null; mode: 'protect' | 'remove' | null. Drops every cached carver.
 *   → { type: 'preview', seq, plan }
 *   ← { type: 'progress', seq, fraction }
 *   ← { type: 'preview', seq, buffer, width, height }
 *   → { type: 'apply', seq, plan, withOriginal }
 *   → { type: 'original', seq, buffer|null, width, height }   withOriginal only; may come any time
 *       The full-size original to project the same seams onto. Sent apart so
 *       the carve starts while the caller is still decoding it; null = none.
 *   ← { type: 'applied', seq, working: {buffer, width, height}, original: {…}|null }
 *   ← { type: 'error', seq, message }              message 'too-large' = the plan exceeds MAX_CHANGE
 *   → { type: 'cancel' }   stop a running apply (it replies 'error' with 'cancelled')
 *   → { type: 'drop' }     forget the session (and stop a running apply)
 *
 * Energy is always forward energy (Rubinstein et al. 2008): it is what
 * photographs need.
 *
 * A newer preview makes an older one stale; it stops at its next slice and
 * never replies. So do a running apply, a config, a session and a drop.
 * An apply makes every preview stale and is never superseded — cancelling
 * one is `worker.terminate()` (or, in-process, `cancel()`). An apply keeps
 * the session and config it started with.
 * Between messages the engine carves ahead ("warm"): the current plan's
 * first stage, then (idle = 'all') Apply's own carve; after a new session or
 * config, both axes of the proxy. Carvers are deterministic in (image, mask,
 * energy), so work done ahead is exactly the work a request would have done
 * (measured on a 3000 × 2000 photo: first preview 577 → 41 ms after 1 s
 * idle, Apply 4.2 s → 58 ms after ~3 s idle). Any message stops it at its
 * next slice; nothing already carved is thrown away.
 */
import { packImage } from './seamCarver.js'
import {
  createPipeline, projectStages, downsample, fitPixels, regionMask,
} from './seamPipeline.js'

/**
 * @param {(msg: object, transfer?: Transferable[]) => void} post
 * @param {object} [opts]
 * @param {() => Promise<void>} [opts.yieldNow] - lets queued messages run between slices
 */
export function createSeamEngine(post, { yieldNow = () => new Promise((r) => setTimeout(r, 0)) } = {}) {
  let working = null      // packed working pixels
  let proxy = null        // packed proxy (=== working when small enough)
  let config = { region: null, mode: null }
  let pipeline = null     // on the proxy
  let applyPipe = null    // Apply's pipeline when it isn't the preview's, cached per session + config
  let workingMask = null  // the selection at the working image's size, for projecting onto it
  let carveMax = 0        // Apply's carve resolution
  let idleWork = 'none'   // see the protocol above
  let latestPreview = 0
  const applies = new Set() // running applies, each { cancelled }
  let pipelineGen = 0     // bumped by every session, config and drop: a preview started before one is stale
  let generation = 0      // bumped on every message; stops the warm loop
  const originals = new Map() // apply seq → the original, or the resolver waiting for it

  const bytesOf = (img) => {
    const u8 = new Uint8ClampedArray(img.data.buffer, img.data.byteOffset, img.width * img.height * 4)
    return u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8.buffer : u8.slice().buffer
  }
  const packed = ({ buffer, width, height }) => packImage({ data: new Uint8ClampedArray(buffer), width, height })

  /** The selection's MASK_* plane at `width × height` (null without one), for `cfg` on the `from` image. */
  const maskAt = (width, height, cfg = config, from = working) => regionMask(cfg.region, cfg.mode, from.width, from.height, width, height)

  const workingMaskFor = () => {
    if (!workingMask) workingMask = maskAt(working.width, working.height)
    return workingMask
  }

  const rebuild = () => {
    pipelineGen++
    pipeline = null
    applyPipe = null
    workingMask = null
    if (proxy) pipeline = createPipeline({ image: proxy, mask: maskAt(proxy.width, proxy.height) })
  }

  /** Apply's pipeline: the preview's own when Apply carves at the proxy's size. */
  const applyPipeline = () => {
    const size = fitPixels(working.width, working.height, carveMax)
    if (size.width === proxy.width && size.height === proxy.height) return pipeline
    if (!applyPipe || applyPipe.width !== size.width || applyPipe.height !== size.height) {
      const image = downsample(working, size.width, size.height)
      applyPipe = createPipeline({ image, mask: maskAt(size.width, size.height) })
    }
    return applyPipe
  }

  /** A context for carving ahead: stale as soon as another message arrives or an Apply runs. */
  const idleCtx = () => {
    const gen = generation
    return { isStale: () => gen !== generation || applies.size > 0, yieldNow }
  }

  /**
   * Both axes' proxy seams, carved ahead. Starts one yield later and only if
   * no message came meanwhile: a session is followed by its config at once,
   * and warming the session's pipeline would build a carver that config drops.
   */
  const prewarm = () => {
    if (idleWork === 'none') return
    const ctx = idleCtx()
    yieldNow()
      .then(() => {
        const p = pipeline
        if (!p || ctx.isStale()) return undefined
        return p.warm({ mode: 'resize', fw: 0.5, fh: 1 }, ctx).then(() => p.warm({ mode: 'resize', fw: 1, fh: 0.5 }, ctx))
      })
      .catch(() => {})
  }

  /** The original for apply `seq` (see the protocol), whenever it arrives. */
  const originalFor = (seq) => {
    const early = originals.get(seq)
    if (early && !early.waiting) { originals.delete(seq); return Promise.resolve(early.value) }
    return new Promise((resolve) => originals.set(seq, { waiting: true, resolve }))
  }
  const receiveOriginal = (msg) => {
    const value = msg.buffer ? packed(msg) : null
    const waiter = originals.get(msg.seq)
    if (waiter?.waiting) { originals.delete(msg.seq); waiter.resolve(value) }
    else originals.set(msg.seq, { waiting: false, value })
  }

  /** A new session, a drop or a cancel ends every running apply: it stops carving and a wait for its original is released. */
  const abortApply = () => {
    for (const job of applies) job.cancelled = true
    for (const entry of originals.values()) if (entry.waiting) entry.resolve(null)
    originals.clear()
  }

  const fail = (seq, e) => post({ type: 'error', seq, message: e?.message || String(e) })

  async function preview(msg) {
    const { seq, plan } = msg
    const gen = pipelineGen
    const stale = () => seq !== latestPreview || applies.size > 0 || gen !== pipelineGen
    if (!pipeline) { fail(seq, new Error('no session')); return }
    try {
      const stages = await pipeline.prepare(plan, {
        isStale: stale,
        yieldNow,
        onProgress: (fraction) => post({ type: 'progress', seq, fraction }),
      })
      if (!stages || stale()) return
      const img = projectStages(working, stages, { mask: workingMaskFor() })
      const buffer = bytesOf(img)
      post({ type: 'preview', seq, buffer, width: img.width, height: img.height }, [buffer])
      // Keep the first stage's seams coming while nothing else is asked, then Apply's.
      const ctx = idleCtx()
      const p = pipeline
      p.warm(plan, ctx)
        .then(() => (idleWork === 'all' && !ctx.isStale() ? applyPipeline().warm(plan, ctx) : undefined))
        .catch(() => {})
    } catch (e) {
      if (!stale()) fail(seq, e)
    }
  }

  async function apply(msg) {
    const { seq, plan, withOriginal } = msg
    const job = { cancelled: false }
    applies.add(job)
    try {
      if (!working || !pipeline) throw new Error('no session')
      // What this apply started with: a later config or session must not leak into it.
      const source = working, cfg = config, sourceMask = workingMaskFor()
      const stages = await applyPipeline().prepare(plan, {
        isStale: () => job.cancelled,
        yieldNow,
        onProgress: (fraction) => post({ type: 'progress', seq, fraction: fraction * 0.9 }),
      })
      if (!stages || job.cancelled) throw new Error('cancelled')
      const out = projectStages(source, stages, { mask: sourceMask })
      post({ type: 'progress', seq, fraction: 0.95 })
      const workingBuffer = bytesOf(out)
      const transfer = [workingBuffer]
      let originalResult = null
      const original = withOriginal ? await originalFor(seq) : null
      if (job.cancelled) throw new Error('cancelled')
      if (original) {
        const o = projectStages(original, stages, { mask: maskAt(original.width, original.height, cfg, source) })
        const buffer = bytesOf(o)
        transfer.push(buffer)
        originalResult = { buffer, width: o.width, height: o.height }
      }
      post({
        type: 'applied', seq,
        working: { buffer: workingBuffer, width: out.width, height: out.height },
        original: originalResult,
      }, transfer)
    } catch (e) {
      fail(seq, e)
    } finally {
      originals.delete(seq)
      applies.delete(job)
    }
  }

  return {
    handle(msg) {
      if (!msg) return
      generation++
      switch (msg.type) {
        case 'session': {
          abortApply()
          working = packed(msg)
          const size = fitPixels(working.width, working.height, msg.proxyMax)
          proxy = downsample(working, size.width, size.height)
          carveMax = msg.carveMax
          idleWork = msg.idle || 'none'
          rebuild()
          prewarm()
          return
        }
        case 'config':
          config = { region: msg.region ?? null, mode: msg.mode ?? null }
          rebuild()
          prewarm()
          return
        case 'preview':
          latestPreview = msg.seq
          preview(msg)
          return
        case 'apply':
          apply(msg)
          return
        case 'original':
          receiveOriginal(msg)
          return
        case 'cancel':
          abortApply()
          return
        case 'drop':
          abortApply()
          working = null
          proxy = null
          rebuild()
          return
        default:
      }
    },
  }
}
