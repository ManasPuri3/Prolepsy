/**
 * lock.ts — simple file-based job lock for ingestion scripts.
 *
 * Each job writes a JSON lock file at the project root while it runs and
 * deletes it on exit. check-seed-status.ts reads these files to report
 * whether a job is running, stale, or idle.
 */

import { existsSync, readFileSync, writeFileSync, unlinkSync } from "fs";
import { resolve } from "path";

export type LockData = {
  job:       string;
  pid:       number;
  startedAt: string;  // ISO 8601
};

export const STALE_HOURS = 6;

function lockFilePath(job: string): string {
  return resolve(`.${job}.lock`);
}

/** Write a lock file for the given job. Call at the top of main(). */
export function acquireLock(job: string): void {
  writeFileSync(lockFilePath(job), JSON.stringify(
    { job, pid: process.pid, startedAt: new Date().toISOString() },
    null, 2,
  ) + "\n");
}

/**
 * Delete the lock file. Safe to call even if the file is already gone.
 * Register via process.on('exit', ...) so it fires on process.exit() too.
 */
export function releaseLock(job: string): void {
  try { unlinkSync(lockFilePath(job)); } catch { /* already removed */ }
}

/** Read and parse the lock file. Returns null if absent or unreadable. */
export function readLock(job: string): LockData | null {
  const p = lockFilePath(job);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, "utf8")) as LockData; } catch { return null; }
}

/** True if the lock is older than STALE_HOURS — likely a crashed process. */
export function isLockStale(lock: LockData): boolean {
  return Date.now() - new Date(lock.startedAt).getTime() > STALE_HOURS * 3_600_000;
}
