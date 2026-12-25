import { readFileSync } from 'node:fs'
import { BlobFile, LocalFile } from 'generic-filehandle2'
import { expect, test, vi } from 'vitest'
import { FigWig, type FigWigOptions } from '../src/index.js'
import { crc32 } from '../src/utils/binary.js'

const path = 'test/fixtures/view.fw'
const handle = () => new LocalFile(path + '.fwi')
const open = (options: Partial<FigWigOptions> = {}) =>
  new FigWig({
    filehandle: new LocalFile(path),
    fwiFilehandle: handle(),
    ...options,
  })
const opts = { tracks: ['x'], basesPerSpan: 512, requireSummaries: true }
test('view zoom boundaries, clipped ends, overlap and track order', async () => {
  const fw = open()
  try {
    const [a, b, c, d] = await fw.getFeaturesMulti(
      [
        { chromosome: 'chr1', start: 1023, end: 1025 },
        { chromosome: 'chr1', start: 1024, end: 1025 },
        { chromosome: 'chr1', start: 2 ** 20 - 1, end: 2 ** 20 + 1 },
        { chromosome: 'chr1', start: 1, end: 1 },
      ],
      { ...opts, tracks: ['z', 'x'] },
    )
    expect(a.map((f) => [f.track, f.start, f.end, f.score])).toEqual([
      ['z', 0, 1024, 1],
      ['z', 1024, 2048, 1],
      ['x', 0, 1024, NaN],
      ['x', 1024, 2048, 3072 / 1023],
    ])
    expect(b).toEqual([a[1], a[3]])
    expect(b[0]).toMatchObject({ minScore: 0, maxScore: 1, summary: true })
    expect(a[2]).toMatchObject({ minScore: NaN, maxScore: NaN })
    expect(c.at(-1)?.end).toBe(2 ** 20 + 333)
    expect(d).toEqual([])
    expect(fw.getDiagnostics().dataBytes).toBe(0)
    const before = fw.getDiagnostics().readRequests
    expect(
      await fw.getFeatures('chr1', 1024, 1025, {
        scale: 1 / 512,
        tracks: ['z', 'x'],
      }),
    ).toEqual(b)
    expect(fw.getDiagnostics().readRequests).toBe(before)
    for (const width of [16384, 262144]) {
      expect(
        (
          await fw.getFeatures('chr1', 1, 2, {
            ...opts,
            basesPerSpan: width / 2,
            missing: 'zero',
          })
        )[0],
      ).toMatchObject({
        start: 0,
        end: width,
        summary: true,
        maxScore: expect.any(Number),
      })
    }
  } finally {
    await fw.close()
  }
})
test('missing policies, empty pages and actual fallback limits', async () => {
  const fw = open({ maxFeatures: 2 })
  try {
    for (const missing of ['zero', 'propagate'] as const) {
      const [f] = await fw.getFeatures('chr1', 1025, 1026, { ...opts, missing })
      expect(f.score).toBe(missing === 'zero' ? 3 : NaN)
      expect(f.minScore).toBe(missing === 'zero' ? 0 : NaN)
    }
    expect(
      await fw.getFeatures('empty', 1, 2, { ...opts, includeZeros: false }),
    ).toEqual([])
    await expect(
      fw.getFeatures('chr1', 0, 3, { basesPerSpan: 511.99, tracks: ['x'] }),
    ).rejects.toThrow(/maxFeatures/)
    await expect(fw.getFeatures('chr1', 1, 2049, opts)).rejects.toThrow(
      /maxFeatures/,
    )
    await expect(
      fw.getFeatures('chr1', 0, 3, { ...opts, scale: 1 }),
    ).rejects.toThrow(/either/)
    for (const scale of [Infinity, 0, -1, NaN])
      await expect(fw.getFeatures('chr1', 0, 1, { scale })).rejects.toThrow(
        /Invalid/,
      )
    expect(fw.getDiagnostics().dataBytes).toBe(0)
  } finally {
    await fw.close()
  }
})
test('stale sidecars fall back, corrupt pages and I/O errors reject', async () => {
  for (const mode of ['stale', 'corrupt', 'io']) {
    const bytes = Uint8Array.from(readFileSync(path + '.fwi'))
    const v = new DataView(bytes.buffer)
    if (mode === 'stale') {
      bytes[70] ^= 1
      v.setUint32(12, 0, true)
      v.setUint32(12, crc32(bytes.subarray(0, v.getUint32(16, true))), true)
    } else bytes[bytes.length - 1] ^= 1
    const fw = open({
      fwiFilehandle: new BlobFile(
        new Blob([mode === 'io' ? bytes.slice(0, 10) : bytes]),
      ),
    })
    try {
      const query = fw.getFeatures('chr1', 2 ** 20, 2 ** 20 + 1, {
        tracks: ['z'],
        basesPerSpan: 512,
      })
      if (mode === 'stale') expect((await query)[0].summary).toBeUndefined()
      else
        await expect(query).rejects.toThrow(mode === 'io' ? /truncated/ : /CRC/)
    } finally {
      await fw.close()
    }
  }
})
test('sidecar is lazy and both handles close once even after failure', async () => {
  const fwi = handle(),
    fw = open({ fwiFilehandle: fwi })
  const read = vi.spyOn(fwi, 'read'),
    close = vi.spyOn(fwi, 'close')
  await fw.getFeatures('chr1', 0, 1)
  expect(read).not.toHaveBeenCalled()
  const original = fw.filehandle.close.bind(fw.filehandle)
  vi.spyOn(fw.filehandle, 'close').mockImplementation(async () => {
    await original()
    throw Error('close failed')
  })
  await expect(fw.close()).rejects.toThrow('close failed')
  await expect(fw.close()).rejects.toThrow('close failed')
  expect(close).toHaveBeenCalledTimes(1)
})

test('embedded summaries accept empty unaligned regions and require zero filling', async () => {
  const fw = new FigWig({ filehandle: new LocalFile(path) })
  const regions = [
    { chromosome: 'chr1', start: 1, end: 1 },
    { chromosome: 'chr1', start: 1, end: 2 },
  ]
  const options = { ...opts, basesPerSpan: 8192 }
  try {
    const [empty, filled] = await fw.getFeaturesMulti(regions, {
      ...options,
      missing: 'zero',
    })
    expect(empty).toEqual([])
    expect(filled).toHaveLength(1)
    expect(filled[0]).toMatchObject({ start: 0, end: 16384, summary: true })
    expect(filled[0].minScore).toBeUndefined()
    await expect(fw.getFeaturesMulti(regions, options)).rejects.toThrow(
      /Required summaries/,
    )
    expect(fw.getDiagnostics().dataBytes).toBe(0)
  } finally {
    await fw.close()
  }
})

test('failed view reads cancel other group fills without closing the reader', async () => {
  const fwi = handle(),
    fw = open({ fwiFilehandle: fwi, coalesceGap: 0, maxCoalescedBytes: 1 })
  const read = fwi.read.bind(fwi)
  const header = readFileSync(path + '.fwi')
  const first = Number(header.readBigUInt64LE(192)),
    second = Number(header.readBigUInt64LE(232))
  let cancelled = false
  const spy = vi
    .spyOn(fwi, 'read')
    .mockImplementation(async (size, position, options) => {
      if (position === first) throw Error('directory failed')
      if (position === second) {
        return new Promise((_, reject) =>
          options!.signal!.addEventListener(
            'abort',
            () => {
              cancelled = true
              reject(options!.signal!.reason)
            },
            { once: true },
          ),
        )
      }
      return read(size, position, options)
    })
  try {
    await expect(
      fw.getFeatures('chr1', 0, 1, { ...opts, tracks: ['x', 'z'] }),
    ).rejects.toThrow('directory failed')
    expect(cancelled).toBe(true)
    spy.mockRestore()
    expect(await fw.getFeatures('chr1', 0, 1, opts)).toHaveLength(1)
  } finally {
    await fw.close()
  }
})
