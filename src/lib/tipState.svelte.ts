// The app's one tooltip, shared: Tooltip.svelte draws it and feeds it every element's `title`;
// a component that reads out what's under the pointer itself (MemoryShare) calls `point` directly.
import { Tips, type At, type Shown } from './tips';

class Tooltip {
  // Raw: replaced whole, and `target` is compared with the element itself.
  shown = $state.raw<Shown | null>(null);
  #tips = new Tips({
    now: () => performance.now(),
    schedule: (fn, ms) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
    render: (s) => (this.shown = s),
  });

  /** See `Tips`, as for the rest. */
  point(target: Element | null, text: string | null, x: number, y: number) {
    this.#tips.point(target, text, x, y);
  }

  focus(target: Element, text: string, at: At) {
    this.#tips.focus(target, text, at);
  }

  say(target: Element, text: string | undefined) {
    this.#tips.say(target, text);
  }

  blur() {
    this.#tips.blur();
  }

  leave(target: Element) {
    this.#tips.leave(target);
  }

  hide() {
    this.#tips.clear();
  }

  get focused(): Element | null {
    return this.#tips.focused as Element | null;
  }
}

export const tooltip = new Tooltip();

/** Marks an element that sets its own tooltip text, so the page-wide `title` handling leaves it be. */
export const OWN_TIP = 'data-tip-own';
