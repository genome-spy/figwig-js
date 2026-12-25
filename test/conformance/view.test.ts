import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { LocalFile } from 'generic-filehandle2'
import { describe, expect, test } from 'vitest'
import { FigWig, type Region, type ValuesResult } from '../../src/index.js'
import { decodeNumber, fixturePath, type OracleSignal } from './oracle.js'

const constructors = {
  uint32: Uint32Array,
  int16: Int16Array,
  float32: Float32Array,
  float64: Float64Array,
}
type Bin = [sum: number, count: number, min: number, max: number]
interface Signal extends OracleSignal {
  levels: Record<number, Bin>[]
}
interface Fixture {
  width: number
  tile: number
  seed: number
  dtypes: Record<string, keyof typeof constructors>
  chroms: Record<string, number>
  signals: Record<string, Record<string, Signal>>
  sha256: string[]
}
const oracle: { revision: string; cases: Fixture[] } = JSON.parse(
  readFileSync(
    new URL('../fixtures/view-sparse.json', import.meta.url),
    'utf8',
  ),
)

test('covers every native width from the pinned 0.4.0 writer', () => {
  expect(oracle.revision).toBe('43438be93ec3dbed243060b64f8a5ba6b2a7af37')
  expect(oracle.cases.map((c) => c.width)).toEqual([1024, 2048, 4096])
})

// Compare the dense native arrays without allocating a dense copy of the oracle.
function checkRaw(result: ValuesResult, fixture: Fixture, region: Region) {
  expect(result).toMatchObject(region)
  for (const { track, values } of result.tracks) {
    expect(values).toBeInstanceOf(constructors[fixture.dtypes[track.name]])
    const { positions, values: expected } =
      fixture.signals[result.refName][track.name]
    let j = 0
    while (positions[j] < result.start) j++
    expect(values.length).toBe(result.end - result.start)
    for (let i = 0; i < values.length; i++) {
      const pos = result.start + i
      const value = positions[j] === pos ? decodeNumber(expected[j++]) : 0
      if (!Object.is(values[i], value))
        expect(values[i], track.name + ' at ' + pos).toBe(value)
    }
  }
}

for (const fixture of oracle.cases) {
  const { width, tile, chroms, dtypes, signals } = fixture
  const path = fixturePath('view-sparse-' + width)
  const names = Object.keys(dtypes)
  const regions = Object.entries(chroms).map(([refName, end]) => ({
    refName,
    start: 0,
    end,
  }))
  const open = () =>
    new FigWig({
      filehandle: new LocalFile(path),
      fwiFilehandle: new LocalFile(path + '.fwi'),
    })
  describe('sparse view width ' + width, () => {
    test('matches the Python reader at every base', async () => {
      expect(
        [path, path + '.fwi'].map((file) =>
          createHash('sha256').update(readFileSync(file)).digest('hex'),
        ),
      ).toEqual(fixture.sha256)
      const reader = open()
      try {
        const header = await reader.getHeader()
        expect(header.tileSize).toBe(tile)
        expect(header.tracks.map((t) => [t.name, t.dtype])).toEqual(
          Object.entries(dtypes),
        )
        const results = await reader.getValuesMulti(regions)
        for (const [i, region] of regions.entries()) {
          const result = results[i]
          expect(result.tracks.map((t) => t.track.name)).toEqual(names)
          checkRaw(result, fixture, region)
        }
      } finally {
        await reader.close()
      }
    })

    test.each([0, 1, 2])(
      'matches every upstream summary at level %i',
      async (level) => {
        const reader = open()
        try {
          const binSize = width * 16 ** level
          expect((await reader.getViewLevels())[level]).toEqual({
            level,
            binSize,
          })
          const options = {
            binSize,
            summarySource: 'view',
            requireSummaries: true,
            missing: 'omit',
          } as const
          const sums = await reader.getBinsMulti(regions, {
            ...options,
            aggregation: 'sum',
          })
          const means = await reader.getBinsMulti(regions, options)
          for (const [i, { refName, end }] of regions.entries()) {
            const result = means[i]
            expect(result.source).toBe('view')
            expect(result.tracks.map((t) => t.track.name)).toEqual(names)
            for (const [t, col] of result.tracks.entries()) {
              const stored = signals[refName][col.track.name].levels[level]
              const bins = Array.from(
                { length: Math.ceil(end / binSize) },
                (_, j): Bin =>
                  stored[j] ?? [0, Math.min(binSize, end - j * binSize), 0, 0],
              )
              expect([...sums[i].tracks[t].values]).toEqual(
                bins.map((b) => b[0]),
              )
              expect([...col.values]).toEqual(
                bins.map(([sum, count]) => (count ? sum / count : NaN)),
              )
              expect([...col.minima!]).toEqual(
                bins.map((b) => (b[1] ? b[2] : NaN)),
              )
              expect([...col.maxima!]).toEqual(
                bins.map((b) => (b[1] ? b[3] : NaN)),
              )
            }
          }
          expect(reader.getDiagnostics().dataBytes).toBe(0)
        } finally {
          await reader.close()
        }
      },
    )

    // The pinned Python oracle stores sums, valid counts and extrema at
    // each native level. Reduce those independently of the JS page layout.
    test.each([
      [2, 0],
      [3, 0],
      [4, 0],
      [8, 0],
      [24, 0],
      [32, 1],
      [512, 2],
    ])(
      'combines %i base widths from native level %i',
      async (multiple, level) => {
        const reader = open()
        try {
          const binSize = width * multiple,
            native = width * 16 ** level
          const options = {
            binSize,
            summarySource: 'view',
            requireSummaries: true,
            missing: 'omit',
          } as const
          const results = await reader.getBinsMulti(regions, options)
          for (const [i, { refName, end }] of regions.entries()) {
            const result = results[i]
            expect(result.source).toBe('view')
            expect(result.binSize).toBe(binSize)
            for (const col of result.tracks) {
              const stored = signals[refName][col.track.name].levels[level]
              const means = [],
                minima = [],
                maxima = []
              for (let start = 0; start < end; start += binSize) {
                const bins: Bin[] = []
                for (
                  let pos = start;
                  pos < Math.min(end, start + binSize);
                  pos += native
                )
                  bins.push(
                    stored[pos / native] ?? [
                      0,
                      Math.min(native, end - pos),
                      0,
                      0,
                    ],
                  )
                const valid = bins.filter((b) => b[1] > 0)
                const sum = valid.reduce((n, b) => n + b[0], 0)
                const count = valid.reduce((n, b) => n + b[1], 0)
                means.push(sum / count)
                minima.push(count ? Math.min(...valid.map((b) => b[2])) : NaN)
                maxima.push(count ? Math.max(...valid.map((b) => b[3])) : NaN)
              }
              expect([...col.values]).toEqual(means)
              expect([...col.minima!]).toEqual(minima)
              expect([...col.maxima!]).toEqual(maxima)
            }
          }
          expect(reader.getDiagnostics().dataBytes).toBe(0)
        } finally {
          await reader.close()
        }
      },
    )

    test('combines unequal coverage across pages at the chromosome end', async () => {
      const reader = open()
      try {
        const start = 1023 * width,
          end = chroms.long,
          binSize = 3 * width
        const [left, right] = [1023, 1024].map(
          (i) => signals.long.mask.levels[0][i],
        )
        const sum = left[0] + right[0],
          count = left[1] + right[1]
        expect(count).toBeLessThan(end - start)
        for (const missing of ['omit', 'zero', 'propagate'] as const) {
          for (const aggregation of ['sum', 'mean'] as const) {
            const result = await reader.getBins('long', start, end, {
              binSize,
              tracks: ['mask'],
              missing,
              aggregation,
              summarySource: 'view',
              requireSummaries: true,
            })
            expect([...result.starts]).toEqual([start])
            expect([...result.ends]).toEqual([end])
            const denominator = missing === 'omit' ? count : end - start
            const value = aggregation === 'sum' ? sum : sum / denominator
            const col = result.tracks[0]
            expect(col.values[0]).toBe(missing === 'propagate' ? NaN : value)
            expect(col.minima![0]).toBe(
              missing === 'propagate' ? NaN : Math.min(left[2], right[2]),
            )
            expect(col.maxima![0]).toBe(
              missing === 'propagate' ? NaN : Math.max(left[3], right[3]),
            )
          }
        }
        expect(reader.getDiagnostics().dataBytes).toBe(0)
      } finally {
        await reader.close()
      }
    })

    test('seeded windows and track subsets agree with Python bases and native display bins', async () => {
      // Anchor at populated positions so even short random queries exercise sparse chunks.
      let seed = fixture.seed
      const pick = (n: number) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        return Math.floor((seed / 2 ** 32) * n)
      }
      const reader = open()
      try {
        const anchors = signals.long.depth.positions
        for (let trial = 0; trial < 24; trial++) {
          const level = trial % 3,
            binSize = width * 16 ** level
          const tracks = names.filter(() => pick(2)).reverse()
          if (!tracks.length) tracks.push(names[pick(names.length)])
          const batch: Region[] = Array.from({ length: 3 }, () => {
            const pos = anchors[pick(anchors.length)]
            return {
              refName: 'long',
              start: Math.max(0, pos - pick(width)),
              end: Math.min(chroms.long, pos + 1 + pick(width)),
            }
          })
          const raw = await reader.getValuesMulti(batch, { tracks })
          const aligned = batch.map(({ refName, start, end }) => ({
            refName,
            start: Math.floor(start / binSize) * binSize,
            end: Math.min(chroms.long, Math.ceil(end / binSize) * binSize),
          }))
          const fixed = await reader.getBinsMulti(aligned, {
            tracks,
            binSize,
            missing: 'omit',
            summarySource: 'view',
            requireSummaries: true,
          })
          const display = await reader.getFeaturesMulti(batch, {
            tracks,
            basesPerSpan: binSize / 2,
            requireSummaries: true,
          })
          for (const [i, { start, end }] of batch.entries()) {
            expect(raw[i].tracks.map((t) => t.track.name)).toEqual(tracks)
            checkRaw(raw[i], fixture, batch[i])
            expect(fixed[i].tracks.map((t) => t.track.name)).toEqual(tracks)
            const expected = []
            for (const track of tracks) {
              const stored = signals.long[track].levels[level]
              for (
                let j = Math.floor(start / binSize);
                j * binSize < end;
                j++
              ) {
                const left = j * binSize,
                  right = Math.min(left + binSize, chroms.long)
                const [sum, count, min, max] = stored[j] ?? [
                  0,
                  right - left,
                  0,
                  0,
                ]
                expected.push({
                  track,
                  trackIndex: names.indexOf(track),
                  start: left,
                  end: right,
                  summary: true,
                  score: count ? sum / count : NaN,
                  minScore: count ? min : NaN,
                  maxScore: count ? max : NaN,
                })
              }
            }
            expect(display[i]).toEqual(expected)
            for (const col of fixed[i].tracks) {
              const rows = expected.filter((r) => r.track === col.track.name)
              expect([...fixed[i].starts]).toEqual(rows.map((r) => r.start))
              expect([...fixed[i].ends]).toEqual(rows.map((r) => r.end))
              expect([...col.values]).toEqual(rows.map((r) => r.score))
              expect([...col.minima!]).toEqual(rows.map((r) => r.minScore))
              expect([...col.maxima!]).toEqual(rows.map((r) => r.maxScore))
            }
          }
        }
      } finally {
        await reader.close()
      }
    })
  })
}
