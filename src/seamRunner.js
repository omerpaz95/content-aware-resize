// SPDX-License-Identifier: Apache-2.0
/**
 * Runs content-aware resizing off the main thread.
 *
 * `createSeamRunner()` talks to `seamWorker.js` when `Worker` exists and the
 * worker can be built; otherwise (Node, JSDOM, a CSP that forbids workers, a
 * worker that crashed) it runs the same `seamEngine.js` in-process. Either
 * way the API is identical:
 *
 *   runner.open({ getPixels, proxyMax, carveMax, idle })   // the image; getPixels() → {data: Uint8ClampedArray, width, height}
 *                                          // idle: false = never carve ahead (a one-shot Apply)
 *   runner.configure({ region, mode })     // the selection (see seamEngine.js), or nulls
 *   runner.preview(plan, onProgress)       // → Promise<{data, width, height} | null (superseded by a newer
 *                                          //   preview, a configure, an apply or a new image)>
 *   runner.apply(plan, { original }, onProgress)
 *                                          // → Promise<{ working, original|null }> as {data, width, height}
 *                                          // original: pixels, a Promise of pixels|null, or null — the
 *                                          // carve starts at once and the original is sent when ready
 *   runner.cancel()                        // stop an apply: terminates the worker
 *   runner.close() / runner.dispose()
 *
 * The runner remembers the session provider and the config, so after a
 * cancel (which kills the worker and everything it held) or a crash the
 * next call rebuilds the worker and re-sends both — callers never have to.
 * `getPixels` is called for every (re)send, and its buffer is transferred
 * (a copy of the pixels instead when they are a view into a larger buffer).
 */
import { createSeamEngine } from './seamEngine.js'

/** Default proxy size for live previews: carve at most this many pixels, then project onto the image. */
export const DEFAULT_PROXY_MAX_PIXELS = 1_000_000
/** Default carve size for Apply: seams are carved at most at this many pixels, then projected. */
export const DEFAULT_CARVE_MAX_PIXELS = 4_000_000

const hasWorker = () => typeof Worker !== 'undefined'

/** Whether the primary pointer is a finger (`pointer: coarse`). False where `matchMedia` is missing or throws (Node, a worker). */
function isCoarsePointer() {
  try {
    return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
  } catch {
    return false
  }
}

/**
 * What the engine may carve ahead while idle (see seamEngine.js): nothing
 * in-process (it would block the main thread), the proxy only on a touch
 * device (carving Apply's 4 MP ahead costs ~2 s of CPU even if the user never
 * applies), everything otherwise.
 */
function idleWorkFor(offThread) {
  if (!offThread) return 'none'
  return isCoarsePointer() ? 'proxy' : 'all'
}

/** The default worker: this package's `seamWorker.js` as a module worker (bundlers such as Vite and webpack 5 understand this form). */
function defaultCreateWorker() {
  if (!hasWorker()) return null
  return new Worker(new URL('./seamWorker.js', import.meta.url), { type: 'module' })
}

/**
 * The ArrayBuffer to send for `{data, width, height}` pixels: their own
 * buffer when the pixels are exactly all of it, else a copy of just the
 * pixels — the engine reads a buffer from its start, and transferring a
 * shared buffer would detach whatever else lives in it (a subarray, a
 * pooled Node Buffer).
 */
function pixelBuffer({ data, width, height }) {
  const bytes = new Uint8ClampedArray(data.buffer, data.byteOffset, width * height * 4)
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer
}

export class SeamCancelledError extends Error {
  constructor() {
    super('cancelled')
    this.name = 'SeamCancelledError'
  }
}

/**
 * @param {object} [opts]
 * @param {boolean} [opts.forceInProcess=false] - never use a worker
 * @param {() => Worker|null} [opts.createWorker] - build the worker yourself
 *   (e.g. from a URL your bundler emits); return null to run in-process
 */
export function createSeamRunner({ forceInProcess = false, createWorker: makeWorker = defaultCreateWorker } = {}) {
  let worker = null
  let engine = null
  let inProcess = forceInProcess
  let seq = 0
  let source = null        // { getPixels, proxyMax, carveMax, idle }
  let config = null
  let sessionSent = false
  let disposed = false
  const pending = new Map() // seq → { kind, resolve, reject, onProgress }

  const toImage = ({ buffer, width, height }) => ({ data: new Uint8ClampedArray(buffer), width, height })

  const onMessage = (msg) => {
    const job = msg && pending.get(msg.seq)
    if (!job) return
    if (msg.type === 'progress') { job.onProgress?.(msg.fraction); return }
    pending.delete(msg.seq)
    if (msg.type === 'error') job.reject(new Error(msg.message || 'seam carving failed'))
    else if (msg.type === 'preview') job.resolve(toImage(msg))
    else if (msg.type === 'applied') job.resolve({ working: toImage(msg.working), original: msg.original ? toImage(msg.original) : null })
  }

  /** Settle every pending preview with null: the engine drops a superseded one without replying. */
  const supersedePreviews = () => {
    for (const [key, job] of pending) if (job.kind === 'preview') { pending.delete(key); job.resolve(null) }
  }

  const dropPending = (error) => {
    for (const [key, job] of pending) {
      pending.delete(key)
      if (job.kind === 'preview') job.resolve(null)
      else job.reject(error)
    }
  }

  const teardown = () => {
    if (worker) {
      try { worker.terminate() } catch { /* already gone */ }
      worker = null
    }
    engine = null
    sessionSent = false
  }

  const ensure = () => {
    if (!worker && !engine) {
      if (!inProcess) {
        try { worker = makeWorker() } catch { worker = null }
      }
      if (worker) {
        worker.onmessage = (event) => onMessage(event.data)
        worker.onerror = (event) => {
          event?.preventDefault?.()
          // Fall back to running in-process from here on; the session is re-sent on the next call.
          inProcess = true
          teardown()
          dropPending(new Error(`seam worker failed: ${event?.message || 'error'}`))
        }
      } else {
        engine = createSeamEngine((msg) => setTimeout(() => onMessage(msg), 0))
      }
    }
    if (!sessionSent && source) {
      const pixels = source.getPixels()
      if (!pixels) throw new Error('image pixels unavailable')
      const buffer = pixelBuffer(pixels)
      send({
        type: 'session', buffer, width: pixels.width, height: pixels.height,
        proxyMax: source.proxyMax, carveMax: source.carveMax, idle: source.idle ? idleWorkFor(!!worker) : 'none',
      }, [buffer])
      if (config) send({ type: 'config', ...config })
      sessionSent = true
    }
  }

  function send(msg, transfer = []) {
    if (worker) worker.postMessage(msg, transfer)
    else engine.handle(msg)
  }

  return {
    /** True when this runner executes in a worker. */
    get isOffThread() { return !!worker },

    /**
     * Start a session on an image. `getPixels()` returns
     * `{data: Uint8ClampedArray, width, height}`; it is called again whenever
     * the session must be re-sent, and its buffer is transferred.
     */
    open({ getPixels, proxyMax = DEFAULT_PROXY_MAX_PIXELS, carveMax = DEFAULT_CARVE_MAX_PIXELS, idle = true }) {
      if (disposed) return
      source = { getPixels, proxyMax, carveMax, idle }
      sessionSent = false
      // The image changed under a running job: that job is cancelled, not failed.
      dropPending(new SeamCancelledError())
      ensure()
    },

    configure(next) {
      if (disposed) return
      config = { region: next.region ?? null, mode: next.mode ?? null }
      supersedePreviews()
      if (worker || engine) send({ type: 'config', ...config })
    },

    preview(plan, onProgress) {
      if (disposed) return Promise.resolve(null)
      // Only the latest preview matters: settle the older ones now.
      supersedePreviews()
      return new Promise((resolve, reject) => {
        try { ensure() } catch (e) { reject(e); return }
        const id = ++seq
        pending.set(id, { kind: 'preview', resolve, reject, onProgress })
        send({ type: 'preview', seq: id, plan })
      })
    },

    apply(plan, { original = null } = {}, onProgress) {
      if (disposed) return Promise.reject(new Error('seam runner disposed'))
      // An apply makes every preview stale.
      supersedePreviews()
      return new Promise((resolve, reject) => {
        try { ensure() } catch (e) { reject(e); return }
        const id = ++seq
        pending.set(id, { kind: 'apply', resolve, reject, onProgress })
        send({ type: 'apply', seq: id, plan, withOriginal: original != null })
        if (original == null) return
        Promise.resolve(original).catch(() => null).then((px) => {
          if (!pending.has(id)) return // cancelled or settled meanwhile
          if (px) {
            const buffer = pixelBuffer(px)
            send({ type: 'original', seq: id, buffer, width: px.width, height: px.height }, [buffer])
          }
          else send({ type: 'original', seq: id, buffer: null })
        })
      })
    },

    /** Abort a running apply. The worker is terminated; the next call starts a fresh one. */
    cancel() {
      // In-process, stop the engine's slices and drop it too, so a quick
      // Cancel → Apply can't share the old job's `cancelled` flag.
      if (engine) engine.handle({ type: 'cancel' })
      teardown()
      dropPending(new SeamCancelledError())
    },

    close() {
      source = null
      dropPending(new SeamCancelledError())
      if (worker || engine) send({ type: 'drop' })
      sessionSent = false
    },

    dispose() {
      disposed = true
      source = null
      dropPending(new SeamCancelledError())
      teardown()
    },
  }
}
