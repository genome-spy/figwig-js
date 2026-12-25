import { check, crc, Cursor, utf8 } from '../utils/binary.js'
import { inflateZlib } from '../utils/inflate.js'
import type { MetadataState } from './header.js'

// FigWig view-index v1. Page numbers run from coarse to fine within each group.
export const pageBins = 1024
export interface ViewGroup {
  offset: number
  size: number
  checksum: number
  pages: number
  length: number
  count: number
  tracks: number
}
export interface ViewIndex {
  widths: number[]
  first: Float64Array[]
  groups: ViewGroup[]
}

export function viewHeadSize(bytes: Uint8Array) {
  const c = new Cursor(bytes)
  if (c.u32() !== 0x4e495746 || c.u32() !== 0x00584544 || c.u16() !== 1) return
  check(c.u16() === 64, 'invalid view index header size')
  c.u32()
  const size = c.u32()
  check(size >= 192, 'short view index header')
  return size
}

export function parseViewHead(
  bytes: Uint8Array,
  state: MetadataState,
  limit: number,
): ViewIndex | undefined {
  const size = viewHeadSize(bytes)
  if (size === undefined) return
  check(bytes.length === size, 'view index header length mismatch')
  const c = new Cursor(Uint8Array.from(bytes))
  c.at = 12
  const checksum = c.u32()
  c.view.setUint32(12, 0, true)
  crc(c.bytes, checksum, 'view header')
  const { fixed: f, header } = state
  if (!f.bytes.every((v, i) => bytes[64 + i] === v)) return
  c.at = 20
  check(c.u32() === 3, 'invalid view levels')
  const length = c.u64(),
    bin = c.u32()
  check(
    [1024, 2048, 4096].includes(bin) &&
      c.u32() === pageBins &&
      c.u32() === 16 &&
      c.u32() === f.tile &&
      c.u32() === f.codec &&
      c.u32() === f.nGroups &&
      c.u32() === f.nChroms &&
      !f.flags &&
      (bin * pageBins) / f.tile <= 65536,
    'invalid view geometry',
  )
  const compressed = c.u32()
  check(
    192 + 40 * f.nGroups + compressed === size && size <= length,
    'invalid view header extent',
  )
  const widths = [bin, bin * 16, bin * 256]
  check(24 * f.nChroms <= limit, 'view page map exceeds maxInflatedBytes')
  const first = widths.map(() => new Float64Array(f.nChroms))
  let count = 0
  for (let k = 2; k >= 0; k--)
    for (const chr of header.chromosomes) {
      first[k][chr.id] = count
      count += Math.ceil(chr.length / (widths[k] * pageBins))
    }
  c.at = 192
  const groups: ViewGroup[] = []
  let directory = size
  for (const members of state.members) {
    const group = {
      offset: c.u64(),
      pages: c.u64(),
      length: c.u64(),
      size: c.u32(),
      checksum: c.u32(),
      count: c.u32(),
      tracks: c.u32(),
    }
    check(
      group.tracks === members.length &&
        group.tracks <= 64 &&
        group.count === count &&
        group.offset === directory &&
        group.size > 0,
      'invalid view group',
    )
    directory += group.size
    groups.push(group)
  }
  for (const group of groups) {
    check(
      group.pages === directory && group.length <= length - directory,
      'invalid view page extent',
    )
    directory += group.length
  }
  check(directory === length, 'view index length mismatch')
  const chroms = new Cursor(
    inflateZlib(c.take(compressed), f.tracks - f.chroms, limit),
  )
  for (const chr of header.chromosomes) {
    check(
      utf8.decode(chroms.take(chroms.u16())) === chr.name &&
        chroms.u64() === chr.length,
      'view chromosome mismatch',
    )
  }
  return { widths, first, groups }
}

// Four byte planes, least significant first.
function plane(bytes: Uint8Array, i: number) {
  const n = bytes.length / 4
  return (
    (bytes[i] |
      (bytes[i + n] << 8) |
      (bytes[i + 2 * n] << 16) |
      (bytes[i + 3 * n] << 24)) >>>
    0
  )
}
export function parseViewDirectory(
  bytes: Uint8Array,
  group: ViewGroup,
  limit: number,
) {
  crc(bytes, group.checksum, 'view directory')
  check(
    (group.count + 1) * 8 <= limit,
    'view directory exceeds maxInflatedBytes',
  )
  const lengths = inflateZlib(bytes, 4 * group.count, limit)
  const offsets = new Float64Array(group.count + 1)
  offsets[0] = group.pages
  for (let i = 0; i < group.count; i++) {
    const length = plane(lengths, i)
    check(!length || length >= 10, 'short view page')
    offsets[i + 1] = offsets[i] + length
  }
  check(
    offsets[group.count] === group.pages + group.length,
    'view directory extent mismatch',
  )
  return offsets
}

export interface ViewPage {
  bins: number
  sums: Float32Array
  maxima: Float32Array
  minima?: Float32Array
  counts?: Uint32Array
}
export function parseViewPage(
  bytes: Uint8Array,
  tracks: number,
  span: number,
  width: number,
  tile: number | undefined,
  limit: number,
): ViewPage {
  const stream = bytes.subarray(0, -4)
  crc(stream, new Cursor(bytes.subarray(-4)).u32(), 'view page')
  // Header, one run + kind + size per tile, three codes and one count per cell.
  // Keep one extra byte to detect trailing bytes when no extensions are flagged.
  const retain =
    25 +
    17 * (tile ? Math.ceil(span / tile) : 0) +
    10 * tracks * Math.ceil(span / width)
  const c = new Cursor(inflateZlib(stream, { retain }, limit))
  const tiles = c.u32(),
    bins = c.u32(),
    runs = c.u32(),
    chunks = c.u32(),
    fields = c.u32()
  check(
    c.u32() === 0 &&
      bins === Math.ceil(span / width) &&
      bins <= pageBins &&
      tiles === (tile ? Math.ceil(span / tile) : 0) &&
      chunks <= tiles &&
      runs <= chunks &&
      !!runs === !!chunks,
    'invalid view page geometry',
  )
  // Only the .fw index is authoritative for raw chunk locations and CRCs.
  c.take(runs * 12)
  const n = tracks * bins
  check(
    4 * n * (2 + (fields & 1) + ((fields >> 1) & 1)) <= limit,
    'view arrays exceed maxInflatedBytes',
  )
  function scores() {
    c.need(n * 2)
    const result = new Float32Array(n),
      bits = new Uint32Array(result.buffer)
    for (let i = 0; i < n; i++) bits[i] = c.u16() << 16
    return result
  }
  const sums = scores(),
    maxima = scores(),
    minima = fields & 1 ? scores() : undefined
  const kinds = c.take(tiles)
  check(
    kinds.reduce((total, k) => total + Number(k !== 0), 0) === chunks,
    'invalid view chunk count',
  )
  c.take(chunks * 4)
  let counts: Uint32Array | undefined
  if (fields & 2) {
    const planes = c.take(n * 4)
    counts = new Uint32Array(n)
    for (let i = 0; i < n; i++) {
      counts[i] = plane(planes, i)
      check(
        counts[i] <= Math.min(width, span - (i % bins) * width),
        'invalid view count',
      )
    }
  }
  check(fields & ~3 || c.at === c.bytes.length, 'unexpected view page data')
  return { bins, sums, maxima, minima, counts }
}
