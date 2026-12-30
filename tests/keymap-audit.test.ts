// tests/keymap-audit.test.ts — modal capture: what a key may do while an
// overlay is open, and that pasted text can never reach a binding.

import { describe, expect, it } from "bun:test";
import { DEFAULT_SORT } from "../src/fsapi/scan.ts";
import { BINDINGS, ESCAPE_HELP, resolveAction } from "../src/keymap.ts";
import type { AppState, Overlay } from "../src/state/store.ts";
import type { Key } from "../src/term/input.ts";

function makeState(overrides: Partial<AppState> = {}): AppState {
  return {
    cwd: "/tmp/somewhere",
    entries: [],
    scanError: null,
    cursor: 0,
    scrollTop: 0,
    marked: new Set(),
    view: "list",
    showHidden: false,
    sort: DEFAULT_SORT,
    clipboard: null,
    overlay: null,
    message: null,
    archive: null,
    filter: null,
    ...overrides,
  };
}

function key(name: string, overrides: Partial<Key> = {}): Key {
  return { name, ctrl: false, shift: false, alt: false, raw: "", ...overrides };
}

const progress: Overlay = {
  kind: "progress",
  label: "Copying",
  done: 0,
  total: 1,
  currentPath: "",
  bytesDone: 0,
  bytesTotal: 0,
};
const preview: Overlay = {
  kind: "preview",
  path: "/tmp/a",
  lines: [],
  scrollOffset: 0,
  loading: false,
  error: null,
  truncated: false,
};
const confirm: Overlay = { kind: "confirm", message: "", paths: [] };

describe("progress overlay", () => {
  it("swallows every bound key", () => {
    const state = makeState({ overlay: progress });
    const names = [..."abcdefghijklmnopqrstuvwxyzCS?./`"].concat(
      "up down left right enter space backspace delete tab home end pageup pagedown".split(
        " ",
      ),
    );
    for (const name of names) {
      // Guards the list itself: each modifier-free binding is exercised.
      expect(resolveAction(key(name), state)).toBeNull();
    }
    expect(resolveAction(key("c", { ctrl: true }), state)).toBeNull();
    expect(resolveAction(key("a", { ctrl: true }), state)).toBeNull();
    expect(resolveAction(key("up", { shift: true }), state)).toBeNull();
    for (const binding of BINDINGS) {
      expect(
        names.some((n) => binding.matches(key(n))) ||
          ["Ctrl+A", "Ctrl+C", "Shift+↑"].includes(binding.display[0] ?? ""),
      ).toBe(true);
    }
  });

  it("still cancels on Escape", () => {
    expect(
      resolveAction(key("escape"), makeState({ overlay: progress })),
    ).toEqual({ type: "closeOverlay" });
  });
});

describe("an overlay opened over an active filter", () => {
  const filter = { query: "ab" };

  it("gets the keys instead of the filter", () => {
    expect(
      resolveAction(key("j"), makeState({ filter, overlay: preview })),
    ).toEqual({ type: "previewScroll", delta: 1 });
    expect(
      resolveAction(key("y"), makeState({ filter, overlay: confirm })),
    ).toEqual({ type: "confirmYes" });
    expect(
      resolveAction(key("j"), makeState({ filter, overlay: progress })),
    ).toBeNull();
  });
});

describe("Escape help text", () => {
  it("lists the steps in their real precedence, filter included", () => {
    expect(ESCAPE_HELP.description).toBe(
      "Close overlay > filter > marks/clipboard > archive > go up",
    );
  });
});

describe("pasted text", () => {
  const paste = key("paste", { paste: "dy" });

  it("becomes pasteText in every state, never a binding", () => {
    for (const state of [
      makeState(),
      makeState({ filter: { query: "" } }),
      makeState({ overlay: confirm }),
      makeState({ overlay: preview }),
      makeState({ overlay: progress }),
    ]) {
      expect(resolveAction(paste, state)).toEqual({
        type: "pasteText",
        text: "dy",
      });
    }
    expect(BINDINGS.some((b) => b.matches(paste))).toBe(false);
  });

  it("is ignored when nothing printable was pasted", () => {
    expect(resolveAction(key("paste", { paste: "" }), makeState())).toBeNull();
  });
});
