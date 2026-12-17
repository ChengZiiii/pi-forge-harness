/**
 * Master-switch entry point.
 *
 * `PI_FORGE_ENABLED=0` must perform zero registrations and must not load
 * SQLite databases (no ledger files, schedules, or driver probes).
 * The factory returns before registering anything when disabled; SQLite itself
 * is loaded lazily on first database access.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ForgeRuntime } from "./forge/runtime.js";
import main from "./extension-main.js";

export default async function (pi: ExtensionAPI) {
  if (!ForgeRuntime.enabled()) return;
  await main(pi);
}
