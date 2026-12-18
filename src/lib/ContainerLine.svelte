<script lang="ts">
  // One container as a line: its name, memory and CPU as bars with the app's range of them above,
  // how long it has been up, and what can be done to it. Used by the Containers view and a VM's page.
  // Both bars are measured against what the container may use (its memory limit, else its VM's
  // memory; its VM's cores), never against the other lines, so a line reads the same in any list.
  // The memory bar's strongest part is the processes' own memory, said in its tooltip: the figure beside
  // it is podman's, and the line has no room for a second one.
  import type { ContainerLive, Series } from './api';
  import { band, rowMemory, share } from './almanac';
  import { bytes, cores, rate, uptime } from './format';
  import { visible } from './visible';
  import { range } from './range.svelte';
  import Bar from './Bar.svelte';
  import ContainerActions from './ContainerActions.svelte';
  import MemoryShare from './MemoryShare.svelte';
  import Sketch from './Sketch.svelte';

  let { vm, c, history, vmHistory, vmCpus, vmMemory, second, now, selected = false, controls, onselect, onerror }: {
    vm: string; c: ContainerLive;
    /** The range of this container, and of its VM (history.svelte.ts). */
    history: Series | undefined; vmHistory: Series | undefined;
    vmCpus: number; vmMemory: number;
    /** What the line under the name says: the image, or what it's doing (pids and traffic). */
    second: 'image' | 'activity';
    now: number | undefined;
    selected?: boolean;
    /** The id of the detail it opens, named while that's open. */
    controls: string;
    onselect: () => void; onerror: (message: string | null) => void;
  } = $props();

  const l = $derived(c.latest);
  const running = $derived(c.state === 'running');
  // The second line shows what it's doing now (pids and traffic), not the image.
  const busy = $derived(second === 'activity' && running);
  const uid = $props.id();
  const memory = $derived(rowMemory(l, { vmMemory, over: range.key, history: band(history, 'mem'), startedAt: c.startedAt, now }));
  const oom = $derived(l.oom_kills ?? 0);
</script>

<!-- The whole line opens its detail for a pointer; its left side (the name and what's under it) is
     the button a keyboard or a screen reader uses, wide and tall to click, and a click there reaches
     the line as any other. Its actions are beside it, not in it. -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="line num" class:off={!running} onclick={onselect}>
  <!-- Where the second line is what it's doing now, which changes every sample, the button is named
       by the name alone and described by that, so a screen reader isn't given a new name each poll. -->
  <button class="who" aria-expanded={selected} aria-controls={selected ? controls : undefined}
    aria-labelledby={busy ? `${uid}-name` : undefined} aria-describedby={busy ? `${uid}-second` : undefined}>
    <span class="name serif" id="{uid}-name" title={visible(c.name)}><bdi>{visible(c.composeService ?? c.name)}</bdi>{#if oom > 0}<span class="badge alert" title="Processes killed for running out of memory since it started">{oom} OOM</span>{/if}</span>
    <span class="second" id="{uid}-second" title={visible(second === 'image' ? c.image : c.name)}>
      {#if !busy}<bdi>{visible(c.image)}</bdi>{:else}{l.pids ?? '–'} pids · net {rate(l.net_rx_bps)} in, {rate(l.net_tx_bps)} out{/if}
    </span>
  </button>
  {#if running}
    <div class="drawn">
      <MemoryShare me={band(history, 'mem')} vm={band(vmHistory, 'mem_used')} ts={history?.ts ?? vmHistory?.ts} {vmMemory} hot={memory.hot} />
      <Bar pct={memory.pct} behind={memory.behind} own={memory.own} tick={memory.tick} hot={memory.hot} label={memory.label} tip={memory.tip} />
    </div>
    <div class="said">
      <strong class="of" class:hot={memory.hot}><span>{bytes(l.mem)}</span> <span class="label">{memory.of}</span></strong>
      <span class="label">{memory.peakSaid}</span>
    </div>
    <div class="drawn">
      <Sketch band={band(history, 'cpu_mc')} ts={history?.ts} scale={vmCpus * 1000} say={cores} of={`of ${vmCpus} cores`} label="CPU" />
      <Bar pct={share(l.cpu_mc, vmCpus * 1000)} label={`CPU ${cores(l.cpu_mc)} of the VM's ${vmCpus} cores`} />
    </div>
    <div class="said">
      <strong>{cores(l.cpu_mc)}</strong>
      <span class="label">of {vmCpus} cores</span>
    </div>
    <span class="up label" title={c.startedAt ? `Started ${new Date(c.startedAt * 1000).toLocaleString('en-GB')}` : undefined}>{uptime(c.startedAt, now)}</span>
  {:else}
    <span class="state label">{c.state}</span>
  {/if}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <span class="acts" onclick={(e) => e.stopPropagation()}>
    <ContainerActions {vm} {c} {onerror} />
  </span>
</div>

<style>
  .line {
    display: grid; grid-template-columns: var(--container-columns); column-gap: 1.4rem; align-items: end;
    padding: 0.6rem 0; border-top: 1px solid var(--border); cursor: pointer;
  }
  /* Hover only: an open line's detail below says it's open, and a wash on the line itself would
     run its content to the edge of the colour, the line having no side padding. */
  .line:hover { background: var(--wash); }
  /* The name and what's under it as they were, a button only in what it does. */
  .who { all: unset; display: grid; gap: 0.1rem; min-width: 0; cursor: pointer; }
  .who:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .name { font-size: 1.25rem; font-weight: 600; line-height: 1.2; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .name .badge { font-family: var(--sans); font-weight: 400; margin-left: 0.5rem; vertical-align: 0.15em; }
  .second { font-size: 0.82rem; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .drawn { display: grid; gap: 4px; min-width: 0; padding-bottom: 0.35rem; --sketch-height: 22px; --bar-height: 7px; }
  .said { display: grid; gap: 0.05rem; min-width: 0; }
  .said strong { font-size: 1rem; font-weight: 600; white-space: nowrap; }
  /* "of VM" fits beside the figure; "of 1.0 GiB limit" doesn't, and goes under it. */
  .said strong.of { white-space: normal; }
  .said strong.of span { white-space: nowrap; }
  .said strong .label { font-weight: 400; }
  .said .label, .up { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .up { padding-bottom: 0.15rem; }
  .state { grid-column: 2 / 7; padding-bottom: 0.15rem; }
  .off .name { color: var(--muted); font-weight: 500; }
  .acts { display: flex; gap: 0.4rem; justify-content: flex-end; }
  .acts :global(button) { height: 1.9rem; padding: 0 0.8rem; font-size: 0.82rem; }
  @media (max-width: 860px) {
    .line { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); row-gap: 0.5rem; }
    .who, .acts { grid-column: 1 / -1; }
    .acts { justify-content: flex-start; }
    .state, .up { grid-column: auto; text-align: left; }
  }
</style>
