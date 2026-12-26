---
'@rexxars/bundle-stats': patch
---

Recognize ESM syntax in `.js` and `.jsx` entries when the package omits `type` in `package.json`. This lets bundle-stats measure ESM exports from packages that also ship CommonJS.
