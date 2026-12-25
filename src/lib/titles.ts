// Every `title` in the app, taken over for its one tooltip (Tooltip.svelte): on first pointing at an
// element or coming to it by keyboard, the text moves to `data-tip`, and to `aria-description`, so a
// screen reader still has it, as it had the `title` (an element's description where something else
// names it), unless it only says the label again. The `title` stays, empty: the browser shows
// nothing for that, and the page changing it or taking it away is still heard, which it wouldn't be
// with none there. What was taken over is put right then, whether or not anything points at it.
import { tooltip } from './tipState.svelte';

/** Element → its `title`, as taken over. */
const taken = new WeakMap<Element, string>();

/** What names an element: the text of the elements its `aria-labelledby` lists, as a screen reader
 * says it (each run of spaces and line breaks one space), else its `aria-label`. */
function labelOf(el: Element): string | null {
  const ids = el.getAttribute('aria-labelledby');
  if (ids == null) return el.getAttribute('aria-label');
  const text = ids.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
  return text.replace(/\s+/g, ' ').trim();
}

/** Take back what was taken over, but for what something else (a card, richTip.svelte.ts) has put there since. */
function forget(el: HTMLElement | SVGElement) {
  const was = taken.get(el);
  taken.delete(el);
  if (was == null) return;
  if (el.dataset.tip === was) delete el.dataset.tip;
  if (el.getAttribute('aria-description') === was) el.removeAttribute('aria-description');
}

function take(el: HTMLElement | SVGElement, title: string) {
  forget(el);
  taken.set(el, title);
  el.dataset.tip = title;
  if (title !== labelOf(el)) el.setAttribute('aria-description', title);
  el.setAttribute('title', '');
  changes?.observe(el, { attributeFilter: ['title'], attributeOldValue: true });
}

function hear(records: MutationRecord[]) {
  for (const { target, oldValue } of records) {
    const el = target as HTMLElement | SVGElement;
    const title = el.getAttribute('title');
    // Emptied by `take`: there was text before. One the page empties was empty already.
    if (!taken.has(el) || (title === '' && oldValue !== '')) continue;
    if (title) take(el, title);
    else forget(el);
    tooltip.say(el, el.dataset.tip);
  }
}

const changes = typeof MutationObserver === 'undefined' ? null : new MutationObserver(hear);

/** What an element's tooltip says, its `title` taken over if it hasn't been. */
export function textOf(el: HTMLElement | SVGElement): string {
  // A change not heard yet first, or emptying it here would look like the page's doing.
  if (changes) hear(changes.takeRecords());
  const title = el.getAttribute('title');
  if (title) take(el, title);
  return el.dataset.tip ?? '';
}
