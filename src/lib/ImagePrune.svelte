<script lang="ts">
  // One VM's image clean-up: dangling images straight away, every unused one after a confirm.
  // What it did is said by the group it sits in (`said`).
  import { api } from './api';
  import { prunedText } from './format';
  import type { Said } from './GroupHead.svelte';
  import { textTip } from './textTip';

  let { vm, dangling, unused, onpruned, said = $bindable() }: {
    vm: string;
    /** Untagged images no container uses. */
    dangling: number;
    /** Images no container uses, tagged or not. */
    unused: number;
    onpruned: () => void;
    said?: Said | null;
  } = $props();
  let busy = $state(false);
  const danglingTip = $derived(dangling === 0 ? 'Nothing to remove: no untagged image here is unused' : 'Untagged images no container uses');
  const unusedTip = $derived(unused === 0 ? 'Nothing to remove: no image here is unused' : 'Every image no container uses, tagged or not');

  async function prune(all: boolean) {
    if (busy || (all ? unused : dangling) === 0) return;
    if (all && !confirm(`Remove every image on ${vm} that no container uses, tagged or not? You'd have to pull or build them again.`)) return;
    busy = true;
    said = null;
    try {
      said = { text: prunedText(await api.imagesPrune(vm, all), 'image') };
    } catch (e) {
      said = { text: String(e), error: true };
    } finally {
      busy = false;
      onpruned();
    }
  }
</script>

<!-- Still Tab stops when there's nothing to remove, to say so, and while they work, to keep the focus. -->
<button aria-disabled={busy || dangling === 0 || undefined} use:textTip={danglingTip} onclick={() => prune(false)}>Remove dangling</button>
<button class="danger" aria-disabled={busy || unused === 0 || undefined} use:textTip={unusedTip} onclick={() => prune(true)}>Remove unused…</button>
