/**
 * Master-switch entry point.
 *
 * `PI_FORGE_ENABLED=0` must perform zero registrations and must not load
 * SQLite databases (no ledger files, schedules, or driver probes), and must
 * not create any harness core instance (main controller or Worker core):
 * the factory returns before registering anything when disabled. SQLite itself
 * is loaded lazily on first database access.
 *
 * When enabled, the main harness singleton inside `extension-main` guarantees
 * exactly one main-controller core per host: repeated loads of this entry
 * (duplicate extension registration, host reload of the module graph) receive
 * the existing runtime with `created=false` and perform zero registrations.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ForgeRuntime } from "./forge/runtime.js";
import main from "./extension-main.js";

export default async function (pi: ExtensionAPI) {
  if (!ForgeRuntime.enabled()) return;
  await main(pi);
}
