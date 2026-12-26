// Where the focus is, as looked at now: for a list that holds its order while the keyboard is in
// it (heldOrder.ts), asked each poll and as the focus moves.

/** Whether the focus is in `node`, and, given `within`, in an element under it that matches it. */
export function focusWithin(node: Element | undefined | null, within?: string): boolean {
  const at = document.activeElement;
  return !!node && !!at && node.contains(at) && (!within || !!at.closest(within));
}

/**
 * Whether a `focusout` is only a step on the way to somewhere else in the element it's heard on. The
 * focus is nowhere until its `focusin`, so looked at now it would seem to have left the list, which
 * would re-sort under a Tab from one of its buttons to the next. The `focusin` tells where it went.
 */
export function passingWithin(e: FocusEvent): boolean {
  return e.relatedTarget instanceof Node && (e.currentTarget as Element).contains(e.relatedTarget);
}
