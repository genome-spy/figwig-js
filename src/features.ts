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

/** Fill only the requested portion. Unstored pages are already zero-filled. */
export function copyViewBins(
  result: FeatureRegion,
  indices: number[],
  slots: Uint32Array,
  page: ViewPage,
  pageStart: number,
  width: number,
  missing: MissingPolicy,
  aggregation: 'mean' | 'sum',
) {
  const start = Math.max(result.start, pageStart)
  const end = Math.min(result.end, pageStart + width * pageBins)
  for (const index of indices) {
    const { track, values, minima, maxima } = result.tracks[index]
    for (let pos = start; pos < end; pos += width) {
      const i = (pos - result.start) / width,
        j = slots[track.index] * page.bins + (pos - pageStart) / width
      const length = Math.min(width, end - pos),
        count = page.counts?.[j] ?? length
      const incomplete = count < length
      const invalid =
        missing === 'omit' ? count === 0 : missing === 'propagate' && incomplete
      const fill = missing === 'zero' && incomplete
      const min = page.minima?.[j] ?? 0,
        max = page.maxima[j]
      if (aggregation === 'sum')
        values[i] = missing === 'propagate' && incomplete ? NaN : page.sums[j]
      else
        values[i] = invalid
          ? NaN
          : page.sums[j] / (missing === 'omit' ? count : length)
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
