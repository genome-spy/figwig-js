import { LocalFile } from 'generic-filehandle2'
import { expect, test } from 'vitest'
import { FigWig } from '../src/index.js'
import { fixturePath } from './conformance/oracle.js'

test.each(['view-sparse-2048', 'tracks_zlib'])(
  'sequence helpers share header metadata and return independent results for %s',
  async (name) => {
    const fw = new FigWig({ filehandle: new LocalFile(fixturePath(name)) })
    try {
      const names = await fw.getSequenceNames()
      const { chromosomes } = await fw.getHeader()
      expect(names).toEqual(chromosomes.map((c) => c.name))
      fw.resetDiagnostics()
      const sizes = await fw.getSequenceSizes()
      expect(sizes).toEqual(
        Object.fromEntries(chromosomes.map((c) => [c.name, c.length])),
      )
      for (const chr of chromosomes)
        expect(await fw.getSequenceSize(chr.name)).toBe(chr.length)
      expect(await fw.getSequenceSize('__proto__')).toBeUndefined()
      names.length = 0
      sizes[chromosomes[0].name] = -1
      expect(await fw.getSequenceNames()).toHaveLength(chromosomes.length)
      expect((await fw.getSequenceSizes())[chromosomes[0].name]).toBe(
        chromosomes[0].length,
      )
      const options = { signal: AbortSignal.abort() }
      for (const call of [
        () => fw.getSequenceNames(options),
        () => fw.getSequenceSizes(options),
        () => fw.getSequenceSize('chr1', options),
      ]) {
        await expect(call()).rejects.toMatchObject({ name: 'AbortError' })
      }
      expect(fw.getDiagnostics().readRequests).toBe(0)
    } finally {
      await fw.close()
    }
  },
)
