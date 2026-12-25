---
'@genome-spy/figwig': minor
---

Discover native view-index resolutions with `getViewLevels()` and request them with `summarySource: 'view'` in `getBins()` or `getBinsMulti()` for missing-aware summaries and per-bin extrema.

**Breaking TypeScript change** — Add a `'view'` case to exhaustive checks of `BinsResult.source`. Existing queries only return the new value when you opt into view summaries.
