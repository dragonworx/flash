// tests/ops-audit.test.ts — regressions for the audited data-loss,
// permission and performance bugs in fsapi/ops/. EXDEV is injected through
// `renameFn`, same as tests/move.test.ts.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  __resetFfiChmodForTests,
  __setFfiChmodForTests,
  chmodPreserving,
} from "../src/fsapi/ops/chmod.ts";
import * as copyModule from "../src/fsapi/ops/copy.ts";
import { dirSize } from "../src/fsapi/ops/index.ts";
import { moveAll } from "../src/fsapi/ops/move.ts";
import { runCutJob } from "../src/fsapi/ops/queue.ts";

const { copyAll } = copyModule;

let root: string;
let srcDir: string;
let destDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "flash-ops-audit-"));
  srcDir = join(root, "src");
  destDir = join(root, "dest");
  mkdirSync(srcDir);
  mkdirSync(destDir);
});

afterEach(() => {
  __resetFfiChmodForTests();
  chmodSync(destDir, 0o755);
  rmSync(root, { recursive: true, force: true });
});

async function alwaysExdev(): Promise<never> {
  const err = new Error("cross-device link") as NodeJS.ErrnoException;
  err.code = "EXDEV";
  throw err;
}

function modeOf(path: string): number {
  return lstatSync(path).mode & 0o7777;
}

describe("short writes", () => {
  /** Accepts at most `limits[i]` bytes on the i-th call. */
  function fakeHandle(limits: number[]) {
    const out = Buffer.alloc(10);
    let call = 0;
    return {
      out,
      async write(buf: Buffer, off: number, len: number, pos: number) {
        const bytesWritten = Math.min(len, limits[call++] ?? 0);
        buf.copy(out, pos, off, off + bytesWritten);
        return { bytesWritten };
      },
    };
  }

  it("writeFully keeps writing until the whole chunk has landed", async () => {
    const handle = fakeHandle([3, 1, 100]);
    await copyModule.writeFully(handle, Buffer.from("abcdefghXX"), 8, 2);
    expect(handle.out.toString()).toBe("\0\0abcdefgh");
  });

  it("writeFully throws when a write makes no progress", async () => {
    const handle = fakeHandle([3, 0]);
    await expect(
      copyModule.writeFully(handle, Buffer.from("abcdefgh"), 8, 0),
    ).rejects.toThrow("short write");
  });

  it("a destination shorter than what was read fails, and a cut keeps its source", async () => {
    const src = join(srcDir, "big.bin");
    writeFileSync(src, Buffer.alloc(300, 7));
    const outcome = await moveAll([{ src, destName: "big.bin" }], {
      destDir,
      renameFn: alwaysExdev,
      streamThresholdBytes: 0,
      streamChunkBytes: 100,
      onProgress: (p) => {
        if (p.bytesDone === 300 && p.done === 0)
          truncateSync(join(destDir, "big.bin"), 200);
      },
    });
    expect(outcome.movedSources).toEqual([]);
    expect(outcome.errors).toHaveLength(1);
    expect(existsSync(src)).toBe(true);
    expect(existsSync(join(destDir, "big.bin"))).toBe(false);
  });

  // /proc/self/mem opens fine, reports size 0, and fails with EIO on read:
  // a small-file copy that dies after its destination was created.
  it.skipIf(process.platform !== "linux")(
    "a failed small-file copy leaves no partial destination",
    async () => {
      const outcome = await copyAll(
        [{ src: "/proc/self/mem", destName: "mem" }],
        { destDir },
      );
      expect(outcome.copiedSources).toEqual([]);
      expect(outcome.errors).toHaveLength(1);
      expect(existsSync(join(destDir, "mem"))).toBe(false);
    },
  );

  it("failure cleanup never removes a destination file that was already there", async () => {
    const src = join(srcDir, "a.txt");
    writeFileSync(src, "new");
    chmodSync(src, 0o000); // the source error must not mask the collision
    writeFileSync(join(destDir, "a.txt"), "original");
    const outcome = await copyAll([{ src, destName: "a.txt" }], { destDir });
    expect(outcome.copiedSources).toEqual([]);
    expect(readFileSync(join(destDir, "a.txt"), "utf8")).toBe("original");
  });
});

describe("cross-filesystem cut deletes only what it copied", () => {
  function makeTree(): string {
    const tree = join(srcDir, "tree");
    mkdirSync(join(tree, "sub"), { recursive: true });
    writeFileSync(join(tree, "sub", "a.txt"), "a");
    writeFileSync(join(tree, "b.txt"), "b");
    return tree;
  }

  it("keeps a file created in the source during the move", async () => {
    const tree = makeTree();
    const late = join(tree, "sub", "late.txt");
    const outcome = await moveAll([{ src: tree, destName: "tree" }], {
      destDir,
      renameFn: alwaysExdev,
      onProgress: () => {
        if (!existsSync(late)) writeFileSync(late, "never copied");
      },
    });
    expect(readFileSync(late, "utf8")).toBe("never copied");
    expect(outcome.movedSources).toEqual([]);
    // One error for the directory that kept something, not one per ancestor.
    expect(outcome.errors).toHaveLength(1);
    expect(outcome.errors[0]?.path).toBe(join(tree, "sub"));
    expect(outcome.errors[0]?.message).toContain("changed during move");
    // Entries that were copied and unchanged are gone from the source.
    expect(existsSync(join(tree, "b.txt"))).toBe(false);
  });

  it("keeps a file modified after it was planned", async () => {
    const tree = makeTree();
    const file = join(tree, "b.txt");
    const outcome = await moveAll([{ src: tree, destName: "tree" }], {
      destDir,
      renameFn: alwaysExdev,
      onProgress: (p) => {
        if (p.done === p.total) writeFileSync(file, "newer contents");
      },
    });
    expect(readFileSync(file, "utf8")).toBe("newer contents");
    expect(outcome.movedSources).toEqual([]);
    expect(outcome.errors).toHaveLength(1);
    expect(outcome.errors[0]?.path).toBe(file);
    expect(outcome.errors[0]?.message).toContain("changed during move");
  });
});

describe("cut never overwrites", () => {
  it("fails the job when the destination cannot be listed", async () => {
    const src = join(srcDir, "a.txt");
    writeFileSync(src, "new");
    writeFileSync(join(destDir, "a.txt"), "original");
    chmodSync(destDir, 0o300); // writable and searchable, not listable
    const outcome = await runCutJob({ destDir, sources: [src] });
    chmodSync(destDir, 0o755);
    expect(readFileSync(join(destDir, "a.txt"), "utf8")).toBe("original");
    expect(readFileSync(src, "utf8")).toBe("new");
    expect(outcome.movedSources).toEqual([]);
    expect(outcome.errors).toHaveLength(1);
    expect(outcome.errors[0]?.path).toBe(destDir);
  });

  it("moveAll refuses a destination that already exists", async () => {
    const src = join(srcDir, "a.txt");
    writeFileSync(src, "new");
    // A dangling symlink: `exists`-style checks would call this free.
    symlinkSync("nowhere", join(destDir, "a.txt"));
    const outcome = await moveAll([{ src, destName: "a.txt" }], { destDir });
    expect(lstatSync(join(destDir, "a.txt")).isSymbolicLink()).toBe(true);
    expect(existsSync(src)).toBe(true);
    expect(outcome.movedSources).toEqual([]);
    expect(outcome.errors).toHaveLength(1);
  });
});

describe("cut into the directory a source already lives in", () => {
  it("leaves that source alone and still moves the others", async () => {
    const here = join(destDir, "a.txt");
    const other = join(srcDir, "b.txt");
    writeFileSync(here, "a");
    writeFileSync(other, "b");
    const alias = join(root, "alias");
    symlinkSync(destDir, alias);

    const outcome = await runCutJob({
      destDir: alias,
      sources: [here, other],
    });
    expect(readdirSync(destDir).sort()).toEqual(["a.txt", "b.txt"]);
    expect(outcome.movedSources).toEqual([other]);
    expect(outcome.unchanged).toEqual([here]);
    expect(outcome.errors).toEqual([]);
    expect(outcome.skipped).toEqual([]);
  });
});

describe("permissions", () => {
  it("a plain copy keeps directory bits but drops setuid on files", async () => {
    const dir = join(srcDir, "shared");
    mkdirSync(dir);
    writeFileSync(join(dir, "tool"), "x");
    await chmodPreserving(join(dir, "tool"), 0o4755);
    await chmodPreserving(dir, 0o3775);
    const outcome = await copyAll([{ src: dir, destName: "shared" }], {
      destDir,
    });
    expect(outcome.errors).toEqual([]);
    expect(modeOf(join(destDir, "shared"))).toBe(0o3775);
    expect(modeOf(join(destDir, "shared", "tool"))).toBe(0o755);
  });

  it("preserves setuid, setgid and sticky bits when asked (move)", async () => {
    const dir = join(srcDir, "shared");
    mkdirSync(dir);
    writeFileSync(join(dir, "tool"), "x");
    await chmodPreserving(join(dir, "tool"), 0o4755);
    await chmodPreserving(dir, 0o3775);
    const outcome = await copyAll([{ src: dir, destName: "shared" }], {
      destDir,
      preserveSetid: true,
    });
    expect(outcome.errors).toEqual([]);
    expect(modeOf(join(destDir, "shared"))).toBe(0o3775);
    expect(modeOf(join(destDir, "shared", "tool"))).toBe(0o4755);
  });

  it("keeps files and directories private while the copy is running", async () => {
    const dir = join(srcDir, "private");
    mkdirSync(dir);
    writeFileSync(join(dir, "secret"), Buffer.alloc(300));
    chmodSync(join(dir, "secret"), 0o640);
    chmodSync(dir, 0o750);
    const fileModes = new Set<number>();
    const dirModes = new Set<number>();
    await copyAll([{ src: dir, destName: "private" }], {
      destDir,
      streamThresholdBytes: 0,
      streamChunkBytes: 100,
      onProgress: (p) => {
        dirModes.add(modeOf(join(destDir, "private")));
        if (p.bytesDone > 0 && p.done === 1)
          fileModes.add(modeOf(join(destDir, "private", "secret")));
      },
    });
    expect([...fileModes]).toEqual([0o600]);
    expect([...dirModes]).toEqual([0o700]);
    expect(modeOf(join(destDir, "private"))).toBe(0o750);
    expect(modeOf(join(destDir, "private", "secret"))).toBe(0o640);
  });

  it("applies directory modes when cancelled partway", async () => {
    const dir = join(srcDir, "d");
    mkdirSync(dir);
    writeFileSync(join(dir, "f"), Buffer.alloc(300));
    chmodSync(dir, 0o750);
    for (const cancelMidFile of [true, false]) {
      const destName = `d-${cancelMidFile}`;
      const controller = new AbortController();
      const outcome = await copyAll([{ src: dir, destName }], {
        destDir,
        signal: controller.signal,
        streamThresholdBytes: 0,
        streamChunkBytes: 100,
        onProgress: (p) => {
          if (!cancelMidFile || p.bytesDone > 0) controller.abort();
        },
      });
      expect(outcome.cancelled).toBe(true);
      expect(modeOf(join(destDir, destName))).toBe(0o750);
    }
  });

  it("reports a mode that could not be applied, once per job, without failing it", async () => {
    const dir = join(srcDir, "d");
    mkdirSync(dir);
    writeFileSync(join(dir, "f"), "x");
    __setFfiChmodForTests(() => {
      throw new Error("chmod refused");
    });
    const outcome = await copyAll([{ src: dir, destName: "d" }], { destDir });
    expect(outcome.copiedSources).toEqual([dir]);
    expect(outcome.errors).toHaveLength(1);
    expect(outcome.errors[0]?.message).toContain("chmod refused");
    expect(outcome.errors[0]?.message).toContain("2 items");
  });
});

describe("dirSize", () => {
  it("totals a known tree exactly, across batches, without following symlinks", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "huge"), Buffer.alloc(100_000));

    let expected = 0;
    for (const sub of ["", "one", "one/two", "three"]) {
      mkdirSync(join(srcDir, sub), { recursive: true });
      for (let i = 0; i < 150; i++) {
        writeFileSync(join(srcDir, sub, `f${i}`), Buffer.alloc(i));
        expected += i;
      }
    }
    symlinkSync(outside, join(srcDir, "dirlink"));
    symlinkSync("missing", join(srcDir, "broken"));
    expected += Buffer.byteLength(outside) + "missing".length;

    expect(await dirSize(srcDir)).toBe(expected);
  });

  it("stops early when aborted", async () => {
    writeFileSync(join(srcDir, "f"), "xyz");
    const controller = new AbortController();
    controller.abort();
    expect(await dirSize(srcDir, { signal: controller.signal })).toBe(0);
  });
});
