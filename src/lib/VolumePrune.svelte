<script lang="ts">
  // One VM's volume clean-up, always behind a confirm: a volume is data. What it did is said by
  // the group it sits in (`said`).
  import { api } from './api';
  import { prunedText } from './format';
  import type { Said } from './GroupHead.svelte';
  import { textTip } from './textTip';

  let { vm, count, unused, onpruned, said = $bindable() }: {
    vm: string; count: number;
    /** Volumes no container uses; undefined until measured. */
    unused?: number;
    onpruned: () => void;
    said?: Said | null;
  } = $props();
  let busy = $state(false);
  const none = $derived(count === 0 || unused === 0);
  const tip = $derived(none ? 'Nothing to remove: no volume here is unused' : 'Every volume no container uses');

  async function prune() {
    if (busy || none) return;
    if (!confirm(`Remove every volume on ${vm} that no container uses? Their data is gone for good.`)) return;
    busy = true;
    said = null;
    try {
      said = { text: prunedText(await api.volumesPrune(vm), 'volume') };
    } catch (e) {
      said = { text: String(e), error: true };
    } finally {
      busy = false;
      onpruned();
    }
  }
</script>

<!-- Still a Tab stop when there's nothing to remove, to say so, and while it works, to keep the focus. -->
<button class="danger" aria-disabled={busy || none || undefined} use:textTip={tip} onclick={prune}>Remove unused…</button>
