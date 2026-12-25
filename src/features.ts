import type {
  FeatureOptions,
  Region,
  Track,
  NumericArray,
  MissingPolicy,
} from './types.js'
import type { ViewPage } from './format/view-index.js'
import { pageBins } from './format/view-index.js'

export interface FeatureTrack {
  track: Track
  values: NumericArray
  minima?: Float32Array
  maxima?: Float32Array
}
export interface FeatureRegion extends Region {
  tracks: FeatureTrack[]
}

export function resolution(options: FeatureOptions) {
  const { scale, basesPerSpan, missing = 'omit' } = options
  if ('aggregation' in options || 'useSummaries' in options)
    throw new RangeError('Use getBins for aggregation and useSummaries')
  if (!['omit', 'zero', 'propagate'].includes(missing))
    throw new RangeError('Invalid missing policy')
  if (scale !== undefined && basesPerSpan !== undefined)
    throw new RangeError('Specify either scale or basesPerSpan')
  for (const hint of [scale, basesPerSpan]) {
    if (hint !== undefined && (!Number.isFinite(hint) || hint <= 0))
      throw new RangeError('Invalid scale or basesPerSpan')
  }
  return scale === undefined ? 2 * (basesPerSpan ?? 0) : 2 / scale
}

export function alignedRegion(r: Region, width: number, length: number) {
  if (r.start === r.end) return { ...r, start: 0, end: 0 }
  return {
    ...r,
    start: Math.floor(r.start / width) * width,
    end: Math.min(length, Math.ceil(r.end / width) * width),
  }
}

export function viewTracks(tracks: Track[], n: number) {
  return tracks.map((track) => ({
    track,
    values: new Float64Array(n),
    minima: new Float32Array(n),
    maxima: new Float32Array(n),
  }))
}

// Only a bin that crosses a page boundary needs temporary storage.
export interface ViewCarry {
  sum: number
  count: number
  min: number
  max: number
}

export function copyViewBins(
  result: FeatureRegion,
  indices: number[],
  slots: Uint32Array,
  page: ViewPage | undefined,
  pageStart: number,
  width: number,
  missing: MissingPolicy,
  aggregation: 'mean' | 'sum',
  binSize: number,
  carry?: Map<FeatureTrack, ViewCarry>,
) {
  const start = Math.max(result.start, pageStart)
  const end = Math.min(result.end, pageStart + width * pageBins)
  for (const index of indices) {
    const column = result.tracks[index]
    const { track, values, minima, maxima } = column
    const base = page ? slots[track.index] * page.bins : 0
    for (
      let i = Math.floor((start - result.start) / binSize);
      i < values.length;
      i++
    ) {
      const left = result.start + i * binSize
      if (left >= end) break
      const right = Math.min(left + binSize, result.end),
        length = right - left
      let sum: number, count: number, min: number, max: number
      if (!carry) {
        const j = base + (left - pageStart) / width
        sum = page!.sums[j]
        count = page!.counts?.[j] ?? length
        min = page!.minima?.[j] ?? 0
        max = page!.maxima[j]
      } else {
        const prev = carry.get(column)
        sum = prev?.sum ?? 0
        count = prev?.count ?? 0
        min = prev?.min ?? Infinity
        max = prev?.max ?? -Infinity
        const from = Math.max(start, left),
          to = Math.min(end, right)
        if (!page) {
          count += to - from
          min = Math.min(min, 0)
          max = Math.max(max, 0)
        } else {
          for (let pos = from; pos < to; pos += width) {
            const j = base + (pos - pageStart) / width
            const valid = page.counts?.[j] ?? Math.min(width, to - pos)
            if (!valid) continue
            sum += page.sums[j]
            count += valid
            min = Math.min(min, page.minima?.[j] ?? 0)
            max = Math.max(max, page.maxima[j])
          }
        }
        if (right > end) {
          carry.set(column, { sum, count, min, max })
          break
        }
        if (prev) carry.delete(column)
      }
      const incomplete = count < length
      const invalid =
        missing === 'omit' ? count === 0 : missing === 'propagate' && incomplete
      const fill = missing === 'zero' && incomplete
      if (aggregation === 'sum')
        values[i] = missing === 'propagate' && incomplete ? NaN : sum
      else
        values[i] = invalid ? NaN : sum / (missing === 'omit' ? count : length)
      minima![i] = invalid ? NaN : fill ? Math.min(0, min) : min
      maxima![i] = invalid ? NaN : fill ? Math.max(0, max) : max
    }
  }
}

/** One ordering and filtering rule for object and columnar display results. */
export function visitFeatures(
  result: FeatureRegion,
  width: number,
  options: FeatureOptions,
  emit: (
    track: Track,
    start: number,
    end: number,
    score: number,
    min?: number,
    max?: number,
  ) => void,
) {
  for (const { track, values, minima, maxima } of result.tracks) {
    for (let i = 0; i < values.length; i++) {
      let score = values[i]
      if (width === 1 && options.missing === 'zero' && Number.isNaN(score))
        score = 0
      if (options.includeZeros === false && score === 0) continue
      const start = result.start + i * width
      emit(
        track,
        start,
        Math.min(result.end, start + width),
        score,
        minima?.[i],
        maxima?.[i],
      )
    }
  }
}
