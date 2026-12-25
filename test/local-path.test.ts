import { LocalFile } from 'generic-filehandle2'
import { expect, test, vi } from 'vitest'
import { FigWig } from '../src/index.js'
import { fixturePath } from './conformance/oracle.js'

const path = fixturePath('view'),
  fwiPath = path + '.fwi'

test('paths support verified raw reads without automatically opening a neighboring index', async () => {
  const reader = new FigWig({ path })
  const close = vi.spyOn(reader.filehandle, 'close')
  try {
    expect(reader.filehandle).toBeInstanceOf(LocalFile)
    const { tracks } = await reader.getValues('chr1', 1024, 1026, {
      tracks: ['x'],
    })
    expect([...tracks[0].values]).toEqual([NaN, 3])
    expect(await reader.getViewLevels()).toEqual([])
  } finally {
    await reader.close()
    await reader.close()
  }
  expect(close).toHaveBeenCalledTimes(1)
})

test('paths and explicit filehandles can be selected independently', async () => {
  for (const options of [
    { path, fwiPath },
    { filehandle: new LocalFile(path), fwiPath },
    { path, fwiFilehandle: new LocalFile(fwiPath) },
  ]) {
    const reader = new FigWig(options)
    try {
      const result = await reader.getBins('chr1', 1024, 2048, {
        tracks: ['x'],
        binSize: 1024,
        missing: 'omit',
        summarySource: 'view',
        requireSummaries: true,
      })
      expect(result.source).toBe('view')
      expect(result.tracks[0].values[0]).toBe(3072 / 1023)
    } finally {
      await reader.close()
    }
  }
})
test('rejects missing, empty or conflicting sources', () => {
  const url = 'https://example.org/signals.fw'
  const filehandle = new LocalFile(path)
  for (const options of [
    {},
    { path: '' },
    { path, url },
    { path, filehandle },
    { filehandle, url },
    { path, fwiPath: '' },
    { path, fwiPath, fwiUrl: url },
    { path, fwiPath, fwiFilehandle: filehandle },
  ]) {
    expect(() => new FigWig(options)).toThrow(TypeError)
  }
})

test('rejects invalid handles before selecting a primary file or view index', () => {
  for (const invalid of [false, null, {}, { read() {}, stat() {} }]) {
    // Exercise invalid input from JavaScript callers.
    const handle = invalid as unknown as LocalFile
    expect(() => new FigWig({ path, filehandle: handle })).toThrow(/filehandle/)
    expect(() => new FigWig({ filehandle: handle })).toThrow(/filehandle/)
    expect(() => new FigWig({ path, fwiFilehandle: handle })).toThrow(
      /filehandle/,
    )
  }
})
