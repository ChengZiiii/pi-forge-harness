# Pi Forge

Pi Forge 0.1.0 is a Pi 1.10.0 extension for plan, goal, crew and swarm workflows, worker pools, bounded checks and search, and desktop tools. It is not an upstream Orchestrator release. The extension derives from `@groeponline/pi-agent-orchestrator` 0.19.1; see LICENSE and THIRD_PARTY_NOTICES for attribution.

Install the published package with the Pi CLI:

```text
pi install npm:pi-forge-harness@0.1.0
```

To remove it, run `pi remove npm:pi-forge-harness@0.1.0`, restart Pi, and check that the extension commands and skill are gone. Do not install a second copy alongside the first.

The Pi extension entry is `dist/index.js`. Use `/agents` for the dashboard and `/forge-pool` for role configuration (both entries share the same role list; roles are created with a keyboard-only wizard: tools → model → thinking level → skills → preview → atomic save, with zero model calls during configuration). Workflow commands are `/plan`, `/goal`, `/crew`, and `/swarm`; `/plan` approval only authorizes — dispatch requires an explicit approve-run, `/crew` and `/swarm` support pause/resume/stop and show queue, wave/dependency and Goal state in a panel that mirrors the SQLite ledger. Role edits detect external file changes and never overwrite them silently; a failed role reload is reported as a warning, not success. The package includes `skills/computer-use/SKILL.md`; `computer_status` reports whether a driver is available. Skill discovery does not mean desktop input has been verified.

Run `npm run typecheck`, `npm test`, and `npm run build` during development. The default test command uses retries and does not run all standalone checks; the no-retry acceptance suite is in `docs/forge-integration-design.md` §20. On the target Windows host, run `node tests/offline/package.mjs` after building to pack and test local installation, restart, removal, and restart in an isolated Pi home. The archive bundles `croner`; Pi supplies TypeBox. Do not copy development dependencies into the extracted package.

Keep the extracted directory in place until removal. To roll back a local directory installation, stop new work, resolve any outstanding writes, run `pi remove <installed-directory>` in the same Pi environment, restart Pi and check that the extension commands and skill are gone. Preserve the ledger and worker sessions for recovery. Do not install a second copy alongside the first. A successful pack is not production acceptance.

## Preview bundle and known gaps

`artifacts/Pi-Forge-Preview/` is a portable unpacked preview for local trial; `artifacts/Pi-Forge-Preview.zip` is the delivery archive. The launcher `Pi-Forge.cmd` starts Pi with `--no-extensions` and explicitly loads `package/dist/index.js` plus the bundled `computer-use` skill, so it does not edit the main Pi configuration or install a second copy. To roll back the preview, stop Pi started from the launcher and delete the extracted preview directory and ZIP; no global installation or main configuration change is involved. The preview package is version `0.1.0`.

Verified in isolated temporary homes with Pi and SDK 1.10.0 and a scripted local/loopback provider (zero real model tokens): the 12 Plan x mode x Goal combinations, workflow RPC flows, pool configuration, scoped parallel writes, search/tools checks, the real Pi TUI `/agents` dashboard (running/queued list, multi-select swarm section, conversation viewer, steering, queue/running cancellation, reload cleanup), a real cua-driver smoke run on a self-owned test window, desktop fake-driver safety tests, and Paseo 0.21.3 adapter conversion. The preview ZIP's isolated RPC launch was checked for its nine extension commands and `computer-use` skill. Archive integrity and release hashes are recorded in `openspec/changes/archive/2026-12-17-migrate-forge-to-pi/tasks.md`.

The self-owned test-window smoke now also checks model image input, zoom coordinates and ledger redaction. Paseo daemon/GUI reconnect, Worker cards and Paseo approval round-trip acceptance are owned by the user. The npm package `pi-forge-harness@0.1.0` has been published and its isolated official install/restart/remove flow verified; user restart confirmation remains the final release gate. Do not connect to the production Paseo daemon or claim mock tests cover those gaps. Provenance and legacy-entry review are recorded in `docs/migration-audit.md` and `docs/legacy-entry-mapping.md` (development tree; not shipped in the package).

Rerun local checks with `npm run build`, `npm test`, `node tests/offline/package.mjs`, and the standalone offline scripts under `tests/offline/` you need. Desktop smoke: `node tests/offline/desktop-real.mjs` requires the locally installed cua-driver and opens only its own temporary test window. Paseo adapter checks: `node tests/paseo/adapter-e2e.cjs` (no daemon is started).
