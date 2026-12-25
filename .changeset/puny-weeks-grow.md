---
'@genome-spy/figwig': minor
---

**Breaking change** — Rename `chromosome` to `refName` in region objects passed to all `*Multi()` methods and in `getValues*()` and `getBins*()` results. For example, pass `{ refName: 'chr1', start: 0, end: 100 }` and read `result.refName`. Single-region positional arguments and `header.chromosomes` are unchanged.
