---
'@genome-spy/figwig': minor
---

`getBins()` and `getBinsMulti()` now combine view summaries for integer multiples of native widths. Aligned queries with `summarySource: 'view'` that previously fell back to raw values may now return `source: 'view'` and different scores from rounded display sums. For raw-derived results, omit `summarySource` and leave `useSummaries` and `requireSummaries` disabled.
