<script lang="ts">
  // That the history can't be saved, for as long as it can't: across the top of the window on every
  // page, whatever it's scrolled to. Nothing puts it away but a save that works, as quitting before
  // one loses what has been measured since. `inside` what covers the window or is one of its own (a
  // log's full window, the menu bar's popover), it's laid out by what it's in.
  import type { Unsaved } from './api';
  import { unsavedSaid } from './almanac';

  let { unsaved, inside = false }: { unsaved: Unsaved; inside?: boolean } = $props();
  const said = $derived(unsavedSaid(unsaved, Date.now()));

  // Its height, for what else is pinned at the top of the window to stay clear of it (VmHead).
  let height = $state(0);
  $effect(() => {
    if (inside) return;
    const root = document.documentElement;
    root.style.setProperty('--notice', `${height}px`);
    return () => root.style.removeProperty('--notice');
  });
</script>

<div class="unsaved" class:pinned={!inside} role="alert" bind:offsetHeight={height}>
  <p><strong>{said.what}</strong> {said.risk}</p>
</div>

<style>
  .unsaved { background: var(--alert); color: var(--bg); font-size: 0.95rem; line-height: 1.4; }
  .pinned { position: sticky; top: 0; z-index: 5; }
  p { margin: 0 auto; padding: 0.6rem 2rem; }
  .pinned p { max-width: 1184px; } /* The page's own columns. */
  @media (max-width: 640px) { p { padding: 0.6rem 1rem; } }
</style>
