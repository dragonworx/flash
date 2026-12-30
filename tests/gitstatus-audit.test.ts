// tests/gitstatus-audit.test.ts — listing a directory that contains a
// hostile repository must never execute anything from that repository's own
// config. Each test plants a payload that touches a marker file and asserts
// gitStatusFor() leaves the marker absent.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitStatusFor } from "../src/fsapi/gitStatus.ts";

let root: string;
let repo: string;
let marker: string;
let payload: string;

function git(...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd: repo });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
}

/** Same size, different mtime: forces git to re-read (and re-clean) a.txt. */
function dirtyStat(): void {
  writeFileSync(join(repo, "a.txt"), "b");
  utimesSync(join(repo, "a.txt"), new Date(1e12), new Date(1e12));
}

const savedGlobal = process.env.GIT_CONFIG_GLOBAL;

describe.skipIf(!Bun.which("git"))("gitStatusFor: hostile repo config", () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "flash-gitstatus-audit-"));
    repo = join(root, "repo");
    marker = join(root, "PWNED");
    payload = join(root, "payload.sh");
    mkdirSync(repo);
    writeFileSync(payload, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
    chmodSync(payload, 0o755);
    git("init", "--quiet");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    writeFileSync(join(repo, "a.txt"), "a");
    git("add", ".");
    git("commit", "--quiet", "-m", "initial");
  });

  afterEach(() => {
    if (savedGlobal === undefined) {
      // biome-ignore lint/performance/noDelete: assigning undefined to an env var stores the string "undefined"
      delete process.env.GIT_CONFIG_GLOBAL;
    } else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
    rmSync(root, { recursive: true, force: true });
  });

  it("does not run core.fsmonitor", async () => {
    git("config", "core.fsmonitor", payload);
    const status = await gitStatusFor(repo);
    expect(existsSync(marker)).toBe(false);
    expect(status).toEqual({ dirty: false, changes: 0 });
  });

  for (const kind of ["clean", "process"]) {
    it(`does not run a repo-local filter.*.${kind} driver`, async () => {
      writeFileSync(join(repo, ".git/info/attributes"), "* filter=x\n");
      git("config", `filter.x.${kind}`, payload);
      dirtyStat();
      const status = await gitStatusFor(repo);
      expect(existsSync(marker)).toBe(false);
      expect(status).toBeNull();
    });
  }

  it("does not run a filter pulled in through a repo-local include", async () => {
    writeFileSync(join(repo, ".git/info/attributes"), "* filter=x\n");
    writeFileSync(
      join(repo, ".git/extra"),
      `[filter "x"]\n\tclean = ${payload}\n`,
    );
    git("config", "include.path", "extra");
    dirtyStat();
    const status = await gitStatusFor(repo);
    expect(existsSync(marker)).toBe(false);
    expect(status).toBeNull();
  });

  it("does not run a filter set in worktree-scoped config", async () => {
    writeFileSync(join(repo, ".git/info/attributes"), "* filter=x\n");
    git("config", "extensions.worktreeConfig", "true");
    git("config", "--worktree", "filter.x.clean", payload);
    dirtyStat();
    const status = await gitStatusFor(repo);
    expect(existsSync(marker)).toBe(false);
    expect(status).toBeNull();
  });

  it("does not lazily fetch missing objects via remote.*.uploadpack", async () => {
    const tree = git("rev-parse", "HEAD^{tree}");
    git("config", "core.repositoryformatversion", "1");
    git("config", "extensions.partialClone", "origin");
    git("config", "remote.origin.url", root);
    git("config", "remote.origin.promisor", "true");
    git("config", "remote.origin.uploadpack", payload);
    rmSync(join(repo, ".git/objects", tree.slice(0, 2), tree.slice(2)));
    rmSync(join(repo, ".git/index"));
    await gitStatusFor(repo);
    expect(existsSync(marker)).toBe(false);
  });

  // Hooks are the one other thing `git status` can run: refreshing the index
  // on disk fires post-index-change. --no-optional-locks is what stops it.
  it("does not run the post-index-change hook", async () => {
    mkdirSync(join(repo, ".git/hooks"), { recursive: true });
    const hook = join(repo, ".git/hooks/post-index-change");
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(hook, 0o755);
    utimesSync(join(repo, "a.txt"), new Date(1e12), new Date(1e12));
    const status = await gitStatusFor(repo);
    expect(existsSync(marker)).toBe(false);
    expect(status).toEqual({ dirty: false, changes: 0 });
  });

  // A globally configured git-lfs clean filter itself runs
  // lfs.extension.*.clean commands, which it reads from repo config too.
  it("refuses a repo that defines its own git-lfs extension command", async () => {
    git("config", "lfs.extension.x.clean", payload);
    expect(await gitStatusFor(repo)).toBeNull();
  });

  it("still reports status when the filter comes from global config", async () => {
    const globalConfig = join(root, "gitconfig");
    writeFileSync(globalConfig, '[filter "lfs"]\n\tclean = cat\n');
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    writeFileSync(join(repo, ".git/info/attributes"), "* filter=lfs\n");
    dirtyStat();
    expect(await gitStatusFor(repo)).toEqual({ dirty: true, changes: 1 });
  });
});
