# Figwig v1 conformance fixtures

These nine small files are generated using the upstream Figwig fixture generator
at commit [`c0e5d6522c677b9f03cd6831e2dbcea759866628`](https://github.com/jmschrei/figwig/tree/c0e5d6522c677b9f03cd6831e2dbcea759866628)
(Python package version 0.2.0). The original fixture generator and independent
specification reader are preserved in `scripts/vendor/` with their MIT license.
The two `nan_*` fixtures are additions in `scripts/generate-fixtures.py`, written
by the same pinned writer and checked against both independent readers.

Run ordinary JavaScript conformance tests without Python or network access:

```sh
npm test -- test/conformance
```

Regenerate the files and their independent oracle from the repository root:

```sh
uv run --python 3.12 --with-requirements scripts/requirements-fixtures.txt scripts/generate-fixtures.py
```

The original generation environment was Python 3.12.13, NumPy 2.5.4, Numba
0.68.0 and llvmlite 0.50.0. The dependency file pins the exact upstream source
commit and Python dependencies. Compressed bytes may vary with system zlib,
but numerical values and their expected representations remain deterministic.

`expected.json` records provenance, file SHA-256 checksums, metadata, statistics,
summary and zoom records, sparse chromosome signals, and deterministic queries
(seed 271828). Its signal values come exclusively from the independent
`format_reference.py` implementation. The generator checks **every base of every
track** against Python's `FigWigReader(verify=True)` before writing the oracle.
No JavaScript decoder participates in generation. `NaN`, infinities and negative
zero have explicit string representations; numeric values use JSON numbers.
All represented integer values are within JavaScript's exact integer range.

The four original toy fixtures have identical genomic signals; appended and
merged files share a second signal dataset with an added `late` track. The
oracle deduplicates these signals and omits implicit zero entries. Its per-file
metadata and index expectations remain distinct.

| File               | Layout and purpose                                                    |
| ------------------ | --------------------------------------------------------------------- |
| `zlib.fw`          | Position order, zlib and stored chunks, several runs per group, zooms |
| `stored.fw`        | Position order, uncompressed, no zooms                                |
| `tracks.fw`        | Track order, uncompressed blocks                                      |
| `tracks_zlib.fw`   | Track order, compressed blocks                                        |
| `appended.fw`      | Appended track; historical tables/index remain as unused bytes        |
| `merged.fw`        | Merged equivalent; historical structures removed                      |
| `blocks.fw`        | Multiple blocks on a 200 kb chromosome; implicit-one block            |
| `nan_positions.fw` | Dense missing tiles, measured zeros, and unwritten bases              |
| `nan_tracks.fw`    | The same missing/zero signals in track order                          |

Together they exercise dense, sparse, matrix and runs chunks, element codes
0–8 (uint8/16/32, int8/16/32, float32, implicit one and float64), missing values,
chromosome edges, heterogeneous group values, stored chunks inside a compressed
file, summaries and zoom levels. The toy files contain 1,215 tracks, most empty;
that is deliberate coverage of matrix chunks with very sparse track presence.

Tile summaries omit NaNs and round each tile sum to float32. Zoom records sum
those float32 tile sums into float64 values. Therefore summary values are tested
against the Python summary oracle rather than an assumed exact full-resolution
sum, and cannot by themselves provide missing-aware mean denominators.

## Optional summary restart fixtures

The separate `summary_positions.fw` / `summary_positions_legacy.fw` and
`summary_tracks.fw` / `summary_tracks_legacy.fw` pairs contain identical signals
with the writer flag on/off (32 KiB decoded window target and 2,048-bin
cap). They leave the original nine fixtures
and `expected.json` unchanged. Nine tracks include explicit NaNs, measured and
implicit zeros, cancelling sums, a raw float64 precision case and a truly
unwritten track. Three chromosomes cover an empty window/chromosome, partial
ends and storage windows containing bins from adjacent chromosomes.

The writer is pinned to upstream main at
[`dc99952f9512e7385d9f81ba8cf75a2b328b4865`](https://github.com/jmschrei/figwig/tree/dc99952f9512e7385d9f81ba8cf75a2b328b4865),
which includes the merged regional summary index. Its binary layout is specified
in [`docs/format.rst`](https://github.com/jmschrei/figwig/blob/dc99952f9512e7385d9f81ba8cf75a2b328b4865/docs/format.rst#the-regional-summary-index)
and `docs/figwig.ksy`.

Generate the pairs using the dependency versions above and a clean writer
checkout at that revision:

```sh
python scripts/generate-fixtures.py --summary-upstream /absolute/path/to/figwig
```

`summary-expected.json` records file/data hashes, exact independent regional
summary expectations, level locations and writer source provenance. The snapshot
pins the writer revision, relevant source/spec hashes and tracked patch hash.
Regeneration refuses a changed source
snapshot unless `--update-source-snapshot` explicitly accepts it after review.
The pinned upstream commit retains the source snapshot.

The generator reads every raw base and stored summary through the unchanged
independent v1 specification reader and Python `FigWigReader(verify=True)`,
checks on/off summary bytes, and validates indexed fragments through the
independent upstream `tests/summary_reference.py`. No JavaScript decoder supplies
expected values. The smaller track-order zoom streams deliberately exercise
legacy fallback; position order also exercises indexed zooms.

## View index

`view.fw`, `view.fw.fwi` and `view-expected.json` use the separate
[0.4.0 writer and independent reader](https://github.com/jmschrei/figwig/tree/43438be93ec3dbed243060b64f8a5ba6b2a7af37).
The generator checks the raw regions against Python and records all three
summary levels from `tests/view_reference.py`. From this repository, with
a clean upstream checkout at that revision, run

```sh
uv sync --project "$UPSTREAM" --frozen --python 3.12 --no-dev
"$UPSTREAM/.venv/bin/python" scripts/generate-fixtures.py --view-upstream "$UPSTREAM"
```

The same command regenerates the sparse view matrix and `view-sparse.json`.
Keep the original v1 and regional summary oracles at their separate pins.

| File pair (.fw and .fw.fwi) | Seed | Tile size | Finest view width | Compression |
| --------------------------- | ---: | --------: | ----------------: | ----------- |
| `view-sparse-1024`          |  301 |        16 |             1,024 | zlib        |
| `view-sparse-2048`          |  302 |        32 |             2,048 | none        |
| `view-sparse-4096`          |  303 |     4,096 |             4,096 | zlib        |

Each file mixes uint32, int16, float32 and float64 signals in two groups.
On the long chromosome each track has a different set of populated positions.
The chromosome crosses a fine page boundary and ends in a partial bin. A short chromosome includes an all-NaN track and a negative-only track.
A third chromosome is unwritten.

The generator compares every raw base with the writer inputs, Python's
`FigWigReader(verify=True)` and the upstream view reference reader. For all
three levels it independently reduces the raw bases with NumPy. Counts must
match exactly. Sums, maxima and negative minima use the upstream display
tolerance (relative 2⁻⁸, absolute 10⁻⁹) because the index rounds values
and can omit nonnegative minima.

The JSON records file hashes, sparse raw positions and values, and per-level
bins keyed by chromosome-relative bin number. Each stored tuple contains the
sum, valid count, minimum and maximum. Omitted bins contain only valid zeros.
`npm test -- test/conformance/view.test.ts` checks the committed data offline,
including seeded regional queries against those same Python expectations.
