# @genome-spy/figwig

## 0.6.0

### Fixed-width view summaries

[`getBins()` and `getBinsMulti()`](https://github.com/genome-spy/figwig-js/pull/14) now support integer multiples of native view-index widths. With `summarySource: 'view'`, the reader chooses the coarsest native width that evenly divides `binSize`. For example, an 8,192 bp bin can combine eight 1,024 bp summaries. The requested grid stays fixed, and means use the combined sums and valid counts.

**Upgrading from 0.5.0** — Aligned queries that previously fell back to raw values may now return `source: 'view'` with display extrema. Scores can differ because the view index stores rounded sums. Queries with `requireSummaries: true` can now succeed at these widths.

To keep raw-derived results, omit `summarySource` and leave `useSummaries` and `requireSummaries` disabled. Automatic zoom selection in `getFeatures()` is unchanged.

## 0.5.0

### Breaking changes and migration from 0.4.x

**Rename `chromosome` to `refName`.** Update every region passed to a `*Multi()` method, including objects typed as `Region`. Read `result.refName` in `ValuesResult` and `BinsResult`, including single-region results. Positional calls such as `fw.getValues('chr1', 0, 100)` and `header.chromosomes` are unchanged.

```ts
// 0.4
const [oldResult] = await fw.getValuesMulti([
  { chromosome: 'chr1', start: 0, end: 100 },
])
console.log(oldResult.chromosome)

// 0.5
const [result] = await fw.getValuesMulti([
  { refName: 'chr1', start: 0, end: 100 },
])
console.log(result.refName)
```

**Choose between fixed bins and display features.** In `getFeatures()` and `getFeaturesMulti()`, `basesPerSpan` now specifies bases per pixel. The reader selects the coarsest compatible stored width up to twice that resolution. Summary intervals align to the chromosome and may extend beyond the query. Without a compatible summary the reader returns individual bases, which can exceed `maxFeatures`.

- **For fixed intervals or sums**, switch to `getBins()` or `getBinsMulti()` and rename `basesPerSpan` to `binSize`. Move `aggregation` and `useSummaries` to these methods. Remove both keys from feature options, even if set to `undefined`. TypeScript no longer accepts them and JavaScript calls containing them throw.
- **For display**, keep the feature methods and pass either `basesPerSpan` or `scale` (pixels per base). Omit both for per-base values. Feature summaries are means. Set `requireSummaries: true` together with a compatible resolution hint to reject raw fallback. Embedded summaries require `missing: 'zero'`.
- **For previous NaN behavior**, pass `missing: 'propagate'` to feature methods. The new default, `'omit'`, excludes NaNs from means. The bin methods still default to `'propagate'`.

```ts
// 0.4 — fixed 100-base sums
const features = await fw.getFeatures('chr1', 50, 1050, {
  basesPerSpan: 100,
  aggregation: 'sum',
})

// 0.5 — the same sums, with one values array per track
const bins = await fw.getBins('chr1', 50, 1050, {
  binSize: 100,
  aggregation: 'sum',
})
for (const { track, values } of bins.tracks) {
  for (let i = 0; i < values.length; i++) {
    console.log(track.name, bins.starts[i], bins.ends[i], values[i])
  }
}
```

If you previously used `includeZeros: false`, skip zero values in the bin loop. When migrating `getFeaturesMulti()`, iterate over the `BinsResult` returned for each region.

**Update exhaustive TypeScript checks.** Add a `'view'` branch alongside `'values'` and `'summary'` in switches on `BinsResult.source`. Only bin queries that opt into `summarySource: 'view'` can return this new source.

**Check custom filehandles.** The constructor now rejects malformed handles immediately. Supply a `generic-filehandle2` handle or implement `read`, `stat` and `close`. Omit unused source options instead of passing empty strings or null handles.

### New capabilities

- Open local files in Node.js with `new FigWig({ path })`. Optionally supply a FigWig view index via `fwiPath`, `fwiUrl` or `fwiFilehandle`. No sidecar is opened automatically.
- Discover native view widths with `getViewLevels()`. Use `summarySource: 'view'` with a native `binSize` for missing-aware bins and display extrema.
- Read columnar features with `getFeaturesAsArrays()` and `getFeaturesAsArraysMulti()`, including track indices and multi-region offsets.
- Discover references with `getSequenceNames()`, `getSequenceSizes()` and `getSequenceSize(name)`.
- Estimate stored payload bytes with `getRegionByteSize()` or `getRegionByteSizeMulti()`. Overlapping regions count shared blocks once.

## 0.4.0

### Minor Changes

- 92e743b: Add a GMOD-style `onProgress` callback for raw viewport queries, including
  streaming progress within HTTP range reads.

## 0.3.0

### Minor Changes

- 15f4c74: Add support for regional summaries written with Figwig's optional summary index. Small viewports can avoid whole-level downloads, while ordinary v1 files and unrecognized extension versions retain the existing fallback.

## 0.2.4

### Patch Changes

- d32c351: Read remote Figwig files when CORS does not expose `Content-Range`. Physical-size
  validation remains enabled when the size is known, and truncated reads are still
  rejected.

## 0.2.3

### Patch Changes

- d85cc76: Fetch raw indexes and selected summary levels independently, reducing unnecessary transfers. Integrity checks for unused sections are deferred until requested.
- b296834: Reuse cached summary metadata when raw indexes are evicted, reducing repeated index reads during summary queries.

## 0.2.2

### Patch Changes

- 7a18069: Reduce latency when reading new regions of missing data without changing missing-value or summary behavior.

## 0.2.1

### Patch Changes

- 4659039: Keep fully missing dense tiles compact so queries over NaN gaps avoid repeated decoding and per-base aggregation.

## 0.2.0

### Minor Changes

- Add `requireSummaries` to bin and feature queries so callers can reject requests
  that would fall back to full-resolution data.

### Patch Changes

- 76018bb: Reduce the CPU cost of reading compressed data while preserving strict zlib integrity checks.
- 187709e: Reduce HTTP requests for multi-group queries by coalescing nearby group-index reads while preserving cache budgets and cancellation.
- ebe4336: Read valid compressed track-order blocks even when zlib expansion exceeds the position-order chunk size limit.
- 23e68ef: Speed up repeated track selections by caching name lookups for each reader.
- 9f60f43: Published versions now get GitHub Releases with notes from the changelog.
- eaf7556: Report invalid UTF-8 chromosome names as FigWigError, preserving the underlying decoding error as the cause.
- b89eeb6: Speed up binned queries while preserving missing-value handling and numeric accumulation order.
- 8c3431e: Reject malformed zoom records that omit their required compressed stream.

## 0.1.0

### Minor Changes

- Initial Figwig v1 reader for browsers and Node.js, with random access through
  `generic-filehandle2` and a GMOD-style API.
- Native typed-array values, track selection, binned aggregation, interval
  features, and stored summaries across both storage orders and all v1 encodings.
- Strict integrity and allocation checks, bounded caches, shared cancellable
  reads, and the ESM inflater used by GMOD's BGZF reader.
