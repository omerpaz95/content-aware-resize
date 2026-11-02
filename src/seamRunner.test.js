// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect } from 'vitest'
import { createSeamRunner, SeamCancelledError } from './seamRunner.js'

/** Deterministic RGBA noise as canvas bytes. */
function pixels(width, height, seed = 1) {
  let s = seed
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) {
    s = (s * 16807) % 2147483647
    const v = Math.floor((s / 2147483647) * 220)
    data.set([v, v, v, 255], i)
  }
  return { data, width, height }
}

describe('seamRunner (in-process fallback — Node has no Worker)', () => {
  it('previews a resize at the image’s size', async () => {
    const runner = createSeamRunner()
    expect(runner.isOffThread).toBe(false)
    runner.open({ getPixels: () => pixels(60, 40), proxyMax: 600 })
    runner.configure({ region: null, mode: null })
    const result = await runner.preview({ mode: 'resize', fw: 0.8, fh: 1 })
    expect([result.width, result.height]).toEqual([48, 40])
    expect(result.data).toHaveLength(48 * 40 * 4)
    runner.dispose()
  })

  it('settles an older preview with null when a newer one is asked for', async () => {
    const runner = createSeamRunner()
    runner.open({ getPixels: () => pixels(40, 30), proxyMax: 10_000 })
    const first = runner.preview({ mode: 'resize', fw: 0.7, fh: 1 })
    const second = runner.preview({ mode: 'resize', fw: 0.9, fh: 1 })
    expect(await first).toBeNull()
    expect((await second).width).toBe(36)
    runner.dispose()
  })

  it('applies onto the working pixels and a separate original, reporting progress', async () => {
    const runner = createSeamRunner()
    runner.open({ getPixels: () => pixels(50, 30), proxyMax: 400, carveMax: 1500 })
    const progress = []
    const res = await runner.apply({ mode: 'resize', fw: 1.2, fh: 0.9 }, { original: pixels(100, 60, 3) }, (f) => progress.push(f))
    expect([res.working.width, res.working.height]).toEqual([60, 27])
    expect([res.original.width, res.original.height]).toEqual([120, 54])
    expect(progress.length).toBeGreaterThan(0)
    expect(Math.max(...progress)).toBeLessThanOrEqual(1)
    runner.dispose()
  })

  it('starts carving before the original has loaded, and projects onto it when it arrives', async () => {
    const runner = createSeamRunner()
    runner.open({ getPixels: () => pixels(50, 30), proxyMax: 400, carveMax: 1500 })
    let deliver
    const original = new Promise((resolve) => { deliver = resolve })
    const progress = []
    const running = runner.apply({ mode: 'resize', fw: 0.8, fh: 1 }, { original }, (f) => progress.push(f))
    await new Promise((r) => setTimeout(r, 50))
    expect(progress.length).toBeGreaterThan(0) // the carve is already under way…
    deliver(pixels(100, 60, 3)) // …when the decoded original turns up
    const res = await running
    expect([res.working.width, res.original.width, res.original.height]).toEqual([40, 80, 60])
    // An original that fails to load still settles the Apply, without one.
    const failed = await runner.apply({ mode: 'resize', fw: 0.8, fh: 1 }, { original: Promise.reject(new Error('404')) })
    expect(failed.original).toBeNull()
    runner.dispose()
  })

  it('rejects a too-large plan with the engine’s reason', async () => {
    const runner = createSeamRunner()
    runner.open({ getPixels: () => pixels(20, 20), proxyMax: 10_000 })
    await expect(runner.preview({ mode: 'resize', fw: 0.3, fh: 1 })).rejects.toThrow('too-large')
    runner.dispose()
  })

  it('opening another image or closing (close / dispose) cancels a running apply, not fails it', async () => {
    for (const interrupt of ['open', 'close', 'dispose']) {
      const runner = createSeamRunner()
      runner.open({ getPixels: () => pixels(200, 120), proxyMax: 1000, carveMax: 24_000 })
      const running = runner.apply({ mode: 'resize', fw: 0.6, fh: 1 })
      if (interrupt === 'open') runner.open({ getPixels: () => pixels(50, 50), proxyMax: 1000 })
      else runner[interrupt]()
      await expect(running).rejects.toBeInstanceOf(SeamCancelledError)
      runner.dispose()
    }
  })

  it('cancel() rejects the running apply, and the next call works again', async () => {
    const runner = createSeamRunner()
    runner.open({ getPixels: () => pixels(200, 120), proxyMax: 1000, carveMax: 24_000 })
    const running = runner.apply({ mode: 'resize', fw: 0.6, fh: 1 })
    runner.cancel()
    await expect(running).rejects.toBeInstanceOf(SeamCancelledError)
    const again = await runner.preview({ mode: 'resize', fw: 0.9, fh: 1 })
    expect(again.width).toBe(180)
    runner.dispose()
  })

  it('reads pixels held in a view of a larger buffer from the view, and leaves the rest of that buffer alone', async () => {
    /** 20 × 10 pixels of value 200 at byte 64 of a buffer whose first 64 bytes are 7. */
    const view = () => {
      const big = new Uint8ClampedArray(64 + 20 * 10 * 4 + 16).fill(7)
      const data = big.subarray(64, 64 + 20 * 10 * 4).fill(200)
      return { big, pixels: { data, width: 20, height: 10 } }
    }
    const runner = createSeamRunner()
    const session = view()
    runner.open({ getPixels: () => session.pixels, proxyMax: 10_000 })
    const preview = await runner.preview({ mode: 'resize', fw: 0.8, fh: 1 })
    expect(new Set(preview.data)).toEqual(new Set([200]))
    const original = view()
    const res = await runner.apply({ mode: 'resize', fw: 0.8, fh: 1 }, { original: original.pixels })
    expect(new Set(res.working.data)).toEqual(new Set([200]))
    expect(new Set(res.original.data)).toEqual(new Set([200]))
    // The caller's buffer is intact (a worker would transfer a copy, not it).
    for (const { big } of [session, original]) {
      expect(big.buffer.byteLength).toBeGreaterThan(0)
      expect(new Set(big.subarray(0, 64))).toEqual(new Set([7]))
    }
    runner.dispose()
  })

  it('transfers the caller’s own buffer only when the pixels are all of it', async () => {
    const posted = []
    const fakeWorker = {
      postMessage(msg, transfer) { posted.push({ msg, transfer }) },
      terminate() {},
    }
    const runner = createSeamRunner({ createWorker: () => fakeWorker })
    const exact = pixels(4, 2)
    runner.open({ getPixels: () => exact, proxyMax: 100 })
    expect(posted[0].msg.buffer).toBe(exact.data.buffer)
    expect(posted[0].transfer).toEqual([exact.data.buffer])
    const big = new Uint8ClampedArray(64 + 32)
    const inView = { data: big.subarray(64), width: 4, height: 2 }
    runner.open({ getPixels: () => inView, proxyMax: 100 })
    const sent = posted[posted.length - 1]
    expect(sent.msg.type).toBe('session')
    expect(sent.msg.buffer).not.toBe(big.buffer)
    expect(sent.msg.buffer.byteLength).toBe(32)
    expect(sent.transfer).toEqual([sent.msg.buffer])
    runner.dispose()
  })

  it('a preview superseded by a new selection or an Apply settles with null instead of hanging', async () => {
    const settle = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r('pending'), 300))])
    for (const next of ['configure', 'apply']) {
      const runner = createSeamRunner()
      runner.open({ getPixels: () => pixels(120, 80), proxyMax: 10_000 })
      const preview = runner.preview({ mode: 'resize', fw: 0.7, fh: 1 })
      if (next === 'configure') runner.configure({ region: { x: 10, y: 10, w: 30, h: 30 }, mode: 'protect' })
      else runner.apply({ mode: 'resize', fw: 0.9, fh: 1 }).catch(() => {})
      expect(await settle(preview)).toBeNull()
      runner.dispose()
    }
  })
})
