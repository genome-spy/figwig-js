---
'@genome-spy/figwig': minor
---

Support optional .fwi view indexes and scale-aware features.

**Breaking changes** in `getFeatures()` and `getFeaturesMulti()`

- `basesPerSpan` now hints at resolution. Features can extend beyond the query or fall back to individual bases. Use `getBins()` or `getBinsMulti()` with `binSize` for exact boundaries.
- Scores are means, with `missing: 'omit'` by default. Pass `missing: 'propagate'` for the previous NaN policy. Move `aggregation` and `useSummaries` to the bin APIs. Feature queries select summaries automatically when given a resolution hint.
