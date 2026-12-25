"""Generate view-index fixtures with the pinned writer and specification reader."""
import hashlib
import json
import subprocess
import sys
from pathlib import Path

import numpy as np

source = Path(sys.argv[1]).resolve()
revision = "43438be93ec3dbed243060b64f8a5ba6b2a7af37"
assert subprocess.check_output(["git", "-C", source, "rev-parse", "HEAD"],
                               text=True).strip() == revision
subprocess.run(["git", "-C", source, "diff", "--quiet", "HEAD", "--",
                "figwig", "tests"], check=True)
sys.path.insert(0, str(source))
from figwig import FigWigWriter, FigWigReader
from figwig.view_index import _write_view_index
from tests.view_reference import View

root = Path(__file__).resolve().parents[1] / "test/fixtures"
path = root / "view.fw"
length = 2**20 + 333
groups = [["x", "y"], ["z"]]
tracks = [dict(name=name, dtype="float32") for name in "xyz"]
values = np.random.default_rng(42).normal(size=(1, 3, 16384)).astype("f4")
values[0, 0, :1024] = np.nan
values[0, 0, 1024:2048] = 3
values[0, 0, 1024] = np.nan
values[0, 2] = 1
with FigWigWriter(str(path), {"chr1": length, "empty": 700}, tracks,
                  tile=16384, groups=groups, zooms=2, n_jobs=1) as writer:
    for i, group in enumerate(groups):
        block = values[:, :2] if i == 0 else values[:, 2:]
        writer.write("chr1", [0], block, tracks=group)
        writer.write("chr1", [2**20], block[:, :, -333:], tracks=group)
_write_view_index(str(path))
data = path.read_bytes()
index = Path(str(path) + ".fwi").read_bytes()
reader = FigWigReader(str(path))
expected = []
for i, group in enumerate(groups):
    view = View(lambda p, n: index[p:p+n], lambda p, n: data[p:p+n], i)
    assert view.bin_size(0) == 1024
    for start, end in [(0, 16384), (2**20, length)]:
        raw = reader.read(["chr1"], [start], end-start, tracks=group)[0]
        np.testing.assert_equal(view.bases("chr1", start, end), raw)
    for level in range(3):
        for start, end in [(0, 16384), (2**20, length)]:
            first, bins = view.bins("chr1", start, end, level)
            expected.append(dict(group=i, level=level, first=int(first),
                                 **{k: v.tolist() for k, v in bins._asdict().items()}))
(root / "view-expected.json").write_text(json.dumps(expected, indent=2) + "\n")


def check_bins(raw, bins, width):
    """Independently reduce float64 bases, including the final partial bin."""
    starts = np.arange(0, raw.shape[1], width)
    valid = ~np.isnan(raw)
    counts = np.add.reduceat(valid, starts, axis=1)
    np.testing.assert_array_equal(bins.counts, counts)
    sums = np.add.reduceat(np.where(valid, raw, 0), starts, axis=1)
    minima = np.fmin.reduceat(raw, starts, axis=1)
    maxima = np.fmax.reduceat(raw, starts, axis=1)
    # Upstream test_bins_hold_what_their_bases_do uses this display tolerance.
    # A page may omit all minima when none is negative.
    near = dict(rtol=2**-8, atol=1e-9)
    np.testing.assert_allclose(bins.sums, sums, **near)
    np.testing.assert_allclose(bins.maxima, np.nan_to_num(maxima), **near)
    np.testing.assert_allclose(np.minimum(bins.minima, 0),
                               np.minimum(np.nan_to_num(minima), 0), **near)


def sparse_case(width, tile, compression, seed):
    rng = np.random.default_rng(seed)
    boundary = width * 1024
    chroms = {"tiny": 17, "long": boundary + 313, "empty": 77}
    dtypes = {"depth": "uint32", "signed": "int16", "mask": "float32", "wide": "float64"}
    groups = [["depth", "signed"], ["mask", "wide"]]
    tracks = [dict(name=name, dtype=dtype) for name, dtype in dtypes.items()]
    written = {}
    path = root / f"view-sparse-{width}.fw"
    with FigWigWriter(str(path), chroms, tracks, tile=tile, groups=groups,
                      level=compression, n_jobs=1) as writer:
        for chrom in ("tiny", "long"):
            n = chroms[chrom]
            if chrom == "tiny":
                positions = np.arange(n)
            else:
                positions = np.unique(np.r_[0, width-1, width, boundary-1, boundary,
                                            n-1, rng.integers(1, boundary, 48)])
            k = len(positions)
            values = np.array([rng.integers(1, 2**32, k), rng.integers(-30000, 30000, k),
                               rng.normal(size=k).astype("f4"), rng.normal(size=k)])
            values[0, 0] = 2**24 + 1
            values[2, ::3] = np.nan
            if chrom == "tiny":
                values[2] = np.nan
                values[3] = -np.abs(values[3])
            else:
                # Distinct sparse masks within each group. Keep the depth anchors
                # and the forced positions at the bin, page and chromosome ends.
                interior = np.flatnonzero((positions > width) & (positions < boundary-1))
                values[1, interior[::2]] = 0
                values[2, interior[1::4]] = 0
                values[3, interior[::3]] = 0
            written[chrom] = (positions, values)
            ids, columns = np.nonzero(values)
            writer.write_sparse(chrom, positions[columns], ids, values[ids, columns])
    _write_view_index(str(path))
    data = path.read_bytes()
    index = Path(str(path) + ".fwi").read_bytes()
    reader = FigWigReader(str(path), verify=True)
    signals = {chrom: {} for chrom in chroms}
    for g, group in enumerate(groups):
        view = View(lambda p, n: index[p:p+n], lambda p, n: data[p:p+n], g)
        assert view.bin_size(0) == width
        for chrom, n in chroms.items():
            raw = reader.read([chrom], [0], n, tracks=group, dtype="float64")[0]
            np.testing.assert_equal(view.bases(chrom, 0, n), raw)
            for name, row in zip(group, raw):
                live = np.flatnonzero(row)
                if chrom in written:
                    positions, values = written[chrom]
                    original = values[list(dtypes).index(name)]
                    np.testing.assert_array_equal(live, positions[original != 0])
                    np.testing.assert_equal(row[positions], original)
                else:
                    assert not len(live)
                signals[chrom][name] = dict(
                    positions=live.tolist(),
                    values=["NaN" if np.isnan(v) else v for v in row[live].tolist()],
                    levels=[])
            for level in range(3):
                size = view.bin_size(level)
                first, bins = view.bins(chrom, 0, n, level)
                assert first == 0
                check_bins(raw, bins, size)
                widths = np.minimum(size, n - np.arange(0, n, size))
                for i, name in enumerate(group):
                    # Only omit bins identical to an implicit stretch of zeros.
                    live = np.flatnonzero((bins.counts[i] != widths) | (bins.sums[i] != 0)
                                          | (bins.minima[i] != 0) | (bins.maxima[i] != 0))
                    signals[chrom][name]["levels"].append({
                        int(j): [float(bins.sums[i, j]), int(bins.counts[i, j]),
                                 float(bins.minima[i, j]), float(bins.maxima[i, j])]
                        for j in live})
    return dict(width=width, tile=tile, seed=seed, dtypes=dtypes, chroms=chroms, signals=signals,
                sha256=[hashlib.sha256(b).hexdigest() for b in (data, index)])


cases = [sparse_case(1024, 16, 6, 301), sparse_case(2048, 32, 0, 302),
         sparse_case(4096, 4096, 6, 303)]
(root / "view-sparse.json").write_text(json.dumps(
    dict(revision=revision, cases=cases), allow_nan=False, separators=(",", ":")) + "\n")
