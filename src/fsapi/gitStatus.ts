// fsapi/gitStatus.ts — is a directory a git repo root, and if so is it
// dirty and how many paths does it have changed. Backs the small marker
// ui/listView.ts and ui/gridView.ts draw after a directory's name (see
// term/theme.ts's `gitStatusSuffix`), same two-tier shape as
// fsapi/preview.ts's bat-or-cat probe: a cheap check first, the actual
// subprocess only when that check says it's worth it.
//
// Two things keep this affordable at directory-listing scale, where a
// listing can have dozens of subdirectories and none of this may assume
// `git` is even installed:
//
//   - `isGitRepoRoot()` is a single `lstat` for `<dir>/.git` — a directory
//     for a normal clone, a file (`gitdir: ../.git/worktrees/x`) for a
//     worktree or submodule, either way cheap next to spawning a process.
//     Only directories that pass it ever reach `gitStatusFor()`.
//   - `git` itself is probed for once via `PATH`, mirroring
//     `fsapi/preview.ts`'s `commandExists` (duplicated rather than
//     imported — see that file's header for why: it has to keep working on
//     the plain-Node/npm distribution path, same constraint here). If it's
//     missing, every directory just renders with no marker, same as before
//     this feature existed — never a repeated failed spawn per directory.
//
// `gitStatusFor()` never throws: a timeout, ENOENT, a `.git` file that
// doesn't actually resolve (a submodule gitlink pointing nowhere), or any
// other failure all collapse to `null`, same "no marker" outcome as "not a
// repo" or "git missing" — the caller (state/store.ts) doesn't need to
// distinguish them.
//
// Every repo here is untrusted: a listing runs this for any subdirectory
// with a `.git`, including one just extracted from someone else's zip, and
// git will happily execute commands named in that repo's own config. (Its
// `safe.directory` check doesn't help; the user owns the extracted files.)
// What `git status` could run, and what stops each:
//
//   - `core.fsmonitor`: overridden by `-c` (HARDENING_ARGS).
//   - hooks: status only fires `post-index-change`, on writing a refreshed
//     index, which `--no-optional-locks` prevents.
//   - `remote.*.uploadpack`/`core.sshCommand`/credential helpers, by lazily
//     fetching a missing object: GIT_NO_LAZY_FETCH, plus GIT_ALLOW_PROTOCOL
//     for git versions that predate it (both in `gitEnv`).
//   - `filter.*` drivers assigned by .gitattributes: their names are
//     arbitrary, so they can't be overridden up front. `definesOwnFilter()`
//     looks first, and a repo that defines any gets no marker.

import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { lstat } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type GitStatus = { dirty: boolean; changes: number };

let gitAvailable: boolean | null = null;

/** Duplicated from fsapi/preview.ts's `commandExists` — see the file header. */
function commandExists(name: string): boolean {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, name), fsConstants.X_OK);
      return true;
    } catch {
      // Not in this directory — keep looking.
    }
  }
  return false;
}

function hasGit(): boolean {
  if (gitAvailable === null) gitAvailable = commandExists("git");
  return gitAvailable;
}

/** Test-only: force the next `gitStatusFor()` call to re-probe PATH for `git`. */
export function resetGitProbeForTests(): void {
  gitAvailable = null;
}

/**
 * Cheap pre-filter: does `dir` look like a git repo root? Only directories
 * that pass this are worth the much more expensive `gitStatusFor()` spawn.
 */
export async function isGitRepoRoot(dir: string): Promise<boolean> {
  try {
    await lstat(join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

// Generous next to a real `git status`, small enough that one hung
// repository (a stale index lock, an fsmonitor hook that never returns)
// can't tie up a worker indefinitely — see state/store.ts's bounded-
// concurrency scan, which is exactly the shape this mirrors from `dirSize`.
const STATUS_TIMEOUT_MS = 5000;
// A worktree with an enormous number of changed paths (a fresh clone with
// no .gitignore, say) still needs its `git status` output captured in
// full rather than truncated mid-line, but this caps it well short of
// "unbounded."
const MAX_STATUS_BUFFER = 8 * 1024 * 1024;

const HARDENING_ARGS = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "color.status=false",
];

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "none",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
  };
}

async function runGit(
  dir: string,
  args: string[],
  signal: AbortSignal | undefined,
): Promise<string> {
  const { stdout } = await execFileAsync("git", [...HARDENING_ARGS, ...args], {
    cwd: dir,
    env: gitEnv(),
    signal,
    timeout: STATUS_TIMEOUT_MS,
    maxBuffer: MAX_STATUS_BUFFER,
  });
  return stdout;
}

// `lfs.extension.*` is here because a globally installed git-lfs filter runs
// those commands itself, and reads them from repo config as well.
const FILTER_COMMAND_KEYS =
  "^(filter|lfs\\.extension)\\..*\\.(clean|smudge|process)$";

/**
 * Does the repo's own config (as opposed to the user's global or system
 * config, where git-lfs normally lives) define a filter command? Throws if
 * git can't answer, which the caller treats like any other failure.
 */
async function definesOwnFilter(
  dir: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  try {
    const stdout = await runGit(
      dir,
      [
        "config",
        "--show-scope",
        "--name-only",
        "--get-regexp",
        FILTER_COMMAND_KEYS,
      ],
      signal,
    );
    // One "<scope>\t<key>" per line; repo-local includes report as "local".
    return /^(local|worktree)\t/m.test(stdout);
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return false; // no matches
    throw err;
  }
}

/**
 * `git status` summary for a repo rooted at `dir`: how many paths are
 * changed (one `--porcelain=v1` line each — a rename is still one line,
 * `"R  old -> new"`, so a plain newline count is correct without needing
 * `-z`'s NUL-separated records) and whether that count is non-zero.
 * `--no-optional-locks` keeps this a read that never contends with (or
 * blocks on) a lock a concurrent real `git` command in the same repo holds
 * (and never fires a hook, see the file header);
 * `--ignore-submodules=all` keeps one call from recursing into every
 * submodule's own status. `null` means "no marker" — see the file header
 * for the cases that collapse to it.
 */
export async function gitStatusFor(
  dir: string,
  opts: { signal?: AbortSignal } = {},
): Promise<GitStatus | null> {
  if (!hasGit()) return null;
  try {
    if (await definesOwnFilter(dir, opts.signal)) return null;
    const stdout = await runGit(
      dir,
      ["status", "--porcelain=v1", "--ignore-submodules=all"],
      opts.signal,
    );
    const changes = stdout.split("\n").filter((line) => line.length > 0).length;
    return { dirty: changes > 0, changes };
  } catch {
    return null;
  }
}
