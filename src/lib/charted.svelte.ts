// The history the full charts draw, on a VM's page and in a container's detail: fetched for the
// range chosen, and again as a live one moves on. A range that can't be read has no charts, rather
// than another's under its name; one already drawn stays, as it's still true up to its end, when a
// refresh of it fails. Either way `unread` says so until one works, and a range that wouldn't be
// asked for again anyway is, until then.
import { api, type Series } from './api';
import { inOrder } from './inOrder';
import { followsLive, type RangeKey } from './ranges';

/** How long after a range couldn't be read it's asked for again. */
const RETRY_MS = 10_000;

interface Wanted {
  /** Whose history it is (a VM's name, a container's id): another's never stands in for it. */
  whose: string;
  /** Its history's id; none while it has none, or while nothing draws it, and nothing is asked. */
  entity: number | null | undefined;
  from: number;
  to: number;
  over: RangeKey;
}

/**
 * Keeps `wanted()`'s history for as long as the calling component lives. Everything `wanted` reads
 * has to be a value of its own, not a part of the snapshot, which is a new object every second: it
 * would be fetched again each time.
 */
export function charted(wanted: () => Wanted) {
  let held = $state.raw<{ whose: string; over: RangeKey; series: Series | null } | null>(null);
  let failed = $state.raw<{ whose: string; over: RangeKey } | null>(null);
  const mine = $derived(held?.whose === wanted().whose ? held : null);
  const unread = $derived(failed?.whose === wanted().whose && failed.over === wanted().over);

  // A live range's refreshes overlap: inOrder() keeps a late one from replacing a newer one.
  const ordered = inOrder();
  let latest: Wanted;
  $effect(() => {
    const { whose, entity, from, to, over } = (latest = wanted());
    if (entity == null) return;
    // An answer for a range (or VM) no longer on screen is dropped, or a week's charts could land
    // after, and stay under, the day chosen since.
    const current = () => whose === latest.whose && over === latest.over;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let replaced = false;
    const ask = () => {
      ordered(api.series(entity, from, to)).then(
        (series) => {
          if (current()) (held = { whose, over, series }), (failed = null);
        },
        () => {
          if (!current()) return;
          if (held?.whose !== whose || held.over !== over) held = { whose, over, series: null };
          failed = { whose, over };
          if (!replaced && !followsLive(over)) retry = setTimeout(ask, RETRY_MS);
        },
      );
    };
    ask();
    return () => {
      replaced = true;
      clearTimeout(retry);
    };
  });

  return {
    /** Undefined until the first is in; null when it couldn't be read, and on until another range chosen since is in. */
    get series() {
      return mine ? mine.series : undefined;
    },
    /** The range `series` is of: the last one's charts stay, under its name, until the one just chosen's land. */
    get over() {
      return mine?.over ?? wanted().over;
    },
    /** Whether the last answer for what's wanted now was a failure. */
    get unread() {
      return unread;
    },
  };
}
