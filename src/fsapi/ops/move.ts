// fsapi/ops/move.ts — move (cut-paste): try `rename` first, fall back to
// copy-then-delete on `EXDEV`. This is Phase 5b's file, and it is the one
// that can destroy the user's data, so read this comment in full before
// touching it.
//
// ── Hazard 1: `rename` silently overwrites ──
//
// Verified on this machine: `fsp.rename(a, b)` destroys an existing file at
// `b` with no error at all, and only complains (`ENOTEMPTY`) when `b` is a
// non-empty directory. That means `moveAll` below must NEVER be handed a
// `destName` that collides with something already at `destDir` — by the
// time this file sees a job, `ops/queue.ts`'s `runCutJob` has already run
// every source through `uniqueName()` (`ops/conflict.ts`) against a
// `readdir` of the destination, exactly as it does for the copy path in
// `runPasteJob`. As a backstop, `moveAll` also `lstat`s the destination
// immediately before `rename` and refuses anything but ENOENT. That catches
// a name that landed after the `readdir` snapshot, and one that
// `uniqueName`'s case-sensitive compare missed on a case-insensitive
// filesystem (`README` vs `readme`). A tiny TOCTOU window remains between
// the `lstat` and the `rename`: Node exposes no exclusive rename.
//
// ── Hazard 2: delete-after-copy must be structural, not a comment ──
//
// On `EXDEV` (confirmed as errno -18 when crossing filesystems on this
// machine), `moveAll` falls back to `copyAll` (the same engine
// `ops/copy.ts` uses for paste) followed by `removeCopied()` below.
// The source is deleted ONLY when `copyAll`'s returned `copiedSources`
// includes it — never based on a separately-tracked "did it work?" flag.
// `copyAll` already guarantees a job lands in `copiedSources` only when its
// *entire* subtree copied with zero errors, never partially credited (see
// copy.ts's file header), so a mid-copy failure or an abort produces a
// `copiedSources` that simply omits the affected source, and this file
// deletes nothing for it. That is what makes "a mid-copy failure during a
// cut deletes zero sources" true by construction rather than by discipline.
//
// The deletion itself walks `copyAll`'s `copiedEntries`, never the live
// tree: a file created in the source while the copy ran was not copied, so
// it must not be deleted. Directories go through a non-recursive `rmdir`,
// which refuses (ENOTEMPTY) if anything like that is left inside.

import { rename as fsRename, lstat, rmdir, unlink } from "node:fs/promises";
import { join, sep } from "node:path";
import {
  type CopiedEntry,
  type CopyError,
  type CopyProgress,
  copyAll,
} from "./copy.ts";

export type MoveJob = {
  /** Absolute path to the file/dir/symlink being moved. */
  src: string;
  /** Final basename in the destination directory — already conflict-resolved. */
  destName: string;
};

/** Signature of `node:fs/promises`'s `rename`. Real code never overrides
 * this; tests inject a stub that always throws `EXDEV` so the copy+delete
 * fallback can be exercised for real, without a second filesystem — see the
 * "Testing EXDEV" note in the plan. */
export type RenameFn = (src: string, dest: string) => Promise<void>;

export type MoveOptions = {
  destDir: string;
  signal?: AbortSignal;
  onProgress?: (progress: CopyProgress) => void;
  /** Test-only injection point — see `RenameFn` above. Defaults to the real
   * `fs.promises.rename`. */
  renameFn?: RenameFn;
  /** Test-only overrides, forwarded to `copyAll`'s EXDEV fallback — see
   * copy.ts's `CopyOptions` for what these do. */
  streamThresholdBytes?: number;
  streamChunkBytes?: number;
};

export type MoveOutcome = {
  /** `job.src` values that ended up fully at `destDir/destName` — whether
   * by a same-device rename or a verified copy-then-delete. A source that
   * copied but whose original could not then be deleted (see below) is
   * deliberately NOT included here: it still exists, so it was not moved. */
  movedSources: string[];
  errors: CopyError[];
  cancelled: boolean;
};

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function hasCode(err: unknown, ...codes: string[]): boolean {
  const code = err instanceof Error && (err as NodeJS.ErrnoException).code;
  return typeof code === "string" && codes.includes(code);
}

const CHANGED_MESSAGE =
  "copied but could not remove source (changed during move)";

/**
 * Delete exactly `entries`, children before parents. A file or symlink that
 * no longer matches what was planned is kept and reported, as is a directory
 * holding something that was never copied. Returns one error per thing kept;
 * ancestors that are non-empty only because of it are not reported again.
 */
async function removeCopied(entries: CopiedEntry[]): Promise<CopyError[]> {
  const errors: CopyError[] = [];
  for (const entry of entries.toReversed()) {
    const path = entry.absSrc;
    try {
      if (entry.kind === "dir") {
        await rmdir(path);
        continue;
      }
      const st = await lstat(path);
      const unchanged =
        st.mtimeMs === entry.mtimeMs &&
        (entry.kind === "file"
          ? st.isFile() && st.size === entry.size
          : st.isSymbolicLink());
      if (unchanged) await unlink(path);
      else errors.push({ path, message: CHANGED_MESSAGE });
    } catch (err) {
      if (hasCode(err, "ENOENT")) continue; // already gone
      if (hasCode(err, "ENOTEMPTY", "EEXIST")) {
        if (!errors.some((e) => e.path.startsWith(path + sep))) {
          errors.push({ path, message: CHANGED_MESSAGE });
        }
        continue;
      }
      errors.push({
        path,
        message: `copied but failed to remove source: ${errorMessage(err)}`,
      });
    }
  }
  return errors;
}

/** Throws unless nothing at all (not even a dangling symlink) is at `path`. */
async function assertVacant(path: string): Promise<void> {
  try {
    await lstat(path);
  } catch (err) {
    if (hasCode(err, "ENOENT")) return;
    throw err;
  }
  throw new Error(`destination already exists: ${path}`);
}

/**
 * Move every `job` into `opts.destDir`. Each job is tried as a same-device
 * `rename` first (instant, no progress needed); only on `EXDEV` does it fall
 * back to `copyAll` + `removeCopied()` for that one job. Every job is independent,
 * same as `copyAll`'s batch: one job's `EXDEV`/copy/delete failure does not
 * stop the rest of the batch from being attempted, matching the plan's "one
 * bad target doesn't block the rest of a multi-select paste."
 */
export async function moveAll(
  jobs: MoveJob[],
  opts: MoveOptions,
): Promise<MoveOutcome> {
  const { destDir, signal, onProgress } = opts;
  const renameFn = opts.renameFn ?? fsRename;

  const errors: CopyError[] = [];
  const movedSources: string[] = [];
  let done = 0;

  for (const job of jobs) {
    if (signal?.aborted) return { movedSources, errors, cancelled: true };
    const destPath = join(destDir, job.destName);

    try {
      await assertVacant(destPath);
      await renameFn(job.src, destPath);
      movedSources.push(job.src);
      done++;
      onProgress?.({
        done,
        total: jobs.length,
        currentPath: job.src,
        bytesDone: 0,
        bytesTotal: 0,
      });
      continue;
    } catch (err) {
      if (!hasCode(err, "EXDEV")) {
        errors.push({ path: job.src, message: errorMessage(err) });
        done++;
        continue;
      }
      // EXDEV: cross-device. Fall through to the copy+delete fallback
      // below — see the file header's "Hazard 2".
    }

    const copyOutcome = await copyAll(
      [{ src: job.src, destName: job.destName }],
      {
        destDir,
        signal,
        onProgress,
        preserveSetid: true,
        streamThresholdBytes: opts.streamThresholdBytes,
        streamChunkBytes: opts.streamChunkBytes,
      },
    );
    errors.push(...copyOutcome.errors);

    if (copyOutcome.cancelled) {
      return { movedSources, errors, cancelled: true };
    }

    const copied = copyOutcome.copiedEntries.get(job.src);
    if (copied && copyOutcome.copiedSources.includes(job.src)) {
      // Verified copied in full — now, and only now, remove the source.
      // Deliberately not cancellable: once the copy is verified, deleting
      // the original is the safe direction to finish in (a cancel landing
      // here would otherwise risk a half-deleted source with a duplicate
      // already sitting at the destination, which is a worse state than
      // "briefly uninterruptible while removing one already-copied tree").
      const removeErrors = await removeCopied(copied);
      if (removeErrors.length === 0) movedSources.push(job.src);
      errors.push(...removeErrors);
    }
    done++;
  }

  return { movedSources, errors, cancelled: false };
}
