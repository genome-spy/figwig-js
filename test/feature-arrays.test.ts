import { LocalFile } from 'generic-filehandle2'
import { expect, test } from 'vitest'
import { FigWig, type FeatureOptions } from '../src/index.js'

const path = 'test/fixtures/view.fw'
const regions = [
  { chromosome: 'chr1', start: 1023, end: 1026 },
  { chromosome: 'chr1', start: 1, end: 1 },
  { chromosome: 'empty', start: 0, end: 2 },
  { chromosome: 'chr1', start: 1024, end: 1025 },
]
const cases: FeatureOptions[] = [
  {},
  { basesPerSpan: 512 },
  { scale: 1 / 8192, missing: 'zero' },
  { basesPerSpan: 512, missing: 'propagate', includeZeros: false },
  { missing: 'zero', includeZeros: false },
]
test.each(cases)(
  'matches feature objects in single and batched queries %#',
  async (options) => {
    const fw = new FigWig({
      filehandle: new LocalFile(path),
      fwiFilehandle: options.scale ? undefined : new LocalFile(path + '.fwi'),
    })
    try {
      const opts = { ...options, tracks: ['z', 'x'] }
      const batches = await fw.getFeaturesMulti(regions, opts)
      const data = await fw.getFeaturesAsArraysMulti(regions, opts)
      const rows = batches.flat()
      expect(data.regionOffsets).toEqual([
        0,
        ...batches.map((_, i) => batches.slice(0, i + 1).flat().length),
      ])
      expect([...data.starts]).toEqual(rows.map((f) => f.start))
      expect([...data.ends]).toEqual(rows.map((f) => f.end))
      expect([...data.trackIndices]).toEqual(rows.map((f) => f.trackIndex))
      expect([...data.scores]).toEqual(rows.map((f) => f.score))
      expect(data.isSummary).toBe(!!rows[0].summary)
      expect(data.minScores?.length).toBe(
        rows[0].minScore === undefined ? undefined : rows.length,
      )
      if (data.minScores) {
        expect([...data.minScores]).toEqual(rows.map((f) => f.minScore))
        expect([...data.maxScores!]).toEqual(rows.map((f) => f.maxScore))
      }
      const single = await fw.getFeaturesAsArrays('chr1', 1023, 1026, opts)
      expect(single).not.toHaveProperty('regionOffsets')
      expect(single.scores).toEqual(
        data.scores.subarray(0, data.regionOffsets[1]),
      )
      single.scores.fill(777)
      single.minScores?.fill(777)
      expect(await fw.getFeaturesAsArraysMulti(regions, opts)).toEqual(data)
    } finally {
      await fw.close()
    }
  },
)
test('columns respect byte limits before payload reads and allow more rows than maxFeatures', async () => {
  const fw = new FigWig({
    filehandle: new LocalFile(path),
    fwiFilehandle: new LocalFile(path + '.fwi'),
    maxFeatures: 0,
    maxOutputBytes: 40,
  })
  try {
    const opts = { tracks: ['x'] }
    await expect(fw.getFeaturesAsArrays('chr1', 0, 3, opts)).rejects.toThrow(
      /maxOutputBytes/,
    )
    await expect(
      fw.getFeaturesAsArraysMulti([regions[0]], opts),
    ).rejects.toThrow(/maxOutputBytes/)
    await expect(
      fw.getFeaturesAsArrays('chr1', 1023, 1025, {
        ...opts,
        basesPerSpan: 512,
      }),
    ).rejects.toThrow(/maxOutputBytes/)
    expect(fw.getDiagnostics()).toMatchObject({ dataBytes: 0, summaryBytes: 0 })
    expect(
      (await fw.getFeaturesAsArrays('chr1', 0, 2, opts)).scores.length,
    ).toBe(2)
    expect((await fw.getFeaturesAsArraysMulti([])).regionOffsets).toEqual([0])
  } finally {
    await fw.close()
  }
})

test('fully filtered view batches keep their empty region slices and extrema', async () => {
  const fw = new FigWig({
    filehandle: new LocalFile(path),
    fwiFilehandle: new LocalFile(path + '.fwi'),
  })
  try {
    const data = await fw.getFeaturesAsArraysMulti(
      [regions[2], regions[1], regions[2]],
      { includeZeros: false, basesPerSpan: 512 },
    )
    expect(data.regionOffsets).toEqual([0, 0, 0, 0])
    expect(data.isSummary).toBe(true)
    for (const column of [
      data.starts,
      data.ends,
      data.scores,
      data.trackIndices,
      data.minScores,
      data.maxScores,
    ])
      expect(column).toHaveLength(0)
  } finally {
    await fw.close()
  }
})
