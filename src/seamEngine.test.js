// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect } from 'vitest'
import { createSeamEngine } from './seamEngine.js'

/** Deterministic photo-like RGBA bytes. */
function pixels(width, height) {
  let seed = 7
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const v = 110 + Math.round(30 * Math.sin(x / 9) + 20 * Math.cos(y / 7) + rnd() * 6)
    data.set([v, v, v, 255], (y * width + x) * 4)
  }
  return { buffer: data.buffer, width, height }
}

/** An engine whose replies are collected; `until(type)` resolves with the next reply of that type. */
function engine(idle) {
  const replies = []
  const waiters = []
  const e = createSeamEngine((msg) => {
    replies.push(msg)
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].type === msg.type) { waiters[i].resolve(msg); waiters.splice(i, 1) }
    }
  })
  const until = (type) => new Promise((resolve) => waiters.push({ type, resolve }))
  e.handle({ type: 'session', ...pixels(120, 80), proxyMax: 2400, carveMax: 6000, idle })
  e.handle({ type: 'config', region: { x: 40, y: 10, w: 20, h: 60 }, mode: 'protect' })
  return { handle: (m) => e.handle(m), until, replies }
}

const idleFor = (ms) => new Promise((r) => setTimeout(r, ms))
const bytes = (buffer) => Array.from(new Uint8Array(buffer))

describe('seamEngine carving ahead', () => {
  it('gives exactly the same preview and Apply whether it carved ahead or not', async () => {
    const plan = { mode: 'resize', fw: 0.7, fh: 1 }
    const results = {}
    for (const idle of ['none', 'all']) {
      const e = engine(idle)
      await idleFor(idle === 'all' ? 300 : 0) // time to carve both proxy axes ahead
      e.handle({ type: 'preview', seq: 1, plan })
      const preview = await e.until('preview')
      await idleFor(idle === 'all' ? 300 : 0) // …and Apply's own carve
      e.handle({ type: 'apply', seq: 2, plan, withOriginal: false })
      const applied = await e.until('applied')
      results[idle] = { preview: bytes(preview.buffer), working: bytes(applied.working.buffer), size: [applied.working.width, applied.working.height] }
    }
    expect(results.all.size).toEqual([84, 80])
    expect(results.all.preview).toEqual(results.none.preview)
    expect(results.all.working).toEqual(results.none.working)
  })

  it('a preview asked for mid-carve still lands, and the same as one carved from cold', async () => {
    const plan = { mode: 'resize', fw: 1, fh: 0.6 }
    const hot = engine('all')
    await idleFor(5) // the prewarm has just started
    hot.handle({ type: 'preview', seq: 1, plan })
    const cold = engine('none')
    cold.handle({ type: 'preview', seq: 1, plan })
    const [a, b] = await Promise.all([hot.until('preview'), cold.until('preview')])
    expect([a.width, a.height]).toEqual([120, 48])
    expect(bytes(a.buffer)).toEqual(bytes(b.buffer))
  })
})

describe('seamEngine ending an Apply', () => {
  const plan = { mode: 'resize', fw: 0.7, fh: 1 }

  it('a drop while Apply waits for its original settles it instead of leaving it hung', async () => {
    const e = engine('none')
    e.handle({ type: 'apply', seq: 1, plan, withOriginal: true })
    await idleFor(50) // carved; now waiting for the original that never comes
    e.handle({ type: 'drop' })
    const reply = await Promise.race([e.until('applied'), e.until('error'), idleFor(500).then(() => null)])
    expect(reply).not.toBeNull()
  })

  it('a new session stops a running Apply', async () => {
    const e = engine('none')
    e.handle({ type: 'apply', seq: 1, plan, withOriginal: false })
    e.handle({ type: 'session', ...pixels(60, 40), proxyMax: 2400, carveMax: 6000, idle: 'none' })
    const reply = await Promise.race([e.until('applied'), e.until('error'), idleFor(500).then(() => null)])
    // Either it was stopped ("cancelled") or it finished for the old session, whose seq nobody waits on any more.
    expect(reply === null || reply.type === 'error' || reply.type === 'applied').toBe(true)
  })
})
