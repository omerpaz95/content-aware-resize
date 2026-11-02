// SPDX-License-Identifier: Apache-2.0
/**
 * Runs every ```js example in README.md, so the README can't drift from the
 * code. Each block becomes a module importing the package's source; every
 * `console.log(...) // expected` line must print exactly `expected`.
 *
 * Blocks tagged `js browser` run against a minimal stand-in for a canvas
 * (globals `canvas`, `ctx` and `ImageData`). Blocks tagged `js bundler` are bundler
 * configuration and are only checked to exist, not executed.
 */
import { describe, it, expect, afterAll } from 'vitest'
import { readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const root = dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const readme = readFileSync(join(root, 'README.md'), 'utf8')
const tmp = join(root, '.readme-tmp')

/** `content-aware-resize[/sub]` → the absolute source file its `exports` entry names. */
const resolveSpecifier = (spec) => {
  const sub = spec === pkg.name ? '.' : `.${spec.slice(pkg.name.length)}`
  const target = pkg.exports[sub]
  if (!target) throw new Error(`README imports ${spec}, which package.json does not export`)
  return pathToFileURL(join(root, target)).href
}

const BROWSER_PRELUDE = `
globalThis.ImageData = class ImageData {
  constructor(data, width, height) { this.data = data; this.width = width; this.height = height }
}
globalThis.canvas = { width: 320, height: 200, getContext: () => globalThis.ctx }
globalThis.ctx = {
  getImageData(x, y, w, h) {
    const data = new Uint8ClampedArray(w * h * 4)
    for (let i = 0; i < w * h; i++) {
      const px = i % w, py = Math.floor(i / w)
      const v = 110 + Math.round(30 * Math.sin(px / 9) + 20 * Math.cos(py / 7))
      data.set([v, v, v, 255], i * 4)
    }
    return new ImageData(data, w, h)
  },
  putImageData(img) {
    if (!(img instanceof ImageData)) throw new TypeError('putImageData needs an ImageData')
    if (img.data.length !== img.width * img.height * 4) throw new RangeError('bad ImageData')
  },
}
`

const blocks = [...readme.matchAll(/^```(js[^\n]*)\n([\s\S]*?)^```/gm)].map((m, i) => ({
  index: i,
  tags: m[1].split(/\s+/).slice(1),
  code: m[2],
  line: readme.slice(0, m.index).split('\n').length,
}))

/** The `// expected` comments of the block's console.log lines, in order. */
const expectedLogs = (code) => code.split('\n')
  .filter((l) => /console\.log\(/.test(l) && /\/\/ /.test(l))
  .map((l) => l.slice(l.lastIndexOf('// ') + 3).trim())

afterAll(() => rmSync(tmp, { recursive: true, force: true }))

describe('README examples', () => {
  it('has examples to run', () => {
    expect(blocks.filter((b) => !b.tags.includes('bundler')).length).toBeGreaterThanOrEqual(7)
    expect(blocks.filter((b) => b.tags.includes('bundler'))).toHaveLength(2)
  })

  it('bundler snippets only import entry points the package exports', () => {
    for (const block of blocks.filter((b) => b.tags.includes('bundler'))) {
      for (const [, spec] of block.code.matchAll(/from '([^'?]+)/g)) expect(() => resolveSpecifier(spec)).not.toThrow()
    }
  })

  for (const block of blocks.filter((b) => !b.tags.includes('bundler'))) {
    it(`example at README.md:${block.line}${block.tags.length ? ` (${block.tags.join(' ')})` : ''}`, async () => {
      const body = block.code.replace(/from '([^']+)'/g, (m, spec) => (
        spec === pkg.name || spec.startsWith(`${pkg.name}/`) ? `from '${resolveSpecifier(spec)}'` : m
      ))
      const source = [
        'const __logs = []',
        'const console = { log: (...args) => __logs.push(args.map(String).join(" ")) }',
        block.tags.includes('browser') ? BROWSER_PRELUDE : '',
        body,
        'export { __logs }',
      ].join('\n')
      mkdirSync(tmp, { recursive: true })
      const file = join(tmp, `block-${block.index}.mjs`)
      writeFileSync(file, source)
      try {
        const mod = await import(pathToFileURL(file).href)
        expect(mod.__logs).toEqual(expectedLogs(block.code))
      } finally {
        delete globalThis.ImageData
        delete globalThis.canvas
        delete globalThis.ctx
      }
    })
  }
})
