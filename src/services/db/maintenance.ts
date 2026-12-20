import { invoke } from "@tauri-apps/api/core";
import { createBackgroundChecker } from "../backgroundCheckers";
import { getSetting, setSetting, deleteSetting } from "./settings";
import { getCurrentUnixTimestamp } from "@/utils/timestamp";

export interface DbStats {
  file_size_bytes: number;
  page_count: number;
  page_size: number;
  freelist_count: number;
  freelist_bytes: number;
}

export interface DbVacuumResult {
  file_size_before_bytes: number;
  file_size_after_bytes: number;
}

const LAST_OPTIMIZE_KEY = "db_maintenance_last_optimize_at";
const LAST_VACUUM_KEY = "db_maintenance_last_vacuum_at";
const OPTIMIZE_EVERY_SECONDS = 24 * 60 * 60; // once a day is plenty for PRAGMA optimize
const LAST_CACHE_SWEEP_KEY = "attachment_cache_last_sweep_at";
const CACHE_SWEEP_EVERY_SECONDS = 24 * 60 * 60;

export async function getDbStats(): Promise<DbStats> {
  return invoke<DbStats>("db_get_stats");
}

/** Cheap, safe to run anytime — refreshes the query planner's statistics. */
export async function runDbOptimize(): Promise<void> {
  await invoke("db_run_optimize");
  await setSetting(LAST_OPTIMIZE_KEY, String(getCurrentUnixTimestamp()));
}

/**
 * Rebuilds the DB file to reclaim disk space. Holds a write lock for the
 * duration and needs headroom on disk, so this is only ever called from an
 * explicit user action in Settings — never from the background checker.
 */
export async function runDbVacuum(): Promise<DbVacuumResult> {
  const result = await invoke<DbVacuumResult>("db_run_vacuum");
  const now = String(getCurrentUnixTimestamp());
  await setSetting(LAST_VACUUM_KEY, now);
  await setSetting(LAST_OPTIMIZE_KEY, now);
  // VACUUM may renumber messages.rowid (composite PK): the participants indexer's
  // rowid cursor would then sit above the new max. Re-index (idempotent).
  await setSetting("participants_index_cursor", "0");
  await deleteSetting("participants_index_backfill_done");
  return result;
}

export async function getLastOptimizeAt(): Promise<number | null> {
  const value = await getSetting(LAST_OPTIMIZE_KEY);
  return value ? Number(value) : null;
}

export async function getLastVacuumAt(): Promise<number | null> {
  const value = await getSetting(LAST_VACUUM_KEY);
  return value ? Number(value) : null;
}

/**
 * Runs `PRAGMA optimize` at most once a day. Checked every hour rather than
 * scheduled once at startup so a long-running session still gets refreshed
 * planner stats without depending on a restart.
 */
async function checkOptimizeDue(): Promise<void> {
  const lastRun = await getLastOptimizeAt();
  const now = getCurrentUnixTimestamp();
  if (lastRun && now - lastRun < OPTIMIZE_EVERY_SECONDS) return;
  await runDbOptimize();
}

/**
 * Once a day, removes attachment-cache files no attachment row points to any
 * more (Rust `sweep_attachment_cache_orphans`). Rows disappear by many routes
 * and none removes the file, while the LRU eviction only walks rows: orphans
 * had grown to 3.3 GB of a 3.7 GB cache. Recorded only on success, so a failed
 * sweep is retried at the next hourly check.
 */
export async function sweepAttachmentCacheIfDue(): Promise<void> {
  const lastRun = await getSetting(LAST_CACHE_SWEEP_KEY);
  const now = getCurrentUnixTimestamp();
  if (lastRun && now - Number(lastRun) < CACHE_SWEEP_EVERY_SECONDS) return;
  const { removed, freedBytes } = await invoke<{ removed: number; freedBytes: number }>(
    "sweep_attachment_cache_orphans",
  );
  await setSetting(LAST_CACHE_SWEEP_KEY, String(now));
  if (removed > 0) {
    console.info(`[cache-sweep] removed ${removed} orphaned cache entries (${Math.round(freedBytes / 1_048_576)} MB)`);
  }
}

async function runMaintenance(): Promise<void> {
  // Independent tasks: one failing must not skip the other.
  const results = await Promise.allSettled([checkOptimizeDue(), sweepAttachmentCacheIfDue()]);
  for (const r of results) {
    if (r.status === "rejected") console.warn("[DbMaintenance] task failed:", r.reason);
  }
}

const dbMaintenanceChecker = createBackgroundChecker(
  "DbMaintenance",
  runMaintenance,
  60 * 60 * 1000, // check hourly; optimize and cache sweep are throttled to once/day above
);
export const startDbMaintenanceChecker = dbMaintenanceChecker.start;
export const stopDbMaintenanceChecker = dbMaintenanceChecker.stop;
