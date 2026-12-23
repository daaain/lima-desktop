// When a tooltip shows: after the pointer rests on something for a moment (so sweeping across the
// page shows nothing), or the keyboard's focus does; at once when moving from one to the next while
// one is showing (or was a moment ago), and never for long after it leaves. Pure: the clock, the
// timer and what it draws come in from outside (Tooltip.svelte wires them to the page).

/** How long the pointer, or the focus, rests on something before its tooltip shows. */
export const DELAY_MS = 200;
/** After a tooltip hides, how long the next one still shows at once. */
export const GRACE_MS = 300;

/** Where a tooltip goes, in viewport pixels. */
export interface At {
  /** The pointer; for the focus, the left and the bottom of what it's on. */
  x: number;
  y: number;
  /** For the focus: the top of what it's on. */
  above?: number;
}

export interface Shown extends At {
  /** What it's for. */
  target: object;
  text: string;
}

export interface TipsDeps {
  now: () => number;
  /** Run `fn` in `ms`; returns a cancel. */
  schedule: (fn: () => void, ms: number) => () => void;
  /** Draw `shown`, or nothing for null. */
  render: (shown: Shown | null) => void;
}

export class Tips {
  #deps: TipsDeps;
  /** What the pointer is over, or the focus on, and what it would say. */
  #on: { by: 'pointer' | 'focus'; shown: Shown } | null = null;
  /** Where the pointer was last. */
  #pointer: { x: number; y: number } | null = null;
  #showing = false;
  /** What was drawn last, while it's showing. */
  #drawn: Shown | null = null;
  #hiddenAt = -Infinity;
  #cancel: (() => void) | null = null;

  constructor(deps: TipsDeps) {
    this.#deps = deps;
  }

  /** What the focus is on, while its tooltip shows or is about to. */
  get focused(): object | null {
    return this.#on?.by === 'focus' ? this.#on.shown.target : null;
  }

  /**
   * The pointer is at (`x`, `y`) over `target`, which says `text`; null (or empty text) for nothing.
   * The same target with new text or a new place updates the tooltip without waiting again. The
   * focus's tooltip gives way only to something the pointer has been moved to: a page scrolled to
   * what Tab came to brings something else under a resting one, and the browser calls that a move.
   */
  point(target: object | null, text: string | null, x: number, y: number) {
    const rested = this.#pointer?.x === x && this.#pointer.y === y;
    this.#pointer = { x, y };
    const nothing = target == null || !text;
    if (this.focused && (rested || nothing)) return;
    if (nothing) return this.clear();
    this.#rest('pointer', { target, text, x, y });
  }

  /** The keyboard has put the focus on `target`, or it's still there: its text or its place may be new. */
  focus(target: object, text: string, at: At) {
    if (!text) return this.clear();
    this.#rest('focus', { target, text, ...at });
  }

  /** What `target` says has changed, or it says nothing more: its tooltip follows, whichever opened it. */
  say(target: object, text: string | undefined) {
    if (this.#on?.shown.target !== target) return;
    if (!text) return this.clear();
    this.#on.shown = { ...this.#on.shown, text };
    if (this.#showing) this.#draw();
  }

  /** The focus has moved on. */
  blur() {
    if (this.focused) this.clear();
  }

  /** The pointer has left `target`. */
  leave(target: object) {
    if (this.#on?.by === 'pointer' && this.#on.shown.target === target) this.clear();
  }

  /** Put away what's showing, or about to. */
  clear() {
    this.#cancelTimer();
    this.#on = null;
    if (!this.#showing) return;
    this.#showing = false;
    this.#drawn = null;
    this.#hiddenAt = this.#deps.now();
    this.#deps.render(null);
  }

  #rest(by: 'pointer' | 'focus', shown: Shown) {
    const same = this.#on?.shown.target === shown.target;
    this.#on = { by, shown };
    if (this.#showing) return this.#draw();
    if (same && this.#cancel) return; // still waiting: the timer shows the latest
    this.#cancelTimer();
    if (this.#deps.now() - this.#hiddenAt < GRACE_MS) return this.#show();
    this.#cancel = this.#deps.schedule(() => {
      this.#cancel = null;
      this.#show();
    }, DELAY_MS);
  }

  #show() {
    this.#showing = true;
    this.#draw();
  }

  #draw() {
    const [s, was] = [this.#on?.shown, this.#drawn];
    if (!s) return;
    if (was && s.target === was.target && s.text === was.text && s.x === was.x && s.y === was.y && s.above === was.above) return;
    this.#drawn = s;
    this.#deps.render(s);
  }

  #cancelTimer() {
    this.#cancel?.();
    this.#cancel = null;
  }
}

/**
 * The top left corner of a tooltip of `size`, on whichever side has the room, so it never widens or
 * lengthens the page: beside the pointer, or under what the focus is on, clear of its ring. Null
 * while that is scrolled out of sight.
 */
export function placeTip(
  { x, y, above }: Shown,
  { width, height }: { width: number; height: number },
  page: { width: number; height: number },
): { left: number; top: number } | null {
  if (above == null) {
    const left = x + 12 + width > page.width - 8 ? Math.max(8, x - 12 - width) : x + 12;
    const top = y + 16 + height > page.height - 8 ? Math.max(8, y - 8 - height) : y + 16;
    return { left, top };
  }
  if (y < 0 || above > page.height) return null;
  const left = Math.max(8, Math.min(x, page.width - 8 - width));
  const top = y + 8 + height > page.height - 8 ? Math.max(8, above - 8 - height) : y + 8;
  return { left, top };
}
