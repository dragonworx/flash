// tests/store-audit.test.ts — regressions for the store/main/ui findings of
// the security, performance and maintainability audit.

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createZip } from "../src/fsapi/archive/zip.ts";
import type { Entry } from "../src/fsapi/entry.ts";
import { loadGotoBookmarks } from "../src/fsapi/goto.ts";
import * as queue from "../src/fsapi/ops/queue.ts";
import { Store } from "../src/state/store.ts";
import { Screen } from "../src/term/screen.ts";
import { stringWidth } from "../src/term/width.ts";
import { renderBookmarksOverlay } from "../src/ui/overlay/bookmarks.ts";
import { until } from "./helpers.ts";

let root: string;
let gotoHome: string;
let originalGotoHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "flash-store-audit-"));
  gotoHome = mkdtempSync(join(tmpdir(), "flash-store-audit-goto-"));
  originalGotoHome = process.env.GOTO_HOME;
  process.env.GOTO_HOME = gotoHome;
});

afterEach(() => {
  if (originalGotoHome === undefined) {
    // biome-ignore lint/performance/noDelete: see tests/config.test.ts
    delete process.env.GOTO_HOME;
  } else {
    process.env.GOTO_HOME = originalGotoHome;
  }
  rmSync(root, { recursive: true, force: true });
  rmSync(gotoHome, { recursive: true, force: true });
});

async function loaded(cwd: string = root): Promise<Store> {
  const store = new Store({ cwd });
  await store.load(cwd);
  return store;
}

function at(store: Store, name: string): Entry {
  const idx = store.visibleEntries().findIndex((e) => e.name === name);
  if (idx < 0) throw new Error(`no such entry: ${name}`);
  store.setCursorIndex(idx);
  return store.visibleEntries()[idx] as Entry;
}

function mkdir(...parts: string[]): string {
  const path = join(root, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

function file(path: string, contents = "x"): string {
  writeFileSync(path, contents);
  return path;
}

function names(store: Store): string[] {
  return store.visibleEntries().map((e) => e.name);
}

const message = (store: Store): string => store.getState().message?.text ?? "";
const modeOf = (path: string): number => statSync(path).mode & 0o7777;

describe("permissions never follow a symlink", () => {
  it("refuses to open on a symlink", async () => {
    const secret = file(join(root, "secret"));
    chmodSync(secret, 0o600);
    symlinkSync("secret", join(root, "link"));
    const store = await loaded();
    at(store, "link");
    store.startPermissions();
    expect(store.getState().overlay).toBeNull();
    expect(message(store)).toContain("cannot change permissions of a symlink");
    await store.applyPermissions();
    expect(modeOf(secret)).toBe(0o600);
  });

  it("skips symlinks in a batch, seeds from a real file, and says so", async () => {
    const secret = file(join(root, "secret"));
    chmodSync(secret, 0o600);
    const dir = mkdir("d");
    symlinkSync("../secret", join(dir, "a-link"));
    const plain = file(join(dir, "b-file"));
    chmodSync(plain, 0o640);
    const store = await loaded(dir);
    store.markAll();
    store.startPermissions();
    const overlay = store.getState().overlay;
    if (overlay?.kind !== "permissions") throw new Error("overlay not open");
    expect(overlay.rwxBits).toBe(0o640);
    await store.applyPermissions();
    expect(modeOf(secret)).toBe(0o600);
    expect(modeOf(plain)).toBe(0o640);
    expect(message(store)).toContain("1 symlink skipped");
  });
});

describe("a superseded scan is dropped", () => {
  function bigAndSmall(): { a: string; b: string } {
    const a = mkdir("a");
    for (let i = 0; i < 1500; i++) file(join(a, `f${i}`), "");
    const b = mkdir("b");
    file(join(b, "only"));
    return { a, b };
  }

  it("refresh(a) then load(b) ends in b", async () => {
    const { a, b } = bigAndSmall();
    const store = await loaded(a);
    const stale = store.refresh(a);
    await store.load(b);
    await stale;
    expect(store.getState().cwd).toBe(b);
    expect(names(store)).toEqual(["..", "only"]);
  });

  it("load(a) then load(b) ends in b", async () => {
    const { a, b } = bigAndSmall();
    const store = await loaded(root);
    const stale = store.load(a);
    await store.load(b);
    await stale;
    expect(store.getState().cwd).toBe(b);
    expect(names(store)).toEqual(["..", "only"]);
  });

  it("a refresh started mid-navigation neither wins nor cancels it", async () => {
    const { a, b } = bigAndSmall();
    const store = await loaded(b);
    const nav = store.load(a);
    await store.refresh(b);
    await nav;
    expect(store.getState().cwd).toBe(a);
  });

  it("a refresh keeps a cursor move made while it was scanning", async () => {
    const { a } = bigAndSmall();
    const store = await loaded(a);
    const refreshing = store.refresh(a);
    store.setCursorIndex(40);
    await refreshing;
    expect(store.getState().cursor).toBe(40);
  });
});

describe("archives", () => {
  async function insideZip(): Promise<Store> {
    file(join(root, "member"));
    await createZip(join(root, "t.zip"), [join(root, "member")]);
    const store = await loaded();
    at(store, "t.zip");
    await store.enter();
    expect(store.getState().archive).not.toBeNull();
    return store;
  }

  it("loading a real directory leaves the archive", async () => {
    const store = await insideZip();
    const other = mkdir("other");
    file(join(other, "real.txt"));
    await store.load(other);
    expect(store.getState().archive).toBeNull();
    expect(names(store)).toEqual(["..", "real.txt"]);
  });

  it("nothing inside an archive can be marked", async () => {
    const store = await insideZip();
    at(store, "member");
    store.toggleMarkAtCursor();
    store.moveCursorTo("home");
    store.extendSelection("down");
    store.markAll();
    expect(store.getState().marked.size).toBe(0);
    expect(store.getState().cursor).toBe(1); // Shift+down still moves
  });
});

type JobName =
  | "runPasteJob"
  | "runCutJob"
  | "runDeleteJob"
  | "runCreateArchiveJob"
  | "runExtractArchiveJob";

describe("jobs", () => {
  const jobs: [JobName, (store: Store) => Promise<void>][] = [
    ["runPasteJob", (store) => pasteInto(store, "copy")],
    ["runCutJob", (store) => pasteInto(store, "cut")],
    [
      "runDeleteJob",
      async (store) => {
        await store.startDelete();
        await store.confirmDelete();
      },
    ],
    [
      "runCreateArchiveJob",
      async (store) => {
        store.startArchive();
        await store.submitPrompt();
      },
    ],
    ["runExtractArchiveJob", (store) => store.startExtract()],
  ];

  async function pasteInto(store: Store, mode: "copy" | "cut"): Promise<void> {
    if (mode === "copy") store.copy();
    else store.cut();
    await store.load(mkdir("dest"));
    await store.paste();
  }

  for (const [name, run] of jobs) {
    it(`${name} throwing closes the overlay and reports the error`, async () => {
      file(join(root, "a.zip"));
      const store = await loaded();
      at(store, "a.zip");
      const spy = spyOn(queue, name).mockImplementation(() =>
        Promise.reject(new Error("boom")),
      );
      try {
        await run(store);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
      expect(store.getState().overlay).toBeNull();
      expect(store.getState().message?.kind).toBe("error");
      expect(message(store)).toContain("boom");
    });
  }

  it("throttles progress repaints", async () => {
    const src = mkdir("src");
    for (let i = 0; i < 400; i++) file(join(src, `f${i}`));
    const dest = mkdir("dest");
    const store = await loaded();
    at(store, "src");
    store.copy();
    await store.load(dest);
    let repaints = 0;
    store.subscribe(() => {
      if (store.getState().overlay?.kind === "progress") repaints++;
    });
    const start = performance.now();
    await store.paste();
    const elapsed = performance.now() - start;
    expect(existsSync(join(dest, "src", "f399"))).toBe(true);
    expect(repaints).toBeLessThanOrEqual(3 + Math.ceil(elapsed / 40));
    expect(store.getState().overlay).toBeNull();
  });
});

describe("delete targets", () => {
  it("refuses an ancestor of the current directory", async () => {
    const child = mkdir("top", "child");
    file(join(root, "top", "keep"));
    const store = await loaded();
    at(store, "top");
    store.toggleMarkAtCursor();
    await store.load(child);
    await store.startDelete();
    expect(store.getState().overlay).toBeNull();
    expect(store.getState().message?.kind).toBe("error");
    expect(message(store)).toContain("current directory");
  });

  it("refuses an ancestor reached through a symlink", async () => {
    mkdir("real", "child");
    symlinkSync(join(root, "real"), join(root, "alias"));
    const store = await loaded();
    at(store, "real");
    store.toggleMarkAtCursor();
    await store.load(join(root, "alias", "child"));
    await store.startDelete();
    expect(store.getState().overlay).toBeNull();
  });

  it("does not mistake a sibling with the same prefix for an ancestor", async () => {
    mkdir("top");
    const cwd = mkdir("top-2");
    const store = await loaded();
    at(store, "top");
    store.toggleMarkAtCursor();
    await store.load(cwd);
    await store.startDelete();
    expect(store.getState().overlay?.kind).toBe("confirm");
  });

  it("counts targets outside the current directory", async () => {
    const a = mkdir("a");
    const b = mkdir("b");
    for (const n of ["1", "2", "3"]) file(join(a, n));
    for (const n of ["4", "5"]) file(join(b, n));
    const store = await loaded(a);
    store.markAll();
    await store.load(b);
    store.markAll();
    await store.startDelete();
    const overlay = store.getState().overlay;
    if (overlay?.kind !== "confirm") throw new Error("overlay not open");
    expect(overlay.message).toBe("Delete 5 items (3 outside this folder)?");
  });

  it("says so when the only target is outside", async () => {
    const a = mkdir("a");
    file(join(a, "x"));
    const store = await loaded(a);
    store.markAll();
    await store.load(mkdir("b"));
    await store.startDelete();
    const overlay = store.getState().overlay;
    if (overlay?.kind !== "confirm") throw new Error("overlay not open");
    expect(overlay.message).toBe("Delete 'x' (outside this folder)?");
  });
});

describe("goto bookmarks", () => {
  it("drops entries whose path is not a usable string", () => {
    file(
      join(gotoHome, "config.json"),
      JSON.stringify({ n: 5, nil: null, o: { a: 1 }, empty: "", ok: "/tmp" }),
    );
    file(join(gotoHome, ".usage.json"), JSON.stringify({ ok: "soon" }));
    expect(loadGotoBookmarks()).toEqual([{ name: "ok", path: "/tmp" }]);
  });

  it("sizes the name column by display width", () => {
    const screen = new Screen(80, 12, () => {});
    const name = "日本語プロジェクト";
    renderBookmarksOverlay(screen, 80, 12, {
      items: [{ name, path: "/tmp/x" }],
      cursor: 0,
    });
    expect(stringWidth(name)).toBe(18);
    expect(screen.renderPlainText()).toContain(name);
  });
});

describe("copy path quoting", () => {
  async function copied(name: string): Promise<string | null> {
    file(join(root, name));
    const store = await loaded();
    at(store, name);
    return store.pathClipboardText("newline");
  }

  it("leaves safe paths bare", async () => {
    expect(await copied("plain-file_1.txt")).toBe(
      join(root, "plain-file_1.txt"),
    );
  });

  it("quotes shell metacharacters, newlines and quotes", async () => {
    expect(await copied("a;b")).toBe(`'${root}/a;b'`);
    expect(await copied("a\nrm x")).toBe(`'${root}/a\nrm x'`);
    expect(await copied("it's")).toBe(`'${root}/it'\\''s'`);
  });

  it("keeps a ~/ prefix outside the quotes so the shell still expands it", async () => {
    const store = await loaded();
    store.getState().marked.add(join(homedir(), "My Docs"));
    expect(store.pathClipboardText("newline")).toBe("~/'My Docs'");
  });
});

describe("cut outcome reporting", () => {
  it("says a cut pasted where it already lives is already here", async () => {
    file(join(root, "f"));
    const store = await loaded();
    at(store, "f");
    store.cut();
    await store.paste();
    expect(message(store)).toContain("already here");
    expect(store.getState().message?.kind).toBe("info");
    expect(store.getState().clipboard).toBeNull();
    expect(existsSync(join(root, "f"))).toBe(true);
  });
});

describe("visibleEntries memo", () => {
  it("returns the same array until something it depends on changes", async () => {
    for (const n of ["b", "a", ".h"]) file(join(root, n));
    const store = await loaded();
    const first = store.visibleEntries();
    store.moveCursor(1);
    expect(store.visibleEntries()).toBe(first);

    store.toggleHidden();
    expect(names(store)).toEqual(["..", ".h", "a", "b"]);
    store.toggleSortReverse();
    expect(names(store)).toEqual(["..", "b", "a", ".h"]);
    store.startFilter();
    store.filterChar("a");
    expect(names(store)).toEqual(["..", "a"]);
    store.closeFilter();
    file(join(root, "c"));
    await store.refresh(root);
    expect(names(store)).toContain("c");
  });
});

describe("directory sizes across a refresh", () => {
  it("keeps the size of an unchanged directory and recomputes a changed one", async () => {
    const same = mkdir("same");
    const changed = mkdir("changed");
    file(join(same, "f"), "1234");
    file(join(changed, "f"), "12");
    const store = await loaded();
    await until(() => store.dirSizes().size === 2);

    file(join(root, "log"));
    file(join(changed, "g"), "345");
    await store.refresh(root);
    expect(store.dirSizes().get(same)).toBe(4);
    await until(() => store.dirSizes().get(changed) === 5);

    rmSync(changed, { recursive: true });
    await store.refresh(root);
    expect(store.dirSizes().has(changed)).toBe(false);
  });

  it("does not restart a walk still in flight", async () => {
    const big = mkdir("big");
    for (let i = 0; i < 60; i++) {
      const sub = mkdir("big", `d${i}`);
      for (let j = 0; j < 20; j++) file(join(sub, `f${j}`));
    }
    const store = await loaded();
    // Refresh faster than the walk can finish; restarting it every time
    // would mean it never does.
    let resolved = false;
    for (let i = 0; i < 400 && !resolved; i++) {
      await store.refresh(root);
      resolved = store.dirSizes().has(big);
    }
    expect(store.dirSizes().get(big)).toBe(1200);
  });

  it("notices a deep change made while browsing below", async () => {
    const deep = mkdir("sub", "deep");
    file(join(deep, "f"), "1234");
    const store = await loaded();
    const sub = join(root, "sub");
    await until(() => store.dirSizes().get(sub) === 4);
    const before = lstatSync(sub).mtimeMs;

    await store.load(deep);
    file(join(deep, "g"), "56");
    await store.refresh(deep);
    await store.load(root);
    expect(lstatSync(sub).mtimeMs).toBe(before);
    await until(() => store.dirSizes().get(sub) === 6);
  });
});

describe("git status across a refresh", () => {
  it("keeps showing the old value, and rate-limits recomputation", async () => {
    const repo = mkdir("repo");
    const git = Bun.spawnSync(["git", "init", "--quiet"], { cwd: repo });
    expect(git.exitCode).toBe(0);
    const store = await loaded();
    const changes = () => store.gitStatuses().get(repo)?.changes;
    await until(() => changes() === 0);

    file(join(repo, "one"));
    await store.refresh(root);
    expect(changes()).toBe(0); // still the old value, not blank
    await until(() => changes() === 1);

    file(join(repo, "two"));
    await store.refresh(root);
    await store.refresh(root);
    await Bun.sleep(300); // inside the rate limit: nothing may recompute
    expect(changes()).toBe(1);
    await until(() => changes() === 2, 5000); // the trailing recompute
  }, 10_000);
});

describe("pasted text", () => {
  it("goes into an open prompt at the cursor", async () => {
    const store = await loaded();
    store.startMkdir();
    store.promptInsertChar("a");
    store.promptInsertChar("z");
    store.promptMoveLeft();
    store.pasteText("日本");
    const overlay = store.getState().overlay;
    if (overlay?.kind !== "prompt") throw new Error("overlay not open");
    expect(overlay.value).toBe("a日本z");
    expect(overlay.cursor).toBe(3);
  });

  it("extends an active filter, and is ignored everywhere else", async () => {
    file(join(root, "abc"));
    file(join(root, "xyz"));
    const store = await loaded();
    store.pasteText("dy");
    expect(store.getState().filter).toBeNull();
    expect(store.getState().overlay).toBeNull();

    store.startFilter();
    store.pasteText("bc");
    expect(names(store)).toEqual(["..", "abc"]);
    store.startHelp();
    store.pasteText("zzz");
    expect(store.getState().filter).toEqual({ query: "bc" });
  });
});
