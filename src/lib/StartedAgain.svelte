<script lang="ts">
  // That the history was damaged and a new one started, as every chart begins again there: a line
  // under the masthead on every page, until it's put away. Nothing is left to be done, so it isn't
  // the bar an unsaved history gets (Unsaved.svelte). Where the old one is, for whoever would try to
  // recover it, or have its space back.
  import type { StartedAgain } from './api';
  import { startedAgainSaid } from './almanac';

  let { again }: { again: StartedAgain } = $props();

  // Put away by when it happened, so another time is said again. In this webview's storage, as the
  // window can be closed and opened again while the app runs.
  const KEY = 'started-again:dismissed';
  function remembered(): string | null {
    try {
      return localStorage.getItem(KEY);
    } catch {
      return null;
    }
  }
  let dismissed = $state(remembered());
  function dismiss() {
    dismissed = String(again.at);
    try {
      localStorage.setItem(KEY, dismissed);
    } catch {
      // Not kept: put away until the window is next opened.
    }
  }
</script>

{#if dismissed !== String(again.at)}
  <div class="again" role="status">
    <p>{startedAgainSaid(again.at, Date.now())} <code>{again.kept}</code></p>
    <button aria-label="Dismiss" title="Dismiss" onclick={dismiss}>×</button>
  </div>
{/if}

<style>
  .again { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; padding: 0.7rem 0; border-bottom: 1px solid var(--border); font-size: 0.9rem; line-height: 1.5; }
  p { margin: 0; min-width: 0; }
  code { font-size: 0.82rem; overflow-wrap: anywhere; }
  button { height: auto; padding: 0 0.3rem; border: none; background: none; color: var(--muted); font-size: 1.1rem; line-height: 1; }
  button:hover { color: var(--fg); }
</style>
