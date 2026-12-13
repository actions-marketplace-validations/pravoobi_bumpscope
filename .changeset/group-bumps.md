---
"bumpscope": minor
---

Libraries released together now give one finding instead of one per package: package-level findings with the same rule and severity are grouped by npm scope and bump (`@angular/*` 17 → 18), unscoped transitive changes by the direct package that brings them in (`21 packages via @gitbeaker/rest`), or by named `grouping.groups` in the config (needed for unscoped packages such as react + react-dom). Findings about a specific symbol, prop or peer range are never grouped. Grouped findings list their members in the new optional `packages` field of the JSON report.
