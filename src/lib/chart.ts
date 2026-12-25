// What Chart.svelte works out from its columns, apart from drawing them: its latest measurement, and
// the moments a keyboard steps between.
import type { Marker } from './oom';

type Columns = readonly ArrayLike<number | null | undefined>[];

/**
 * The index of the newest moment with a value on any of the `measured` columns, or null. Only
 * those count: a reference line (the allocation) has a value at every moment, and a legend read
 * there would show only dashes for what was measured.
 */
export function latestMeasured(cols: Columns, measured: readonly number[]): number | null {
  for (let i = (cols[0]?.length ?? 0) - 1; i >= 0; i--) {
    if (measured.some((s) => cols[s]?.[i] != null)) return i;
  }
  return null;
}

/** The indices of the moments with a value on any of the `measured` columns, oldest first: what the
 * arrow keys step between, so a gap (a stall, say) is stepped over rather than read as dashes. */
export function measuredMoments(cols: Columns, measured: readonly number[]): number[] {
  const moments: number[] = [];
  for (let i = 0; i < (cols[0]?.length ?? 0); i++) if (measured.some((s) => cols[s]?.[i] != null)) moments.push(i);
  return moments;
}

/** The index of the highest value in a column, the first of several (as almanac's `rangeSaid` has it); -1 with none. */
export function highestAt(col: ArrayLike<number | null | undefined>): number {
  let best = -1;
  for (let i = 0; i < col.length; i++) if (col[i] != null && (best < 0 || col[i]! > col[best]!)) best = i;
  return best;
}

/**
 * Where among `moments` (indices into `xs`) the one nearest `x` is; -1 with none. By time, as a
 * chart that follows live is measured at slightly other moments each time it's fetched: a time the
 * range has left behind gives the earliest.
 */
export function nearestMoment(xs: ArrayLike<number | null | undefined>, moments: readonly number[], x: number): number {
  let best = -1;
  let far = Infinity;
  moments.forEach((i, at) => {
    const d = Math.abs((xs[i] ?? Infinity) - x);
    if (d < far) [best, far] = [at, d];
  });
  return best;
}

/**
 * Where `key` steps to from the moment at `at` of `count`, as a slider has it (Page Up and Page
 * Down a tenth of them); null for a key it doesn't take. The up and down arrows aren't taken,
 * though a slider may: they go on scrolling the page.
 */
export function momentFor(key: string, at: number, count: number): number | null {
  if (at < 0 || at >= count) return null;
  const big = Math.max(1, Math.round(count / 10));
  const to = { ArrowLeft: at - 1, ArrowRight: at + 1, PageDown: at - big, PageUp: at + big, Home: 0, End: count - 1 }[key];
  return to == null ? null : Math.max(0, Math.min(count - 1, to));
}

/**
 * The labels of what's marked at the moment at `at` of `moments`: a kill at the one nearest it, a
 * stall at the last reading before it too, as nothing is measured during one (the first after it,
 * with none before). Only what's on the plot, as it's drawn. `xs` in seconds, as uPlot has them.
 */
export function marksAt(markers: readonly Marker[], xs: ArrayLike<number>, moments: readonly number[], at: number): string[] {
  const x = xs[moments[at]];
  const [from, to] = [xs[0], xs[xs.length - 1]];
  return markers
    .filter((m) => {
      const [start, end] = [m.ts / 1000, (m.until ?? m.ts) / 1000];
      if (start > to || end < from) return false;
      const said = m.until == null ? nearestMoment(xs, moments, start) : Math.max(0, moments.findLastIndex((i) => xs[i] <= start));
      return (x >= start && x <= end) || (start >= from && said === at);
    })
    .map((m) => m.label);
}
