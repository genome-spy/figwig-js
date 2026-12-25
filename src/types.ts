import type { GenericFilehandle, ProgressCallback } from 'generic-filehandle2'

export type DType =
  | 'uint8'
  | 'uint16'
  | 'uint32'
  | 'int8'
  | 'int16'
  | 'int32'
  | 'float32'
  | 'float64'
export type NumericArray =
  | Uint8Array
  | Uint16Array
  | Uint32Array
  | Int8Array
  | Int16Array
  | Int32Array
  | Float32Array
  | Float64Array
export interface Statistics {
  readonly sum: number
  readonly nonzero: number
  readonly min: number
  readonly max: number
}
export interface Track {
  readonly index: number
  readonly name: string
  readonly dtype: DType
  readonly group: number
  readonly metadata: Readonly<Record<string, unknown>>
  readonly statistics: Statistics
}
export interface Chromosome {
  readonly id: number
  readonly name: string
  readonly length: number
  readonly tileOffset: number
  readonly tileCount: number
}
export interface Header {
  readonly version: 1
  readonly order: 'positions' | 'tracks'
  readonly tileSize: number
  readonly codec: 0 | 1
  readonly compressionLevel: number
  readonly genome: string | null
  readonly attributes: Readonly<Record<string, unknown>>
  readonly metadata: Readonly<Record<string, unknown>>
  readonly chromosomes: readonly Chromosome[]
  readonly tracks: readonly Track[]
  readonly statistics: readonly Statistics[]
  readonly groupCount: number
  readonly length: number
}
export type TrackSelection =
  readonly (string | number)[] | Readonly<Record<string, unknown>>
export interface ReadOptions {
  signal?: AbortSignal
  tracks?: TrackSelection
  /** Progress through the unique compressed data chunks selected for a raw query. */
  onProgress?: ProgressCallback
}
export interface Region {
  chromosome: string
  start: number
  end: number
}
export interface TrackValues {
  track: Track
  values: NumericArray
}
export interface ValuesResult extends Region {
  tracks: TrackValues[]
}
export type MissingPolicy = 'propagate' | 'omit' | 'zero'
export interface BinOptions extends ReadOptions {
  binSize: number
  aggregation?: 'sum' | 'mean'
  /** NaN handling. Unwritten bases are always zeros. Default: propagate. */
  missing?: MissingPolicy
  /** Opt into rounded tile/zoom sums, only with missing:'zero' and aligned bins. */
  useSummaries?: boolean
  /** Opt into native .fwi widths instead of embedded summaries. */
  summarySource?: 'view'
  /** Require compatible summaries for the whole batch; never read raw chunks. */
  requireSummaries?: boolean
}
export interface BinsResult extends ValuesResult {
  tracks: {
    track: Track
    values: Float64Array
    /** Display extrema, present together only for view summaries. */
    minima?: Float32Array
    maxima?: Float32Array
  }[]
  starts: Uint32Array
  ends: Uint32Array
  binSize: number
  source: 'values' | 'summary' | 'view'
}
export interface Feature {
  track: string
  trackIndex: number
  start: number
  end: number
  score: number
  summary?: true
  minScore?: number
  maxScore?: number
}
/** Parallel columns in feature order. Track indices address header.tracks. */
export interface FeatureArrays {
  starts: Uint32Array
  ends: Uint32Array
  scores: Float64Array
  trackIndices: Uint32Array
  isSummary: boolean
  /** Present together for view-index summaries only. */
  minScores?: Float32Array
  maxScores?: Float32Array
}
export interface FeatureArraysMulti extends FeatureArrays {
  /** Region i occupies [regionOffsets[i], regionOffsets[i + 1]). */
  regionOffsets: number[]
}
export interface FeatureOptions extends ReadOptions {
  /** Bases per pixel. Supply either this or scale to select a zoom. */
  basesPerSpan?: number
  /** Pixels per base. */
  scale?: number
  /** Missing bases in visualization means. Default: omit. */
  missing?: MissingPolicy
  /** Fail instead of fetching full-resolution values. */
  requireSummaries?: boolean
  /** Include zero intervals after missing-value handling; default true. */
  includeZeros?: boolean
}
export interface Summary {
  factor: number
  binSize: number
  bins: Uint32Array
  /** Bin-major, then track slot within this group. Cached arrays are read-only by convention. */
  sums: Float32Array | Float64Array
  tracks: readonly Track[]
  available: boolean
}
export interface ViewLevel {
  level: number
  binSize: number
}
export interface ZoomLevel {
  level: number
  factor: number
  binSize: number
  groups: number[]
}
export interface Diagnostics {
  readRequests: number
  indexBytes: number
  dataBytes: number
  /** Requested compressed summary payload bytes, excluding coalescing gaps. */
  summaryBytes: number
  /** Requested restart directory and source-header bytes, excluding gaps. */
  summaryIndexBytes: number
  /** Summary bytes inflated on cache misses, including IDs and coupled tracks. */
  summaryInflatedBytes: number
  chunksFetched: number
  chunksDecompressed: number
  indexLoadMs: number
  decompressionMs: number
  decodingMs: number
  chunkCacheHits: number
  chunkCacheMisses: number
  cacheBytes: number
}
export interface FigWigOptions {
  /** Local FigWig path in Node.js. */
  path?: string
  /** Optional local view-index path in Node.js. */
  fwiPath?: string
  filehandle?: GenericFilehandle
  url?: string
  fwiUrl?: string
  fwiFilehandle?: GenericFilehandle
  /** Verify CRCs of all chunks, beyond the mandatory zlib/stored-chunk checks. Default true. */
  verify?: boolean
  maxOutputBytes?: number
  maxReadBytes?: number
  maxInflatedBytes?: number
  indexCacheBytes?: number
  chunkCacheBytes?: number
  summaryCacheBytes?: number
  maxConcurrentRequests?: number
  coalesceGap?: number
  maxCoalescedBytes?: number
  maxFeatures?: number
}
