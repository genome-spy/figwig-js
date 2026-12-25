import { LocalFile } from 'generic-filehandle2'
import { expect, test } from 'vitest'
import { FigWig } from '../src/index.js'
import { fixturePath } from './conformance/oracle.js'

const region = { refName: 'chr1', start: 0, end: 100 }
test.each(['zlib', 'tracks_zlib'])(
  'raw %s counts unique stored chunks independent of cache',
  async (name) => {
    const fw = new FigWig({
      filehandle: new LocalFile(fixturePath(name)),
      coalesceGap: 0,
    })
    try {
      const opts = { tracks: ['signal', 'ones'] }
      const regions = [{ ...region, start: 50 }, region, region]
      const size = await fw.getRegionByteSizeMulti(regions, opts)
      expect(size).toBeGreaterThan(0)
      expect(fw.getDiagnostics()).toMatchObject({
        dataBytes: 0,
        chunksDecompressed: 0,
      })
      await fw.getFeaturesMulti(regions, opts)
      expect(fw.getDiagnostics().dataBytes).toBe(size)
      expect(await fw.getRegionByteSize('chr1', 0, 100, opts)).toBe(size)
    } finally {
      await fw.close()
    }
  },
)

test.each([512, 8192, 131072])(
  'view pages at %i bases per span',
  async (basesPerSpan) => {
    const path = fixturePath('view')
    const fw = new FigWig({
      filehandle: new LocalFile(path),
      fwiFilehandle: new LocalFile(path + '.fwi'),
    })
    try {
      const regions = [
        { ...region, start: 2 ** 20 - 1, end: 2 ** 20 + 1 },
        region,
      ]
      const opts = {
        tracks: ['x', 'z'],
        scale: 1 / basesPerSpan,
        requireSummaries: true,
      }
      const size = await fw.getRegionByteSizeMulti(regions, opts)
      expect(size).toBeGreaterThan(0)
      expect(fw.getDiagnostics()).toMatchObject({
        summaryBytes: 0,
        dataBytes: 0,
      })
      await fw.getFeaturesMulti(regions, opts)
      expect(fw.getDiagnostics().summaryBytes).toBe(size)
    } finally {
      await fw.close()
    }
  },
)

test.each(['summary_positions', 'summary_positions_legacy', 'summary_tracks'])(
  'embedded %s partial and whole levels',
  async (name) => {
    for (const [basesPerSpan, end] of [
      [8, 1024],
      [32, 1024],
      [8, 191997],
    ]) {
      const fw = new FigWig({ filehandle: new LocalFile(fixturePath(name)) })
      try {
        const opts = {
          tracks: [0],
          basesPerSpan,
          missing: 'zero' as const,
          requireSummaries: true,
        }
        const r = { refName: 'chrA', start: 1, end }
        const size = await fw.getRegionByteSizeMulti([r, r], opts)
        expect(size).toBeGreaterThan(0)
        expect(fw.getDiagnostics()).toMatchObject({
          summaryBytes: 0,
          dataBytes: 0,
        })
        await fw.getFeatures('chrA', 1, end, opts)
        expect(fw.getDiagnostics().summaryBytes).toBe(size)
        expect(await fw.getRegionByteSize('chrA', 1, end, opts)).toBe(size)
      } finally {
        await fw.close()
      }
    }
  },
)

test('validation, empty selections, output limits and lifecycle', async () => {
  const fw = new FigWig({
    filehandle: new LocalFile(fixturePath('zlib')),
    maxFeatures: 0,
  })
  try {
    expect(await fw.getRegionByteSizeMulti([])).toBe(0)
    expect(await fw.getRegionByteSize('chr1', 1, 1)).toBe(0)
    expect(await fw.getRegionByteSize('chr1', 0, 100, { tracks: [] })).toBe(0)
    expect(await fw.getRegionByteSize('chr1', 0, 100)).toBeGreaterThan(0)
    await expect(fw.getRegionByteSize('unknown', 0, 1)).rejects.toThrow()
    await expect(
      fw.getRegionByteSize('chr1', 0, 1, { requireSummaries: true }),
    ).rejects.toThrow(/Required/)
    await expect(
      fw.getRegionByteSizeMulti([region], { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' })
  } finally {
    await fw.close()
  }
  await expect(fw.getRegionByteSizeMulti([region])).rejects.toThrow(/closed/)
})

test('embedded estimates include distinct windows on different chromosomes', async () => {
  const fw = new FigWig({ path: fixturePath('summary_positions') })
  try {
    const opts = {
      tracks: [0],
      basesPerSpan: 8,
      missing: 'zero' as const,
      requireSummaries: true,
    }
    const regions = ['chrA', 'chrB'].map((refName) => ({
      refName,
      start: 0,
      end: 595,
    }))
    const size = await fw.getRegionByteSizeMulti(regions, opts)
    expect(size).toBeGreaterThan(
      await fw.getRegionByteSizeMulti([regions[0]], opts),
    )
    await fw.getFeaturesMulti(regions, opts)
    expect(fw.getDiagnostics().summaryBytes).toBe(size)
  } finally {
    await fw.close()
  }
})
