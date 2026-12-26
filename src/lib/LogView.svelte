<script lang="ts">
  // A container's log: searched by its words, filtered by level, stream and time, and opened in a
  // window of its own to read at length. Fetched when it opens and when the time or how many lines
  // changes, never on the live snapshot's tick, which would move it under the reader.
  import { tick } from 'svelte';
  import { api } from './api';
  import { inOrder } from './inOrder';
  import { live } from './live.svelte';
  import {
    CUT_SAID, CUT_TIP, fetchedSentence, filterLog, joinEarlier, LEVELS, logCounts, logLines, logTime, mayBeEarlier, pageUntil, pieces,
    shownSentence, tokenize,
    type Level, type LogLine, type Stream, type Token,
  } from './logs';
  import { RANGES, rangeMs, theLast, type RangeKey } from './ranges';
  import Unsaved from './Unsaved.svelte';

  let { vm, id, name, image }: { vm: string; id: string; name: string; image: string } = $props();

  /** How many of the newest lines to ask for, and the steps up when there may be more. */
  const TAILS = [500, 5000, 20000];
  /** At most this many lines are drawn: the newest of those the filter leaves. */
  const DRAWN = 2000;

  // Raw: replaced whole, never changed in place, and up to 100,000 lines, which a deep proxy would
  // wrap one by one as the filter reads them.
  let lines = $state.raw<LogLine[] | null>(null);
  // Each line's words, split when a query first needs them.
  let tokens: Token[][] = [];
  const tokensOf = (n: number) => (tokens[n] ??= tokenize(lines![n].text));
  // What was asked for. `filled`: as many came as were asked for; `tooMuch`: the backend left
  // older lines out to keep its answer within its size.
  let fetched = $state<{ tail: number; since: number | null; over: RangeKey | null; filled: boolean; tooMuch: boolean } | null>(null);
  // Earlier lines fetched since: how many pages, whether there may be more before the oldest held,
  // whether the last page added any, and whether the view holds as much as it will.
  let pages = $state({ n: 0, more: false, added: true, full: false });
  let paging = $state(false);
  // Which fetch the lines held came from: a page asked for before a fresh fetch is dropped.
  let generation = 0;
  let error = $state<string | null>(null);

  let query = $state('');
  let levels = $state(new Set<Level | 'none'>());
  let streams = $state(new Set<Stream>());
  let over = $state<RangeKey | null>(null);
  let tail = $state(TAILS[0]);
  let asked = $state(0);
  let full = $state(false);

  let logBox = $state<HTMLElement>();
  let search = $state<HTMLInputElement>();
  let dialog = $state<HTMLDialogElement>();
  // The Full window button: drawn afresh as the window closes (below), so focus is put back on it.
  let opener = $state<HTMLButtonElement>();

  const logInOrder = inOrder();
  $effect(() => {
    void asked;
    const want = { tail, over, since: over ? Date.now() - rangeMs(over) : null };
    error = null;
    logInOrder(api.containerLogs(vm, id, want.tail, want.since)).then(
      (raw) => {
        // A fresh start: another container, time, tail, or asked again.
        generation++;
        paging = false;
        tokens = [];
        lines = logLines(raw);
        fetched = { ...want, filled: raw.length >= want.tail, tooMuch: !!raw[0]?.earlierDropped && raw.length < want.tail };
        pages = { n: 0, more: mayBeEarlier(raw, want.tail), added: true, full: false };
      },
      (e) => (error = String(e)),
    );
  });

  // The lines before the oldest held, as many as a fetch asks for, put before them; so search and
  // the filters reach back a page at a time.
  async function fetchEarlier() {
    const from = lines?.[0] ? pageUntil(lines[0]) : null;
    if (from == null || !fetched || paging) return;
    const gen = generation;
    const { tail: n, since } = fetched;
    paging = true;
    error = null;
    try {
      const raw = await api.containerLogs(vm, id, n, since, from);
      if (gen !== generation) return;
      const joined = joinEarlier(lines!, logLines(raw));
      // Each held line's words move up by as many as were put before it.
      const moved: Token[][] = [];
      tokens.forEach((t, i) => (moved[i + joined.added] = t));
      tokens = moved;
      lines = joined.lines;
      pages = { n: pages.n + 1, more: mayBeEarlier(raw, n), added: joined.added > 0, full: joined.full };
    } catch (e) {
      if (gen === generation) error = String(e);
    } finally {
      if (gen === generation) paging = false;
    }
  }

  const counts = $derived(lines ? logCounts(lines) : null);
  const shown = $derived(lines ? filterLog(lines, tokensOf, { query, levels, streams, since: fetched?.since ?? null }) : []);
  const drawn = $derived(shown.length > DRAWN ? shown.slice(-DRAWN) : shown);
  const filtering = $derived(query.trim() !== '' || levels.size > 0 || streams.size > 0);
  // Level chips only when some line says one; stream chips only when both streams wrote some.
  const levelChips = $derived(counts && counts.levels.none < lines!.length ? LEVELS.filter((l) => counts.levels[l.key] > 0) : []);
  const streamChips = $derived(counts && counts.streams.stdout && counts.streams.stderr ? (['stdout', 'stderr'] as const) : []);
  // A longer tail only where this one was full, and longer than what's held: past the backend's
  // size, asking for more lines brings no more of them. It starts afresh.
  const more = $derived(lines && fetched?.filled && !fetched.tooMuch ? TAILS.find((t) => t > fetched!.tail && t > lines!.length) : undefined);
  // Earlier lines where there may be some, the oldest held has a time to ask up to, the last page
  // brought any, and the view has room.
  const earlier = $derived(!!lines?.length && lines[0].at != null && pages.more && pages.added && !pages.full);

  // The newest lines are what's wanted: start at the end, and go back to it as the filter changes.
  $effect(() => {
    void shown;
    tick().then(() => logBox && (logBox.scrollTop = logBox.scrollHeight));
  });

  function toggle<T>(set: Set<T>, key: T): Set<T> {
    const next = new Set(set);
    if (!next.delete(key)) next.add(key);
    return next;
  }

  // Moving between the detail and the full window keeps the line read at the top of the box.
  function topLine(): string | null {
    if (!logBox || logBox.scrollTop + logBox.clientHeight >= logBox.scrollHeight - 2) return null;
    const top = logBox.scrollTop;
    for (const el of logBox.querySelectorAll<HTMLElement>('.ln')) if (el.offsetTop + el.offsetHeight > top) return el.dataset.n!;
    return null;
  }
  // The viewer is drawn once, in the detail or in the window, so its search and log box are one:
  // the Full window button goes as the window opens. Closing, the dialog gives focus back to that
  // button, gone, so the one drawn afresh takes it.
  async function move(to: boolean) {
    const n = topLine();
    full = to;
    await tick();
    if (to) {
      dialog?.showModal();
      search?.focus();
    } else opener?.focus();
    if (!logBox) return;
    const el = n != null ? logBox.querySelector<HTMLElement>(`.ln[data-n="${n}"]`) : null;
    logBox.scrollTop = el ? el.offsetTop : logBox.scrollHeight;
  }

  function keys(e: KeyboardEvent) {
    // Escape leaves the full window, the search too (where an engine would first clear the field).
    if (e.key === 'Escape' && full) {
      e.preventDefault();
      dialog?.close();
    } else if ((e.metaKey || e.ctrlKey) && e.key === 'f') {
      e.preventDefault();
      search?.focus();
      search?.select();
    }
  }

  const stamp = (l: LogLine) => [l.at != null ? new Date(l.at).toISOString() : null, l.stream].filter(Boolean).join(' · ') || undefined;
</script>

{#snippet viewer()}
  <div class="bar">
    <input type="search" placeholder="Search the log" aria-label="Search the log" bind:value={query} bind:this={search}
      title={'Every word must be in a line; the last may be the start of one. "a phrase" for words in order, -word to leave lines out.'} />
    <select aria-label="Time" value={over ?? ''} onchange={(e) => (over = (e.currentTarget.value || null) as RangeKey | null)}>
      <option value="">any time</option>
      {#each RANGES as r}<option value={r.key}>last {r.label}</option>{/each}
    </select>
    {#if levelChips.length}
      <span class="chips" role="group" aria-label="Level">
        {#each levelChips as l}
          <button class="chip" class:active={levels.has(l.key)} aria-pressed={levels.has(l.key)} data-level={l.key}
            onclick={() => (levels = toggle(levels, l.key))}>{l.label} <span class="num">{counts!.levels[l.key].toLocaleString('en-GB')}</span></button>
        {/each}
      </span>
    {/if}
    {#if streamChips.length}
      <span class="chips" role="group" aria-label="Stream">
        {#each streamChips as s}
          <button class="chip" class:active={streams.has(s)} aria-pressed={streams.has(s)}
            onclick={() => (streams = toggle(streams, s))}>{s} <span class="num">{counts!.streams[s].toLocaleString('en-GB')}</span></button>
        {/each}
      </span>
    {/if}
    <span class="spacer"></span>
    <button class="icon" onclick={() => asked++} aria-label="Fetch again" title="Fetch the log again">↻</button>
    {#if full}
      <button class="icon" onclick={() => dialog?.close()} aria-label="Close the full window" title="Back to the detail (Esc)">✕</button>
    {:else}
      <button class="icon" onclick={() => move(true)} aria-label="Full window" title="Read the log in a full window" bind:this={opener}>⤢</button>
    {/if}
  </div>
  {#if error}<p class="error">{error}</p>{/if}
  {#if lines && fetched}
    <p class="note num">
      {fetchedSentence({
        n: lines.length, tail: fetched.tail, over: fetched.over && theLast(fetched.over), tooMuch: fetched.tooMuch,
        paged: pages.n ? { from: lines[0]?.at ?? null, more: pages.more, full: pages.full, stuck: pages.more && !pages.added } : undefined,
      })}
      {#if earlier}<button class="more" onclick={fetchEarlier} aria-disabled={paging || undefined}>Fetch earlier</button>{/if}
      {#if more}<button class="more" onclick={() => (tail = more!)}>Fetch up to {more.toLocaleString('en-GB')}</button>{/if}
      {#if filtering}<span class="shown">{shownSentence(shown.length, lines.length, drawn.length)}</span>{/if}
    </p>
  {/if}
  <!-- A Tab stop, as WebKit doesn't let the keyboard scroll a box that isn't (axe's scrollable-region-focusable). -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div class="log" class:full bind:this={logBox} tabindex="0" role="region" aria-label="Log">
    {#if lines == null}…{/if}
    {#each drawn as s (s.n)}
      {#if s.day}<div class="day">{s.day}</div>{/if}
      <div class="ln" data-n={s.n} data-level={s.line.level}><span class="t" title={stamp(s.line)}>{s.line.at != null ? logTime(s.line.at) : ''}</span><span class="x">{#each pieces(s.line.text, s.marks) as p}{#if p.mark}<mark>{p.text}</mark>{:else}{p.text}{/if}{/each}{#if s.line.cut}<span class="cut" title={CUT_TIP}>{CUT_SAID}</span>{/if}</span></div>
    {/each}
  </div>
{/snippet}

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="logs" onkeydown={keys}>
  {#if !full}{@render viewer()}{/if}
</div>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<dialog bind:this={dialog} class="window" aria-label={`${name}'s log`} onclose={() => move(false)} onkeydown={keys}>
  {#if full}
    {#if live.snapshot?.unsaved}<div class="notice"><Unsaved unsaved={live.snapshot.unsaved} inside /></div>{/if}
    <div class="head">
      <h3 class="serif"><bdi>{name}</bdi></h3>
      <span class="muted"><bdi>{image}</bdi></span>
    </div>
    {@render viewer()}
  {/if}
</dialog>

<style>
  .logs { display: grid; gap: 0.5rem; }
  .bar { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
  .bar input, .bar select {
    font: inherit; font-size: 0.85rem; height: 1.9rem; padding: 0 0.8rem; border-radius: 0.95rem;
    border: 1px solid var(--border); background: var(--bg); color: var(--fg);
  }
  .bar input { flex: 1 1 14rem; min-width: 10rem; max-width: 26rem; }
  .chips { display: flex; gap: 0.3rem; flex-wrap: wrap; }
  .bar button { height: 1.9rem; padding: 0 0.8rem; font-size: 0.82rem; }
  .bar button.icon { width: 1.9rem; padding: 0; }
  .chip .num { color: var(--muted); margin-left: 0.15rem; }
  .chip.active .num { color: inherit; opacity: 0.75; }
  .chip[data-level='error']:not(.active) { color: var(--alert); }
  .chip[data-level='warn']:not(.active) { color: var(--warn); }
  .spacer { flex: 1; }
  .note { display: flex; gap: 0.6rem; align-items: baseline; flex-wrap: wrap; font-size: 0.8rem; }
  .shown { color: var(--fg); }
  .more { height: auto; padding: 0; border: 0; border-radius: 0; font-size: inherit; color: var(--accent); background: none; }
  .more:hover:not([aria-disabled='true']) { text-decoration: underline; }

  .log {
    position: relative; max-height: 26rem; overflow: auto; overscroll-behavior: contain; background: var(--bg); padding: 0.75rem 0.75rem 0.75rem 0.4rem;
    font-family: ui-monospace, 'SF Mono', Menlo, monospace; font-size: 0.8rem; line-height: 1.45;
  }
  .log.full { max-height: none; min-height: 0; }
  /* The time in its own column, so a wrapped line hangs clear of it; a line's level as a rule beside it. */
  .ln { display: grid; grid-template-columns: 4.6rem minmax(0, 1fr); column-gap: 0.6rem; padding-left: 0.35rem; border-left: 2px solid transparent; }
  .ln[data-level='error'] { border-left-color: var(--alert); }
  .ln[data-level='warn'] { border-left-color: var(--warn); }
  .ln[data-level='debug'] .x { color: var(--muted); }
  .x { white-space: pre-wrap; overflow-wrap: anywhere; }
  .t { color: var(--muted); font-variant-numeric: tabular-nums; }
  /* The backend's word, not the container's: in the UI's face, apart from the text, and left out of a copy. */
  .cut {
    font-family: var(--sans); font-size: 0.72rem; color: var(--muted); margin-left: 0.5rem; white-space: nowrap;
    user-select: none; -webkit-user-select: none;
  }
  mark { background: color-mix(in srgb, var(--accent) 22%, transparent); color: inherit; border-radius: 2px; }
  .day { font-family: var(--sans); font-size: 0.78rem; color: var(--muted); padding: 0.5rem 0 0.2rem 0.35rem; }
  .day:first-child { padding-top: 0; }

  /* The full window: the whole of the app's, the log filling what the bar and note leave. */
  dialog.window {
    width: 100vw; height: 100vh; max-width: none; max-height: none; margin: 0; border: 0; box-sizing: border-box;
    padding: 1.4rem 2rem; background: var(--wash); color: var(--fg);
  }
  dialog.window[open] { display: flex; flex-direction: column; gap: 0.6rem; }
  .log.full { flex: 1; }
  .notice { margin: -1.4rem -2rem 0.4rem; } /* Over the padding, to the window's edges. */
  dialog.window::backdrop { background: var(--bg); }
  .head { display: flex; align-items: baseline; gap: 0.6rem; flex-wrap: wrap; }
  .head h3 { margin: 0; font-size: 1.5rem; font-weight: 600; }
  .muted { color: var(--muted); font-size: 0.8rem; }
  :global(html:has(dialog.window[open])) { overflow: hidden; }
  @media (max-width: 640px) { dialog.window { padding: 1rem; } .notice { margin: -1rem -1rem 0; } }
</style>
