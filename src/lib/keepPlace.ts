// The keyboard's place in a list of lines (containers, images, volumes) whose lines go and move on
// their own: one removed goes when its list is next fetched, some time after its Remove was
// pressed; one a filter no longer lets through, at a poll; and a keyed list moves a line by taking
// it out and putting it back. Each takes the focus with it, and the keyboard would start again from
// the top of the page. So the focus on a line that has gone goes to the next one, else the one
// before, else its group's heading; on one that only moved, it's put back.
//
// `use:keepPlace` on the list, `data-line` on what holds each line and its detail, whose first
// button is the line's own. Lines are grouped by `section`, whose first button folds it. Nothing
// is watched but while the focus is in a line, and nothing is done if it has gone anywhere else.

export interface Place<L, G> {
  line: L;
  group: G;
}

/** Where to go from the line at `at`, best first: the lines after it in its group, those before it
 * from the nearest, its group, then the other groups' lines, after it and before. */
export function nearest<L, G>(places: readonly Place<L, G>[], at: number): (L | G)[] {
  if (!places[at]) return [];
  const { group } = places[at];
  const around = [...places.slice(at + 1), ...places.slice(0, at).reverse()];
  const lines = (own: boolean) => around.filter((p) => (p.group === group) === own).map((p) => p.line);
  return [...lines(true), group, ...lines(false)];
}

const LINE = '[data-line]';

export function keepPlace(list: HTMLElement) {
  let at: HTMLElement | null = null;
  let line: Element | null = null;
  let places: Place<Element, Element | null>[] = [];

  const look = () => {
    places = [...list.querySelectorAll(LINE)].map((l) => ({ line: l, group: l.closest('section') }));
  };
  function changed() {
    if (!at || !line) return;
    const active = document.activeElement;
    if (!active || active === document.body) {
      if (!line.isConnected) {
        const to = nearest(places, places.findIndex((p) => p.line === line)).find((el) => el?.isConnected);
        to?.querySelector('button')?.focus();
      // Moved, not by the keyboard: the page doesn't scroll after it. A control that went from a
      // line still there is its detail's to answer for (Files.svelte, opener.ts).
      } else if (at.isConnected) at.focus({ preventScroll: true });
    }
    look();
  }
  const lines = new MutationObserver(changed);

  function letGo() {
    at = line = null;
    places = [];
    lines.disconnect();
  }
  function focusin(e: FocusEvent) {
    const target = e.target as HTMLElement;
    const on = target.closest(LINE);
    if (!on) return letGo();
    if (!at) lines.observe(list, { childList: true, subtree: true });
    at = target;
    line = on;
    look();
  }
  // Gone to somewhere else (in the list too: on its way there it's nowhere, and mustn't be brought
  // back), or put down (a click on the page itself). A line taken out with the focus says nothing in
  // WebKit, and in Chromium is out of the page by the time it's looked at; and with the app in the
  // background the focus is still where it was.
  function focusout(e: FocusEvent) {
    if (e.relatedTarget instanceof Node) return letGo();
    const was = e.target as Element;
    queueMicrotask(() => {
      if (at === was && was.isConnected && document.activeElement !== was) letGo();
    });
  }
  list.addEventListener('focusin', focusin);
  list.addEventListener('focusout', focusout);

  return {
    destroy() {
      list.removeEventListener('focusin', focusin);
      list.removeEventListener('focusout', focusout);
      // The list can go with its last line, and a stop near it stay (a VM's page).
      changed();
      letGo();
    },
  };
}
