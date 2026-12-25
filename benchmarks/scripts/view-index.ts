/** Paired display queries on the pinned .fw/.fwi fixture, using real Chromium HTTP. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { cpus, platform, release } from 'node:os'
import { relative } from 'node:path'
import { chromium } from '@playwright/test'
import { build } from 'esbuild'
import { startRangeServer } from '../server/range-server.js'
import type {} from '../../test/browser/entry.js'

const git = (...args: string[]) =>
  execFileSync('git', args, { encoding: 'utf8' }).trim()
const baseline = git('rev-parse', 'v0.4.0^{}')
const current = git('rev-parse', 'HEAD')
const sourceTree = git('rev-parse', 'HEAD:src')
const network = { latencyMs: 10, bandwidthBitsPerSecond: 50_000_000 }
const root = 'test/fixtures'
const files = await Promise.all(
  ['view.fw', 'view.fw.fwi'].map(async (name) => {
    const bytes = await readFile(root + '/' + name)
    return {
      name,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
  }),
)
const end = 2 ** 20 + 333
const queries = [
  { name: 'cold', start: 0, end: 8192, width: 1024 },
  { name: 'repeat', start: 0, end: 8192, width: 1024 },
  { name: 'pan', start: 4096, end: 12288, width: 1024 },
  { name: 'zoom', start: 0, end: 65536, width: 16384 },
  { name: 'whole', start: 0, end, width: 262144 },
  { name: 'boundary', start: 2 ** 20 - 1024, end, width: 1024 },
]
const bundles = await Promise.all(
  [baseline, current].map(async (rev) => {
    const result = await build({
      entryPoints: ['src/index.ts'],
      bundle: true,
      format: 'iife',
      globalName: 'Reader',
      platform: 'browser',
      write: false,
      plugins: [
        {
          name: 'pinned-reader',
          setup(api) {
            api.onLoad({ filter: /\/src\/.*\.ts$/ }, ({ path }) => {
              const file = relative(process.cwd(), path)
              if (file.startsWith('src/'))
                return { contents: git('show', rev + ':' + file), loader: 'ts' }
            })
          },
        },
      ],
    })
    return result.outputFiles[0].text + '\nwindow.FigWig=Reader.FigWig'
  }),
)
const browser = await chromium.launch()
const server = await startRangeServer({ root, ...network })
const samples = []
try {
  for (let trial = 0; trial < 5; trial++) {
    for (const tracks of [['x'], ['z', 'x', 'y']]) {
      for (const indexed of trial % 2 ? [true, false] : [false, true]) {
        const page = await browser.newPage()
        await page.route(server.url + '/viewer', (route) =>
          route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
        )
        await page.goto(server.url + '/viewer')
        await page.addScriptTag({ content: bundles[Number(indexed)] })
        const rows = await page.evaluate(
          async ({ url, indexed, tracks, queries }) => {
            const reader = new window.FigWig(
              indexed ? { url, fwiUrl: url + '.fwi' } : { url },
            )
            const rows = []
            try {
              for (const { name, start, end, width } of queries) {
                reader.resetDiagnostics()
                const t = performance.now()
                const features = await reader.getFeatures('chr1', start, end, {
                  tracks,
                  basesPerSpan: width,
                  missing: 'omit',
                })
                const ms = performance.now() - t
                const n = Math.ceil((end - start) / width)
                if (features.length !== n * tracks.length)
                  throw Error('unexpected feature count')
                for (const [i, f] of features.entries()) {
                  const pos = start + (i % n) * width
                  if (
                    f.start !== pos ||
                    f.end !== Math.min(end, pos + width) ||
                    !!f.summary !== indexed ||
                    f.track !== tracks[Math.floor(i / n)]
                  )
                    throw Error('unexpected resolution or track')
                }
                rows.push({ name, ms, diagnostics: reader.getDiagnostics() })
              }
            } finally {
              await reader.close()
            }
            return rows
          },
          { url: server.url + '/view.fw', indexed, tracks, queries },
        )
        samples.push({ trial, tracks, indexed, rows })
        await page.close()
      }
    }
  }
  const output = {
    baseline,
    current,
    sourceTree,
    files,
    network,
    queries,
    node: process.version,
    browser: browser.version(),
    os: [platform(), release(), cpus()[0].model],
    samples,
  }
  await mkdir('benchmarks/results', { recursive: true })
  await writeFile(
    'benchmarks/results/view-index.json',
    JSON.stringify(output, null, 2) + '\n',
  )
  console.log(
    'Saved',
    samples.length,
    'navigation sequences to benchmarks/results/view-index.json',
  )
} finally {
  await server.close()
  await browser.close()
}
