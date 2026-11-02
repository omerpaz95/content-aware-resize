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
})
