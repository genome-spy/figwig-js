import { deflateSync } from 'node:zlib'
import { inflateZlib } from '../src/utils/inflate.js'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { parseFixed, parseTables } from '../src/format/header.js'
import {
  parseViewHead,
  parseViewDirectory,
  parseViewPage,
  viewHeadSize,
  pageBins,
} from '../src/format/view-index.js'

const data = readFileSync('test/fixtures/view.fw'),
  index = readFileSync('test/fixtures/view.fw.fwi')
const f = parseFixed(data),
  state = parseTables(f, data.subarray(f.chroms, f.index + 8 * f.nGroups))
const limit = 1 << 20
const head = index.subarray(0, viewHeadSize(index))
const view = parseViewHead(head, state, limit)!
const expected: {
  group: number
  level: number
  first: number
  sums: number[][]
  maxima: number[][]
  minima: number[][]
  counts: number[][]
}[] = JSON.parse(readFileSync('test/fixtures/view-expected.json', 'utf8'))

test.each(expected)(
  'reference view group $group level $level bin $first',
  (record) => {
    const { level, first } = record
    const group = view.groups[record.group],
      width = view.widths[level]
    const offsets = parseViewDirectory(
      index.subarray(group.offset, group.offset + group.size),
      group,
      limit,
    )
    const p = Math.floor(first / pageBins),
      id = view.first[level][0] + p
    const empty = view.first[level][1]
    expect(offsets[empty + 1]).toBe(offsets[empty])
    const span = Math.min(
      pageBins * width,
      state.header.chromosomes[0].length - p * pageBins * width,
    )
    const page = parseViewPage(
      index.subarray(offsets[id], offsets[id + 1]),
      group.tracks,
      span,
      width,
      level === 0 ? f.tile : undefined,
      limit,
    )
    for (const key of ['sums', 'maxima', 'minima', 'counts'] as const) {
      record[key].forEach((row, t) =>
        row.forEach((value, i) => {
          const bin = (first % pageBins) + i
          expect(
            page[key]?.[t * page.bins + bin] ??
              (key === 'counts' ? Math.min(width, span - bin * width) : 0),
          ).toBe(value)
        }),
      )
    }
  },
)

test('stale and unsupported views are ignored; damaged streams fail closed', () => {
  const stale = { ...state, fixed: { ...f, bytes: f.bytes.slice() } }
  stale.fixed.bytes[10] ^= 1
  expect(parseViewHead(head, stale, limit)).toBeUndefined()
  const bad = Uint8Array.from(head)
  bad[8]++
  expect(parseViewHead(bad, state, limit)).toBeUndefined()
  bad[8]--
  bad[32] ^= 1
  expect(() => parseViewHead(bad, state, limit)).toThrow(/CRC/)
  const g = view.groups[0],
    dir = index.subarray(g.offset, g.offset + g.size)
  expect(() => parseViewDirectory(dir.subarray(1), g, limit)).toThrow(/CRC/)
  const offsets = parseViewDirectory(dir, g, limit)
  const page = index.subarray(offsets[0], offsets[1])
  expect(() =>
    parseViewPage(page.subarray(1), 2, 2 ** 20 + 333, 262144, undefined, limit),
  ).toThrow(/CRC/)
  expect(() =>
    parseViewPage(page, 2, 2 ** 20 + 333, 262144, undefined, 16),
  ).toThrow(/size/)
  expect(() => parseViewPage(page, 2, 1, 262144, undefined, limit)).toThrow(
    /geometry/,
  )
})

test('binary magic is compared without decoding text', () => {
  const bad = Uint8Array.from(head)
  bad[0] = 255
  expect(viewHeadSize(bad)).toBeUndefined()
})

test('large extension streams are checked even beyond the retained prefix', () => {
  const bytes = Buffer.alloc(150000, 7)
  const stream = deflateSync(bytes)
  expect(inflateZlib(stream, { retain: 70000 }, bytes.length)).toEqual(
    new Uint8Array(70000).fill(7),
  )
  expect(() => inflateZlib(stream, { retain: 20 }, bytes.length - 1)).toThrow(
    /size/,
  )
  stream[stream.length - 1] ^= 1
  expect(() => inflateZlib(stream, { retain: 20 }, bytes.length)).toThrow(
    /Adler/,
  )
})
