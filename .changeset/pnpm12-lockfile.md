---
"bumpscope": patch
---

Read `pnpm-lock.yaml` files written by pnpm 11+/12, which start with a document recording pnpm itself; they used to fail with "multiple documents" and fall back to `package.json` ranges. `engines` now states the real minimum (`^22.22.3 || ^24.15.0 || >=26.0.0`, set by `@angular/compiler` and `pacote`), and the ACP SDK accepts any `^2.12.1`.
