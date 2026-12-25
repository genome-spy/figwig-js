import {
  alignedRegion,
  visitFeatures,
  copyViewBins,
  type ViewCarry,
  type FeatureTrack,
  viewTracks,
  resolution,
  type FeatureRegion,
} from './features.js'
import {
  pageBins,
  parseViewDirectory,
  parseViewHead,
  parseViewPage,
  viewHeadSize,
  type ViewIndex,
} from './format/view-index.js'
import { LocalFile, RemoteFile } from 'generic-filehandle2'
import type { GenericFilehandle, ProgressCallback } from 'generic-filehandle2'
import { SharedReadCache } from '@gmod/shared-read-cache'
import type {
  BinOptions,
  BinsResult,
  Chromosome,
  Diagnostics,
  DType,
  Feature,
  FeatureArrays,
  FeatureArraysMulti,
  FeatureOptions,
  FigWigOptions,
  Header,
  MissingPolicy,
  NumericArray,
  ReadOptions,
  Region,
  Summary,
  Track,
  TrackSelection,
  ValuesResult,
  ViewLevel,
  ZoomLevel,
} from './types.js'
import { dtypeWidths, parseFixed, parseTables } from './format/header.js'
import type { MetadataState } from './format/header.js'
import {
  parseRawIndex,
  parseSummary,
  readGroupIndexSize,
  readSummaryCatalog,
} from './format/group.js'
import type { ChunkRef, RawIndex, SummaryDescriptor } from './format/group.js'
import {
  parseRestartGroup,
  parseRestartLocator,
  parseRestartPage,
  parseRestartRoot,
  parseRestartSummary,
  restartBounds,
  restartLocatorOffset,
  restartPageEntries,
  restartPageBytes,
  validateRestartSource,
} from './format/summary-index.js'
import type {
  RestartGroup,
  RestartLevel,
  RestartPage,
  RestartRoot,
} from './format/summary-index.js'
import { decodeBlock, decodeChunk, validateKind } from './decoding/chunk.js'
import type { DecodedChunk, DecodedTrack } from './decoding/chunk.js'
import { aborted, check, crc, lowerBound } from './utils/binary.js'
import { inflateZlib } from './utils/inflate.js'
import { RangeReads, ReadQueue, readExact } from './utils/io.js'

const constructors = {
  uint8: Uint8Array,
  uint16: Uint16Array,
  uint32: Uint32Array,
  int8: Int8Array,
  int16: Int16Array,
  int32: Int32Array,
  float32: Float32Array,
  float64: Float64Array,
}
function diagnostic(): Diagnostics {
  return {
    readRequests: 0,
    indexBytes: 0,
    dataBytes: 0,
    summaryBytes: 0,
    summaryIndexBytes: 0,
    summaryInflatedBytes: 0,
    chunksFetched: 0,
    chunksDecompressed: 0,
    indexLoadMs: 0,
    decompressionMs: 0,
    decodingMs: 0,
    chunkCacheHits: 0,
    chunkCacheMisses: 0,
    cacheBytes: 0,
  }
}
function limit(
  value: number | undefined,
  fallback: number,
  name: string,
  minimum = 0,
): number {
  const n = value ?? fallback
  if (!Number.isSafeInteger(n) || n < minimum)
    throw new RangeError(`Invalid ${name}`)
  return n
}
function representable(value: number, dtype: DType): boolean {
  if (dtype === 'float64') return true
  if (dtype === 'float32')
    return Number.isNaN(value) || Math.fround(value) === value
  const width = dtypeWidths[dtype] * 8,
    unsigned = dtype.startsWith('u')
  return (
    Number.isInteger(value) &&
    value >= (unsigned ? 0 : -(2 ** (width - 1))) &&
    value <= (unsigned ? 2 ** width - 1 : 2 ** (width - 1) - 1)
  )
}
function validAggregationOptions(
  aggregation: 'sum' | 'mean',
  missing: MissingPolicy,
): boolean {
  return (
    ['sum', 'mean'].includes(aggregation) &&
    ['propagate', 'omit', 'zero'].includes(missing)
  )
}

interface MissingTile {
  bytes: Uint8Array
  kind: number
  raw: number
  decoded: DecodedChunk
}

type FeatureSource =
  | { kind: 'raw' }
  | { kind: 'view'; view: ViewIndex }
  | {
      kind: 'embedded'
      level: number
      groups: { group: number; descriptor: SummaryDescriptor }[]
    }

function summaryLevel(
  levels: readonly SummaryDescriptor[],
  tile: number,
  chr: Chromosome,
  result: BinsResult,
) {
  for (let k = levels.length - 1; k > 0; k--) {
    const size = tile * levels[k].factor
    if (
      result.start % size === 0 &&
      result.binSize % size === 0 &&
      (result.end % size === 0 || result.end === chr.length)
    )
      return k
  }
  return 0
}

function summaryRange(
  header: Header,
  chr: Chromosome,
  region: Region,
  factor: number,
) {
  const width = header.tileSize * factor
  let offset = 0
  for (let i = 0; i < chr.id; i++)
    offset += Math.ceil(header.chromosomes[i].tileCount / factor)
  return {
    offset,
    lo: offset + region.start / width,
    hi: offset + Math.ceil(region.end / width),
  }
}

interface SummaryCatalog {
  levels: SummaryDescriptor[]
}

interface GroupHeader {
  indexSize: number
}
interface RestartCached {
  cacheBytes: number
}
interface RestartRootCached extends RestartCached {
  root?: RestartRoot
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

// Merge half-open page or window ranges without enumerating every block.
function mergedRanges(ranges: { start: number; end: number }[]) {
  const merged: typeof ranges = []
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1)
    if (last && range.start <= last.end)
      last.end = Math.max(last.end, range.end)
    else merged.push(range)
  }
  return merged
}

/** Immutable-file, read-only Figwig v1 random-access reader. */
export class FigWig {
  readonly filehandle: GenericFilehandle
  private readonly options: Required<
    Omit<
      FigWigOptions,
      'path' | 'fwiPath' | 'filehandle' | 'url' | 'fwiUrl' | 'fwiFilehandle'
    >
  >
  private readonly queue: ReadQueue
  private readonly metadata: SharedReadCache<string, MetadataState>
  private readonly groups: SharedReadCache<number, RawIndex>
  private readonly chunks: SharedReadCache<string, DecodedChunk>
  private readonly summaries: SharedReadCache<
    string,
    Summary | SummaryCatalog | GroupHeader | RestartCached
  >
  private readonly fwi?: GenericFilehandle
  private readonly viewReads?: RangeReads
  private readonly reads: RangeReads
  private readonly indexReads: RangeReads
  private readonly lifetime = new AbortController()
  private closePromise?: Promise<void>
  private trackNames?: Map<string, Track>
  private metrics = diagnostic()

  constructor(options: FigWigOptions) {
    const { path, url, filehandle, fwiPath, fwiUrl, fwiFilehandle } = options
    for (const source of [path, url, fwiPath, fwiUrl]) {
      if (
        source !== undefined &&
        (typeof source !== 'string' || !source.length)
      )
        throw new TypeError('Expected a nonempty path or URL')
    }
    for (const handle of [filehandle, fwiFilehandle]) {
      if (
        handle !== undefined &&
        (typeof handle?.read !== 'function' ||
          typeof handle.stat !== 'function' ||
          typeof handle.close !== 'function')
      )
        throw new TypeError(
          'Expected a filehandle with read, stat and close methods',
        )
    }
    if (
      [filehandle, path, url].filter((source) => source !== undefined)
        .length !== 1
    )
      throw new TypeError('Provide exactly one of filehandle, path or url')
    if (
      [fwiFilehandle, fwiPath, fwiUrl].filter((source) => source !== undefined)
        .length > 1
    )
      throw new TypeError(
        'Provide only one of fwiFilehandle, fwiPath or fwiUrl',
      )
    this.filehandle =
      filehandle ?? (path ? new LocalFile(path) : new RemoteFile(url!))
    this.fwi =
      fwiFilehandle ??
      (fwiPath
        ? new LocalFile(fwiPath)
        : fwiUrl
          ? new RemoteFile(fwiUrl)
          : undefined)
    this.options = {
      verify: options.verify ?? true,
      maxOutputBytes: limit(
        options.maxOutputBytes,
        256 * 1024 ** 2,
        'maxOutputBytes',
      ),
      maxReadBytes: limit(
        options.maxReadBytes,
        64 * 1024 ** 2,
        'maxReadBytes',
        128,
      ),
      maxInflatedBytes: limit(
        options.maxInflatedBytes,
        128 * 1024 ** 2,
        'maxInflatedBytes',
      ),
      indexCacheBytes: limit(
        options.indexCacheBytes,
        32 * 1024 ** 2,
        'indexCacheBytes',
      ),
      chunkCacheBytes: limit(
        options.chunkCacheBytes,
        64 * 1024 ** 2,
        'chunkCacheBytes',
      ),
      summaryCacheBytes: limit(
        options.summaryCacheBytes,
        32 * 1024 ** 2,
        'summaryCacheBytes',
      ),
      maxConcurrentRequests: limit(
        options.maxConcurrentRequests,
        6,
        'maxConcurrentRequests',
        1,
      ),
      coalesceGap: limit(options.coalesceGap, 4096, 'coalesceGap'),
      maxCoalescedBytes: limit(
        options.maxCoalescedBytes,
        4 * 1024 ** 2,
        'maxCoalescedBytes',
        1,
      ),
      maxFeatures: limit(options.maxFeatures, 1_000_000, 'maxFeatures'),
    }
    this.queue = new ReadQueue(this.options.maxConcurrentRequests)
    this.metadata = new SharedReadCache({ maxSize: 1 })
    // SharedReadCache keeps its final settled entry even above the budget.
    // An uncacheable weight drops oversized entries while preserving sharing.
    this.groups = new SharedReadCache({
      maxSize: this.options.indexCacheBytes,
      sizeOf: (g) =>
        g.byteLength <= this.options.indexCacheBytes ? g.byteLength : NaN,
    })
    this.chunks = new SharedReadCache({
      maxSize: this.options.chunkCacheBytes,
      sizeOf: (g) => {
        const size = g.byteLength + g.tracks.length * 128 + 64
        return size <= this.options.chunkCacheBytes ? size : NaN
      },
    })
    this.summaries = new SharedReadCache({
      maxSize: this.options.summaryCacheBytes,
      sizeOf: (s) => {
        const size =
          'cacheBytes' in s
            ? s.cacheBytes
            : 'indexSize' in s
              ? 64
              : 'levels' in s
                ? s.levels.length * 64 + 64
                : s.bins.byteLength + s.sums.byteLength + 128
        return size <= this.options.summaryCacheBytes ? size : NaN
      },
    })
    if (this.fwi)
      this.viewReads = new RangeReads(
        async (offset, size, signal) => {
          const bytes = await this.read(
            offset,
            size,
            'indexBytes',
            signal,
            undefined,
            this.fwi,
          )
          return bytes
        },
        this.options.coalesceGap,
        Math.min(this.options.maxCoalescedBytes, this.options.maxReadBytes),
      )
    this.indexReads = new RangeReads(
      (offset, size, signal) => this.read(offset, size, 'indexBytes', signal),
      this.options.coalesceGap,
      Math.min(this.options.maxCoalescedBytes, this.options.maxReadBytes),
    )
    this.reads = new RangeReads(
      (offset, size, signal, onProgress) =>
        this.read(offset, size, 'dataBytes', signal, onProgress),
      this.options.coalesceGap,
      Math.min(this.options.maxCoalescedBytes, this.options.maxReadBytes),
    )
  }

  private signal(signal?: AbortSignal): AbortSignal {
    const combined = signal
      ? AbortSignal.any([this.lifetime.signal, signal])
      : this.lifetime.signal
    aborted(combined)
    return combined
  }
  // A close/abort can land after an inner promise settles but before its
  // caller resumes, including when every requested value was cached.
  private completed<T>(value: T, signal?: AbortSignal): T {
    aborted(this.lifetime.signal)
    aborted(signal)
    return value
  }
  private async read(
    offset: number,
    size: number,
    category: 'indexBytes' | 'dataBytes',
    signal?: AbortSignal,
    onProgress?: ProgressCallback,
    handle = this.filehandle,
  ) {
    signal = this.signal(signal)
    const result = await readExact(
      handle,
      this.queue,
      offset,
      size,
      this.options.maxReadBytes,
      signal,
      onProgress,
    )
    aborted(signal)
    this.metrics.readRequests++
    this.metrics[category] += result.length
    return result
  }
  private state(signal?: AbortSignal) {
    signal = this.signal(signal)
    return this.metadata.get('metadata', signal, async (shared) => {
      const header = await this.read(0, 128, 'indexBytes', shared)
      aborted(shared)
      const fixed = parseFixed(header)
      const stat = await this.filehandle.stat()
      aborted(shared)
      // RemoteFile reports zero when CORS hides the physical file size.
      check(
        Number.isSafeInteger(stat.size) &&
          (stat.size === 0 || fixed.length <= stat.size),
        'file length exceeds physical file size',
      )
      const bytes = await this.read(
        fixed.chroms,
        fixed.index + 8 * fixed.nGroups - fixed.chroms,
        'indexBytes',
        shared,
      )
      aborted(shared)
      return parseTables(fixed, bytes)
    })
  }
  private group(id: number, state: MetadataState, signal?: AbortSignal) {
    signal = this.signal(signal)
    return this.groups.get(id, signal, async (shared) => {
      const started = performance.now(),
        start = state.directory[id],
        { indexSize } = await this.groupHeader(id, state, shared)
      aborted(shared)
      const fetched = await this.indexReads.get(
        { offset: start, size: indexSize },
        shared,
      )
      aborted(shared)
      // Parsed indexes retain only scalar descriptors and their own tile array,
      // not views into this possibly coalesced filehandle response.
      const group = parseRawIndex(
        fetched,
        id,
        state,
        this.options.maxInflatedBytes,
      )
      this.metrics.indexLoadMs += performance.now() - started
      return group
    })
  }
  private groupHeader(
    id: number,
    state: MetadataState,
    signal?: AbortSignal,
  ): Promise<GroupHeader> {
    return this.summaries.get(
      `index:${id}`,
      this.signal(signal),
      async (shared) => {
        const start = state.directory[id],
          end = state.directory[id + 1] ?? state.fixed.length,
          indexSize = await readGroupIndexSize(
            start,
            end,
            state,
            (offset, size) => this.indexReads.get({ offset, size }, shared),
          )
        aborted(shared)
        return { indexSize }
      },
    ) as Promise<GroupHeader>
  }
  private summaryCatalog(
    id: number,
    state: MetadataState,
    signal?: AbortSignal,
  ): Promise<SummaryCatalog> {
    return this.summaries.get(
      `group:${id}`,
      this.signal(signal),
      async (shared) => {
        const started = performance.now(),
          start = state.directory[id],
          end = state.directory[id + 1] ?? state.fixed.length,
          { indexSize } = await this.groupHeader(id, state, shared)
        aborted(shared)
        const levels = await readSummaryCatalog(
          start,
          end,
          indexSize,
          state,
          (offset, size) => this.indexReads.get({ offset, size }, shared),
        )
        aborted(shared)
        this.metrics.indexLoadMs += performance.now() - started
        return { levels }
      },
    ) as Promise<SummaryCatalog>
  }
  async getHeader(options: { signal?: AbortSignal } = {}): Promise<Header> {
    return this.completed(
      (await this.state(options.signal)).header,
      options.signal,
    )
  }
  async getSequenceNames(
    options: { signal?: AbortSignal } = {},
  ): Promise<string[]> {
    const { chromosomes } = await this.getHeader(options)
    return this.completed(
      chromosomes.map((chr) => chr.name),
      options.signal,
    )
  }
  async getSequenceSizes(
    options: { signal?: AbortSignal } = {},
  ): Promise<Record<string, number>> {
    const { chromosomes } = await this.getHeader(options)
    return this.completed(
      Object.fromEntries(chromosomes.map((chr) => [chr.name, chr.length])),
      options.signal,
    )
  }
  async getSequenceSize(
    seqName: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<number | undefined> {
    const { chromosomes } = await this.getHeader(options)
    return this.completed(
      chromosomes.find((chr) => chr.name === seqName)?.length,
      options.signal,
    )
  }
  async getTracks(
    options: { signal?: AbortSignal } = {},
  ): Promise<readonly Track[]> {
    return this.completed(
      (await this.getHeader(options)).tracks,
      options.signal,
    )
  }
  async selectTracks(
    selection: TrackSelection,
    options: { signal?: AbortSignal } = {},
  ): Promise<Track[]> {
    return this.select(
      this.completed((await this.state(options.signal)).header, options.signal),
      selection,
    )
  }
  private select(header: Header, selection?: TrackSelection): Track[] {
    if (selection === undefined) return [...header.tracks]
    if (!Array.isArray(selection)) {
      if (selection === null || typeof selection !== 'object')
        throw new TypeError('Invalid track selection')
      return header.tracks.filter((track) =>
        Object.entries(selection).every(
          ([key, value]) =>
            Object.hasOwn(track.metadata, key) &&
            Object.is(track.metadata[key], value),
        ),
      )
    }
    const seen = new Set<number>()
    return selection.map((id) => {
      const track =
        typeof id === 'number'
          ? Number.isInteger(id)
            ? header.tracks[id]
            : undefined
          : (this.trackNames ??= new Map(
              header.tracks.map((t) => [t.name, t]),
            )).get(id)
      if (!track) throw new RangeError(`Unknown track: ${String(id)}`)
      if (seen.has(track.index))
        throw new RangeError(`Duplicate track selection: ${track.name}`)
      seen.add(track.index)
      return track
    })
  }
  private region(header: Header, region: Region) {
    if (typeof region.refName !== 'string')
      throw new TypeError('Expected a region with a string refName')
    const chr = header.chromosomes.find((c) => c.name === region.refName)
    if (!chr) throw new RangeError(`Unknown chromosome: ${region.refName}`)
    if (
      !Number.isSafeInteger(region.start) ||
      !Number.isSafeInteger(region.end) ||
      region.start < 0 ||
      region.end < region.start ||
      region.end > chr.length
    )
      throw new RangeError(
        `Invalid interval ${region.refName}:${region.start}-${region.end}; chromosome length ${chr.length}`,
      )
    return chr
  }
  private output(bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes > this.options.maxOutputBytes)
      throw new RangeError('Requested output exceeds maxOutputBytes')
  }
  async getValues(
    refName: string,
    start: number,
    end: number,
    options: ReadOptions = {},
  ): Promise<ValuesResult> {
    return this.completed(
      (await this.getValuesMulti([{ refName, start, end }], options))[0],
      options.signal,
    )
  }
  async getValuesMulti(
    regions: readonly Region[],
    options: ReadOptions = {},
  ): Promise<ValuesResult[]> {
    options = { ...options, signal: this.signal(options.signal) }
    const state = await this.state(options.signal)
    aborted(options.signal)
    const { header } = state,
      tracks = this.select(header, options.tracks)
    regions.forEach((r) => this.region(header, r))
    this.output(
      regions.reduce(
        (sum, r) =>
          sum +
          (r.end - r.start) *
            tracks.reduce((s, t) => s + dtypeWidths[t.dtype], 0),
        0,
      ),
    )
    const results = regions.map((region) => ({
      ...region,
      tracks: tracks.map((track) => ({
        track,
        values: new constructors[track.dtype](
          region.end - region.start,
        ) as NumericArray,
      })),
    }))
    await this.visitDecoded(
      state,
      regions,
      tracks,
      options,
      (track, base, regionIndex, outputIndex) => {
        const region = regions[regionIndex]
        this.copy(
          track,
          base,
          region.start,
          region.end,
          results[regionIndex].tracks[outputIndex].values,
          header.tileSize,
        )
      },
    )
    return this.completed(results, options.signal)
  }
  private async rawRefs(
    state: MetadataState,
    regions: readonly Region[],
    tracks: readonly Track[],
    signal?: AbortSignal,
    onMatch?: (ref: ChunkRef, regionIndex: number) => void,
  ) {
    const { header } = state,
      chromosomes = regions.map((r) => this.region(header, r))
    const groupIds = [...new Set(tracks.map((t) => t.group))]
    const indexes = new Map(
      await Promise.all(
        groupIds.map(
          async (id) => [id, await this.group(id, state, signal)] as const,
        ),
      ),
    )
    aborted(signal)
    const refs = new Map<string, ChunkRef>()
    for (const [id, index] of indexes) {
      for (let regionIndex = 0; regionIndex < regions.length; regionIndex++) {
        const r = regions[regionIndex],
          ch = chromosomes[regionIndex]
        if (r.start === r.end) continue
        if (header.order === 'positions') {
          const first = ch.tileOffset + Math.floor(r.start / header.tileSize),
            last = ch.tileOffset + Math.ceil(r.end / header.tileSize)
          for (
            let k = lowerBound(index.tiles, first);
            k < index.tiles.length && index.tiles[k] < last;
            k++
          ) {
            const ref = index.chunks[k]
            refs.set(ref.key, ref)
            onMatch?.(ref, regionIndex)
          }
        } else {
          let lo = 0,
            hi = index.chunks.length
          while (lo < hi) {
            const mid = Math.floor((lo + hi) / 2),
              b = index.chunks[mid]
            if (b.chrom! < ch.id || (b.chrom === ch.id && b.last! < r.start))
              lo = mid + 1
            else hi = mid
          }
          for (let k = lo; k < index.chunks.length; k++) {
            const ref = index.chunks[k]
            if (ref.chrom !== ch.id || ref.first! >= r.end) break
            refs.set(ref.key, ref)
            onMatch?.(ref, regionIndex)
          }
        }
      }
      // Keep the map key used so invalid future group lookup cannot be hidden.
      check(state.members[id].length > 0, 'empty selected group')
    }
    return { refs, chromosomes }
  }
  /** Numeric, binned, and interval queries share the same index/range plan.
   * Consume a bounded window of chunks at a time in physical file order, so
   * aggregation order is deterministic and decode buffers cannot accumulate
   * for an entire chromosome outside the cache's memory budget. */
  private async visitDecoded(
    state: MetadataState,
    regions: readonly Region[],
    tracks: readonly Track[],
    options: ReadOptions,
    visit: (
      track: DecodedTrack,
      base: number,
      regionIndex: number,
      outputIndex: number,
    ) => void,
  ): Promise<void> {
    aborted(options.signal)
    if (!tracks.length || !regions.some((r) => r.end > r.start)) return
    const { header } = state
    const regionsByChunk = new Map<string, number[]>()
    const { refs, chromosomes } = await this.rawRefs(
      state,
      regions,
      tracks,
      options.signal,
      (ref, regionIndex) => {
        const list = regionsByChunk.get(ref.key) ?? []
        list.push(regionIndex)
        regionsByChunk.set(ref.key, list)
      },
    )
    aborted(options.signal)
    const selectedByGroup = new Map<
      number,
      { outputIndex: number; slot: number }[]
    >()
    tracks.forEach((track, outputIndex) => {
      const selected = selectedByGroup.get(track.group) ?? []
      selected.push({ outputIndex, slot: state.trackSlots[track.index] })
      selectedByGroup.set(track.group, selected)
    })
    const ordered = [...refs.values()].sort(
      (a, b) => a.offset - b.offset || a.group - b.group,
    )
    const { signal, onProgress } = options
    const total = onProgress
      ? ordered.reduce((size, ref) => size + ref.size, 0)
      : 0
    let received = 0
    let progressError: [unknown] | undefined
    if (total) onProgress?.(0, total)
    // One bounded, query-local entry avoids repeatedly inflating identical
    // missing tiles during navigation. It never keeps a coalesced read buffer.
    const missing: { last?: MissingTile } = {}
    let first = 0
    while (first < ordered.length) {
      let end = first,
        estimatedBytes = 0
      // A sparse implicit-one payload expands by at most 12x into offsets and
      // binary64 values. Use the actual storage width for a tighter bound.
      // A single large chunk may fill the whole window and is independently
      // checked by the decoder against maxInflatedBytes before allocation.
      while (end < ordered.length) {
        const ref = ordered[end]
        const count = state.members[ref.group].length,
          { kind, width } = validateKind(ref.kind, ref.n !== undefined)
        const numericBytes =
          ref.n !== undefined
            ? ref.n * 12
            : kind === 1
              ? count * header.tileSize * 8
              : Math.ceil((ref.raw * 12) / (width + (kind === 3 ? 2 : 1)))
        const estimate =
          Math.min(this.options.maxInflatedBytes, numericBytes) +
          count * 128 +
          64
        if (
          end > first &&
          estimatedBytes + estimate > this.options.maxInflatedBytes
        )
          break
        estimatedBytes += estimate
        end++
      }
      const batch = ordered.slice(first, end)
      const chunks = await Promise.all(
        batch.map((ref) => {
          if (!onProgress) return this.chunk(ref, state, missing, signal)

          let previous = 0
          const update = (bytes: number) => {
            if (signal?.aborted || progressError || bytes <= previous) return
            received += bytes - previous
            previous = bytes
            try {
              onProgress(received, total)
            } catch (error) {
              // A callback belongs to one query, even when the read is shared.
              progressError = [error]
            }
          }
          return this.chunk(ref, state, missing, signal, update).then(
            (chunk) => {
              // A cached result or non-streaming filehandle still satisfies the chunk.
              update(ref.size)
              return chunk
            },
          )
        }),
      )
      if (progressError) throw progressError[0]
      for (let i = 0; i < batch.length; i++) {
        aborted(options.signal)
        const ref = batch[i],
          chunk = chunks[i]
        for (const regionIndex of regionsByChunk.get(ref.key)!) {
          const chr = chromosomes[regionIndex]
          const base =
            ref.tile === undefined
              ? 0
              : (ref.tile - chr.tileOffset) * header.tileSize
          for (const { outputIndex, slot } of selectedByGroup.get(ref.group)!)
            visit(chunk.tracks[slot], base, regionIndex, outputIndex)
        }
      }
      first = end
    }
  }
  private chunk(
    ref: ChunkRef,
    state: MetadataState,
    missing: { last?: MissingTile },
    signal?: AbortSignal,
    onProgress?: ProgressCallback,
  ) {
    signal = this.signal(signal)
    if (this.chunks.has(ref.key)) this.metrics.chunkCacheHits++
    else this.metrics.chunkCacheMisses++
    return this.chunks.get(ref.key, signal, async (shared) => {
      check(
        ref.raw <= this.options.maxInflatedBytes,
        'chunk exceeds maxInflatedBytes',
      )
      const bytes = await this.reads.get(ref, shared, onProgress)
      aborted(shared)
      this.metrics.chunksFetched++
      if (this.options.verify || (state.fixed.codec === 1 && ref.kind & 128))
        crc(bytes, ref.crc, 'chunk')
      let before = performance.now()
      const previous = missing.last,
        reused =
          previous &&
          ref.n === undefined &&
          ref.kind === previous.kind &&
          ref.raw === previous.raw &&
          state.members[ref.group].length === previous.decoded.tracks.length &&
          sameBytes(bytes, previous.bytes)
      let decoded: DecodedChunk
      if (reused) decoded = previous.decoded
      else {
        let payload = bytes
        if (state.fixed.codec === 1 && !(ref.kind & 128)) {
          payload = inflateZlib(bytes, ref.raw, this.options.maxInflatedBytes)
          this.metrics.decompressionMs += performance.now() - before
          this.metrics.chunksDecompressed++
        }
        before = performance.now()
        decoded =
          ref.n === undefined
            ? decodeChunk(
                payload,
                ref.kind,
                state.members[ref.group].length,
                state.fixed.tile,
                this.options.maxInflatedBytes,
              )
            : decodeBlock(
                payload,
                ref.kind,
                ref.n,
                ref.first!,
                ref.last!,
                this.options.maxInflatedBytes,
              )
      }
      const storageCode = (ref.kind >>> 3) & 15
      for (let slot = 0; slot < decoded.tracks.length; slot++) {
        const dtype = state.members[ref.group][slot].dtype
        // Decoding already rejects infinities. Float32 storage is exact in
        // float32, and every decoded value is representable in float64.
        if (dtype === 'float64' || (dtype === 'float32' && storageCode === 6))
          continue
        for (const v of decoded.tracks[slot].values)
          if (!representable(v, dtype))
            check(
              false,
              `chunk value cannot be represented in declared ${dtype} dtype`,
            )
      }
      if (
        !reused &&
        ref.n === undefined &&
        (ref.kind & 7) === 1 &&
        bytes.byteLength +
          decoded.byteLength +
          decoded.tracks.length * 128 +
          64 <=
          Math.min(65536, this.options.maxInflatedBytes) &&
        decoded.tracks.every(
          (track) =>
            track.runs &&
            track.values.length === 1 &&
            Number.isNaN(track.values[0]),
        )
      ) {
        missing.last = {
          bytes: Uint8Array.from(bytes),
          kind: ref.kind,
          raw: ref.raw,
          decoded,
        }
      }
      this.metrics.decodingMs += performance.now() - before
      return decoded
    })
  }
  private copy(
    track: DecodedTrack,
    base: number,
    start: number,
    end: number,
    out: NumericArray,
    tileSize: number,
  ) {
    if (!track.offsets) {
      const lo = Math.max(start, base),
        hi = Math.min(end, base + track.values.length)
      if (hi > lo)
        out.set(track.values.subarray(lo - base, hi - base), lo - start)
    } else if (track.runs) {
      const positions = track.offsets
      let i = Math.max(0, lowerBound(positions, Math.max(0, start - base)) - 1)
      for (; i < positions.length && base + positions[i] < end; i++) {
        const lo = Math.max(start, base + positions[i]),
          hi = Math.min(end, base + (positions[i + 1] ?? tileSize))
        if (hi > lo) out.fill(track.values[i], lo - start, hi - start)
      }
    } else {
      for (
        let i = lowerBound(track.offsets, Math.max(0, start - base));
        i < track.offsets.length && base + track.offsets[i] < end;
        i++
      )
        out[base + track.offsets[i] - start] = track.values[i]
    }
  }
  /** Add decoded entries directly to output bins. Runs use value * covered
   * bases rather than expansion; missing counters only store NaN bases because
   * every unwritten base is a valid zero included in a mean's denominator. */
  private aggregate(
    track: DecodedTrack,
    base: number,
    result: BinsResult,
    outputIndex: number,
    tileSize: number,
    missing: MissingPolicy,
    nanCounts?: Uint32Array,
  ) {
    const out = result.tracks[outputIndex].values,
      { start, end, binSize } = result
    if (!track.offsets) {
      let position = Math.max(start, base)
      const last = Math.min(end, base + track.values.length)
      if (binSize === 1) {
        for (; position < last; position++) {
          const value = track.values[position - base],
            bin = position - start
          if (Number.isNaN(value)) {
            if (missing === 'propagate') out[bin] = NaN
            else if (nanCounts) nanCounts[bin]++
          } else if (value !== 0) out[bin] += value
        }
        return
      }
      let bin = Math.floor((position - start) / binSize)
      while (position < last) {
        const stop = Math.min(last, start + (bin + 1) * binSize)
        let sum = out[bin],
          nans = 0
        for (; position < stop; position++) {
          const value = track.values[position - base]
          if (Number.isNaN(value)) {
            if (missing === 'propagate') sum = NaN
            else if (nanCounts) nans++
          } else if (value !== 0) sum += value
        }
        // Keep base-by-base binary64 addition order across chunks, while
        // loading/storing the output and finding the boundary once per bin.
        out[bin] = sum
        if (nans) nanCounts![bin] += nans
        bin++
      }
      return
    }
    const offsets = track.offsets
    if (track.runs) {
      const add = (value: number, first: number, last: number) => {
        let lo = Math.max(start, first)
        const hi = Math.min(end, last)
        if (lo >= hi || value === 0) return
        let bin = Math.floor((lo - start) / binSize)
        const nan = Number.isNaN(value)
        while (lo < hi) {
          const stop = Math.min(hi, start + (bin + 1) * binSize),
            width = stop - lo
          if (nan) {
            if (missing === 'propagate') out[bin] = NaN
            else if (nanCounts) nanCounts[bin] += width
          } else out[bin] += value * width
          lo = stop
          bin++
        }
      }
      for (
        let i = Math.max(0, lowerBound(offsets, Math.max(0, start - base)) - 1);
        i < offsets.length && base + offsets[i] < end;
        i++
      ) {
        add(
          track.values[i],
          base + offsets[i],
          base + (offsets[i + 1] ?? tileSize),
        )
      }
    } else {
      const first = start - base,
        last = end - base
      for (
        let i = lowerBound(offsets, Math.max(0, first));
        i < offsets.length && offsets[i] < last;
        i++
      ) {
        const value = track.values[i],
          bin = Math.floor((offsets[i] - first) / binSize)
        if (Number.isNaN(value)) {
          if (missing === 'propagate') out[bin] = NaN
          else if (nanCounts) nanCounts[bin]++
        } else if (value !== 0) out[bin] += value
      }
    }
  }
  async getSummary(
    group: number,
    level = 0,
    options: { signal?: AbortSignal } = {},
  ): Promise<Summary> {
    const signal = this.signal(options.signal)
    const state = await this.state(signal)
    aborted(signal)
    if (
      !Number.isInteger(group) ||
      group < 0 ||
      group >= state.fixed.nGroups ||
      !Number.isInteger(level) ||
      level < 0
    )
      throw new RangeError('Invalid group or summary level')
    const summary = (await this.summaries.get(
      `${group}:${level}`,
      signal,
      async (shared) => {
        const catalog = await this.summaryCatalog(group, state, shared)
        aborted(shared)
        const ref = catalog.levels[level]
        if (!ref)
          throw new RangeError(
            `Zoom level ${level} is unavailable for group ${group}`,
          )
        const started = performance.now(),
          bytes = ref.size
            ? await this.indexReads.get(
                { offset: ref.offset, size: ref.size },
                shared,
              )
            : new Uint8Array()
        aborted(shared)
        this.metrics.indexLoadMs += performance.now() - started
        return this.decodeSummary(ref, bytes, group, state)
      },
    )) as Summary
    return this.completed(summary, signal)
  }
  private decodeSummary(
    ref: SummaryDescriptor,
    bytes: Uint8Array,
    group: number,
    state: MetadataState,
  ) {
    this.metrics.summaryBytes += ref.size
    crc(bytes, ref.checksum, ref.factor === 1 ? 'summary' : 'zoom')
    const result = parseSummary(
      { ...ref, bytes },
      group,
      state,
      this.options.maxInflatedBytes,
    )
    this.metrics.summaryInflatedBytes +=
      result.bins.byteLength + result.sums.byteLength
    return result
  }
  async getZoomLevels(options: ReadOptions = {}): Promise<ZoomLevel[]> {
    options = { ...options, signal: this.signal(options.signal) }
    const state = await this.state(options.signal)
    aborted(options.signal)
    const tracks = this.select(state.header, options.tracks)
    const levels = new Map<number, ZoomLevel>()
    await Promise.all(
      [...new Set(tracks.map((t) => t.group))].map(async (group) => {
        const catalog = await this.summaryCatalog(group, state, options.signal)
        aborted(options.signal)
        catalog.levels.slice(1).forEach(({ factor }, i) => {
          const level = i + 1,
            item = levels.get(level) ?? {
              level,
              factor,
              binSize: factor * state.fixed.tile,
              groups: [],
            }
          item.groups.push(group)
          levels.set(level, item)
        })
      }),
    )
    aborted(options.signal)
    return [...levels.values()]
      .sort((a, b) => a.level - b.level)
      .map((l) => ({ ...l, groups: l.groups.sort((a, b) => a - b) }))
  }
  /** Native widths are global to a view index. No directories or pages are read. */
  async getViewLevels(options: ReadOptions = {}): Promise<ViewLevel[]> {
    const signal = this.signal(options.signal)
    const state = await this.state(signal)
    aborted(signal)
    if (!this.select(state.header, options.tracks).length) return []
    const view = await this.viewIndex(state, signal)
    return this.completed(
      view?.widths.map((binSize, level) => ({ level, binSize })) ?? [],
      signal,
    )
  }
  async getBins(
    refName: string,
    start: number,
    end: number,
    options: BinOptions,
  ): Promise<BinsResult> {
    return this.completed(
      (await this.getBinsMulti([{ refName, start, end }], options))[0],
      options.signal,
    )
  }
  async getBinsMulti(
    regions: readonly Region[],
    options: BinOptions,
  ): Promise<BinsResult[]> {
    const signal = this.signal(options.signal)
    options = { ...options, signal }
    const {
      binSize,
      aggregation = 'mean',
      missing = 'propagate',
      summarySource,
    } = options
    if (
      !Number.isSafeInteger(binSize) ||
      binSize < 1 ||
      !validAggregationOptions(aggregation, missing)
    )
      throw new RangeError('Invalid binSize, aggregation, or missing policy')
    if (summarySource !== undefined && summarySource !== 'view')
      throw new RangeError('Invalid summarySource')
    if (!summarySource && options.requireSummaries && missing !== 'zero')
      throw new RangeError("Required summaries need missing: 'zero'")
    const state = await this.state(signal)
    aborted(signal)
    const tracks = this.select(state.header, options.tracks)
    const chromosomes = regions.map((r) => this.region(state.header, r))
    const view =
      summarySource === 'view' && regions.length
        ? await this.viewIndex(state, signal)
        : undefined
    aborted(signal)
    const nativeWidth = view?.widths.filter((w) => binSize % w === 0).at(-1)
    const countMissing = missing === 'omit' && aggregation === 'mean'
    // Check the whole batch before allocating arrays or reading any pages.
    const fromView = regions.map((r, i) => {
      const aligned =
        r.start === r.end ||
        (r.start % binSize === 0 &&
          (r.end % binSize === 0 || r.end === chromosomes[i].length))
      if (
        summarySource === 'view' &&
        options.requireSummaries &&
        (!nativeWidth || !aligned)
      )
        throw new RangeError(
          'Required view summaries need a binSize divisible by a native width and chromosome-aligned regions',
        )
      return nativeWidth !== undefined && aligned
    })
    this.output(
      regions.reduce(
        (s, r, i) =>
          s +
          Math.ceil((r.end - r.start) / binSize) *
            (8 + tracks.length * (fromView[i] ? 16 : countMissing ? 12 : 8)),
        0,
      ),
    )
    const results: BinsResult[] = regions.map((r, i) => {
      const n = Math.ceil((r.end - r.start) / binSize)
      return {
        ...r,
        binSize,
        source: fromView[i] ? 'view' : 'values',
        starts: Uint32Array.from(
          { length: n },
          (_, i) => r.start + i * binSize,
        ),
        ends: Uint32Array.from({ length: n }, (_, i) =>
          Math.min(r.end, r.start + (i + 1) * binSize),
        ),
        tracks: fromView[i]
          ? viewTracks(tracks, n)
          : tracks.map((track) => ({ track, values: new Float64Array(n) })),
      }
    })
    if (view && nativeWidth) {
      await this.viewBins(
        state,
        view,
        nativeWidth,
        results.filter((r) => r.source === 'view'),
        tracks,
        signal,
        missing,
        aggregation,
        binSize,
      )
      aborted(signal)
    }
    const fallback: number[] = []
    // Check the whole batch before raw reads so required summaries cannot
    // partially fall back.
    for (let i = 0; i < regions.length; i++) {
      if (summarySource === 'view') {
        if (!fromView[i]) fallback.push(i)
        continue
      }
      if (
        (options.useSummaries || options.requireSummaries) &&
        missing === 'zero' &&
        (await this.summaryBins(results[i], state, options))
      )
        results[i].source = 'summary'
      else if (options.requireSummaries) {
        aborted(options.signal)
        const region = regions[i]
        throw new RangeError(
          `Required summaries are unavailable or bins are not tile-aligned for ${region.refName}:${region.start}-${region.end}`,
        )
      } else fallback.push(i)
    }
    const missingCounts = countMissing
      ? results.map((r) =>
          r.source === 'view'
            ? []
            : r.tracks.map(() => new Uint32Array(r.starts.length)),
        )
      : undefined
    if (fallback.length)
      await this.visitDecoded(
        state,
        fallback.map((i) => regions[i]),
        tracks,
        options,
        (track, base, regionIndex, outputIndex) => {
          const index = fallback[regionIndex]
          this.aggregate(
            track,
            base,
            results[index],
            outputIndex,
            state.fixed.tile,
            missing,
            missingCounts?.[index][outputIndex],
          )
        },
      )
    if (aggregation === 'mean')
      for (let i = 0; i < results.length; i++) {
        const result = results[i]
        if (result.source === 'view') continue
        for (let t = 0; t < result.tracks.length; t++)
          for (let b = 0; b < result.starts.length; b++) {
            const count =
              result.ends[b] -
              result.starts[b] -
              (missingCounts?.[i][t][b] ?? 0)
            result.tracks[t].values[b] = count
              ? result.tracks[t].values[b] / count
              : NaN
          }
      }
    aborted(options.signal)
    return results
  }
  private async summaryBins(
    result: BinsResult,
    state: MetadataState,
    options: BinOptions,
  ): Promise<boolean> {
    const chr = this.region(state.header, result),
      tile = state.fixed.tile
    if (
      result.start % tile ||
      result.binSize % tile ||
      (result.end % tile && result.end !== chr.length)
    )
      return false
    const root = await this.restartRoot(state, options.signal)
    if (root) return this.restartBins(result, state, root, options)
    const ids = [...new Set(result.tracks.map((t) => t.track.group))]
    const summaries = new Map<number, Summary>()
    await Promise.all(
      ids.map(async (id) => {
        const catalog = await this.summaryCatalog(id, state, options.signal)
        aborted(options.signal)
        const level = summaryLevel(catalog.levels, tile, chr, result)
        summaries.set(id, await this.getSummary(id, level, options))
      }),
    )
    aborted(options.signal)
    if ([...summaries.values()].some((s) => !s.available)) return false
    for (const { track, values } of result.tracks) {
      const s = summaries.get(track.group)!,
        slot = state.trackSlots[track.index]
      const { offset, lo, hi } = summaryRange(
        state.header,
        chr,
        result,
        s.factor,
      )
      for (
        let j = lowerBound(s.bins, lo);
        j < s.bins.length && s.bins[j] < hi;
        j++
      ) {
        const b = Math.floor(
          ((s.bins[j] - offset) * s.binSize - result.start) / result.binSize,
        )
        if (b >= 0 && b < values.length)
          values[b] += s.sums[j * s.tracks.length + slot]
      }
    }
    return true
  }
  private async readRestartBytes(
    offset: number,
    size: number,
    signal: AbortSignal,
  ) {
    const started = performance.now()
    const bytes = await this.indexReads.get({ offset, size }, signal)
    this.metrics.summaryIndexBytes += size
    this.metrics.indexLoadMs += performance.now() - started
    return bytes
  }
  private async restartRoot(state: MetadataState, signal?: AbortSignal) {
    const offset = restartLocatorOffset(state)
    if (offset === undefined) return
    const cached = (await this.summaries.get(
      'restart:root',
      this.signal(signal),
      async (shared) => ({
        root: parseRestartRoot(
          await this.readRestartBytes(offset, 256, shared),
          offset,
          state,
        ),
        cacheBytes: 256,
      }),
    )) as RestartRootCached
    return cached.root
  }
  private restartGroup(
    group: number,
    state: MetadataState,
    root: RestartRoot,
    signal?: AbortSignal,
  ): Promise<RestartGroup> {
    return this.summaries.get(
      `restart:group:${group}`,
      this.signal(signal),
      async (shared) => {
        const locator = parseRestartLocator(
          await this.readRestartBytes(root.directory + group * 32, 32, shared),
          group,
          root,
          state,
        )
        return parseRestartGroup(
          await this.readRestartBytes(
            locator.offset,
            locator.count * 32,
            shared,
          ),
          locator,
          root,
          group,
          state,
        )
      },
    ) as Promise<RestartGroup>
  }
  private async restartSource(
    group: number,
    level: number,
    ref: RestartLevel,
    signal?: AbortSignal,
  ) {
    await this.summaries.get(
      `restart:source:${group}:${level}`,
      this.signal(signal),
      async (shared) => {
        const headerBytes = level ? 16 : 12,
          bytes = await this.readRestartBytes(
            ref.offset - headerBytes,
            headerBytes + Math.min(2, ref.size),
            shared,
          )
        validateRestartSource(bytes, ref)
        return { cacheBytes: 32 }
      },
    )
  }
  private restartPage(
    group: number,
    level: number,
    page: number,
    ref: RestartLevel,
    state: MetadataState,
    root: RestartRoot,
    signal?: AbortSignal,
  ): Promise<RestartPage> {
    return this.summaries.get(
      `restart:page:${group}:${level}:${page}`,
      this.signal(signal),
      async (shared) => {
        const count = Math.min(
            restartPageEntries,
            Math.ceil(ref.binCount / ref.windowBins) -
              page * restartPageEntries,
          ),
          offset = ref.index + page * restartPageBytes,
          size = 16 + count * 40
        restartBounds(root, offset, size)
        check(
          count > 0 && size + count * 160 <= this.options.maxInflatedBytes,
          'summary restart page allocation exceeds maxInflatedBytes',
        )
        return parseRestartPage(
          await this.readRestartBytes(offset, size, shared),
          page,
          ref,
          state.members[group].length,
          this.options.maxInflatedBytes,
        )
      },
    ) as Promise<RestartPage>
  }
  private restartWindow(
    group: number,
    level: number,
    windowId: number,
    ref: RestartLevel,
    state: MetadataState,
    root: RestartRoot,
    signal?: AbortSignal,
  ): Promise<Summary> {
    return this.summaries.get(
      `restart:data:${group}:${level}:${windowId}`,
      this.signal(signal),
      async (shared) => {
        const page = await this.restartPage(
            group,
            level,
            Math.floor(windowId / restartPageEntries),
            ref,
            state,
            root,
            shared,
          ),
          window = page.windows[windowId % restartPageEntries]
        aborted(shared)
        if (!window.n)
          return {
            factor: ref.factor,
            binSize: ref.factor * state.fixed.tile,
            bins: new Uint32Array(),
            sums: ref.factor === 1 ? new Float32Array() : new Float64Array(),
            tracks: state.members[group],
            available: true,
          }
        check(
          2 * window.n * (4 + (level ? 8 : 4) * state.members[group].length) <=
            this.options.maxInflatedBytes,
          'parsed summary restart allocation exceeds maxInflatedBytes',
        )
        const [ids, sums] = await Promise.all(
          [window.ids, window.sums].map((fragment) =>
            this.indexReads.get(
              { offset: ref.offset + fragment.offset, size: fragment.size },
              shared,
            ),
          ),
        )
        aborted(shared)
        this.metrics.summaryBytes += ids.length + sums.length
        const summary = parseRestartSummary(
          ids,
          sums,
          window,
          windowId,
          ref,
          group,
          state,
          this.options.maxInflatedBytes,
        )
        this.metrics.summaryInflatedBytes +=
          summary.bins.byteLength + summary.sums.byteLength
        return summary
      },
    ) as Promise<Summary>
  }
  private completeRestartSummary(
    group: number,
    level: number,
    ref: RestartLevel,
    state: MetadataState,
    signal?: AbortSignal,
  ): Promise<Summary> {
    // Share whole-level results with the public API, but reuse this catalog
    // instead of rediscovering every legacy level header for a tiny overview.
    return this.summaries.get(
      `${group}:${level}`,
      this.signal(signal),
      async (shared) => {
        const headerBytes = level ? 16 : 12
        let bytes: Uint8Array
        if (headerBytes + ref.size <= this.options.maxReadBytes) {
          const complete = await this.indexReads.get(
            { offset: ref.offset - headerBytes, size: headerBytes + ref.size },
            shared,
          )
          aborted(shared)
          this.metrics.summaryIndexBytes += headerBytes
          validateRestartSource(
            complete.subarray(0, headerBytes + Math.min(2, ref.size)),
            ref,
          )
          bytes = complete.subarray(headerBytes)
        } else {
          await this.restartSource(group, level, ref, shared)
          bytes = await this.indexReads.get(
            { offset: ref.offset, size: ref.size },
            shared,
          )
          aborted(shared)
        }
        return this.decodeSummary(ref, bytes, group, state)
      },
    ) as Promise<Summary>
  }
  private wholeLevel(ref: RestartLevel, bins: number, tracks: number) {
    const rawBytes = ref.n * (4 + (ref.factor === 1 ? 4 : 8) * tracks)
    return (
      !ref.windowBins ||
      (bins * 2 >= ref.binCount &&
        ref.size <= this.options.maxReadBytes &&
        rawBytes <= this.options.maxInflatedBytes)
    )
  }
  private async restartBins(
    result: BinsResult,
    state: MetadataState,
    root: RestartRoot,
    options: BinOptions,
  ): Promise<boolean> {
    const controller = new AbortController()
    options = {
      ...options,
      signal: AbortSignal.any([this.signal(options.signal), controller.signal]),
    }
    try {
      const chr = this.region(state.header, result),
        tile = state.fixed.tile,
        ids = [...new Set(result.tracks.map((t) => t.track.group))]
      check(
        ids.length * 256 <= this.options.maxInflatedBytes,
        'summary restart query planning exceeds maxInflatedBytes',
      )
      const plans = await Promise.all(
        ids.map(async (group) => {
          const catalog = await this.restartGroup(
            group,
            state,
            root,
            options.signal,
          )
          const level = summaryLevel(catalog.levels, tile, chr, result)
          const ref = catalog.levels[level]
          return {
            group,
            level,
            ref,
            ...summaryRange(state.header, chr, result, ref.factor),
          }
        }),
      )
      aborted(options.signal)
      if (plans.some((plan) => plan.ref.size === 0)) return false
      let next = 0
      // Groups own disjoint outputs. Windows are consumed in genomic order to keep
      // floating-point addition identical to the whole-level summary path.
      await Promise.all(
        Array.from(
          {
            length: Math.min(
              6,
              plans.length,
              this.options.maxConcurrentRequests,
            ),
          },
          async () => {
            while (next < plans.length) {
              const { group, level, ref, offset, lo, hi } = plans[next++],
                selected = result.tracks.filter((t) => t.track.group === group),
                consume = (summary: Summary) => {
                  for (const { track, values } of selected) {
                    const slot = state.trackSlots[track.index]
                    for (
                      let j = lowerBound(summary.bins, lo);
                      j < summary.bins.length && summary.bins[j] < hi;
                      j++
                    ) {
                      const bin = Math.floor(
                        ((summary.bins[j] - offset) * summary.binSize -
                          result.start) /
                          result.binSize,
                      )
                      if (bin >= 0 && bin < values.length)
                        values[bin] +=
                          summary.sums[j * summary.tracks.length + slot]
                    }
                  }
                }
              aborted(options.signal)
              if (
                this.summaries.has(`${group}:${level}`) ||
                this.wholeLevel(ref, hi - lo, state.members[group].length)
              ) {
                const summary = await this.completeRestartSummary(
                  group,
                  level,
                  ref,
                  state,
                  options.signal,
                )
                aborted(options.signal)
                check(
                  summary.available && summary.bins.length === ref.n,
                  'summary restart catalog disagrees with complete summary',
                )
                consume(summary)
                continue
              }
              await this.restartSource(group, level, ref, options.signal)
              const first = Math.floor(lo / ref.windowBins),
                end = Math.ceil(hi / ref.windowBins)
              for (let window = first; window < end; window += 4) {
                const summaries = await Promise.all(
                  Array.from({ length: Math.min(4, end - window) }, (_, i) =>
                    this.restartWindow(
                      group,
                      level,
                      window + i,
                      ref,
                      state,
                      root,
                      options.signal,
                    ),
                  ),
                )
                aborted(options.signal)
                for (const summary of summaries) consume(summary)
              }
            }
          },
        ),
      )
      aborted(options.signal)
      return true
    } catch (error) {
      controller.abort(error)
      throw error
    }
  }
  private async viewEntry<T>(
    key: string,
    signal: AbortSignal,
    fill: (signal: AbortSignal) => Promise<{ value: T; cacheBytes: number }>,
  ) {
    const entry = (await this.summaries.get('view:' + key, signal, fill)) as {
      value: T
      cacheBytes: number
    }
    aborted(signal)
    return entry.value
  }
  private async viewIndex(state: MetadataState, signal: AbortSignal) {
    if (!this.viewReads || state.fixed.flags) return
    return this.viewEntry('head', signal, async (shared) => {
      const prefix = await this.viewReads!.get({ offset: 0, size: 64 }, shared)
      this.metrics.summaryIndexBytes += prefix.length
      const size = viewHeadSize(prefix)
      if (!size) return { value: undefined, cacheBytes: 64 }
      check(
        size <= this.options.maxReadBytes,
        'view header exceeds maxReadBytes',
      )
      const rest = await this.viewReads!.get(
        { offset: 64, size: size - 64 },
        shared,
      )
      this.metrics.summaryIndexBytes += rest.length
      const bytes = new Uint8Array(size)
      bytes.set(prefix)
      bytes.set(rest, 64)
      const value = parseViewHead(bytes, state, this.options.maxInflatedBytes)
      return {
        value,
        cacheBytes: 256 + state.fixed.nChroms * 24 + state.fixed.nGroups * 128,
      }
    })
  }
  private viewPage(
    group: number,
    id: number,
    offsets: Float64Array,
    tracks: number,
    length: number,
    width: number,
    tile: number | undefined,
    signal: AbortSignal,
  ) {
    return this.viewEntry(
      'page:' + group + ':' + id,
      signal,
      async (shared) => {
        const offset = offsets[id],
          size = offsets[id + 1] - offset
        const bytes = await this.viewReads!.get({ offset, size }, shared)
        const value = parseViewPage(
          bytes,
          tracks,
          length,
          width,
          tile,
          this.options.maxInflatedBytes,
        )
        const cacheBytes =
          value.sums.byteLength * 2 +
          (value.minima?.byteLength ?? 0) +
          (value.counts?.byteLength ?? 0)
        this.metrics.summaryBytes += size
        this.metrics.summaryInflatedBytes += cacheBytes
        return { value, cacheBytes: cacheBytes + 256 }
      },
    )
  }
  private viewDirectory(group: number, view: ViewIndex, signal: AbortSignal) {
    const g = view.groups[group]
    return this.viewEntry('dir:' + group, signal, async (shared) => {
      const bytes = await this.viewReads!.get(g, shared)
      this.metrics.summaryIndexBytes += bytes.length
      const value = parseViewDirectory(bytes, g, this.options.maxInflatedBytes)
      return { value, cacheBytes: value.byteLength + 64 }
    })
  }
  private async viewBins(
    state: MetadataState,
    view: ViewIndex,
    width: number,
    results: FeatureRegion[],
    tracks: Track[],
    signal: AbortSignal,
    missing: MissingPolicy,
    aggregation: 'mean' | 'sum',
    binSize = width,
  ) {
    if (!tracks.length) return
    const level = view.widths.indexOf(width),
      span = width * pageBins
    let planBytes = 0
    // A page may serve overlapping regions. Queue neighboring pages together.
    const pages = new Map<
      number,
      { start: number; length: number; targets: FeatureRegion[] }
    >()
    for (const result of results) {
      if (result.start === result.end) continue
      const chr = this.region(state.header, result)
      const first = Math.floor(result.start / span),
        last = Math.ceil(result.end / span)
      // One coarse bin can span many pages. Budget target references and
      // at most one unfinished bin per selected track across page boundaries.
      if (last - first > 1 && span % binSize !== 0)
        planBytes += tracks.length * 128
      for (let p = first; p < last; p++) {
        const id = view.first[level][chr.id] + p
        const existing = pages.get(id)
        if (binSize !== width) {
          planBytes += 16 + (existing ? 0 : 256)
          check(
            planBytes <= this.options.maxInflatedBytes,
            'view query planning exceeds maxInflatedBytes',
          )
        }
        const page = existing ?? {
          start: p * span,
          length: Math.min(span, chr.length - p * span),
          targets: [] as FeatureRegion[],
        }
        page.targets.push(result)
        if (!existing) pages.set(id, page)
      }
    }

    if (!pages.size) return
    const groups = new Map<number, number[]>()
    tracks.forEach(({ group }, i) => {
      const indices = groups.get(group) ?? []
      indices.push(i)
      groups.set(group, indices)
    })
    // A combined bin can span pages. Fetch concurrently but reduce in genomic
    // order, including absent pages (valid zeros) and out-of-order regions.
    const ordered = [...pages]
    if (binSize !== width) ordered.sort(([a], [b]) => a - b)
    const pending = groups.entries()
    const controller = new AbortController()
    signal = AbortSignal.any([signal, controller.signal])
    const worker = async () => {
      for (const [group, indices] of pending) {
        aborted(signal)
        const g = view.groups[group]
        const offsets = await this.viewDirectory(group, view, signal)
        const carry =
          binSize === width ? undefined : new Map<FeatureTrack, ViewCarry>()
        const requests = carry
          ? ordered
          : ordered.filter(([id]) => offsets[id] !== offsets[id + 1])
        for (let i = 0; i < requests.length; i += 4) {
          const batch = requests.slice(i, i + 4)
          const loaded = await Promise.all(
            batch.map(([id, { length }]) =>
              offsets[id] === offsets[id + 1]
                ? undefined
                : this.viewPage(
                    group,
                    id,
                    offsets,
                    g.tracks,
                    length,
                    width,
                    level === 0 ? state.fixed.tile : undefined,
                    signal,
                  ),
            ),
          )
          aborted(signal)
          for (let j = 0; j < batch.length; j++) {
            const { start, targets } = batch[j][1]
            for (const result of targets)
              copyViewBins(
                result,
                indices,
                state.trackSlots,
                loaded[j],
                start,
                width,
                missing,
                aggregation,
                binSize,
                carry,
              )
          }
        }
      }
    }
    try {
      await Promise.all(
        Array.from(
          {
            length: Math.min(
              groups.size,
              6,
              this.options.maxConcurrentRequests,
            ),
          },
          worker,
        ),
      )
    } catch (error) {
      controller.abort(error)
      throw error
    }
  }

  private async featurePlan(
    regions: readonly Region[],
    options: FeatureOptions,
  ) {
    const signal = this.signal(options.signal)
    const maxWidth = resolution(options),
      { missing = 'omit' } = options
    if (
      options.requireSummaries &&
      missing !== 'zero' &&
      (!this.fwi || maxWidth < 1024)
    )
      throw new RangeError(
        'Required summaries are unavailable for this resolution and missing policy',
      )
    const state = await this.state(signal)
    aborted(signal)
    const tracks = this.select(state.header, options.tracks)
    const chromosomes = regions.map((r) => this.region(state.header, r))
    const active = tracks.length && regions.some((r) => r.start !== r.end)
    const view =
      active && maxWidth >= 1024
        ? await this.viewIndex(state, signal)
        : undefined
    let width = view?.widths.filter((w) => w <= maxWidth).at(-1) ?? 1
    let source: FeatureSource =
      view && width > 1 ? { kind: 'view', view } : { kind: 'raw' }
    if (active && missing === 'zero' && maxWidth >= state.fixed.tile) {
      const groups = [...new Set(tracks.map((t) => t.group))]
      const catalogs = await Promise.all(
        groups.map((group) => this.summaryCatalog(group, state, signal)),
      )
      // Search coarsest first. A view wins at the same width.
      for (let level = catalogs[0].levels.length - 1; level >= 0; level--) {
        const w = state.fixed.tile * catalogs[0].levels[level].factor
        if (w <= width) break
        if (w > maxWidth || !catalogs.every((c) => c.levels[level]?.size))
          continue
        width = w
        source = {
          kind: 'embedded',
          level,
          groups: catalogs.map((c, i) => ({
            group: groups[i],
            descriptor: c.levels[level],
          })),
        }
        break
      }
    }
    aborted(signal)
    if (options.requireSummaries && source.kind === 'raw' && active)
      throw new RangeError(
        'Required summaries are unavailable for this resolution and missing policy',
      )
    const aligned = regions.map((r, i) =>
      alignedRegion(r, width, chromosomes[i].length),
    )
    return { state, signal, tracks, aligned, width, source, missing }
  }

  private async featureData(
    regions: readonly Region[],
    options: FeatureOptions,
    format: 'objects' | 'arrays' | 'multi',
  ) {
    const { state, signal, tracks, aligned, width, source, missing } =
      await this.featurePlan(regions, options)
    aborted(signal)
    const potential = aligned.reduce(
      (n, r) => n + Math.ceil((r.end - r.start) / width) * tracks.length,
      0,
    )
    const extrema = source.kind === 'view'
    if (format !== 'objects') {
      // Coordinates, track index, double score, optional display extrema.
      this.output(
        potential * (extrema ? 28 : 20) +
          (format === 'multi' ? 8 * (regions.length + 1) : 0),
      )
    } else if (potential > this.options.maxFeatures)
      throw new RangeError(
        'Requested features exceed maxFeatures; use getBins or a coarser resolution',
      )
    const read = { ...options, signal }
    let results: FeatureRegion[]
    if (source.kind === 'raw')
      results = await this.getValuesMulti(aligned, read)
    else if (source.kind === 'view') {
      const { view } = source
      this.output(potential * 16)
      results = aligned.map((r) => ({
        ...r,
        tracks: viewTracks(tracks, Math.ceil((r.end - r.start) / width)),
      }))
      await this.viewBins(
        state,
        view,
        width,
        results,
        tracks,
        signal,
        missing,
        'mean',
      )
    } else {
      results = await this.getBinsMulti(aligned, {
        ...read,
        binSize: width,
        requireSummaries: true,
        missing: 'zero',
      })
    }
    aborted(signal)
    return { results, width, potential, extrema }
  }

  /** Stored payload bytes for a feature query, independent of cache state. */
  async getRegionByteSize(
    refName: string,
    start: number,
    end: number,
    options: FeatureOptions = {},
  ): Promise<number> {
    return this.completed(
      await this.getRegionByteSizeMulti([{ refName, start, end }], options),
      options.signal,
    )
  }
  async getRegionByteSizeMulti(
    regions: readonly Region[],
    options: FeatureOptions = {},
  ): Promise<number> {
    const { state, signal, tracks, aligned, width, source } =
      await this.featurePlan(regions, options)
    aborted(signal)
    const active = aligned.filter((r) => r.start < r.end)
    if (!tracks.length || !active.length) return 0
    let total = 0
    if (source.kind === 'raw') {
      const { refs } = await this.rawRefs(state, active, tracks, signal)
      for (const ref of refs.values()) total += ref.size
    } else if (source.kind === 'view') {
      const { view } = source
      const level = view.widths.indexOf(width),
        span = width * pageBins
      const ranges = mergedRanges(
        active.map((r) => {
          const first = view.first[level][this.region(state.header, r).id]
          return {
            start: first + Math.floor(r.start / span),
            end: first + Math.ceil(r.end / span),
          }
        }),
      )
      for (const group of new Set(tracks.map((t) => t.group))) {
        const offsets = await this.viewDirectory(group, view, signal)
        for (const { start, end } of ranges)
          total += offsets[end] - offsets[start]
      }
    } else {
      const root = await this.restartRoot(state, signal)
      for (const { group, descriptor } of source.groups) {
        if (!root) {
          total += descriptor.size
          continue
        }
        const ref = (await this.restartGroup(group, state, root, signal))
          .levels[source.level]
        check(
          ref &&
            ref.size === descriptor.size &&
            ref.offset === descriptor.offset &&
            ref.n === descriptor.n &&
            ref.checksum === descriptor.checksum,
          'summary restart catalog disagrees with complete summary',
        )
        total += await this.restartBytes(
          group,
          source.level,
          ref,
          state,
          root,
          active,
          signal,
        )
      }
    }
    check(
      Number.isSafeInteger(total),
      'payload size exceeds safe integer range',
    )
    return this.completed(total, signal)
  }

  private async restartBytes(
    group: number,
    level: number,
    ref: RestartLevel,
    state: MetadataState,
    root: RestartRoot,
    regions: readonly Region[],
    signal: AbortSignal,
  ) {
    const ranges = []
    for (const r of regions) {
      const chr = this.region(state.header, r)
      const { lo, hi } = summaryRange(state.header, chr, r, ref.factor)
      if (this.wholeLevel(ref, hi - lo, state.members[group].length))
        return ref.size
      ranges.push({
        start: Math.floor(lo / ref.windowBins),
        end: Math.ceil(hi / ref.windowBins),
      })
    }
    let total = 0
    for (const { start, end } of mergedRanges(ranges)) {
      for (let i = start; i < end;) {
        const id = Math.floor(i / restartPageEntries)
        const page = await this.restartPage(
          group,
          level,
          id,
          ref,
          state,
          root,
          signal,
        )
        aborted(signal)
        const stop = Math.min(end, (id + 1) * restartPageEntries)
        for (; i < stop; i++) {
          const window = page.windows[i % restartPageEntries]
          if (window.n) total += window.ids.size + window.sums.size
        }
      }
    }
    return total
  }
  async getFeatures(
    refName: string,
    start: number,
    end: number,
    options: FeatureOptions = {},
  ): Promise<Feature[]> {
    return this.completed(
      (await this.getFeaturesMulti([{ refName, start, end }], options))[0],
      options.signal,
    )
  }
  async getFeaturesMulti(
    regions: readonly Region[],
    options: FeatureOptions = {},
  ): Promise<Feature[][]> {
    const { results, width } = await this.featureData(
      regions,
      options,
      'objects',
    )
    return this.completed(
      results.map((result) => {
        const features: Feature[] = []
        visitFeatures(
          result,
          width,
          options,
          (track, start, end, score, min, max) => {
            const feature: Feature = {
              track: track.name,
              trackIndex: track.index,
              start,
              end,
              score,
            }
            if (width > 1) feature.summary = true
            if (min !== undefined && max !== undefined) {
              feature.minScore = min
              feature.maxScore = max
            }
            features.push(feature)
          },
        )
        return features
      }),
      options.signal,
    )
  }
  async getFeaturesAsArrays(
    refName: string,
    start: number,
    end: number,
    options: FeatureOptions = {},
  ): Promise<FeatureArrays> {
    const data = await this.featureData(
      [{ refName, start, end }],
      options,
      'arrays',
    )
    return this.completed(this.packFeatures(data, options), options.signal)
  }
  async getFeaturesAsArraysMulti(
    regions: readonly Region[],
    options: FeatureOptions = {},
  ): Promise<FeatureArraysMulti> {
    const data = await this.featureData(regions, options, 'multi')
    const regionOffsets = [0]
    const columns = this.packFeatures(data, options, regionOffsets)
    return this.completed({ ...columns, regionOffsets }, options.signal)
  }
  private packFeatures(
    {
      results,
      width,
      potential,
      extrema,
    }: {
      results: FeatureRegion[]
      width: number
      potential: number
      extrema: boolean
    },
    options: FeatureOptions,
    regionOffsets?: number[],
  ): FeatureArrays {
    const starts = new Uint32Array(potential),
      ends = new Uint32Array(potential),
      trackIndices = new Uint32Array(potential),
      scores = new Float64Array(potential),
      minima = extrema ? new Float32Array(potential) : undefined,
      maxima = extrema ? new Float32Array(potential) : undefined
    let n = 0
    for (const result of results) {
      visitFeatures(
        result,
        width,
        options,
        (track, start, end, score, min, max) => {
          starts[n] = start
          ends[n] = end
          trackIndices[n] = track.index
          scores[n] = score
          if (minima && maxima) {
            minima[n] = min!
            maxima[n] = max!
          }
          n++
        },
      )
      regionOffsets?.push(n)
    }
    const columns: FeatureArrays = {
      starts: starts.subarray(0, n),
      ends: ends.subarray(0, n),
      scores: scores.subarray(0, n),
      trackIndices: trackIndices.subarray(0, n),
      isSummary: width > 1,
    }
    if (minima && maxima) {
      columns.minScores = minima.subarray(0, n)
      columns.maxScores = maxima.subarray(0, n)
    }
    return columns
  }
  getDiagnostics(): Diagnostics {
    return {
      ...this.metrics,
      cacheBytes:
        this.groups.totalSize +
        this.chunks.totalSize +
        this.summaries.totalSize,
    }
  }
  resetDiagnostics() {
    this.metrics = diagnostic()
  }
  clearCache() {
    this.groups.clear()
    this.chunks.clear()
    this.summaries.clear()
  }
  close(): Promise<void> {
    if (!this.closePromise) {
      // Store the promise before abort events run: a listener may call close()
      // again. Deferring the handle call also turns synchronous throws into a
      // single memoized rejection, just like an asynchronous close failure.
      this.closePromise = Promise.resolve().then(async () => {
        const handles = new Set([this.filehandle, this.fwi])
        const settled = await Promise.allSettled(
          [...handles].map(async (handle) => handle?.close()),
        )
        for (const result of settled)
          if (result.status === 'rejected') throw result.reason
      })
      this.lifetime.abort(
        new DOMException('Figwig reader is closed', 'AbortError'),
      )
      this.clearCache()
      this.metadata.clear()
      this.trackNames = undefined
    }
    return this.closePromise
  }
}
