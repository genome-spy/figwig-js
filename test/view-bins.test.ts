import { readFileSync } from 'node:fs'
import { LocalFile } from 'generic-filehandle2'
import { test, expect, vi } from 'vitest'
import { FigWig, type BinOptions } from '../src/index.js'

const path = 'test/fixtures/view.fw'
const open = (maxOutputBytes?: number) =>
  new FigWig({
    filehandle: new LocalFile(path),
    fwiFilehandle: new LocalFile(path + '.fwi'),
    maxOutputBytes,
  })
const options = {
  binSize: 1024,
  tracks: ['x'],
  missing: 'omit',
  summarySource: 'view',
  requireSummaries: true,
} as const
const length = 2 ** 20 + 333
const first = { refName: 'chr1', start: 0, end: 2048 }
const partial = { ...first, start: 1024, end: 1026 }
const expected: {
  level: number
  group: number
  first: number
  sums: number[][]
  counts: number[][]
  minima: number[][]
  maxima: number[][]
}[] = JSON.parse(readFileSync('test/fixtures/view-expected.json', 'utf8'))

test('widths come from the header alone, are global and are returned by value', async () => {
  const fwi = new LocalFile(path + '.fwi')
  const read = vi.spyOn(fwi, 'read')
  const fw = new FigWig({ filehandle: new LocalFile(path), fwiFilehandle: fwi })
  try {
    const levels = await fw.getViewLevels({ tracks: ['x'] })
    expect(levels).toEqual(
      [1024, 16384, 262144].map((binSize, level) => ({ binSize, level })),
    )
    levels[0].binSize = 1
    expect((await fw.getViewLevels({ tracks: ['z'] }))[0].binSize).toBe(1024)
    expect(await fw.getViewLevels({ tracks: [] })).toEqual([])
    await expect(fw.getViewLevels({ tracks: ['unknown'] })).rejects.toThrow()
    const size = readFileSync(path + '.fwi').readUInt32LE(16)
    expect(read.mock.calls.reduce((sum, [n]) => sum + n, 0)).toBe(size)
    expect(fw.getDiagnostics()).toMatchObject({ dataBytes: 0, summaryBytes: 0 })
  } finally {
    await fw.close()
  }
})

test.each(expected)(
  'native bins match independent reader group $group level $level bin $first',
  async (row) => {
    const fw = open()
    try {
      const tracks = row.group ? ['z'] : ['x', 'y']
      const { binSize } = (await fw.getViewLevels({ tracks }))[row.level]
      const start = row.first * binSize,
        end = Math.min(length, start + row.sums[0].length * binSize)
      const opts = { ...options, tracks, binSize }
      const sum = await fw.getBins('chr1', start, end, {
        ...opts,
        aggregation: 'sum',
      })
      const mean = await fw.getBins('chr1', start, end, opts)
      expect(sum.source).toBe('view')
      for (const [t, track] of tracks.entries()) {
        expect([...sum.tracks[t].values]).toEqual(row.sums[t])
        const [single] = await fw.getBinsMulti(
          [{ refName: 'chr1', start, end }],
          { ...opts, tracks: [track] },
        )
        expect(single.starts).toEqual(mean.starts)
        expect(single.ends).toEqual(mean.ends)
        expect(single.tracks[0]).toEqual(mean.tracks[t])
        const col = mean.tracks[t]
        const counts = row.counts[t]
        expect([...col.values]).toEqual(
          row.sums[t].map((v, i) => (counts[i] ? v / counts[i] : NaN)),
        )
        expect([...col.minima!]).toEqual(
          row.minima[t].map((v, i) => (counts[i] ? v : NaN)),
        )
        expect([...col.maxima!]).toEqual(
          row.maxima[t].map((v, i) => (counts[i] ? v : NaN)),
        )
      }
      expect(fw.getDiagnostics().dataBytes).toBe(0)
    } finally {
      await fw.close()
    }
  },
)

test('batches preserve coordinates, order, empty intervals and independent outputs', async () => {
  const fw = open()
  try {
    const regions = [
      { ...first, start: 2 ** 20 - 1024, end: length },
      first,
      { ...first, start: 7, end: 7 },
      { refName: 'empty', start: 0, end: 700 },
      first,
    ]
    const [last, a, empty, zero, b] = await fw.getBinsMulti(regions, {
      ...options,
      tracks: ['z', 'x'],
    })
    expect([...last.starts]).toEqual([2 ** 20 - 1024, 2 ** 20])
    expect([...last.ends]).toEqual([2 ** 20, length])
    expect([...last.tracks[0].values]).toEqual([0, 334 / 333])
    expect(empty.starts.length).toBe(0)
    expect(zero.tracks[0].values[0]).toBe(0)
    expect(a.tracks.map((t) => t.track.name)).toEqual(['z', 'x'])
    a.tracks[1].values.fill(999)
    a.tracks[1].maxima!.fill(999)
    expect([...b.tracks[1].values]).toEqual([NaN, 3072 / 1023])
    expect([...b.tracks[1].maxima!]).toEqual([NaN, 3])
    fw.resetDiagnostics()
    const [feature] = await fw.getFeatures('chr1', 1024, 1025, {
      tracks: ['x'],
      basesPerSpan: 512,
    })
    expect(feature).toMatchObject({ score: 3072 / 1023, maxScore: 3 })
    expect(fw.getDiagnostics().readRequests).toBe(0)
  } finally {
    await fw.close()
  }
})

test('missing policies apply to means, sums and extrema', async () => {
  const fw = open()
  try {
    for (const missing of ['propagate', 'zero'] as const) {
      for (const aggregation of ['sum', 'mean'] as const) {
        const {
          tracks: [t],
        } = await fw.getBins('chr1', 0, 2048, {
          ...options,
          aggregation,
          missing,
        })
        expect([...t.values]).toEqual(
          missing === 'zero'
            ? [0, aggregation === 'sum' ? 3072 : 3]
            : [NaN, NaN],
        )
        expect([...t.minima!]).toEqual(missing === 'zero' ? [0, 0] : [NaN, NaN])
      }
    }
  } finally {
    await fw.close()
  }
})

test('required batches reject before payloads; optional views fall back per region', async () => {
  const fw = open()
  try {
    for (const region of [partial, { ...first, start: 1 }]) {
      await expect(fw.getBinsMulti([first, region], options)).rejects.toThrow(
        /aligned/,
      )
    }
    await expect(
      fw.getBinsMulti([{ ...first, end: 1536 }], { ...options, binSize: 1536 }),
    ).rejects.toThrow(/native/)
    expect(fw.getDiagnostics()).toMatchObject({ summaryBytes: 0, dataBytes: 0 })
    const [mixed, raw] = await fw.getBinsMulti([first, partial], {
      ...options,
      requireSummaries: false,
    })
    expect(mixed.source).toBe('view')
    expect(mixed.tracks[0].values[1]).toBe(3072 / 1023)
    expect(raw.source).toBe('values')
    expect(raw.tracks[0].values[0]).toBe(3)
    expect(raw.tracks[0].maxima).toBeUndefined()
    expect((await fw.getBinsMulti([first], { binSize: 1024 }))[0].source).toBe(
      'values',
    )
  } finally {
    await fw.close()
  }
})

test('an absent sidecar cannot silently substitute embedded summaries', async () => {
  const fw = new FigWig({ filehandle: new LocalFile(path) })
  try {
    expect(await fw.getViewLevels()).toEqual([])
    const opts = { ...options, binSize: 16384, missing: 'zero' as const }
    await expect(fw.getBins('chr1', 0, 16384, opts)).rejects.toThrow(
      /Required view/,
    )
    expect(fw.getDiagnostics().dataBytes).toBe(0)
    expect(
      (await fw.getBins('chr1', 0, 16384, { ...opts, requireSummaries: false }))
        .source,
    ).toBe('values')
    await expect(
      fw.getBins('chr1', 0, 16384, {
        ...opts,
        summarySource: 'other',
      } as unknown as BinOptions),
    ).rejects.toThrow(/summarySource/)
  } finally {
    await fw.close()
  }
})

test('the byte budget counts coordinates, values and both extrema before page reads', async () => {
  const fw = open(47)
  try {
    await expect(fw.getBinsMulti([first], options)).rejects.toThrow(
      /maxOutputBytes/,
    )
    expect(fw.getDiagnostics().summaryBytes).toBe(0)
    const signal = AbortSignal.abort()
    await expect(fw.getViewLevels({ signal })).rejects.toMatchObject({
      name: 'AbortError',
    })
    await expect(
      fw.getBinsMulti([first], { ...options, signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
  } finally {
    await fw.close()
  }
})

test('multiples keep the requested grid and only fall back for incompatible regions', async () => {
  const fw = open()
  try {
    const opts = { ...options, binSize: 8192 }
    const grid = { ...first, end: 65536 }
    const unaligned = { ...grid, start: 1024 }
    await expect(fw.getBinsMulti([grid, unaligned], opts)).rejects.toThrow(
      /aligned/,
    )
    expect(fw.getDiagnostics()).toMatchObject({ dataBytes: 0, summaryBytes: 0 })
    const [view, raw] = await fw.getBinsMulti([grid, unaligned], {
      ...opts,
      requireSummaries: false,
    })
    expect(view.source).toBe('view')
    expect([...view.starts]).toEqual(
      Array.from({ length: 8 }, (_, i) => 8192 * i),
    )
    expect(view.tracks[0].values).toHaveLength(8)
    expect(raw.source).toBe('values')
    expect(raw.starts[0]).toBe(1024)
    expect(
      (
        await fw.getBins('chr1', 0, 1536, {
          ...options,
          binSize: 1536,
          requireSummaries: false,
        })
      ).source,
    ).toBe('values')
  } finally {
    await fw.close()
  }
})

test('combined bins allocate only requested output and exclude missing bins from extrema', async () => {
  const fw = open(24)
  try {
    const opts = { ...options, binSize: 2048 }
    const result = await fw.getBins('chr1', 0, 2048, opts)
    const col = result.tracks[0]
    expect([...col.values]).toEqual([3072 / 1023])
    expect([...col.minima!]).toEqual([3])
    expect([...col.maxima!]).toEqual([3])
    await expect(fw.getBins('chr1', 0, 4096, opts)).rejects.toThrow(
      /maxOutputBytes/,
    )
    expect(fw.getDiagnostics().dataBytes).toBe(0)
  } finally {
    await fw.close()
  }
})

test('overlapping combined bins spanning pages have independent results', async () => {
  const fw = open()
  try {
    const binSize = 3 * 1024
    const start = 1023 * 1024
    const whole = { ...first, start, end: length }
    const [a, empty, b] = await fw.getBinsMulti(
      [whole, { refName: 'empty', start: 0, end: 700 }, whole],
      { ...options, tracks: ['z', 'x'], binSize },
    )
    expect([...a.tracks[0].values]).toEqual([334 / (length - start)])
    expect([...a.tracks[0].minima!]).toEqual([0])
    expect([...empty.tracks[0].values]).toEqual([0])
    expect([...empty.tracks[0].minima!]).toEqual([0])
    expect([...empty.tracks[0].maxima!]).toEqual([0])
    expect(b).toEqual(a)
    a.tracks[0].values.fill(0)
    expect(b.tracks[0].values[0]).toBe(334 / (length - start))
    expect(fw.getDiagnostics().dataBytes).toBe(0)
  } finally {
    await fw.close()
  }
})

test('combined page planning is bounded even when many regions each return one bin', async () => {
  const fw = new FigWig({
    path,
    fwiPath: path + '.fwi',
    maxInflatedBytes: 65536,
  })
  try {
    const regions = Array.from({ length: 2200 }, () => ({
      ...first,
      end: length,
    }))
    const opts = { ...options, binSize: 1025 * 1024 }
    await expect(fw.getBinsMulti(regions, opts)).rejects.toThrow(
      /view query planning exceeds maxInflatedBytes/,
    )
    const empty = await fw.getBinsMulti(regions, { ...opts, tracks: [] })
    expect(empty).toHaveLength(regions.length)
    expect(empty[0].tracks).toEqual([])
    expect(fw.getDiagnostics()).toMatchObject({ summaryBytes: 0, dataBytes: 0 })
  } finally {
    await fw.close()
  }
})
