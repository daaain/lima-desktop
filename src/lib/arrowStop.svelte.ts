// A drawing of several things (a capacity bar's blocks, the popover's bands) as one Tab stop, the
// arrow keys pointing at one after another as the pointer would. To a screen reader it's a listbox
// and each thing an option, the one pointed at the selected one: they're separate things with names,
// not points on a scale, so a slider would have a number to say that means nothing, and would hide
// the others. The focus stays on the listbox and `aria-activedescendant` names the option, as a poll
// that puts the options in another order takes them out of the page and in again, focus and all.
import { keyFor } from './arrowStop';

export interface Option {
  key: string;
  /** What a screen reader says of it. */
  said: string;
}

export class ArrowStop {
  #at = $state<string | null>(null);
  /** What it and the option were called on arriving there: a name that changed at the focus with each
   * poll could be read out each time. */
  #held = $state.raw<{ name: string; said: string } | null>(null);
  #was: string[] = [];
  #name: () => string;
  #options: () => readonly Option[];
  #down: boolean;

  /** `down`: listed down the page, so up and down move too. */
  constructor(name: () => string, options: () => readonly Option[], { down = false } = {}) {
    this.#name = name;
    this.#options = options;
    this.#down = down;
  }

  /** What the arrows are at, by its key, so it's still that one in another order; null while it's gone, or the focus is elsewhere. */
  get at(): string | null {
    return this.#at != null && this.#options().some((o) => o.key === this.#at) ? this.#at : null;
  }

  get name(): string {
    return this.#held?.name ?? this.#name();
  }

  said(o: Option): string {
    return this.#held && o.key === this.#at ? this.#held.said : o.said;
  }

  /** Says what it's at as that is now: what's drawn has become something else (another tab). */
  again() {
    if (this.#at != null) this.#go(this.#at);
  }

  #go(key: string) {
    const options = this.#options();
    this.#at = key;
    this.#was = options.map((o) => o.key);
    this.#held = { name: this.#name(), said: options.find((o) => o.key === key)?.said ?? '' };
  }

  /** Starts at the first, but not for a click, which only points. */
  focus = (e: FocusEvent) => {
    const first = this.#options()[0];
    if (first && (e.currentTarget as Element).matches(':focus-visible')) this.#go(first.key);
  };

  blur = () => {
    this.#at = null;
    this.#held = null;
  };

  /** Whether the key was one of its own. */
  press(e: KeyboardEvent): boolean {
    if (e.altKey || e.ctrlKey || e.metaKey) return false;
    const to = keyFor(e.key, this.#at, this.#options().map((o) => o.key), this.#was, this.#down);
    if (to == null) return false;
    e.preventDefault();
    this.#go(to);
    return true;
  }
}
