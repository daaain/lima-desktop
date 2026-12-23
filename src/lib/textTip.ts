// A tooltip's text that comes and goes, as why a button can't be used does: `use:textTip={why}`.
// Set where Tooltip.svelte puts a `title`'s, so it shows as any other and a screen reader has it
// from the start; and taken away with it, which a `title`'s, once taken over, isn't. One open for it
// follows, the pointer resting where it was.
import { tooltip } from './tipState.svelte';

export function textTip(node: HTMLElement, text: string | undefined) {
  function set(t: string | undefined) {
    if (t) {
      node.dataset.tip = t;
      node.setAttribute('aria-description', t);
    } else {
      delete node.dataset.tip;
      node.removeAttribute('aria-description');
    }
    tooltip.say(node, t);
  }
  set(text);
  return { update: set };
}
