// A click is the mouse going down and up on the same thing. A list that re-sorts in between moves
// the line from under the pointer, and the click is lost, or lands on another line; so does one
// still gliding to its place. So while the button is down the page holds still: what moves is
// stopped, and what re-sorts a list on its own (a poll, live.svelte.ts; a measurement,
// measured.svelte.ts) waits.

/** Longer than a click is held for. A press may never be heard to end (a window that lost it), and
 * holds nothing up past this. */
export const LONGEST_MS = 1000;

type Moving = Pick<Animation, 'playState' | 'currentTime' | 'pause' | 'play'>;

export class Press {
  #down = false;
  #waiting: (() => void)[] = [];
  #stopped: Moving[] = [];
  #longest: ReturnType<typeof setTimeout> | undefined;

  /** `moving` lists what moves on the page. */
  constructor(page: EventTarget | undefined, private moving: () => Moving[] = () => []) {
    // Capturing, so nothing on the page can keep these from being heard.
    page?.addEventListener('pointerdown', (e) => {
      // No click comes of the other buttons. With Control held a Mac makes none either, but Linux does,
      // and the wait is short.
      if ((e as PointerEvent).button === 0) this.#begin();
    }, true);
    // The click is sent after the button comes up, in the same turn: let it be handled first.
    for (const end of ['pointerup', 'pointercancel']) page?.addEventListener(end, () => setTimeout(() => this.#end()), true);
  }

  #begin() {
    // After a press never heard to end, what waited for it waits for this one.
    this.#resume();
    this.#down = true;
    this.#longest = setTimeout(() => this.#end(), LONGEST_MS);
    this.#stopped = this.moving().filter((a) => a.playState === 'running');
    for (const a of this.#stopped) {
      const { currentTime } = a;
      a.pause();
      // Pausing waits for a frame or two, which move it on: put where it was, it stops at once.
      a.currentTime = currentTime;
    }
  }

  #end() {
    this.#resume();
    this.#down = false;
    for (const go of this.#waiting.splice(0)) go();
  }

  #resume() {
    clearTimeout(this.#longest);
    // One cancelled meanwhile (its line has gone) would start again.
    for (const a of this.#stopped) if (a.playState === 'paused') a.play();
    this.#stopped = [];
  }

  /** Resolves at once with no button down; else once it's up and its click handled, or can't be a click. */
  over(): Promise<void> {
    return this.#down ? new Promise((go) => this.#waiting.push(go)) : Promise.resolve();
  }
}

// Lines gliding and details unfolding (motion.ts), not the CSS transitions of a button's colours.
const moving = () => document.getAnimations().filter((a) => !(a instanceof CSSTransition || a instanceof CSSAnimation));

export const press = typeof window === 'undefined' ? new Press(undefined) : new Press(window, moving);
