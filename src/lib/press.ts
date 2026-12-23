// A click is the mouse going down and up on the same thing. A list that re-sorts in between moves
// the line from under the pointer, and the click is lost, or lands on another line. So what re-sorts
// a list on its own (measured.svelte.ts, whose answers take seconds to come) waits for the press.

/** Longer than a click is held for. A press may never be heard to end (a window that lost it), and
 * holds nothing up past this. */
export const LONGEST_MS = 1000;

export class Press {
  /** When the main button went down, ms, while it's down. */
  #since: number | null = null;
  #waiting: (() => void)[] = [];

  constructor(page: EventTarget | undefined) {
    // Capturing, so nothing on the page can keep these from being heard.
    page?.addEventListener('pointerdown', (e) => {
      // No click comes of the other buttons. With Control held a Mac makes none either, but Linux does,
      // and the wait is short.
      if ((e as PointerEvent).button === 0) this.#since = Date.now();
    }, true);
    for (const end of ['pointerup', 'pointercancel']) page?.addEventListener(end, () => this.#end(), true);
  }

  #end() {
    this.#since = null;
    const waiting = this.#waiting;
    this.#waiting = [];
    // The click is sent after the button comes up, in the same turn: let it be handled first.
    setTimeout(() => waiting.forEach((go) => go()));
  }

  /** Resolves at once with no button down; else once it's up and its click handled, or can't be a click. */
  over(): Promise<void> {
    const left = this.#since == null ? 0 : this.#since + LONGEST_MS - Date.now();
    if (left <= 0) return Promise.resolve();
    return new Promise((go) => {
      this.#waiting.push(go);
      setTimeout(go, left);
    });
  }
}

export const press = new Press(typeof window === 'undefined' ? undefined : window);
