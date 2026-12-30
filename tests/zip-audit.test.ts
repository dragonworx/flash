// tests/zip-audit.test.ts — regression tests for audited failure modes of
// fsapi/archive/zip.ts: never hang, never leave a rejection unhandled, never
// report a corrupt or truncated result as success, never touch files that
// aren't ours. Several cases only reproduce in a child process (a file-size
// ulimit, or running under plain Node), hence `runChild`.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { appendFileSync, statSync, truncateSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync, zipSync } from "fflate";
import {
  createZip,
  extractZip,
  zip64Reason,
} from "../src/fsapi/archive/zip.ts";

const ZIP_MODULE = join(import.meta.dir, "../src/fsapi/archive/zip.ts");
const MiB = 1024 * 1024;

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "flash-zip-audit-"));
});

afterEach(async () => {
  await chmod(join(workDir, "ro"), 0o755).catch(() => {});
  await rm(workDir, { recursive: true, force: true });
});

/** Run `body` in a child runtime with zip.ts's exports in scope, returning
 * whatever it passes to `report()`, or null if it died or hung. */
async function runChild(
  body: string,
  opts: { runtime?: string; fileSizeKiB?: number } = {},
): Promise<unknown> {
  const script = join(workDir, "child.mjs");
  await writeFile(
    script,
    `import { createZip, extractZip } from ${JSON.stringify(ZIP_MODULE)};
const report = (v) => console.log("RESULT" + JSON.stringify(v));
${body}
`,
  );
  // SIGXFSZ ignored so that exceeding the limit is a short write / EFBIG,
  // the same shape as a full disk.
  const limit = opts.fileSizeKiB
    ? `trap '' XFSZ; ulimit -f ${opts.fileSizeKiB}; `
    : "";
  const proc = Bun.spawn(
    [
      "bash",
      "-c",
      `${limit}exec "$0" "$1"`,
      opts.runtime ?? process.execPath,
      script,
    ],
    { stdout: "pipe", stderr: "ignore", timeout: 8000, killSignal: "SIGKILL" },
  );
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  const line = out.split("\n").find((l) => l.startsWith("RESULT"));
  return line ? JSON.parse(line.slice("RESULT".length)) : null;
}

describe("createZip output failures", () => {
  it("reports an unwritable directory without an unhandled rejection", async () => {
    const ro = join(workDir, "ro");
    await mkdir(ro);
    await chmod(ro, 0o555);
    const src = join(workDir, "src.bin");
    await writeFile(src, randomBytes(5 * MiB));

    const result = (await runChild(`
let unhandled = 0;
process.on("unhandledRejection", () => { unhandled++; });
const outcome = await createZip(${JSON.stringify(join(ro, "x.zip"))}, [${JSON.stringify(src)}]);
await new Promise((r) => setTimeout(r, 50));
report({ outcome, unhandled });
`)) as {
      outcome: { addedCount: number; errors: unknown[] };
      unhandled: number;
    };
    expect(result).not.toBeNull();
    expect(result.unhandled).toBe(0);
    expect(result.outcome.addedCount).toBe(0);
    expect(result.outcome.errors).toHaveLength(1);
  }, 15_000);

  it("settles and removes its output when a write fails midway", async () => {
    const srcs: string[] = [];
    for (let i = 0; i < 6; i++) {
      const p = join(workDir, `src${i}.bin`);
      await writeFile(p, randomBytes(MiB));
      srcs.push(p);
    }
    const zipPath = join(workDir, "full.zip");
    const result = (await runChild(
      `report(await createZip(${JSON.stringify(zipPath)}, ${JSON.stringify(srcs)}));`,
      { fileSizeKiB: 1500 },
    )) as { addedCount: number; errors: { path: string }[] };
    expect(result).not.toBeNull();
    expect(result.addedCount).toBe(0);
    expect(result.errors.map((e) => e.path)).toEqual([zipPath]);
    await expect(lstat(zipPath)).rejects.toThrow();
  }, 15_000);

  it("never clobbers or deletes an archive that already exists", async () => {
    const zipPath = join(workDir, "mine.zip");
    await writeFile(zipPath, "precious");
    const src = join(workDir, "a.txt");
    await writeFile(src, "a");

    const outcome = await createZip(zipPath, [src]);
    expect(outcome.addedCount).toBe(0);
    expect(outcome.errors[0]?.message).toContain("EEXIST");
    expect(await readFile(zipPath, "utf8")).toBe("precious");
  });
});

describe("createZip with a source that changes size mid-read", () => {
  it("fails the archive when the file shrinks", async () => {
    const src = join(workDir, "shrink.bin");
    await writeFile(src, randomBytes(3 * MiB));
    const zipPath = join(workDir, "shrink.zip");
    let shrunk = false;
    const outcome = await createZip(zipPath, [src], {
      onProgress: () => {
        if (!shrunk) truncateSync(src, 1.5 * MiB);
        shrunk = true;
      },
    });
    expect(outcome.addedCount).toBe(0);
    expect(outcome.errors[0]?.path).toBe(src);
    expect(outcome.errors[0]?.message).toContain("shrank");
    await expect(lstat(zipPath)).rejects.toThrow();
  }, 5000);

  it("archives exactly the planned bytes when the file grows", async () => {
    const src = join(workDir, "grow.bin");
    const original = randomBytes(300_000);
    await writeFile(src, original);
    const zipPath = join(workDir, "grow.zip");
    const seen: number[] = [];
    // Growing before the first read (during the directory's progress call)
    // as well as during every later one.
    const dir = join(workDir, "first");
    await mkdir(dir);
    const outcome = await createZip(zipPath, [dir, src], {
      onProgress: (p) => {
        seen.push(p.bytesDone);
        appendFileSync(src, randomBytes(200_000));
      },
    });
    expect(outcome.errors).toEqual([]);
    expect(Math.max(...seen)).toBe(original.length);
    const members = unzipSync(new Uint8Array(await readFile(zipPath)));
    expect(
      Buffer.from(members["grow.bin"] as Uint8Array).equals(original),
    ).toBe(true);
  }, 5000);
});

describe("createZip refuses what would need ZIP64", () => {
  it("refuses 65,535 entries and accepts 65,534", () => {
    // Checked on the plan, not by planning 65,535 real paths (7 s of lstat).
    // Writing 65,534 members and listing them back was verified by hand.
    const entry = { memberName: "d/", size: 0 };
    expect(zip64Reason(new Array(65_535).fill(entry))).toContain("65,534");
    expect(zip64Reason(new Array(65_534).fill(entry))).toBeNull();
  });

  it("refuses a total size that could reach 4 GiB, before writing", async () => {
    // Sparse, so this costs no disk; the abort only bounds the unfixed case.
    const srcs = [join(workDir, "s1"), join(workDir, "s2")];
    for (const s of srcs) {
      await writeFile(s, "");
      await truncate(s, 2 * 1024 * MiB);
    }
    const zipPath = join(workDir, "big.zip");
    const abort = new AbortController();
    const outcome = await createZip(zipPath, srcs, {
      signal: abort.signal,
      onProgress: () => abort.abort(),
    });
    expect(outcome.cancelled).toBe(false);
    expect(outcome.errors[0]?.message).toContain("4 GiB");
    await expect(lstat(zipPath)).rejects.toThrow();
  }, 10_000);
});

describe("extractZip writes", () => {
  it("reports a short write as an error and removes the partial file", async () => {
    const zipPath = join(workDir, "short.zip");
    await writeFile(
      zipPath,
      zipSync({ "r.bin": randomBytes(3 * MiB) }, { level: 0 }),
    );
    const dest = join(workDir, "dest");
    await mkdir(dest);
    // Not a multiple of the 64 KiB read chunk, so one write is cut short.
    const result = (await runChild(
      `report(await extractZip(${JSON.stringify(zipPath)}, ${JSON.stringify(dest)}));`,
      { fileSizeKiB: 1001 },
    )) as { extractedCount: number; errors: { path: string }[] };
    expect(result).not.toBeNull();
    expect(result.extractedCount).toBe(0);
    expect(result.errors.map((e) => e.path)).toEqual(["r.bin"]);
    await expect(lstat(join(dest, "r.bin"))).rejects.toThrow();
  }, 15_000);

  it("keeps a file private until its final mode is applied", async () => {
    const zipPath = join(workDir, "mode.zip");
    await writeFile(
      zipPath,
      zipSync(
        {
          "r.bin": [
            randomBytes(MiB),
            { os: 3, attrs: (0o100644 << 16) >>> 0, level: 0 },
          ],
        },
        {},
      ),
    );
    const dest = join(workDir, "dest");
    await mkdir(dest);
    const target = join(dest, "r.bin");
    const during = new Set<number>();
    await extractZip(zipPath, dest, {
      onProgress: (p) => {
        if (p.done === 0) during.add(statSync(target).mode & 0o777);
      },
    });
    expect([...during]).toEqual([0o600]);
    expect(statSync(target).mode & 0o777).toBe(0o644);
  });

  // Under Bun this holds even without the mask, because its chmod drops the
  // high bits; plain Node (the npm distribution) is where it matters.
  it.skipIf(!Bun.which("node"))(
    "never restores setuid/setgid/sticky bits (Node)",
    async () => {
      const zipPath = join(workDir, "suid.zip");
      const at = (mode: number) => ({ os: 3, attrs: (mode << 16) >>> 0 });
      await writeFile(
        zipPath,
        zipSync({
          "d/": [new Uint8Array(0), at(0o043777)],
          suid: [new Uint8Array([1]), at(0o104777)],
        }),
      );
      const dest = join(workDir, "dest");
      await mkdir(dest);
      const result = (await runChild(
        `report(await extractZip(${JSON.stringify(zipPath)}, ${JSON.stringify(dest)}));`,
        { runtime: Bun.which("node") as string },
      )) as { extractedCount: number };
      expect(result?.extractedCount).toBe(2);
      expect(statSync(join(dest, "suid")).mode & 0o7777).toBe(0o777);
      expect(statSync(join(dest, "d")).mode & 0o7777).toBe(0o777);
    },
    15_000,
  );
});

describe("extracting a corrupt archive", () => {
  async function extractBytes(bytes: Uint8Array | string) {
    const zipPath = join(workDir, "bad.zip");
    await writeFile(zipPath, bytes);
    const dest = join(workDir, "bad");
    await mkdir(dest);
    const outcome = await extractZip(zipPath, dest);
    expect(outcome.extractedCount).toBe(0);
    expect(outcome.cancelled).toBe(false);
    expect(outcome.errors).toHaveLength(1);
    // Nothing came out, so the directory made for it is gone too.
    expect(await readdir(workDir)).toEqual(["bad.zip"]);
    return outcome;
  }

  it("returns an error for a file that is not a zip", async () => {
    await extractBytes("not a zip");
  }, 5000);

  it("returns an error for a member whose data is damaged", async () => {
    const bytes = zipSync({ "r.bin": randomBytes(300_000) });
    bytes.fill(0xff, 35, 200_000); // header is 30 bytes + 5 of name
    await extractBytes(bytes);
  }, 5000);

  it("returns an error for an unknown compression method", async () => {
    const bytes = zipSync({ "r.bin": new Uint8Array(1000) });
    bytes[8] = 12; // local header's method: bzip2
    await extractBytes(bytes);
  }, 5000);

  it("rejects a forged ZIP64 entry count without walking it", async () => {
    const plain = zipSync({ a: new Uint8Array([1]) });
    const eocd = plain.length - 22;
    const zip64 = new Uint8Array(56 + 20);
    const view = new DataView(zip64.buffer);
    view.setUint32(0, 0x06064b50, true);
    view.setUint32(32, 20_000_000, true); // entries
    view.setUint32(56, 0x07064b50, true);
    view.setUint32(64, eocd, true);
    const outcome = await extractBytes(
      Buffer.concat([plain.subarray(0, eocd), zip64, plain.subarray(eocd)]),
    );
    expect(outcome.errors[0]?.message).toContain("ZIP64");
  }, 1500);

  it("keeps the directory when some members did extract", async () => {
    const zipPath = join(workDir, "part.zip");
    await writeFile(
      zipPath,
      zipSync({ "../evil": new Uint8Array([1]), good: new Uint8Array([1]) }),
    );
    const dest = join(workDir, "part");
    await mkdir(dest);
    const outcome = await extractZip(zipPath, dest);
    expect(outcome.extractedCount).toBe(1);
    expect(await readdir(dest)).toEqual(["good"]);
  });
});

describe("performance guards", () => {
  it("deflates in chunks of at most 128 KiB", async () => {
    const src = join(workDir, "chunks.bin");
    await writeFile(src, randomBytes(MiB));
    let last = 0;
    let largest = 0;
    await createZip(join(workDir, "chunks.zip"), [src], {
      onProgress: (p) => {
        largest = Math.max(largest, p.bytesDone - last);
        last = p.bytesDone;
      },
    });
    expect(last).toBe(MiB);
    expect(largest).toBeLessThanOrEqual(128 * 1024);
  });

  it("only loads fflate lazily", async () => {
    const imports = new Bun.Transpiler({ loader: "ts" }).scanImports(
      await readFile(ZIP_MODULE, "utf8"),
    );
    const kinds = imports.filter((i) => i.path === "fflate").map((i) => i.kind);
    expect(new Set(kinds)).toEqual(new Set(["dynamic-import"]));
  });
});
