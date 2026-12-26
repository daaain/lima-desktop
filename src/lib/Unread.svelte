<script lang="ts">
  // That a history couldn't be read, once for all the charts it's for. The status is always there,
  // as a screen reader may miss one that comes with its words already in it.
  import { HISTORY_UNREAD, LATEST_UNREAD } from './almanac';

  let { unread, charts }: {
    unread: boolean;
    /** Whether there are charts, from before. */
    charts: boolean;
  } = $props();
</script>

<div role="status">{#if unread}<p class="error">{charts ? LATEST_UNREAD : HISTORY_UNREAD}</p>{/if}</div>

<style>
  div:empty { position: absolute; } /* No row, nor its gap, in the grid it's in. */
</style>
