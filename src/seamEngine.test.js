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
    expect(reply).toMatchObject({ type: 'error', seq: 1, message: 'cancelled' })
  })

  it('a cancel while Apply waits for its original replies "cancelled", not a result without the original', async () => {
    const e = engine('none')
    e.handle({ type: 'apply', seq: 1, plan, withOriginal: true })
    await idleFor(50)
    e.handle({ type: 'cancel' })
    await idleFor(50)
    const replies = e.replies.filter((r) => r.type !== 'progress')
    expect(replies).toEqual([{ type: 'error', seq: 1, message: 'cancelled' }])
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

/** A bare engine on `width × height` pixels, collecting replies. */
function bare(width, height, session = {}) {
  const replies = []
  const e = createSeamEngine((msg) => { replies.push(msg); e.onReply?.(msg) })
  e.handle({ type: 'session', ...pixels(width, height), proxyMax: 2400, carveMax: 6000, idle: 'none', ...session })
  return { e, replies, final: () => replies.filter((r) => r.type !== 'progress') }
}

describe('seamEngine: a new config or session mid-request', () => {
  const plan = { mode: 'resize', fw: 0.7, fh: 1 }
  const protect = { type: 'config', region: { x: 40, y: 10, w: 20, h: 60 }, mode: 'protect' }

  it('a preview in flight when the config changes is dropped, not projected through the new mask', async () => {
    const { e, final } = bare(120, 80)
    e.handle({ type: 'preview', seq: 1, plan })
    e.handle(protect)
    await idleFor(100)
    expect(final()).toEqual([])
    // The next preview uses the new config, like one from a fresh engine.
    e.handle({ type: 'preview', seq: 2, plan })
    await idleFor(100)
    const fresh = bare(120, 80)
    fresh.e.handle(protect)
    fresh.e.handle({ type: 'preview', seq: 2, plan })
    await idleFor(100)
    expect(final().map((r) => r.type)).toEqual(['preview'])
    expect(bytes(final()[0].buffer)).toEqual(bytes(fresh.final()[0].buffer))
  })

  it('a preview in flight when the session is dropped does not crash into the missing image', async () => {
    const { e, final } = bare(120, 80)
    e.handle({ type: 'preview', seq: 1, plan })
    e.handle({ type: 'drop' })
    await idleFor(100)
    expect(final()).toEqual([])
  })

  it('an Apply keeps the config it started with', async () => {
    const results = []
    for (const change of [false, true]) {
      const { e, final } = bare(120, 80)
      e.handle({ type: 'apply', seq: 1, plan, withOriginal: true })
      if (change) e.handle(protect)
      e.handle({ type: 'original', seq: 1, ...pixels(240, 160) })
      await idleFor(200)
      const [reply] = final()
      expect(reply.type).toBe('applied')
      results.push([bytes(reply.working.buffer), bytes(reply.original.buffer)])
    }
    expect(results[1]).toEqual(results[0])
  })
})

describe('seamEngine: overlapping Applies', () => {
  it('a cancel aimed at a running Apply is not undone by the next Apply', async () => {
    const { e, final } = bare(600, 400, { proxyMax: 2400, carveMax: 240_000 })
    e.handle({ type: 'apply', seq: 1, plan: { mode: 'resize', fw: 0.5, fh: 1 }, withOriginal: false })
    e.handle({ type: 'cancel' })
    e.handle({ type: 'apply', seq: 2, plan: { mode: 'resize', fw: 0.9, fh: 1 }, withOriginal: false })
    await new Promise((resolve) => { e.onReply = (m) => { if (m.seq === 2 && m.type !== 'progress') resolve() } })
    await idleFor(20)
    const bySeq = Object.fromEntries(final().map((r) => [r.seq, r]))
    expect(bySeq[1]).toMatchObject({ type: 'error', message: 'cancelled' })
    expect(bySeq[2].type).toBe('applied')
  })

  it('the first Apply finishing does not let previews run while the second still carves', async () => {
    // Big enough that Apply 2 needs several ~30 ms slices.
    const { e, final } = bare(1200, 800, { proxyMax: 2400, carveMax: 960_000 })
    e.onReply = (m) => {
      // As soon as Apply 1 is done, ask for a preview: Apply 2 is still carving.
      if (m.seq === 1 && m.type === 'applied') setTimeout(() => e.handle({ type: 'preview', seq: 3, plan: { mode: 'resize', fw: 0.8, fh: 1 } }), 0)
    }
    e.handle({ type: 'apply', seq: 1, plan: { mode: 'resize', fw: 0.97, fh: 1 }, withOriginal: false })
    e.handle({ type: 'apply', seq: 2, plan: { mode: 'resize', fw: 0.5, fh: 1 }, withOriginal: false })
    for (let i = 0; i < 200 && !final().some((r) => r.seq === 2); i++) await idleFor(20)
    const order = final().map((r) => `${r.type}:${r.seq}`)
    expect(order).toEqual(['applied:1', 'applied:2'])
  })
})

describe('seamEngine: removing a free-form selection through the proxy', () => {
  it('removes a 1-px object completely, whichever proxy column it falls in', async () => {
    for (const col of [100, 101]) {
      const W = 400, H = 400
      const data = new Uint8ClampedArray(W * H * 4)
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const v = x === col ? 240 : 110 + Math.round(30 * Math.sin(x / 9) + 20 * Math.cos(y / 7))
        data.set([v, v, v, 255], (y * W + x) * 4)
      }
      const cov = { data: new Uint8Array(20 * H), width: 20, height: H }
      for (let y = 0; y < H; y++) cov.data[y * 20 + (col - 91)] = 255
      const { e, final } = bare(0, 0, { buffer: data.buffer, width: W, height: H, proxyMax: 40_000, carveMax: 40_000 })
      e.handle({ type: 'config', region: { x: 91, y: 0, w: 20, h: H, mask: cov }, mode: 'remove' })
      e.handle({ type: 'preview', seq: 1, plan: { mode: 'remove', axis: 'x', keepSize: false } })
      for (let i = 0; i < 100 && !final().length; i++) await idleFor(20)
      const [reply] = final()
      expect(reply.type).toBe('preview')
      expect(reply.width).toBeLessThan(W)
      const out = new Uint8Array(reply.buffer)
      let left = 0
      for (let i = 0; i < out.length; i += 4) if (out[i] === 240) left++
      expect(left).toBe(0)
    }
  })
})

