// term/input.ts — raw stdin bytes -> Key events, plus focus in/out events.
//
// Feed it bytes (via `feed()` directly, in tests, or through `start()` on a
// real stdin) and it emits parsed `Key` objects through `onKey`. Handles
// CSI sequences for arrows, Home/End, PgUp/PgDn, Insert/Delete, F1-F12, and
// modified variants (`\x1b[1;5A` = ctrl+up). No mouse parsing — the plan
// forbids it outright, so grabbing the mouse never breaks click-drag
// selection in herdr or tmux.
//
// A lone ESC (0x1b) is ambiguous: it might be the Escape key on its own, or
// the first byte of a multi-byte sequence still arriving. `caps.ts` enables
// focus reporting and bracketed paste, so both `\x1b[I`/`\x1b[O` and
// `\x1b[200~`/`\x1b[201~` will show up on stdin:
//   - `\x1b[I` / `\x1b[O` are parsed and dispatched through `onFocus`, never
//     as an `I`/`O` keypress.
//   - Everything between `\x1b[200~` and `\x1b[201~` becomes one `Key` with
//     `paste` set, never individual keypresses — otherwise pasting `dy`
//     would delete a file.
//   - Any CSI/SS3 sequence this parser does not recognize is silently
//     discarded rather than surfaced as a phantom keypress.
//
// A lone ESC with nothing following within ~50ms is the Escape key;
// otherwise it begins a sequence. herdr's own binary references flushing a
// lone escape after an input timeout, i.e. the host multiplexer already
// delays escapes in flight — 50ms leaves room for that rather than racing
// it (an earlier 25ms budget did not).
//
// A sequence that has begun but not finished gets a longer deadline
// (INCOMPLETE_TIMEOUT_MS) and a bounded buffer. Alt+] sends exactly the
// bytes that open an OSC, so without a deadline it would swallow every later
// key, Ctrl+C and Escape included, waiting for a terminator.
//
// `ESC ]` (OSC) is the odd one out: unlike every CSI/SS3 sequence above,
// this codebase also *sends* an OSC query it expects a reply to
// (term/bgColor.ts's OSC 11 background-color query, re-sent periodically by
// main.ts so a terminal theme switch mid-session is picked up) — so a reply
// arriving here is expected traffic, not noise. `consumeOSC` recognizes it
// and dispatches a `bgColor` event; any other OSC content (an unsolicited
// one from the terminal, or garbage) is discarded the same as an
// unrecognized CSI, never surfaced as a phantom keypress.

import { StringDecoder } from "node:string_decoder";
import { parseBackgroundReply } from "./bgColor.ts";

export type Key = {
  name: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  raw: string;
  /**
   * Set only for a bracketed paste (`name: "paste"`, `raw: ""`): the pasted
   * text on one line, control characters and newlines already removed.
   * Possibly empty. Check this before looking at `name`.
   */
  paste?: string;
};

type Event =
  | { kind: "key"; key: Key }
  | { kind: "pasteStart" }
  | { kind: "focus"; focused: boolean }
  | { kind: "bgColor"; color: number };

/** A parse step consumed `length` bytes; `event` is null for a discard. */
type Consumed = { length: number; event: Event | null };

const INCOMPLETE = Symbol("incomplete");
const AMBIGUOUS_ESCAPE = Symbol("ambiguous-escape");
type ParseOutcome = Consumed | typeof INCOMPLETE | typeof AMBIGUOUS_ESCAPE;

const ESC = 0x1b;
const ESCAPE_TIMEOUT_MS = 50;
// Long enough for an OSC 11 reply trickling in over a slow link.
const INCOMPLETE_TIMEOUT_MS = 1000;
const MAX_PENDING = 4096;

const PASTE_END = "\x1b[201~";
const MAX_PASTE = 1024 * 1024;
// Silence, not total duration, after which a paste with no end marker is
// abandoned. Generous because the cost is lopsided: giving up during a mere
// network stall would run the rest of the paste as keybindings.
const PASTE_IDLE_TIMEOUT_MS = 10_000;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control bytes is the point
const PASTE_STRIPPED = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/g;

// ── plain (non-escape) bytes ──

function consumePlain(buf: string): Consumed {
  const cp = buf.codePointAt(0) ?? buf.charCodeAt(0);
  const chars = String.fromCodePoint(cp);
  const raw = buf.slice(0, chars.length);

  if (cp === 0x03)
    return keyResult(raw, {
      name: "c",
      ctrl: true,
      shift: false,
      alt: false,
      raw,
    });
  if (cp === 0x0d)
    return keyResult(raw, {
      name: "enter",
      ctrl: false,
      shift: false,
      alt: false,
      raw,
    });
  if (cp === 0x09)
    return keyResult(raw, {
      name: "tab",
      ctrl: false,
      shift: false,
      alt: false,
      raw,
    });
  if (cp === 0x7f)
    return keyResult(raw, {
      name: "backspace",
      ctrl: false,
      shift: false,
      alt: false,
      raw,
    });
  if (cp === 0x20)
    return keyResult(raw, {
      name: "space",
      ctrl: false,
      shift: false,
      alt: false,
      raw,
    });
  if (cp > 0 && cp < 0x20) {
    // Other C0 control chars map to ctrl+letter: 0x01 -> ctrl+a, etc.
    const letter = String.fromCharCode(cp + 0x60);
    return keyResult(raw, {
      name: letter,
      ctrl: true,
      shift: false,
      alt: false,
      raw,
    });
  }
  return keyResult(raw, {
    name: chars,
    ctrl: false,
    shift: false,
    alt: false,
    raw,
  });
}

function keyResult(raw: string, key: Key): Consumed {
  return { length: raw.length, event: { kind: "key", key } };
}

// ── escape sequences ──

function modFlags(mod: number): {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
} {
  const m = Math.max(0, mod - 1);
  return { shift: (m & 1) !== 0, alt: (m & 2) !== 0, ctrl: (m & 4) !== 0 };
}

function modKey(
  raw: string,
  name: string,
  modParam: number | undefined,
): Consumed {
  const { ctrl, shift, alt } = modFlags(modParam ?? 1);
  return {
    length: raw.length,
    event: { kind: "key", key: { name, ctrl, shift, alt, raw } },
  };
}

const ARROW_NAMES: Record<string, string> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
};

const TILDE_NAMES: Record<number, string> = {
  1: "home",
  7: "home",
  2: "insert",
  3: "delete",
  4: "end",
  8: "end",
  5: "pageup",
  6: "pagedown",
  11: "f1",
  12: "f2",
  13: "f3",
  14: "f4",
  15: "f5",
  17: "f6",
  18: "f7",
  19: "f8",
  20: "f9",
  21: "f10",
  23: "f11",
  24: "f12",
  // 200/201 are bracketed-paste markers: 200 is handled in `csiToEvent`, and
  // a stray 201 falls through to the discard case there.
};

const SS3_NAMES: Record<string, string> = {
  P: "f1",
  Q: "f2",
  R: "f3",
  S: "f4",
};

function csiToEvent(params: string, final: string, raw: string): Consumed {
  if (final === "I")
    return { length: raw.length, event: { kind: "focus", focused: true } };
  if (final === "O")
    return { length: raw.length, event: { kind: "focus", focused: false } };

  const tokens = params.length > 0 ? params.split(";").map(Number) : [];

  const arrow = ARROW_NAMES[final];
  if (arrow) return modKey(raw, arrow, tokens[1]);

  if (final === "H") return modKey(raw, "home", tokens[1]);
  if (final === "F") return modKey(raw, "end", tokens[1]);

  if (final === "~") {
    const code = tokens[0];
    if (code === 200)
      return { length: raw.length, event: { kind: "pasteStart" } };
    const name = code !== undefined ? TILDE_NAMES[code] : undefined;
    if (!name) return { length: raw.length, event: null }; // e.g. a stray 201~
    return modKey(raw, name, tokens[1]);
  }

  const ss3Name = SS3_NAMES[final];
  if (ss3Name) return modKey(raw, ss3Name, tokens[1]);

  // Any other CSI final byte: unrecognized, discard rather than surface a
  // phantom keypress.
  return { length: raw.length, event: null };
}

/** ESC plus one character: the terminal convention for Alt+<key>. */
function altKey(buf: string): {
  length: number;
  event: { kind: "key"; key: Key } | null;
} {
  const inner = consumePlain(buf.slice(1));
  const raw = buf.slice(0, 1 + inner.length);
  if (inner.event?.kind !== "key") return { length: raw.length, event: null };
  return {
    length: raw.length,
    event: { kind: "key", key: { ...inner.event.key, alt: true, raw } },
  };
}

/**
 * A new ESC at `i` cuts short the sequence before it. Without this, Alt+[
 * followed quickly by a paste would eat the paste's start marker and let its
 * contents through as keypresses.
 */
function interrupted(buf: string, i: number): Consumed {
  return i === 2 ? altKey(buf) : { length: i, event: null };
}

function consumeCSI(buf: string): ParseOutcome {
  // buf[0] = ESC, buf[1] = "["
  for (let i = 2; i < buf.length; i++) {
    const code = buf.charCodeAt(i);
    if (code === ESC) return interrupted(buf, i);
    if (code >= 0x40 && code <= 0x7e) {
      const params = buf.slice(2, i);
      const final = buf[i] ?? "";
      const raw = buf.slice(0, i + 1);
      return csiToEvent(params, final, raw);
    }
  }
  return INCOMPLETE;
}

/**
 * Scan for an OSC sequence's terminator (BEL, or ESC `\`), same
 * "incomplete until we see it" shape as `consumeCSI`'s scan for a final
 * byte. An OSC with no recognized payload (i.e. not a background-color
 * reply) is discarded whole rather than surfaced.
 */
function consumeOSC(buf: string): ParseOutcome {
  // buf[0] = ESC, buf[1] = "]"
  for (let i = 2; i < buf.length; i++) {
    const code = buf.charCodeAt(i);
    if (code === 0x07) return oscToEvent(buf.slice(0, i + 1));
    if (code === ESC) {
      if (i + 1 === buf.length) return INCOMPLETE; // maybe half of an ST
      if (buf[i + 1] === "\\") return oscToEvent(buf.slice(0, i + 2));
      return interrupted(buf, i);
    }
  }
  return INCOMPLETE;
}

function oscToEvent(raw: string): Consumed {
  const color = parseBackgroundReply(raw);
  if (color !== null)
    return { length: raw.length, event: { kind: "bgColor", color } };
  return { length: raw.length, event: null };
}

function consumeSS3(buf: string): ParseOutcome {
  // buf[0] = ESC, buf[1] = "O"
  if (buf.length < 3) return INCOMPLETE;
  if (buf.charCodeAt(2) === ESC) return interrupted(buf, 2);
  const final = buf[2] ?? "";
  const raw = buf.slice(0, 3);
  const name = SS3_NAMES[final];
  if (!name) return { length: raw.length, event: null };
  return {
    length: raw.length,
    event: {
      kind: "key",
      key: { name, ctrl: false, shift: false, alt: false, raw },
    },
  };
}

function consumeOne(buf: string): ParseOutcome {
  const c0 = buf.charCodeAt(0);
  if (c0 !== ESC) return consumePlain(buf);
  if (buf.length === 1) return AMBIGUOUS_ESCAPE;

  const c1 = buf[1];
  if (c1 === "[") return consumeCSI(buf);
  if (c1 === "O") return consumeSS3(buf);
  if (c1 === "]") return consumeOSC(buf);
  // Escape pressed twice, or Escape then the start of another sequence.
  if (c1 === "\x1b") return namedKey("escape", "\x1b");
  return altKey(buf);
}

function namedKey(name: string, raw: string): Consumed {
  return keyResult(raw, { name, ctrl: false, shift: false, alt: false, raw });
}

// ── Input ──

export class Input {
  private buffer = "";
  // Holds back a multibyte character split across two chunks.
  private readonly decoder = new StringDecoder("utf8");
  private escTimer: ReturnType<typeof setTimeout> | null = null;
  private incompleteTimer: ReturnType<typeof setTimeout> | null = null;
  /** Text collected so far while inside a bracketed paste, else null. */
  private paste: string | null = null;
  private pasteTimer: ReturnType<typeof setTimeout> | null = null;
  private keyHandlers: Array<(key: Key) => void> = [];
  private focusHandlers: Array<(focused: boolean) => void> = [];
  private bgColorHandlers: Array<(color: number) => void> = [];
  private stdin: NodeJS.ReadableStream;
  private listening = false;
  private readonly handleData = (chunk: Buffer | string) => this.feed(chunk);

  constructor(stdin: NodeJS.ReadableStream = process.stdin) {
    this.stdin = stdin;
  }

  onKey(cb: (key: Key) => void): void {
    this.keyHandlers.push(cb);
  }

  onFocus(cb: (focused: boolean) => void): void {
    this.focusHandlers.push(cb);
  }

  onBgColor(cb: (color: number) => void): void {
    this.bgColorHandlers.push(cb);
  }

  start(): void {
    if (this.listening) return;
    this.listening = true;
    this.stdin.on("data", this.handleData);
  }

  stop(): void {
    if (!this.listening) return;
    this.listening = false;
    this.stdin.off("data", this.handleData);
    this.clearEscapeTimer();
    this.clearIncompleteTimer();
    this.clearPasteTimer();
  }

  /** Feed raw bytes directly — used by `start()` on real stdin and by tests. */
  feed(chunk: Buffer | string): void {
    this.buffer +=
      typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    this.drain();
  }

  private drain(): void {
    while (this.buffer.length > 0) {
      if (this.paste !== null) {
        if (!this.collectPaste()) return;
        continue;
      }
      const result = consumeOne(this.buffer);
      if (result === INCOMPLETE) {
        this.clearEscapeTimer(); // it wasn't a lone Escape after all
        this.armIncompleteTimer();
        // Keep the introducer, so the rest of an oversized sequence is still
        // recognized as part of it, and the last character, which may be the
        // ESC of a terminator split across chunks.
        if (this.buffer.length > MAX_PENDING)
          this.buffer = this.buffer.slice(0, 2) + this.buffer.slice(-1);
        return;
      }
      if (result === AMBIGUOUS_ESCAPE) {
        this.armEscapeTimer();
        return;
      }
      this.clearEscapeTimer();
      this.clearIncompleteTimer();
      this.buffer = this.buffer.slice(result.length);
      const { event } = result;
      if (event === null) continue;
      if (event.kind === "pasteStart") {
        this.paste = "";
        this.armPasteTimer();
      } else this.dispatch(event);
    }
  }

  /** Move buffered text into the paste. True once the end marker is seen. */
  private collectPaste(): boolean {
    const end = this.buffer.indexOf(PASTE_END);
    // With no end marker yet, hold back a tail that could be the start of one.
    const take =
      end >= 0 ? end : Math.max(0, this.buffer.length - PASTE_END.length + 1);
    const text = this.paste ?? "";
    const pasted =
      text + this.buffer.slice(0, Math.min(take, MAX_PASTE - text.length));
    if (end < 0) {
      this.paste = pasted;
      this.buffer = this.buffer.slice(take);
      this.armPasteTimer();
      return false;
    }
    this.paste = null;
    this.clearPasteTimer();
    this.buffer = this.buffer.slice(end + PASTE_END.length);
    this.dispatch({
      kind: "key",
      key: {
        name: "paste",
        ctrl: false,
        shift: false,
        alt: false,
        raw: "",
        paste: pasted.replace(PASTE_STRIPPED, ""),
      },
    });
    return true;
  }

  private armPasteTimer(): void {
    this.clearPasteTimer();
    this.pasteTimer = setTimeout(() => {
      this.pasteTimer = null;
      this.paste = null;
      this.buffer = "";
    }, PASTE_IDLE_TIMEOUT_MS);
  }

  private clearPasteTimer(): void {
    if (this.pasteTimer !== null) {
      clearTimeout(this.pasteTimer);
      this.pasteTimer = null;
    }
  }

  // Not re-armed as more bytes arrive: it is a deadline for the whole
  // sequence, so typing can't keep a sequence that will never end alive.
  private armIncompleteTimer(): void {
    if (this.incompleteTimer !== null) return;
    this.incompleteTimer = setTimeout(() => {
      this.incompleteTimer = null;
      const pending = this.buffer;
      this.buffer = "";
      // Just ESC and one character is the Alt chord it looks like.
      const event = pending.length === 2 ? altKey(pending).event : null;
      if (event) this.dispatch(event);
    }, INCOMPLETE_TIMEOUT_MS);
  }

  private clearIncompleteTimer(): void {
    if (this.incompleteTimer !== null) {
      clearTimeout(this.incompleteTimer);
      this.incompleteTimer = null;
    }
  }

  private armEscapeTimer(): void {
    if (this.escTimer !== null) return;
    this.escTimer = setTimeout(() => {
      this.escTimer = null;
      if (this.buffer.length > 0 && this.buffer.charCodeAt(0) === ESC) {
        this.buffer = this.buffer.slice(1);
        this.dispatch({
          kind: "key",
          key: {
            name: "escape",
            ctrl: false,
            shift: false,
            alt: false,
            raw: "\x1b",
          },
        });
        this.drain();
      }
    }, ESCAPE_TIMEOUT_MS);
  }

  private clearEscapeTimer(): void {
    if (this.escTimer !== null) {
      clearTimeout(this.escTimer);
      this.escTimer = null;
    }
  }

  private dispatch(event: Exclude<Event, { kind: "pasteStart" }>): void {
    if (event.kind === "key") {
      for (const cb of this.keyHandlers) cb(event.key);
    } else if (event.kind === "focus") {
      for (const cb of this.focusHandlers) cb(event.focused);
    } else {
      for (const cb of this.bgColorHandlers) cb(event.color);
    }
  }
}
