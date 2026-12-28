<script module lang="ts">
  // The moment the keyboard has stepped to (seconds, as uPlot has them), on the chart (`by`) the
  // focus is on. Every chart on the page reads it, as they share one cursor: each puts its own back
  // there when it's drawn again, by time, so new data coming in doesn't move it under who's reading.
  // `at` is where that chart shows it: `x`, or the nearest measured once `x` has left the range.
  let stepped: { x: number; at: number; by: object } | null = null;
</script>

<script lang="ts">
  import uPlot from 'uplot';
  import 'uplot/dist/uPlot.min.css';
  import { onDestroy, untrack } from 'svelte';
  import type { Series } from './api';
  import { theme } from './theme.svelte';
  import { chartName, chartSummary, intervalPhrase, momentSaid, momentWidth, readingSaid } from './almanac';
  import { highestAt, latestMeasured, marksAt, measuredMoments, momentFor, nearestMoment } from './chart';
  import type { Marker } from './oom';
  import type { RangeKey } from './ranges';

  interface Line {
    key: string;
    label: string;
    /** A CSS custom property name, e.g. '--series-1'. */
    color: string;
    /** Multiplier applied before plotting (e.g. to turn ‰ into %). */
    scale?: number;
  }

  let {
    title,
    label = title ?? '',
    whose,
    over,
    data,
    lines,
    format,
    say = format,
    ceiling,
    height = 160,
    markers = [],
  }: {
    /** Shown above the plot; leave out where the surrounding text names it. */
    title?: string;
    /** What it measures ("Memory"), whose, and the range `data` is of: its name to a screen reader. */
    label?: string;
    whose: string;
    over: RangeKey;
    /** Undefined until it's in; null when it couldn't be read, and then there's no title over nothing either. */
    data: Series | null | undefined;
    lines: Line[];
    format: (v: number) => string;
    /** A value as a screen reader says it, where the axis' shorthand ("250 m") doesn't read out. */
    say?: (v: number) => string;
    /** A horizontal reference line (e.g. the VM's allocation). */
    ceiling?: number;
    height?: number;
    /**
     * Moments to mark with a vertical line in --alert (e.g. OOM kills), and with an `until` a
     * stretch of time shaded from the line on (e.g. a VM stalled); unix ms.
     */
    markers?: Marker[];
  } = $props();

  const SYNC_KEY = 'time';
  const uid = $props.id();
  const me = {}; // Who `stepped` is by: `host` is gone by the time this is taken away.

  let host: HTMLDivElement;
  let legendHost: HTMLDivElement;
  let plot: uPlot | null = null;
  let width = $state(600);

  function cssVar(name: string): string {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888';
  }

  // The first line whole, the next dashed, the third dotted: told apart without their hues.
  const DASHES: { drawn?: number[]; key: string }[] = [{ key: 'solid' }, { drawn: [7, 3], key: 'dashed' }, { drawn: [2, 2.5], key: 'dotted' }];

  function alpha(color: string, a: number): string {
    const m = color.match(/^#([0-9a-f]{6})$/i);
    if (!m) return color;
    const n = parseInt(m[1], 16);
    return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
  }

  /**
   * Draws `markers` as dashed vertical lines, each labelled unless it would overlap the last label;
   * a marker with an `until` also shades its stretch, as far as it is on the plot.
   */
  const markerPlugin: uPlot.Plugin = {
    hooks: {
      draw: [
        (u) => {
          if (!markers.length) return;
          const { ctx, bbox } = u;
          const px = uPlot.pxRatio;
          const color = cssVar('--alert');
          const [min, max] = [u.scales.x.min ?? -Infinity, u.scales.x.max ?? Infinity];
          ctx.save();
          ctx.strokeStyle = color;
          ctx.fillStyle = color;
          ctx.lineWidth = px;
          ctx.setLineDash([3 * px, 3 * px]);
          ctx.font = `${10 * px}px 'Inter Variable', system-ui, sans-serif`;
          let labelEnd = -Infinity;
          for (const m of [...markers].sort((a, b) => a.ts - b.ts)) {
            const t = m.ts / 1000;
            if (m.until != null && t <= max && m.until / 1000 >= min) {
              const from = u.valToPos(Math.max(t, min), 'x', true);
              const to = u.valToPos(Math.min(m.until / 1000, max), 'x', true);
              ctx.fillStyle = alpha(color, 0.12);
              ctx.fillRect(from, bbox.top, Math.max(px, to - from), bbox.height);
              ctx.fillStyle = color;
            }
            if (t < min || t > max) continue;
            const x = Math.round(u.valToPos(t, 'x', true));
            ctx.beginPath();
            ctx.moveTo(x, bbox.top);
            ctx.lineTo(x, bbox.top + bbox.height);
            ctx.stroke();
            if (x > labelEnd) {
              ctx.fillText(m.label, x + 3 * px, bbox.top + 10 * px);
              labelEnd = x + ctx.measureText(m.label).width + 9 * px;
            }
          }
          ctx.restore();
        },
      ],
    },
  };

  // The columns of measurements (not the allocation's line), as `shape` last laid them out.
  let measured: number[] = [];
  // Each line drawn, and the columns of its averages, which are read out at a moment, and its highest.
  let read: { label: string; col: number; max: number }[] = [];

  /** The newest moment with a measurement on any line: what the legend reads while nothing is hovered. */
  const latest = (u: uPlot) => latestMeasured(u.data, measured);

  /** With the pointer off every chart and the keyboard at no moment, the legend shows the latest
   * measurement, not dashes. */
  const rest = (u: uPlot) => { if (u.cursor.idx == null) u.setLegend({ idx: latest(u) ?? undefined }); };
  const latestPlugin: uPlot.Plugin = {
    hooks: {
      // Drawn again (new data, another size), its scales are the new ones: the moment stepped to is elsewhere on them.
      draw: [putBack],
      ready: [rest],
      setCursor: [rest],
    },
  };

  /** The moment under the cursor, short enough that the legend doesn't change width with it. */
  const when = (t: number) =>
    new Date(t * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });

  /** An average as the legend has it, with the highest it's of where that reads differently: the band's top, which is drawn too pale to go by. */
  function averaged(v: number | null, highest: number | null | undefined): string {
    if (v == null) return '–';
    return highest == null || format(highest) === format(v) ? format(v) : `${format(v)}, up to ${format(highest)}`;
  }

  /** The plotted columns, and what draws them: the lines found in `d`, each a band and its average. */
  function shape(d: Series) {
    const xs = d.ts.map((t) => t / 1000);
    const cols: (number | null)[][] = [xs];
    const series: uPlot.Series[] = [{ value: (_u, v) => (v == null ? '–' : when(v)) }];
    const bands: uPlot.Band[] = [];
    const measuredCols: number[] = [];
    const readCols: typeof read = [];
    for (const line of lines) {
      const band = d.metrics[line.key];
      if (!band) continue;
      const k = line.scale ?? 1;
      const scale = (v: number | null) => (v == null ? null : v * k);
      const c = cssVar(line.color);
      const base = cols.length;
      const { drawn } = DASHES[readCols.length % DASHES.length];
      cols.push(band.max.map(scale), band.min.map(scale), band.avg.map(scale));
      measuredCols.push(base, base + 1, base + 2);
      readCols.push({ label: line.label, col: base + 2, max: base });
      series.push(
        { label: `${line.label} max`, stroke: 'transparent', points: { show: false }, value: (_u, v) => (v == null ? '–' : format(v)) },
        { label: `${line.label} min`, stroke: 'transparent', points: { show: false }, value: (_u, v) => (v == null ? '–' : format(v)) },
        { label: line.label, stroke: c, width: 1.5, dash: drawn, points: { show: false }, value: (u, v, _i, at) => averaged(v, at == null ? null : u.data[base][at]) },
      );
      bands.push({ series: [base, base + 1], fill: alpha(c, 0.28) });
    }
    if (ceiling != null) {
      cols.push(xs.map(() => ceiling));
      series.push({ label: 'allocated', stroke: cssVar('--muted'), dash: [4, 4], width: 1, points: { show: false }, value: () => format(ceiling) });
    }
    return { cols, series, bands, measuredCols, readCols, key: series.map((s) => s.label ?? '').join('|') };
  }

  // What the plot was built with: new data of the same shape only replaces the columns.
  let builtKey = '';

  function build(d: Series) {
    const { cols, series, bands, measuredCols, readCols, key } = shape(d);
    builtKey = `${key}|${scheme}|${theme.choice}`;
    measured = measuredCols;
    read = readCols;
    const axis = { stroke: cssVar('--muted'), grid: { stroke: cssVar('--grid'), width: 1 }, ticks: { stroke: cssVar('--grid') } };
    const opts: uPlot.Options = {
      width,
      height,
      series,
      bands,
      // Beside the plot, not in it: what's inside a slider (the plot, below) isn't read on its own.
      legend: {
        show: true, live: true, mount: (_u, table) => legendHost.append(table),
        // As each line is drawn: every third is an average, the only ones shown.
        markers: { dash: (_u, i) => (DASHES[(Math.floor(i / 3) - 1) % DASHES.length]?.key ?? 'solid') as never },
      },
      // Every chart on screen shares one time axis: hovering one reads the same moment off them all
      // (matched by time, not position, so charts of different ranges still agree).
      cursor: { drag: { x: false, y: false }, sync: { key: SYNC_KEY }, bind: { mousemove: pointerMoved, mouseleave: pointerLeft } },
      scales: { y: { range: (_u, _min, max) => [0, Math.max(max * 1.1, ceiling ?? 0) || 1] } },
      axes: [axis, { ...axis, size: 84, values: (_u, vals) => vals.map((v) => format(v)) }],
      plugins: [markerPlugin, latestPlugin],
    };
    plot?.destroy();
    plot = new uPlot(opts, cols as uPlot.AlignedData, host);
  }

  /** No data, no plot: the last one would be read as what the chart is named for now. */
  function clear() {
    plot?.destroy();
    plot = null;
  }

  /**
   * New data for the same lines: swap the columns in place, and put the cursor back where it was,
   * so a value being read stays read (updating under the pointer) instead of the plot being rebuilt
   * and forgetting it.
   */
  function update(d: Series) {
    const { cols, measuredCols, readCols, key } = shape(d);
    if (!plot || `${key}|${scheme}|${theme.choice}` !== builtKey) return build(d);
    measured = measuredCols;
    read = readCols;
    const { left, top } = plot.cursor;
    plot.setData(cols as uPlot.AlignedData);
    if (stepped) return; // Put back by its time once drawn (latestPlugin).
    if (left != null && left >= 0 && top != null) plot.setCursor({ left, top });
    else plot.setLegend({ idx: latest(plot) ?? undefined });
  }

  // The plot is one Tab stop, stepped through as a slider is: a screen reader says a slider's new
  // value at each key, and passes it the arrow keys, which a live region wouldn't have it do.

  /** The cursor at `x`, its level line on the first line's value. */
  function cursorAt(u: uPlot, x: number) {
    const v = read.length ? u.data[read[0].col]?.[u.valToIdx(x)] : null;
    return { left: u.valToPos(x, 'x'), top: v == null ? 0 : Math.max(0, u.valToPos(v, 'y')) };
  }

  /** Moves the cursor as a hover would, the page's other charts following: uPlot's third argument
   * (publish to those it's synced with), which its types leave out. */
  const point = (u: uPlot, to: { left: number; top: number }) =>
    (u.setCursor as (to: { left: number; top: number }, fire: boolean, publish: boolean) => void)(to, true, true);

  /** The cursor back on the moment stepped to. The chart the keyboard is on says where that is now,
   * and tells the others when it has moved, as some may have been drawn before it. */
  function putBack(u: uPlot) {
    if (!stepped) return;
    if (stepped.by !== me) return u.setCursor(cursorAt(u, stepped.at));
    const moments = measuredMoments(u.data, measured);
    const at = u.data[0][moments[nearestMoment(u.data[0], moments, stepped.x)]] ?? stepped.at;
    if (at === stepped.at) return u.setCursor(cursorAt(u, at));
    stepped.at = at;
    point(u, cursorAt(u, at));
  }

  // The pointer moving takes over from the keyboard, on whichever chart it is. One that's still only
  // has the page move under it (WebKit sends moves for that too), so the keyboard keeps its place.
  const pointerMoved: uPlot.Cursor.MouseListenerFactory = (_u, target, handle) => (e) => {
    if (e.target !== target) return null;
    if (stepped && !e.movementX && !e.movementY) return null;
    stepped = null;
    return handle(e);
  };
  const pointerLeft: uPlot.Cursor.MouseListenerFactory = (_u, target, handle) => (e) => (e.target !== target || stepped ? null : handle(e));

  // What a screen reader is told: only a key, the focus arriving or another range's data changes it,
  // never a poll, or it would talk every second. Where the focus isn't, it holds no figure that would
  // go stale.
  const RESTING = { text: 'At the latest reading', now: 100, x: null as number | null };
  const NOTHING = { ...RESTING, text: 'No readings' };
  let said = $state.raw(RESTING);
  let focused = $state(false);
  const readable = $derived(!!data && lines.some((l) => data.metrics[l.key]?.avg.some((v) => v != null)));

  // With the focus on it, the summary is kept while the chart is of the same thing, a refresh that
  // failed included; one made with no readings, only until there are some.
  const name = $derived(chartName({ label, whose, over }));
  let summed = { of: '', text: '' };
  const summary = $derived(
    (focused && summed.of === name && (summed.text || !readable) ? summed : (summed = { of: name, text: chartSummary({ series: data, over, lines, say, ceiling, markers }) })).text,
  );

  // Not while there's nothing to step through; but the focus isn't dropped as a fetch fails under it.
  const slider = $derived(!readable && !focused ? {} : {
    role: 'slider', tabindex: 0, 'aria-label': name, 'aria-describedby': summary ? `${uid}-summary` : undefined,
    'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': said.now, 'aria-valuetext': said.text,
  });

  function tell(u: uPlot, moments: number[], at: number) {
    const xs = u.data[0];
    const x = xs[moments[at]];
    const last = moments.length - 1;
    said = {
      text: readingSaid({
        when: momentSaid(x * 1000, momentWidth(xs as number[]) * 1000, over),
        end: at === last ? 'latest' : at === 0 ? 'earliest' : undefined,
        lines: read.map(({ label, col, max }) => {
          const v = u.data[col][moments[at]];
          const peak = highestAt(u.data[max]);
          return { label, value: v == null ? null : say(v), highest: peak === moments[at] ? say(u.data[max][peak]!) : undefined };
        }),
        marks: marksAt(markers, xs, moments, at),
      }),
      now: last ? +((at / last) * 100).toFixed(2) : 100, // Finely, so that every step is a new value.
      x,
    };
  }

  function arrive() {
    focused = true;
    // The window came back to the front: the focus never left, nor the moment it's on.
    if (stepped?.by !== me) tellAgain();
  }

  /** Says the moment it's at: the one stepped to, else the latest. */
  function tellAgain() {
    const moments = plot && readable ? measuredMoments(plot.data, measured) : [];
    if (!plot || !moments.length) return void (said = NOTHING);
    tell(plot, moments, stepped?.by === me ? nearestMoment(plot.data[0], moments, stepped.x) : moments.length - 1);
  }

  function step(e: KeyboardEvent) {
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (!plot || !readable) {
      if (momentFor(e.key, 0, 1) == null) return;
      e.preventDefault();
      return void (said = NOTHING);
    }
    const xs = plot.data[0];
    const moments = measuredMoments(plot.data, measured);
    // From where it is, else the moment pointed at, else the one just said, though newer ones have come in since.
    const from = stepped?.x ?? (plot.cursor.idx != null ? xs[plot.cursor.idx] : said.x);
    const to = momentFor(e.key, from == null ? moments.length - 1 : nearestMoment(xs, moments, from), moments.length);
    if (to == null) return;
    e.preventDefault();
    const x = xs[moments[to]];
    stepped = { x, at: x, by: me };
    point(plot, cursorAt(plot, x));
    tell(plot, moments, to);
  }

  /** Lets go of the moment stepped to: every chart is back to its latest, as when the pointer leaves.
   * Each is told by itself, as this one's own plot may be gone. */
  function release() {
    if (stepped?.by !== me) return;
    stepped = null;
    for (const u of uPlot.sync(SYNC_KEY).plots) u.setCursor({ left: -10, top: -10 });
  }

  function leave() {
    // Another window in front: the focus is still here, and comes back.
    if (document.activeElement === host) return;
    focused = false;
    said = RESTING;
    release();
  }

  // uPlot paints a canvas with colours read once from CSS, so it has to be rebuilt when the OS
  // switches between light and dark, or Settings does; the CSS around it follows on its own.
  let scheme = $state(0);
  $effect(() => {
    const query = matchMedia('(prefers-color-scheme: dark)');
    const repaint = () => scheme++;
    query.addEventListener('change', repaint);
    return () => query.removeEventListener('change', repaint);
  });

  $effect(() => {
    void scheme;
    void theme.choice;
    if (data && host) update(data);
    else clear();
  });

  // After the plot has it (above): another range landing under the focus, or failing to; or readings,
  // where it has said there are none. Not a refresh failing: the next may not.
  let toldOf = '';
  $effect(() => {
    const [another, back] = [name !== toldOf, readable]; // Both read each time, so that both are followed.
    toldOf = name;
    untrack(() => { if (focused && (another || (back && said === NOTHING))) tellAgain(); });
  });

  $effect(() => {
    plot?.setSize({ width, height });
  });

  $effect(() => {
    void markers;
    plot?.redraw(false);
  });

  // Taken away with the focus on it (another tab chosen), WebKit says nothing of it leaving.
  onDestroy(() => {
    release();
    plot?.destroy();
  });
</script>

<!-- How many moments are marked, and how long the data spans: drawn on the canvas, so said here
     too for anything reading the page. -->
<section class="chart" data-markers={markers.length} data-span={data?.ts.length ? data.ts[data.ts.length - 1] - data.ts[0] : 0}>
  {#if title && (data !== null || focused)}<h3>{title}{#if data?.sampleSecs}<span class="res">{intervalPhrase(data.sampleSecs)}</span>{/if}</h3>{/if}
  {#if summary}<p class="hidden" id="{uid}-summary">{summary}</p>{/if}
  <!-- A press keeps the focus where it was, as it did before the plot could take it: a list would be
       held still (heldOrder.ts) for as long as it stayed on a chart someone only clicked.
       With the focus on it and no plot, it keeps the plot's room, for the focus ring to be seen. -->
  <div class="plot" bind:this={host} bind:clientWidth={width} style:min-height={focused && !data ? `${height}px` : undefined}
    {...slider} onkeydown={step} onfocusin={arrive} onfocusout={leave} onmousedown={(e) => e.preventDefault()}></div>
  <!-- uPlot's class for its text's look, which the legend had inside it. -->
  <div class="uplot" bind:this={legendHost} style:width="{width}px"></div>
  {#if data && data.ts.length === 0}<p class="empty">No samples in this range.</p>{/if}
</section>

<style>
  .chart { min-width: 0; }
  h3 { font-size: 0.85rem; font-weight: 600; margin: 0 0 0.25rem; display: flex; gap: 0.5rem; align-items: baseline; }
  .res { color: var(--muted); font-weight: 400; font-size: 0.75rem; }
  .empty { color: var(--muted); font-size: 0.8rem; margin: 0; }
  .plot:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; /* clear of the legend right under it */ }
  .hidden { position: absolute; width: 1px; height: 1px; margin: 0; overflow: hidden; clip-path: inset(50%); }
  :global(.u-legend) { font-size: 0.72rem; color: var(--fg); font-variant-numeric: tabular-nums; }
  /* A piece of the line itself, not a box. */
  :global(.u-legend.u-inline .u-marker) { height: 0; width: 1.5rem; border-width: 2px 0 0 !important; background: none !important; }
  /* Each value keeps its width whether the cursor is on the plot or not, so hovering never
     re-wraps the legend and pushes the page about. */
  :global(.u-legend.u-inline tr) { white-space: nowrap; }
  :global(.u-legend.u-inline .u-value) { min-width: 12em; text-align: left; }
  :global(.u-legend.u-inline .u-series:first-child .u-value) { min-width: 8.5em; }
  :global(.u-legend .u-series:nth-child(3n + 2)), :global(.u-legend .u-series:nth-child(3n + 3)) { display: none; }
</style>
