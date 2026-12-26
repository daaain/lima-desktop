<script lang="ts">
  // A VM's heading over its containers on Containers: its name, the sentence about what it runs, and
  // its own memory and CPU now, drawn in the lines' columns against what it has, with its range above
  // as the overview draws them. It stays at the top of the window while its lines scroll under it, so
  // whose containers they are is never out of view. A click on it, but for its name (a link to its
  // page), folds its lines away; its chevron is the button a keyboard or a screen reader uses.
  import type { Series, VmLive } from './api';
  import { band, gauges, stalledSaid, vmHeadMemory } from './almanac';
  import { foldAction } from './folds';
  import { bytes, cores } from './format';
  import { range } from './range.svelte';
  import Bar from './Bar.svelte';
  import FoldMark from './FoldMark.svelte';
  import Sketch from './Sketch.svelte';

  let { vm, live, sentence, history, folded, listed, now, ontoggle }: {
    vm: string; live: VmLive | null | undefined;
    /** What it runs, after its name: "runs three, two in harbor." */
    sentence: string;
    /** Its range (history.svelte.ts). */
    history: Series | undefined;
    /** Folded, as kept; `listed`: its lines shown, unfolded or for now (a search finds them, or the
     * list is narrowed to it), which its chevron and `aria-expanded` say. */
    folded: boolean; listed: boolean; ontoggle: () => void;
    /** The snapshot's time, for how long a stalled VM hasn't answered. */
    now?: number;
  } = $props();
  // Not answering, its figures are its last: said, and drawn quiet, never as now.
  const stalled = $derived(live?.stalledSince ?? null);

  const g = $derived(live ? gauges(live) : null);
  const memory = $derived(live ? vmHeadMemory(live, band(history, 'mem_used'), range.key) : null);
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<div class="vm-head num" class:folded={!listed} role="group" aria-label={`VM ${vm}`} onclick={(e) => { if (!(e.target as Element).closest('a')) ontoggle(); }}>
  <h2 class="head">
    <span class="title">
      <button class="fold" aria-expanded={listed} aria-label={foldAction({ folded, listed }, `${vm}'s containers`)}><FoldMark folded={!listed} /></button>
      <a href={`/vm/${encodeURIComponent(vm)}`}>{vm}</a>
    </span>
    <span class="sentence">{sentence}</span>
    {#if stalled != null}<span class="stalled">{stalledSaid(stalled, now)}</span>{/if}
  </h2>
  {#if g && memory && live}
    <div class="drawn">
      <Sketch band={band(history, 'mem_used')} ts={history?.ts} scale={g.memory.size} say={(v) => bytes(v)} of={`of ${bytes(g.memory.size)}`} hot={stalled == null && memory.hot} label="Memory" peakBeside />
      <Bar pct={memory.pct} hot={stalled == null && memory.hot} quiet={stalled != null} label={`${vm}'s memory: ${memory.figure} ${memory.of}, ${memory.pct.toFixed(0)} %`} />
    </div>
    <div class="said" class:stale={stalled != null}>
      <strong class:hot={stalled == null && memory.hot}>{memory.figure} <span class="label">{memory.of}</span></strong>
      <span class="label">{memory.peakSaid}</span>
    </div>
    <div class="drawn">
      <Sketch band={band(history, 'cpu_mc')} ts={history?.ts} scale={g.cpu.size} say={cores} of={`of ${live.instance.cpus} cores`} hot={stalled == null && g.cpu.hot} label="CPU" />
      <Bar pct={g.cpu.pct} hot={stalled == null && g.cpu.hot} quiet={stalled != null} label={`${vm}'s CPU: ${cores(live.latest.cpu_mc)} of its ${live.instance.cpus} cores`} />
    </div>
    <div class="said" class:stale={stalled != null}>
      <strong class:hot={stalled == null && g.cpu.hot}>{cores(live.latest.cpu_mc)}</strong>
      <span class="label">of {live.instance.cpus} cores</span>
    </div>
  {/if}
</div>

<style>
  /* Pinned at the top of the window while its lines scroll under it, on the page's own ground out
     over the gutter too (a shadow, where a project's bracket hangs; its box and rule stay in the columns), with a rule under it where they pass; the
     line or project under it has none of its own. Only where its columns are side by side: stacked,
     it would take a sixth of a phone's height. */
  .vm-head {
    position: sticky; top: var(--notice, 0px); z-index: 3; background: var(--bg); cursor: pointer;
    display: grid; grid-template-columns: var(--container-columns); column-gap: 1.4rem; align-items: end;
    padding: 0.8rem 0 0.6rem; border-bottom: 1px solid var(--border); box-shadow: -1.2rem 0 0 var(--bg);
  }
  .folded { border-bottom: 0; }
  .head { display: grid; gap: 0.15rem; min-width: 0; }
  .title { display: flex; align-items: baseline; gap: 0.35rem; min-width: 0; }
  .title a { color: var(--fg); font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .fold { all: unset; display: flex; align-self: center; cursor: pointer; padding: 0.1rem; }
  .fold:focus-visible { outline: 2px solid var(--fg); outline-offset: 2px; }
  .sentence { font-size: 1.05rem; line-height: 1.35; letter-spacing: 0; }
  /* As the overview says a stalled VM, in the alert colour; its figures muted, as they're not now. */
  .stalled { font-size: 1.05rem; line-height: 1.35; letter-spacing: 0; color: var(--alert); }
  .stale strong { color: var(--muted); }
  /* As a container's line draws them (ContainerLine.svelte), so the columns read alike. */
  .drawn { display: grid; gap: 4px; min-width: 0; padding-bottom: 0.35rem; --sketch-height: 22px; --bar-height: 7px; }
  .said { display: grid; gap: 0.05rem; min-width: 0; }
  .said strong { font-size: 1rem; font-weight: 600; white-space: nowrap; }
  .said strong .label { font-weight: 400; }
  .said .label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  /* What the keyboard goes back up to stops clear of it, not under it: its height with a sentence of
     two lines and a stalled VM's words, and a focus ring. */
  @media (min-width: 861px) { :global(html:has(.vm-head)) { scroll-padding-top: calc(8.5rem + var(--notice, 0px)); } }
  @media (max-width: 860px) {
    .vm-head { position: static; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); row-gap: 0.5rem; }
    .head { grid-column: 1 / -1; }
  }
</style>
