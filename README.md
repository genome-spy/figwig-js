# @genome-spy/figwig

[![npm version](https://img.shields.io/npm/v/%40genome-spy%2Ffigwig?logo=npm)](https://www.npmjs.com/package/@genome-spy/figwig)
[![CI](https://img.shields.io/github/actions/workflow/status/genome-spy/figwig-js/ci.yml?branch=main&label=CI&logo=github)](https://github.com/genome-spy/figwig-js/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/genome-spy/figwig-js)](LICENSE)

A standalone, read-only TypeScript reader for **Figwig v1**, a binary format for
multitrack genomic signals. Uses `generic-filehandle2` random access in Node.js
and modern browsers. Independent of GenomeSpy and its visualization engine.

The implementation follows the [frozen format specification](https://github.com/jmschrei/figwig/blob/c0e5d6522c677b9f03cd6831e2dbcea759866628/docs/format.rst).
See [FINDINGS.md](FINDINGS.md) for format and implementation findings, and the
[benchmarks](benchmarks/RESULTS.md) for measured performance and limitations.

## Installation and compatibility

```sh
npm install @genome-spy/figwig generic-filehandle2
```

To install a checkout, build it with `npm ci && npm run build` and install its
tarball from `npm pack`.

ESM and TypeScript declarations are provided. Runtime requirements:
Node.js 22+ or a modern browser with `fetch`, `BigInt`, `AbortController`, `AbortSignal.any()`,
`TextDecoder`, and typed arrays. No Node polyfills or WebAssembly asset is required.

The reader uses `pako-esm2`, also used by GMOD's BGZF reader, so applications
can share the same ESM inflater when their dependency versions align.

## Open a file and read two tracks

```ts
import { FigWig } from '@genome-spy/figwig'
import { RemoteFile } from 'generic-filehandle2'

const fw = new FigWig({
  filehandle: new RemoteFile('https://example.org/signals.fw'),
})
const result = await fw.getValues('chr1', 1_000_000, 1_010_000, {
  tracks: ['atac', 'dnase'],
})
for (const { track, values } of result.tracks) {
  console.log(track.name, track.dtype, values) // one native typed array per track
}
await fw.close()
```

`new FigWig({ url })` opens a remote file. In Node.js, use `path` for a local
file and optionally `fwiPath` for its view index. No sidecar is opened unless
you specify one.

```ts
const local = new FigWig({
  path: '/data/signals.fw',
  fwiPath: '/data/signals.fw.fwi',
})
```

Choose one of `filehandle`, `url` or `path` and at most one of `fwiFilehandle`,
`fwiUrl` or `fwiPath`. In browsers, use a URL or a filehandle such as `BlobFile`.
The constructor checks that each supplied filehandle has `read`, `stat` and
`close` methods.

```ts
import { BlobFile } from 'generic-filehandle2' // browser or Node.js Blob
const fromBlob = new FigWig({ filehandle: new BlobFile(fileInput.files[0]) })
```

A remote server must honor byte ranges and allow browser cross-origin requests
through CORS. Exposing `Content-Range` is optional; when the physical file size is
known, the reader also checks it against the length declared in the Figwig header.
Truncated reads are rejected even when the physical size is unknown. HTTP
validation is the filehandle's responsibility; plain `RemoteFile` may accept an
ignored initial range request.

## Metadata and track selection

```ts
const header = await fw.getHeader()
console.log(header.order, header.tileSize, header.genome)
console.log(header.chromosomes) // { id, name, length, tileOffset, tileCount }
console.log(header.attributes, header.statistics)
const tracks = await fw.getTracks()
const selected = await fw.selectTracks({ assay: 'ATAC-seq', biosample: 'K562' })
```

For sequence discovery, `getSequenceNames()` returns names in file order,
`getSequenceSizes()` returns a name-to-length object, and
`getSequenceSize(name)` returns a length or `undefined` for an unknown name.
All three use cached header metadata, accept an optional `{ signal }` and
return caller-owned results. Region queries still reject unknown names.

Each track has `index`, `name`, `dtype`, `group`, `metadata` (its original JSON
record, including custom attributes), and `statistics`. Metadata is cached and
deeply frozen. Track statistics follow the format: `nonzero`, `min`, and `max`
exclude both zero and NaN; `sum` excludes NaN.

The `tracks` query option accepts an array of names or integer indices, including
mixed arrays, or an object matching metadata attributes with exact equality.
Omitting it selects every track; `[]` selects none. Explicit lists preserve
caller order, filters preserve file order, and duplicate or unknown identifiers
raise an error. Attribute matching is shallow.

## Regions, batches, and features

Coordinates are **zero-based, half-open**; chromosome names are case-sensitive.
Unknown chromosomes or invalid bounds raise `RangeError` without clipping.
Empty intervals return empty arrays.

**Migrating from 0.4** — Use `refName` in place of `chromosome` in all
multi-region inputs and numeric results. Single-region calls still take the
name as their first argument. Header metadata still uses `header.chromosomes`.

```ts
const regions = [
  { refName: 'chr1', start: 100, end: 200 },
  { refName: 'chr2', start: 500, end: 600 },
]
const batches = await fw.getValuesMulti(regions, { tracks: ['atac', 'dnase'] })
```

Batches preserve region order and share indexes, chunks, and range coalescing.
Nearby group-index reads and chunk reads use the same coalescing options.
Overlapping regions decode a required chunk once. Each numeric result contains
`refName`, `start`, `end`, and `tracks: [{ track, values }]`. Values are always
independent caller-owned output arrays, with no cached-array aliasing.
`getBinsMulti()` and `getFeaturesMulti()` provide the same multi-region interface
for bins and feature objects.

Pass `onProgress(bytesDownloaded, totalBytes?)` alongside `signal` to report
progress through the compressed chunks selected for a raw query. Overlapping
regions share a single byte count per chunk, and cache hits count as immediately
satisfied. Remote reads can report progress within one HTTP range. Index reads
and summary queries have no percentage.

```ts
const indexed = new FigWig({
  url: 'https://example.org/signals.fw',
  fwiUrl: 'https://example.org/signals.fw.fwi',
})
const features = await indexed.getFeatures('chr1', 100, 2_000_000, {
  tracks: ['atac'],
  basesPerSpan: 2000,
})
await indexed.close()
```

Features are ordered by selected track, then coordinate. Each has `track`,
`trackIndex`, `start`, `end` and `score`. With no resolution hint, each base
retains its native value. For display, pass either `basesPerSpan` (bases per
pixel) or `scale` (pixels per base), a positive number. Both feature methods
choose the coarsest compatible stored width up to twice the bases per pixel
across the entire selection. A summary feature has `summary: true` and spans
the whole overlapping chromosome-aligned bin, clipped at the chromosome end.
Without a suitable level the reader returns individual bases. Set
`requireSummaries: true` to forbid this fallback. The default limit of one
million potential features per batch applies before zero filtering.

Generate an optional [view index](https://github.com/jmschrei/figwig/blob/v0.4.0/docs/view_index.rst)
with `figwig view-index signals.fw` (Python 0.4.0, position order, up to 64 tracks
per group). Supply `fwiUrl`, `fwiFilehandle` or a Node.js `fwiPath` to enable it. No index is probed
by default. A stale header or unsupported version falls back to the file.
Read errors and corruption of recognized indexes reject the query. The reader
closes both handles. Raw reads always use the original file's integrity checks.

View bins have approximate scores and `minScore` / `maxScore` in display
precision. Pages without stored minima use zero as their lower baseline.
The default mean omits NaNs using exact valid counts, including implicit zeros.
All-missing bins have NaN scores and extrema. `missing: 'propagate'` gives NaN
if any base is missing. `missing: 'zero'` fills NaNs with zero and also permits
embedded summaries, which have no extrema. View bins win ties.
`includeZeros: false` filters zero scores after applying the missing policy.

**Migrating from 0.4** — `basesPerSpan` is now a resolution hint. Move
fixed-width queries, `aggregation` and `useSummaries` to `getBins()` or
`getBinsMulti()` with `binSize`. Set `missing: 'propagate'` to retain the
previous feature NaN policy.

### Estimating feature query size

Use `await fw.getRegionByteSize(refName, start, end, options)` or
`await fw.getRegionByteSizeMulti(regions, options)` before fetching features.
Both use the same track and resolution selection as `getFeatures()`. They
read indexes as needed and count stored payload bytes once per shared chunk,
view page or embedded summary block, even when cached. No feature output is
allocated, so output limits still apply when you fetch the features.

The estimate excludes headers, indexes and gaps between combined reads.
Actual transfer size depends on caching and how reads are combined.

### Columnar features

`getFeaturesAsArrays()` and `getFeaturesAsArraysMulti()` use the same options,
order, filtering and zoom selection. They return caller-owned `starts`, `ends`
and `trackIndices` (Uint32), `scores` (Float64) and an `isSummary` flag. Only view
summaries add `minScores` and `maxScores` (Float32). Track indices refer to
`header.tracks`. Filtered columns retain their pre-filter buffer capacity.
`maxOutputBytes` bounds those columns before filtering. Temporary decoded values
can coexist with them during packing. The `maxFeatures` limit applies only to
objects.

```ts
const data = await fw.getFeaturesAsArraysMulti(regions, { tracks: ['atac'] })
// Each region occupies a half-open slice of every column.
const first = data.scores.subarray(data.regionOffsets[0], data.regionOffsets[1])
```

## Binned values and missing data

`getBins()` and `getBinsMulti()` add arbitrary binning as a reader convenience.
The Figwig format stores raw values and fixed tile/zoom sums. Consumers could
implement aggregation using `getValues()` and `getSummary()`, but keeping it in
the reader lets sparse entries and runs aggregate directly, without dense
per-base query results or consumer-managed windowing.

```ts
const bins = await fw.getBins('chr1', 1_000_000, 2_000_000, {
  tracks: ['atac', 'dnase'],
  binSize: 1000,
  aggregation: 'mean',
  missing: 'omit',
})
// bins.starts / bins.ends: Uint32Array; per-track values: Float64Array
```

Bins start at the query's `start`, with a final partial bin ending at `end`.
`binSize` must be a positive safe integer. The default aggregation is `mean`.
Unwritten bases and implicit zero tiles hold **zero**, and count toward means.
The format cannot distinguish an unwritten base from an explicitly written zero.
NaNs remain distinct from zero:

| `missing`             | Sum                                 | Mean                                             |
| --------------------- | ----------------------------------- | ------------------------------------------------ |
| `propagate` (default) | NaN if any base is NaN              | NaN if any base is NaN                           |
| `omit`                | Sum non-NaN bases; all-NaN bin is 0 | Divide by non-NaN base count; all-NaN bin is NaN |
| `zero`                | Treat NaN as zero                   | Divide by actual bin width, including NaNs       |

Means use actual bin widths or observed-base counts, excluding chromosome padding.
Aggregation uses float64; large totals can lose precision, and rounding can
differ from base-by-base addition.
`maxOutputBytes` includes coordinates and NaN-count workspace for omission-aware
means.

Precomputed summaries are an **explicit approximation opt-in**:

```ts
const coarse = await fw.getBins('chr1', 0, 1_048_576, {
  tracks: ['atac'],
  binSize: 65_536,
  aggregation: 'sum',
  missing: 'zero',
  useSummaries: true,
})
console.log(coarse.source) // 'summary' when aligned and available; otherwise 'values'
```

Embedded summaries require `missing: 'zero'`, even for sums. Tile-aligned
requests use the coarsest compatible zoom per group; unaligned requests or
unavailable summaries fall back to raw data. Tile sums are rounded to float32,
and float64 zoom sums accumulate those rounded values. Embedded summaries have no
valid-base counts and may differ from full-resolution results. See
[FINDINGS.md](FINDINGS.md) for format limits versus reader policies.

Set `requireSummaries: true` to forbid raw-data fallback across the entire batch.
It implies summary use without needing `useSummaries: true`, and rejects
incompatible missing policies, unaligned bins or unavailable summaries. Metadata
and summary reads may still occur.

### Fixed-resolution view bins

Use `getViewLevels()` to plan a chromosome-relative grid before requesting
bins. It reads file metadata and the sidecar header only. Widths are shared by
all tracks. An empty selection or unavailable index returns `[]`. An explicit
sidecar read failure or corruption rejects the query.

```ts
const reader = new FigWig({
  url: 'https://example.org/signals.fw',
  fwiUrl: 'https://example.org/signals.fw.fwi',
})
const [finest] = await reader.getViewLevels()
if (finest) {
  const { binSize } = finest
  const [block] = await reader.getBinsMulti(
    [{ refName: 'chr1', start: 0, end: 64 * binSize }],
    {
      tracks: ['atac'],
      binSize,
      summarySource: 'view',
      requireSummaries: true,
      missing: 'omit',
    },
  )
  const { values, minima, maxima } = block.tracks[0]
}
await reader.close()
```

`summarySource: 'view'` selects view summaries on either bin method,
independently of `useSummaries`. The reader uses the coarsest native width
that divides `binSize` evenly. For example, with 1,024 and 16,384 bp levels,
an 8,192 bp bin combines eight 1,024 bp summaries. Widths larger than the
coarsest level also work when divisible by a native width. Means use combined
sums and valid counts, so bins with fewer valid bases contribute less weight
under `missing: 'omit'`.

Nonempty regions must start and end on multiples of the requested `binSize`
from chromosome origin, except that a final bin can end at the chromosome
length. With `requireSummaries: true`, an incompatible region or unavailable
level rejects the entire batch before page or raw reads. Otherwise those
regions use raw values, keeping the requested boundaries.

Results with `source: 'view'` include per-track Float32 `minima` and `maxima`
alongside Float64 `values`. Sums and means use approximate display sums and
exact valid counts. The missing policies above apply. Extrema follow the
display conventions of view features, including a zero baseline for absent
minima and NaN extrema for all-missing bins under `omit`. Raw and embedded
results omit the extrema arrays. The output budget includes both arrays.

## Tile summaries and zooms

```ts
const levels = await fw.getZoomLevels({ tracks: ['atac', 'dnase'] })
// [{ level, factor, binSize, groups }], discovered lazily
const tiles = await fw.getSummary(0) // group 0, tile sums
const zoom = await fw.getSummary(0, 1) // group 0, first zoom, if available
```

A summary returns `available`, `factor`, `binSize`, `bins`, `sums`, and `tracks`.
Sums are bin-major, then track slot: `sums[i * tracks.length + slot]`.
Tile sums use `Float32Array`; zoom sums use `Float64Array`. Omitted bins are zero
if `available` is true; false means no summary was stored. Bin numbers cover the
genome in chromosome-table order. For factor `f`, a chromosome starts after the
sum of `ceil(previousChromosome.tileCount / f)` bins. No bin crosses chromosomes.

Summary arrays are cached and **read-only by convention**; copy before editing.
Absent zoom levels raise `RangeError`. Zoom discovery reads compact section
headers without loading raw indexes or summary payloads. Raw queries load only
the selected groups' raw indexes; summary queries load only the selected levels.
Compact section metadata shares the summary cache budget with decoded summaries,
independently of parsed raw-index retention. Header probes can add requests;
range coalescing may fetch intervening bytes within its configured bounds.

Files written with Python's `summary_index=True` flag (or the converter's
`--summary-index`) also support
regional summary reads with a 32 KiB decoded window target and at most 2,048 bins
per window. Aligned bin/feature queries automatically fetch only
the required fixed windows and small directory pages, retaining the existing
summary values and track-group coupling. Small levels and broad views use a
complete stream; `getSummary()` remains a whole-level API. Ordinary v1 files
keep the existing path, as do unrecognized extension versions. The writer flag
defaults to off. This requires a writer with the
[upstream summary indexing support](https://github.com/jmschrei/figwig/pull/41).
The binary layout is specified in the
[upstream format documentation](https://github.com/jmschrei/figwig/blob/main/docs/format.rst#the-regional-summary-index).

## Precision, integrity, cancellation, and caching

Per-base arrays preserve declared dtypes (`uint8/16/32`, `int8/16/32`,
`float32/64`), including uint32 values above 2²⁴. V1 has no uint64 signal dtype;
uint64 file offsets above `Number.MAX_SAFE_INTEGER` are rejected before I/O.

Header/table CRCs are checked during initialization. Requested index/summary
sections always receive CRC and zlib integrity checks where applicable. Unused
sections are validated when requested; bytes fetched only as coalescing gaps
are not interpreted or validated as sections.
`verify: false` disables optional chunk CRC checks; stored chunks in codec 1
remain CRC-checked. Zlib checks include declared size, Adler32 and trailing input.
Regional restart reads always check requested directory and compressed/decoded
fragment CRCs, exact bounded output, and DEFLATE framing. The complete stream's
CRC/Adler is checked when that stream is read; corruption in unread fragments
is deferred. A stale restart directory falls back to ordinary summaries, while
recognized current-generation corruption raises an error.

```ts
const controller = new AbortController()
const pending = fw.getValues('chr1', 0, 10000, {
  tracks: ['atac'],
  signal: controller.signal,
})
controller.abort()
await pending.catch((error) => console.log(error.name)) // AbortError
```

One caller's cancellation preserves shared work needed by others; reads cancel
when all waiters abort. Failed reads can be retried. Synchronous decoding is not
interruptible; cancellation is checked between stages.

Metadata is cached for the reader's lifetime. Indexes, summaries and chunks have
separate budgets; oversized entries are not retained, and zero budgets disable
retention while keeping in-flight sharing. `clearCache()` clears these caches
while retaining metadata.

`close()` permanently shuts down the reader: pending and future queries reject
with `AbortError`, caches clear, and each handle closes once. Repeated calls share
the same promise, including failures. Operations that ignore cancellation may
finish, but cannot start later reads or refill caches. Returned arrays remain valid.

Raw byte-range caching is delegated to external filehandles, such as
[`@gmod/range-cache-filehandle`](https://github.com/GMOD/range-cache-filehandle).
Files are assumed **immutable** for a reader's lifetime. Use versioned URLs and
open a new reader/filehandle after appending or replacing a file.

Important constructor defaults (bytes unless otherwise stated):

| Option                  |   Default | Purpose                                                                                                      |
| ----------------------- | --------: | ------------------------------------------------------------------------------------------------------------ |
| `maxOutputBytes`        |   256 MiB | Total numeric output allocation per batch                                                                    |
| `maxReadBytes`          |    64 MiB | One filehandle read, including metadata/index/summary sections                                               |
| `maxInflatedBytes`      |   128 MiB | One inflated payload / decoded chunk / parsed index / combined view query plan                               |
| `indexCacheBytes`       |    32 MiB | Retained parsed raw indexes                                                                                  |
| `chunkCacheBytes`       |    64 MiB | Retained decoded chunks                                                                                      |
| `summaryCacheBytes`     |    32 MiB | Embedded summary metadata, windows and levels plus view headers, directories and decoded pages               |
| `maxConcurrentRequests` |         6 | Reader-wide filehandle read concurrency                                                                      |
| `coalesceGap`           |      4096 | Maximum gap fetched between nearby chunks or group indexes                                                   |
| `maxCoalescedBytes`     |     4 MiB | Target maximum coalesced range; a larger single chunk or index/summary section is allowed within read limits |
| `maxFeatures`           | 1,000,000 | Maximum potential interval objects per batch                                                                 |

Limits are configurable and can reject otherwise valid very large v1 files.
They bound individual allocations and retained caches, not total process memory
across arbitrary numbers of concurrent queries. Diagnostics from
`getDiagnostics()` report reads, index/data bytes, chunk hits/fetches/inflates,
timings, and estimated cache bytes. `resetDiagnostics()` resets counters.
`summaryBytes` and `summaryIndexBytes` count requested compressed payload and
restart-directory/source-header and view header/directory bytes, excluding coalescing gaps;
`summaryInflatedBytes` counts decoded summary bytes on cache misses (including expanded view arrays). Total
filehandle traffic remains `indexBytes + dataBytes`, including fetched gaps.

## Format support and limits

Supports both v1 storage orders, all four chunk encodings and element codes 0–8,
zlib/uncompressed/stored chunks, statistics, tile summaries, zooms, and
appended/merged files. Unknown optional features are ignored; unsupported
required features and versions are rejected.

Writing, BigWig conversion, plotting integration and automatic remote invalidation
are out of scope. Chromium is tested; Firefox and WebKit remain untested.

## Development and reproducibility

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup and checks, and the
[fixture documentation](test/fixtures/README.md) for the pinned independent Python
oracle. Ordinary tests need neither Python nor external network access; HTTP
tests use localhost. CI checks Node 22/24 and Chromium.

See [RELEASING.md](RELEASING.md) for changelogs and npm trusted publishing, and
[CHANGELOG.md](CHANGELOG.md) for release notes.

Performance experiments run separately: [commands](benchmarks/README.md),
[HTTP results](benchmarks/RESULTS.md), and [decompression results](benchmarks/DECOMPRESSION.md).

## Figwig vs BigWig

### HTTP access and layout tradeoffs

Figwig supports HTTP Range reads, but its
[layout](https://github.com/jmschrei/figwig/blob/c0e5d6522c677b9f03cd6831e2dbcea759866628/docs/format.rst)
has coarser fetch units than [BigWig's spatial indexes](https://github.com/ucscGenomeBrowser/kent/blob/master/src/inc/bbiFile.h):

- **Indexes:** With position order, this reader loads selected groups' entire
  compressed live-tile indexes. Track order uses a flat index per track.
  BigWig can fetch relevant index nodes.
- **Track groups:** Compressed chunks couple tracks. Large groups favor
  many-track queries; small groups reduce subset overfetch but can require
  more requests.
- **Summaries:** Ordinary v1 levels are genome-wide streams per group. The
  restart index permits regional reads inside those streams. The optional
  `.fwi` sidecar stores independently readable summary pages.
  BigWig uses spatially indexed zoom blocks.

The reader discovers section headers separately, loads selected raw indexes
only for raw queries, and fetches selected summary levels or indexed windows
on demand. It coalesces nearby ranges within the configured bounds.

See [FINDINGS.md](FINDINGS.md) for the format/implementation distinction and
[benchmarks](benchmarks/RESULTS.md) for measurements. No equivalent BigWig
baseline was measured; these tradeoffs do not establish a universal ranking.

### Browser visualization tradeoffs

This package primarily targets browsers. The formats differ in what a viewer
can display efficiently:

| Aspect         | BigWig                                           | Figwig                                          |
| -------------- | ------------------------------------------------ | ----------------------------------------------- |
| Samples/cells  | Separate files; external collection metadata     | Many tracks and their metadata in one file      |
| Zoom summaries | Min/max, sums, squared sums, covered-base counts | Embedded sums, optional view extrema and counts |
| Missing values | Gaps distinct from explicit zeros                | Implicit zero; use NaN to preserve missingness  |
| Signal values  | Float32                                          | Integer types and float32/float64               |

See the [BigWig summary layout](https://github.com/ucscGenomeBrowser/kent/blob/master/src/inc/bbiFile.h)
and [value types](https://github.com/ucscGenomeBrowser/kent/blob/master/src/inc/bwgInternal.h).
Figwig's embedded zooms store rounded sums only. Optional `.fwi` pages add
approximate extrema for peak envelopes and exact valid-base counts for
NaN-aware means. Neither source stores squared sums for variance.
Rendering must handle different dtypes.
`bw2fw --missing nan` preserves gaps when converting BigWigs.

Worker placement, copying, and decompression backends are reader choices.
Chromium correctness is tested; comparative browser throughput, frame times,
and memory use remain unmeasured.

## Built with AI agents

The initial implementation was developed with Codex AI agents from the
[implementation brief](https://github.com/genome-spy/figwig-js/blob/b0bac083052deaf0a5a3f6d61e200967909c3c79/PROMPT.md), with human direction on scope and design
choices. A coordinating agent integrated parallel work on binary decoding,
Python conformance fixtures, HTTP benchmarks and browser tests. The brief
prioritized frozen-spec fidelity, numeric precision and NaN semantics,
independent verification, and reproducible cold/warm measurements.

GMOD's API style was intentional to ease integration with GenomeSpy, which
already uses many GMOD packages; this package has no GenomeSpy runtime dependency.

## Acknowledgements

Thanks to:

- [Jacob Schreiber](https://github.com/jmschrei), author of
  [Figwig](https://github.com/jmschrei/figwig), for the format, Python
  implementation, specification, conformance fixtures, and reference reader
  that made this implementation possible.
- [Colin Diesh](https://github.com/cmdcolin), developer and maintainer of many
  GMOD JavaScript packages, for the genomics I/O libraries and API conventions
  this package builds on, including
  [`generic-filehandle2`](https://github.com/GMOD/generic-filehandle2) and
  [`@gmod/shared-read-cache`](https://github.com/GMOD/shared-read-cache).
