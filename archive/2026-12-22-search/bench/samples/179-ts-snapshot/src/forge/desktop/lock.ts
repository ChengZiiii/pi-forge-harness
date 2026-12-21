import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

/** Persistent desktop claim: never steal a claim after a crash or unknown result. */
let sqliteCtor: typeof DatabaseSyncType | undefined;
function getDatabaseSync(): typeof DatabaseSyncType {
  if (!sqliteCtor) sqliteCtor = (createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType }).DatabaseSync;
  return sqliteCtor;
}

export class DesktopLock {
  private db: DatabaseSyncType;
  constructor(filename: string) {
    mkdirSync(dirname(filename), { recursive: true });
    this.db = new (getDatabaseSync())(filename);
    this.db.exec("PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS desktop_lock(id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL); CREATE TABLE IF NOT EXISTS desktop_epoch(id INTEGER PRIMARY KEY CHECK(id=1), epoch INTEGER NOT NULL); INSERT OR IGNORE INTO desktop_epoch VALUES(1,0)");
  }
  acquire(): { token: string; epoch: number } {
    const token = randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO desktop_lock VALUES(1,?)").run(token);
      const row = this.db.prepare("SELECT epoch FROM desktop_epoch WHERE id=1").get() as { epoch: number };
      this.db.exec("COMMIT");
      return { token, epoch: Number(row.epoch) };
    } catch (e) { this.db.exec("ROLLBACK"); throw new Error(`desktop unavailable or unresolved prior operation; desktop operations including capture are blocked. Reconcile independently before any manual recovery; do not retry input: ${String(e)}`); }
  }
  release(token: string): number {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.db.prepare("DELETE FROM desktop_lock WHERE id=1 AND owner=?").run(token).changes !== 1) throw new Error("desktop claim lost");
      this.db.exec("UPDATE desktop_epoch SET epoch=epoch+1 WHERE id=1");
      const row = this.db.prepare("SELECT epoch FROM desktop_epoch WHERE id=1").get() as { epoch: number };
      this.db.exec("COMMIT");
      return Number(row.epoch);
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
  close(): void { this.db.close(); }
}
