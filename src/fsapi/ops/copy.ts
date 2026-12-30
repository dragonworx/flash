// fsapi/ops/copy.ts — recursive copy with byte/file progress and
// cancellation.
//
// Never uses `fs.promises.cp` — see ops/guard.ts's file header for why
// (Bun 1.3.14 segfaults copying a directory into its own descendant). Every
// source tree is walked ONCE (`planOne` below) to total bytes and entry
// count, then a second time to actually copy — so the progress bar's
// denominator is known before the first byte moves rather than growing as
// it goes, per the plan.
//
// Every destination file is created with an exclusive open
// (`createExclusive` below), which throws rather than silently overwriting.
// `ops/guard.ts` already stops a destination directory from being inside its
// own source tree; the exclusive create is the backstop against clobbering
// anything else that happens to already be there — conflict resolution (ops/conflict.ts) is what's supposed to make
// that never happen, and this is what happens if it's wrong anyway.
//
// This `await`s between every entry (and, for large files, inside the
// streamed copy loop) so the input handler and renderer keep running during
// a long paste — see main.ts's dirty-flag repaint loop and the plan's
// Phase 1 invariant that the loop is async and event-driven, never a
// blocking `while (true)`.
//
// Returns the list of top-level sources that were verifiably copied in
// full, plus the exact entries copied for each. Phase 5b's
// delete-after-verify consumes exactly these to decide what is safe to
// remove after a cut: a source with even one failed
// entry anywhere inside it is deliberately left OUT of that list rather
// than partially credited, so an aborted or partially-failed cut can never
// delete more than it actually copied.
//
// Destinations stay private (0600/0700) until their contents are complete;
// the source's own mode is applied last, through `chmodPreserving` because
// Bun's `chmod` drops setuid/setgid/sticky (see ops/chmod.ts).

import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  rm,
  symlink,
} from "node:fs/promises";
import { join } from "node:path";
import { chmodPreserving } from "./chmod.ts";

// Files at or below this size copy via a single COPYFILE_EXCL call; larger
// files stream in chunks so progress updates during the copy and so Esc can
// cancel mid-file instead of only between files. Both are overridable
// through CopyOptions — production never touches the override, but it lets
// tests exercise the streaming/mid-file-abort path without a multi-megabyte
// fixture.
const DEFAULT_STREAM_THRESHOLD_BYTES = 8 * 1024 * 1024; // ~8MB, per the plan
const DEFAULT_STREAM_CHUNK_BYTES = 1024 * 1024; // 1MB

// ── public types ──

export type CopyError = { path: string; message: string };

export type CopyProgress = {
  /** Entries (files + dirs + symlinks) fully processed so far, across every job. */
  done: number;
  /** Total entries planned, across every job — known before copying starts. */
  total: number;
  currentPath: string;
  bytesDone: number;
  bytesTotal: number;
};

export type CopyJob = {
  /** Absolute path to the file/dir/symlink being copied. */
  src: string;
  /** Final basename in the destination directory — already conflict-resolved. */
  destName: string;
};

export type CopyOptions = {
  destDir: string;
  signal?: AbortSignal;
  onProgress?: (progress: CopyProgress) => void;
  /** Test-only override of the streaming threshold; see the file header. */
  streamThresholdBytes?: number;
  /** Test-only override of the stream chunk size; see the file header. */
  streamChunkBytes?: number;
  /** Keep setuid/setgid on regular files. Off for a plain copy, matching
   * `cp` without `-p`: a copy of someone else's setuid binary must not become
   * a setuid binary owned by the user. The cross-filesystem move sets it,
   * because a move must not change the file. Directory setgid/sticky bits are
   * always kept. */
  preserveSetid?: boolean;
};

/** One source entry as it was when the copy was planned. */
export type CopiedEntry = {
  kind: "dir" | "file" | "symlink";
  absSrc: string;
  size: number; // 0 for dirs/symlinks
  mtimeMs: number;
};

export type CopyOutcome = {
  /** `job.src` values whose entire subtree copied with zero errors. */
  copiedSources: string[];
  /** For each of `copiedSources`, everything that was copied, parents before
   * their contents. */
  copiedEntries: Map<string, CopiedEntry[]>;
  /** Failures, plus at most one warning per job when permissions could not
   * be applied; that warning alone does not exclude a job from
   * `copiedSources`. */
  errors: CopyError[];
  cancelled: boolean;
};

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" ||
      (err as NodeJS.ErrnoException).code === "ABORT_ERR")
  );
}

class CopyAbortedError extends Error {
  constructor() {
    super("copy aborted");
    this.name = "AbortError";
  }
}

// ── planning: walk each source tree once ──

type PlanEntry = CopiedEntry & {
  absDest: string;
  mode: number;
};

type JobPlan = {
  job: CopyJob;
  entries: PlanEntry[]; // parent directories always precede their contents
  bytes: number;
  walkErrors: CopyError[];
};

async function planOne(job: CopyJob, destDir: string): Promise<JobPlan> {
  const entries: PlanEntry[] = [];
  const walkErrors: CopyError[] = [];
  let bytes = 0;

  async function visit(absSrc: string, relDest: string): Promise<void> {
    const st = await lstat(absSrc).catch((err: unknown) => {
      walkErrors.push({ path: absSrc, message: errorMessage(err) });
      return null;
    });
    if (!st) return;
    const absDest = join(destDir, relDest);

    if (st.isSymbolicLink()) {
      entries.push({
        kind: "symlink",
        absSrc,
        absDest,
        size: 0,
        mode: st.mode,
        mtimeMs: st.mtimeMs,
      });
      return;
    }
    if (st.isDirectory()) {
      entries.push({
        kind: "dir",
        absSrc,
        absDest,
        size: 0,
        mode: st.mode,
        mtimeMs: st.mtimeMs,
      });
      let children: string[];
      try {
        children = await readdir(absSrc);
      } catch (err) {
        walkErrors.push({ path: absSrc, message: errorMessage(err) });
        return;
      }
      for (const child of children) {
        await visit(join(absSrc, child), join(relDest, child));
      }
      return;
    }
    if (st.isFile()) {
      entries.push({
        kind: "file",
        absSrc,
        absDest,
        size: st.size,
        mode: st.mode,
        mtimeMs: st.mtimeMs,
      });
      bytes += st.size;
      return;
    }
    // Sockets, FIFOs, block/char devices: not meaningfully copyable. Record
    // it as an error rather than silently dropping it, so the whole job it
    // belongs to is correctly excluded from `copiedSources`.
    walkErrors.push({
      path: absSrc,
      message: "unsupported file type, skipped",
    });
  }

  await visit(job.src, job.destName);
  return { job, entries, bytes, walkErrors };
}

// ── copying one entry ──

/** Create `path` privately, failing with EEXIST if anything is already there.
 * Once this returns the file is ours, so removing it on failure is safe. */
function createExclusive(path: string): Promise<FileHandle> {
  return open(
    path,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
    0o600,
  );
}

async function copySmallFile(entry: PlanEntry, onBytes: (n: number) => void) {
  // Created separately rather than with COPYFILE_EXCL: when `copyFile` fails
  // there is no telling whether it or someone else created the destination.
  const destHandle = await createExclusive(entry.absDest);
  try {
    await destHandle.close();
    await copyFile(entry.absSrc, entry.absDest);
  } catch (err) {
    await rm(entry.absDest, { force: true }).catch(() => {});
    throw err;
  }
  onBytes(entry.size);
}

/** The part of `FileHandle` that `writeFully` needs; lets tests fake it. */
export type WritableHandle = {
  write(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesWritten: number }>;
};

/**
 * Write the first `length` bytes of `buffer` at `position`. A single
 * `write` may stop short without an error (a filling disk does this), so
 * keep going until everything has landed, and throw if no progress is made.
 */
export async function writeFully(
  handle: WritableHandle,
  buffer: Buffer,
  length: number,
  position: number,
): Promise<void> {
  let written = 0;
  while (written < length) {
    const { bytesWritten } = await handle.write(
      buffer,
      written,
      length - written,
      position + written,
    );
    if (bytesWritten === 0) {
      throw new Error("short write: destination accepted no more data");
    }
    written += bytesWritten;
  }
}

/**
 * Stream a large file in chunks, checking `signal` between each one so a
 * cancel lands mid-file rather than only between files. On any failure —
 * including abort — the partially-written destination is removed so no
 * half-file is ever left behind; the source file handle is always closed.
 */
async function copyLargeFile(
  entry: PlanEntry,
  signal: AbortSignal | undefined,
  chunkBytes: number,
  onBytes: (n: number) => void,
): Promise<void> {
  const destHandle = await createExclusive(entry.absDest);
  try {
    const srcHandle = await open(entry.absSrc, fsConstants.O_RDONLY);
    try {
      const buffer = Buffer.allocUnsafe(chunkBytes);
      let position = 0;
      for (;;) {
        if (signal?.aborted) throw new CopyAbortedError();
        const { bytesRead } = await srcHandle.read(
          buffer,
          0,
          buffer.length,
          position,
        );
        if (bytesRead === 0) break;
        await writeFully(destHandle, buffer, bytesRead, position);
        position += bytesRead;
        onBytes(bytesRead);
        await Promise.resolve(); // yield between chunks
      }
      const { size } = await destHandle.stat();
      if (size !== position) {
        throw new Error(
          `incomplete copy: read ${position} bytes but destination has ${size}`,
        );
      }
    } finally {
      await srcHandle.close();
    }
    // Inside the try: some filesystems only report a failed write on close.
    await destHandle.close();
  } catch (err) {
    await destHandle.close().catch(() => {});
    await rm(entry.absDest, { force: true }).catch(() => {});
    throw err;
  }
}

/** Best-effort: preserving permissions is not worth failing an otherwise
 * successful copy over (e.g. onto a filesystem without unix mode bits), so a
 * failure is collected for `copyAll` to report as a warning. */
async function applyMode(
  entry: PlanEntry,
  modeErrors: CopyError[],
  preserveSetid: boolean,
): Promise<void> {
  const mask = entry.kind === "file" && !preserveSetid ? 0o1777 : 0o7777;
  try {
    await chmodPreserving(entry.absDest, entry.mode & mask);
  } catch (err) {
    modeErrors.push({ path: entry.absDest, message: errorMessage(err) });
  }
}

async function copyEntry(
  entry: PlanEntry,
  signal: AbortSignal | undefined,
  streamThresholdBytes: number,
  streamChunkBytes: number,
  onBytes: (n: number) => void,
): Promise<void> {
  switch (entry.kind) {
    case "dir":
      // Not recursive: an existing directory must fail like an existing file
      // does, never be merged into and then have its mode changed.
      await mkdir(entry.absDest, { mode: 0o700 });
      return;
    case "symlink": {
      // Recreate the link itself — never follow it. `readlink` on the
      // source, `symlink` at the destination; the target string is copied
      // verbatim, resolved or not.
      const target = await readlink(entry.absSrc);
      await symlink(target, entry.absDest);
      return;
    }
    case "file":
      if (entry.size <= streamThresholdBytes) {
        await copySmallFile(entry, onBytes);
      } else {
        await copyLargeFile(entry, signal, streamChunkBytes, onBytes);
      }
      return;
  }
}

// ── the whole batch ──

/**
 * Copy every `job` into `opts.destDir`. Walks all of them once to total
 * bytes/entries (so the progress bar's denominator is known up front), then
 * copies. A failure on one entry is recorded and the rest of that job's
 * entries still run — see the file header — but a job with any failure
 * (walk-time or copy-time) is excluded from `copiedSources`. Directory
 * modes are applied only after every entry in the job has been visited, so
 * a restrictively-permissioned source directory doesn't block its own
 * children from being written before its mode is copied over; a cancel still
 * applies them to whatever directories exist by then.
 */
export async function copyAll(
  jobs: CopyJob[],
  opts: CopyOptions,
): Promise<CopyOutcome> {
  const { destDir, signal, onProgress } = opts;
  const preserveSetid = opts.preserveSetid ?? false;
  const streamThresholdBytes =
    opts.streamThresholdBytes ?? DEFAULT_STREAM_THRESHOLD_BYTES;
  const streamChunkBytes = opts.streamChunkBytes ?? DEFAULT_STREAM_CHUNK_BYTES;

  const errors: CopyError[] = [];
  const copiedSources: string[] = [];
  const copiedEntries = new Map<string, CopiedEntry[]>();
  const outcome = (cancelled: boolean): CopyOutcome => ({
    copiedSources,
    copiedEntries,
    errors,
    cancelled,
  });

  const plans: JobPlan[] = [];
  for (const job of jobs) {
    if (signal?.aborted) return outcome(true);
    const plan = await planOne(job, destDir);
    errors.push(...plan.walkErrors);
    plans.push(plan);
  }

  const bytesTotal = plans.reduce((sum, p) => sum + p.bytes, 0);
  const total = plans.reduce((sum, p) => sum + p.entries.length, 0);

  let bytesDone = 0;
  let done = 0;

  const emit = (currentPath: string): void => {
    onProgress?.({ done, total, currentPath, bytesDone, bytesTotal });
  };

  for (const plan of plans) {
    if (signal?.aborted) return outcome(true);
    const dirEntries: PlanEntry[] = [];
    const modeErrors: CopyError[] = [];
    let cancelled = false;
    let jobOk = plan.walkErrors.length === 0;

    for (const entry of plan.entries) {
      if (signal?.aborted) {
        cancelled = true;
        break;
      }
      try {
        await copyEntry(
          entry,
          signal,
          streamThresholdBytes,
          streamChunkBytes,
          (n) => {
            // Emitted on every chunk, not just once per entry, so a large
            // file streams visible progress *during* its own copy — see
            // the file header ("for files over ~8MB, during the copy via
            // a stream"). `done` doesn't advance until the entry as a
            // whole finishes, only `bytesDone`.
            bytesDone += n;
            emit(entry.absSrc);
          },
        );
        if (entry.kind === "dir") dirEntries.push(entry);
        if (entry.kind === "file")
          await applyMode(entry, modeErrors, preserveSetid);
      } catch (err) {
        if (isAbortError(err)) {
          cancelled = true;
          break;
        }
        jobOk = false;
        errors.push({ path: entry.absSrc, message: errorMessage(err) });
      }
      done++;
      emit(entry.absSrc);
      await Promise.resolve(); // yield between entries — see the file header
    }

    // Directory modes last, once every child has actually been written —
    // chmod'ing a restrictive source directory's copy up front would block
    // populating it. Children before parents, for the same reason.
    for (const dirEntry of dirEntries.reverse()) {
      await applyMode(dirEntry, modeErrors, preserveSetid);
    }
    // One warning per job: a filesystem without unix modes refuses them all.
    const [firstModeError] = modeErrors;
    if (firstModeError) {
      const n = modeErrors.length;
      errors.push({
        path: firstModeError.path,
        message: `copied, but could not set permissions on ${n} item${n === 1 ? "" : "s"}: ${firstModeError.message}`,
      });
    }

    if (cancelled) return outcome(true);
    if (jobOk) {
      copiedSources.push(plan.job.src);
      copiedEntries.set(plan.job.src, plan.entries);
    }
  }

  return outcome(false);
}
