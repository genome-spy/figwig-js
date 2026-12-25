"""Generate view-index fixtures with the pinned writer and specification reader."""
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
