---
'@rexxars/bundle-stats': patch
---

Discard tracked file changes when the action switches revisions, so builds that rewrite package.json do not block the comparison.
