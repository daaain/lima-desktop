// A click is the mouse going down and up on the same thing. A list that re-sorts in between moves
// the line from under the pointer, and the click is lost, or lands on another line. So what re-sorts
// a list on its own (measured.svelte.ts, whose answers take seconds to come) waits for the press.

/** Longer than a click is held for. A press may never be heard to end (a window that lost it), and
 * holds nothing up past this. */
export const LONGEST_MS = 1000;

export class Press {
  #down = false;
  #waiting: (() => void)[] = [];
  #ending: ReturnType<typeof setTimeout> | undefined;

  constructor(page: EventTarget | undefined) {
    // Capturing, so nothing on the page can keep these from being heard.
    page?.addEventListener('pointerdown', (e) => {
      // No click comes of the other buttons. With Control held a Mac makes none either, but Linux does,
      // and the wait is short.
      if ((e as PointerEvent).button !== 0) return;
      this.#down = true;
      this.#endIn(LONGEST_MS);
    }, true);
    // The click is sent after the button comes up, in the same turn: let it be handled first.
    for (const end of ['pointerup', 'pointercancel']) page?.addEventListener(end, () => this.#endIn(0), true);
  }

  /** In place of any end already due, so that of an earlier press can't end this one. */
  #endIn(ms: number) {
    clearTimeout(this.#ending);
    this.#ending = setTimeout(() => {
      this.#down = false;
      for (const go of this.#waiting.splice(0)) go();
    }, ms);
  }

  /** Resolves at once with no button down; else once it's up and its click handled, or can't be a click. */
  over(): Promise<void> {
    return this.#down ? new Promise((go) => this.#waiting.push(go)) : Promise.resolve();
  }
}

export const press = new Press(typeof window === 'undefined' ? undefined : window);
