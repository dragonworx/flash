// tests/term-audit.test.ts — regression tests for the terminal layer: escape
// injection through titles and cells, the ASCII fast path, and the input
// parser's handling of split, unterminated, and pasted input.

import { afterEach, describe, expect, it, jest } from "bun:test";
import { EventEmitter } from "node:events";
import { enterSession, leaveSession } from "../src/term/caps.ts";
import { Input, type Key } from "../src/term/input.ts";
import { setTitle } from "../src/term/osc.ts";
import { Screen } from "../src/term/screen.ts";
import { graphemes, isPlainAscii, stringWidth } from "../src/term/width.ts";

const nativeWidth = Bun.stringWidth;
const setNativeWidth = (fn: typeof nativeWidth | undefined) => {
  (Bun as { stringWidth: typeof nativeWidth | undefined }).stringWidth = fn;
};

afterEach(() => setNativeWidth(nativeWidth));

const range = (lo: number, hi: number) =>
  Array.from({ length: hi - lo + 1 }, (_, i) => String.fromCodePoint(lo + i));

const HIDDEN = [
  ...range(0x80, 0x9f),
  ...range(0x200e, 0x200f),
  ...range(0x202a, 0x202e),
  ...range(0x2066, 0x2069),
  "\u061c",
];

describe("setTitle", () => {
  it("strips every C0/C1 control so a path cannot end the title early", () => {
    const controls = [...range(0, 0x1f), ...range(0x7f, 0x9f)].join("");
    expect(setTitle(`a${controls}b`)).toBe("\x1b]0;ab\x1b\\");
    expect(setTitle("x\x07\x1b]52;c;ZXZpbA==\x07")).toBe(
      "\x1b]0;x]52;c;ZXZpbA==\x1b\\",
    );
  });
});

for (const runtime of ["native", "fallback"] as const) {
  describe(`hidden controls (${runtime} width)`, () => {
    const use = () =>
      setNativeWidth(runtime === "native" ? nativeWidth : undefined);

    it("are zero width and never reach the terminal", () => {
      use();
      for (const c of HIDDEN) {
        const label = c.codePointAt(0)?.toString(16);
        expect([label, stringWidth(`a${c}b`)]).toEqual([label, 2]);
        const screen = new Screen(12, 1, () => {});
        screen.put(0, 0, `${c}a${c}b${c}e\u0301${c}世${c}`);
        expect([label, screen.renderPlainText()]).toEqual([
          label,
          "abe\u0301世",
        ]);
        expect(screen.flush().includes(c)).toBe(false);
      }
    });

    it("leave joiners, accents, and variation selectors alone", () => {
      use();
      for (const g of ["👨‍👩‍👧", "e\u0301", "❤\ufe0f"]) {
        const screen = new Screen(6, 1, () => {});
        screen.put(0, 0, `${g}|`);
        expect(screen.renderPlainText()).toBe(`${g}|`);
      }
      expect(stringWidth("👨‍👩‍👧")).toBe(2);
      expect(stringWidth("e\u0301")).toBe(1);
    });
  });
}

describe("printable-ASCII fast path", () => {
  const ascii = range(0x20, 0x7e).join("");

  it("isPlainAscii accepts exactly 0x20-0x7e", () => {
    expect(isPlainAscii(ascii)).toBe(true);
    expect(isPlainAscii("")).toBe(true);
    for (const c of ["\x1f", "\n", "\x7f", "\x80", "é", "世"])
      expect(isPlainAscii(`a${c}`)).toBe(false);
  });

  it("matches the slow path cell for cell, including clipping", () => {
    expect(stringWidth(ascii)).toBe(nativeWidth(ascii));
    const segmenter = new Intl.Segmenter(undefined, {
      granularity: "grapheme",
    });
    expect(graphemes(ascii)).toEqual(
      [...segmenter.segment(ascii)].map((s) => s.segment),
    );
    // A trailing BOM is dropped by put() but forces the slow path.
    for (const x of [-200, -5, 0, 3, 39, 40, 60]) {
      const style = { fg: 0x112233, bg: 0x445566, attr: 1 };
      const fast = new Screen(40, 1, () => {});
      const slow = new Screen(40, 1, () => {});
      // Pre-existing wide glyphs, so stale continuation cells are covered.
      for (const s of [fast, slow]) s.put(0, 0, "世".repeat(20));
      fast.put(x, 0, ascii, style);
      slow.put(x, 0, `${ascii}\ufeff`, style);
      expect(fast.flush()).toBe(slow.flush());
    }
  });
});

// ── input ──

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function collect() {
  const input = new Input(
    new EventEmitter() as unknown as NodeJS.ReadableStream,
  );
  const keys: Key[] = [];
  const bgColors: number[] = [];
  input.onKey((k) => keys.push(k));
  input.onBgColor((c) => bgColors.push(c));
  return { input, keys, bgColors, names: () => keys.map((k) => k.name) };
}

describe("Input: escapes", () => {
  it("parses two Escapes in one chunk as two escape keys", async () => {
    const { input, keys, names } = collect();
    input.feed("\x1b\x1b");
    expect(names()).toEqual(["escape"]);
    await sleep(80);
    expect(names()).toEqual(["escape", "escape"]);
    expect(keys.every((k) => !k.alt && !k.ctrl)).toBe(true);
  });

  it("parses Escape followed by an arrow in one chunk", () => {
    const { input, names } = collect();
    input.feed("\x1b\x1b[A");
    expect(names()).toEqual(["escape", "up"]);
  });

  it("does not fire the lone-Escape timer once a sequence has begun", async () => {
    const { input, names } = collect();
    input.feed("\x1b");
    input.feed("[");
    await sleep(80);
    input.feed("A");
    expect(names()).toEqual(["up"]);
  });
});

describe("Input: unterminated sequences", () => {
  for (const c of ["]", "[", "O"]) {
    it(`emits alt+${c} after a timeout, then keeps working`, async () => {
      const { input, keys } = collect();
      input.feed(`\x1b${c}`);
      await sleep(1100);
      expect(keys).toMatchObject([{ name: c, alt: true }]);
      input.feed("q");
      expect(keys[1]).toMatchObject({ name: "q", alt: false });
    });
  }

  it("discards an unfinished OSC after the timeout", async () => {
    const { input, names } = collect();
    input.feed("\x1b]");
    input.feed("11;rgb:12");
    await sleep(1100);
    expect(names()).toEqual([]);
    input.feed("q");
    expect(names()).toEqual(["q"]);
  });

  it("still parses an OSC 11 reply that arrives slowly", async () => {
    const { input, bgColors, names } = collect();
    input.feed("\x1b]11;rgb:1e1e/");
    await sleep(200);
    input.feed("1e1e/2b2b\x1b");
    await sleep(100);
    input.feed("\\");
    expect(bgColors).toEqual([0x1e1e2b]);
    expect(names()).toEqual([]);
  });

  it("bounds the pending buffer, and swallows the rest of an oversized OSC", () => {
    const { input, names } = collect();
    input.feed("\x1b]52;c;");
    for (let i = 0; i < 500; i++) input.feed("d".repeat(100));
    const pending = (input as unknown as { buffer: string }).buffer;
    expect(pending.length).toBeLessThanOrEqual(4096);
    input.feed("\x1b\\q");
    expect(names()).toEqual(["q"]);
  });

  for (const c of ["]", "[", "O"]) {
    it(`a paste right after alt+${c} is still a paste`, () => {
      const { input, keys } = collect();
      input.feed(`\x1b${c}`);
      input.feed("\x1b[200~dy\x1b[201~");
      expect(keys).toMatchObject([
        { name: c, alt: true },
        { name: "paste", paste: "dy" },
      ]);
    });
  }
});

describe("Input: UTF-8 split across chunks", () => {
  it("reassembles a character no matter where it is split", () => {
    for (const ch of ["é", "世", "🎉"]) {
      const bytes = Buffer.from(ch);
      for (let cut = 1; cut < bytes.length; cut++) {
        const { input, names } = collect();
        input.feed(bytes.subarray(0, cut));
        input.feed(bytes.subarray(cut));
        expect(names()).toEqual([ch]);
      }
    }
  });
});

describe("Input: bracketed paste", () => {
  it("delivers one event with the text, wherever the chunks are split", () => {
    const bytes = Buffer.from("j\x1b[200~m777é\x1b[201~k");
    for (let cut = 3; cut < bytes.length; cut++) {
      const { input, keys } = collect();
      input.feed(bytes.subarray(0, cut));
      input.feed(bytes.subarray(cut));
      expect(keys.map((k) => k.paste ?? k.name)).toEqual(["j", "m777é", "k"]);
    }
    const { input, keys } = collect();
    for (const b of bytes) input.feed(Buffer.from([b]));
    expect(keys.map((k) => k.paste ?? k.name)).toEqual(["j", "m777é", "k"]);
  });

  it("strips newlines and control characters from the text", () => {
    const { input, keys } = collect();
    input.feed("\x1b[200~a\r\nb\x1b[31m\x03\x7f\x9b\u2028c\x1b[201~");
    expect(keys.map((k) => k.paste)).toEqual(["ab[31mc"]);
  });

  it("caps the text at 1 MB and discards the excess", () => {
    const { input, keys } = collect();
    input.feed("\x1b[200~");
    for (let i = 0; i < 30; i++) input.feed("d".repeat(100_000));
    input.feed("\x1b[201~q");
    expect(keys.map((k) => k.name)).toEqual(["paste", "q"]);
    expect(keys[0]?.paste?.length).toBe(1024 * 1024);
  });
});

describe("Input: unterminated paste", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("is abandoned only after 10 s of silence", () => {
    jest.useFakeTimers();
    const { input, names } = collect();
    input.feed("\x1b[200~d");
    jest.advanceTimersByTime(9_000);
    input.feed("y"); // still pasting; restarts the clock
    jest.advanceTimersByTime(9_000);
    input.feed("q");
    expect(names()).toEqual([]);
    jest.advanceTimersByTime(10_001);
    input.feed("q");
    expect(names()).toEqual(["q"]);
  });
});

describe("session: bracketed paste", () => {
  it("is enabled on entry and disabled on exit", () => {
    const stdin = process.stdin as unknown as { setRawMode: unknown };
    const savedRaw = stdin.setRawMode;
    const savedWrite = process.stdout.write;
    let out = "";
    process.stdout.write = ((s: string) => {
      out += s;
      return true;
    }) as typeof process.stdout.write;
    let entered = "";
    try {
      stdin.setRawMode = () => {};
      enterSession();
      entered = out;
      out = "";
      leaveSession();
    } finally {
      process.stdout.write = savedWrite;
      stdin.setRawMode = savedRaw;
    }
    expect(entered).toContain("\x1b[?2004h");
    expect(entered).not.toContain("\x1b[?2004l");
    expect(out).toContain("\x1b[?2004l");
  });
});
