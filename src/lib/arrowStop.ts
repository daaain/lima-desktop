// Where the arrow keys go in an `ArrowStop` (arrowStop.svelte.ts): a drawing of several things that
// is one Tab stop. Unlike a row of tabs (tabKeys.ts) it stops at its ends, as what's drawn does.

const NEXT = ['ArrowRight', 'ArrowDown'];
const BACK = ['ArrowLeft', 'ArrowUp'];

/**
 * The one of `keys` that `key` moves to from `at`, the first from none; null for a key it doesn't
 * take. Up and down are left to the page, which scrolls by them, unless it's `down` the page that
 * they're listed. From one that has gone, it goes on from where that was in `was`, the keys as they
 * were at the last move.
 */
export function keyFor(key: string, at: string | null, keys: readonly string[], was: readonly string[], down: boolean): string | null {
  if (!keys.length) return null;
  if (key === 'Home') return keys[0];
  if (key === 'End') return keys[keys.length - 1];
  const by = NEXT.includes(key) ? 1 : BACK.includes(key) ? -1 : 0;
  if (!by || (!down && (key === 'ArrowUp' || key === 'ArrowDown'))) return null;
  if (at == null) return keys[0];
  const i = keys.indexOf(at);
  if (i >= 0) return keys[Math.min(keys.length - 1, Math.max(0, i + by))];
  const from = was.indexOf(at);
  const before = was.slice(0, Math.max(0, from)).reverse();
  const after = was.slice(from + 1);
  const there = (k: string) => keys.includes(k);
  return (by > 0 ? [...after, ...before] : [...before, ...after]).find(there) ?? keys[0];
}
