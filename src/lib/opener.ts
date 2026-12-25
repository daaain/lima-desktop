// A detail opened under its line (a container's, an image's layers, a volume's files) is named by
// the `aria-controls` of the line's button. Closed from its own ✕, focus goes back to that button:
// the ✕ goes with the detail, and focus would otherwise drop to <body>, where Tab starts again from
// the top. Escape closes it too, from inside it or from its line.

/** The id of the detail opened under the line keyed `key` (distinctKeys), made safe for an id. */
export const detailId = (key: string) => `detail-${encodeURIComponent(key)}`;

/** Closes the element with the id `id` by `close`, and gives focus back to what controls it. */
export function closeToOpener(id: string, close: () => void) {
  const opener = document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(id)}"]`);
  close();
  opener?.focus();
}

/**
 * Escape, heard by what holds a line and its open detail (`id`): closes it by `close`. Focus inside
 * the detail goes back to the line's button; on the line, it stays. What else Escape means comes
 * first: a tooltip never lets it get here (Tooltip.svelte), what has answered it says so (the log's
 * full window; a detail inside this one), and a field's is its own (WebKit clears a search with it).
 */
export function closeOnEscape(e: KeyboardEvent, id: string, close: () => void) {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  const target = e.target as Element;
  if (target.closest('input, select, textarea')) return;
  e.preventDefault();
  if (document.getElementById(id)?.contains(target)) closeToOpener(id, close);
  else close();
}
