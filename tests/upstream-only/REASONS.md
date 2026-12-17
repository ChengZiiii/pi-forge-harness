# Retained upstream-only tests

These original test files are retained verbatim outside the root Vitest include (`test/**/*.test.ts`). They target upstream repository infrastructure, not Forge runtime behavior. They are not a passing Forge test suite and need the upstream checkout and fixtures to run.

- `linear-github-sync.test.ts` — upstream Linear/GitHub issue and pull-request synchronization automation.
- `link-media-assets.test.ts` — upstream showcase media checkout and linking helper.
- `showcase-cast.test.ts` — upstream showcase recording and video composition tooling.
- `terminal-layout.test.ts` — Remotion showcase layout, not the Forge terminal UI.
- `overdrive-lint.test.ts` — upstream repository-only lint detectors and their catalogue.
- `node-runtime-workflows.test.ts` — upstream GitHub Actions runtime selection and CI gate wiring. Forge Node engine and lock consistency are tested separately.
- `release-recovery.test.ts` — upstream public npm/GitHub release recovery helper.
- `release-finalize-exec.test.ts` — upstream release workflow, public npm release and GitHub tag/manifest helpers.
- `release-transaction.test.ts` — upstream 0.19 release transaction, notes and policy.
- `release-verification.test.ts` — mixed upstream release, CI and package expectations retained intact for provenance. Forge-specific private distribution, version, license, entry and packaged contents are tested separately in the active root suite.

`dev-runner.test.ts` remains active: it includes Pi extension startup and build freshness behavior, and has not been established as entirely non-product.
