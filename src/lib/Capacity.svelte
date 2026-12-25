<script lang="ts">
  // One of the host's resources as a single bar, a block per VM: the full width is what the host
  // has; a block is as wide as its VM's allocation, solid as far as the VM uses it. A VM that
  // isn't running holds only what it uses (its disk image), drawn quieter. Hover a block to read it, or
  // Tab to the bar and use the arrow keys.
  import { hostBar, type Block, type Holding } from './almanac';
  import { ArrowStop } from './arrowStop.svelte';

  let { name, items, host, format, hot = [] }: {
    name: string;
    items: Holding[];
    /** What the host has; unknown on an older backend, when the holdings are the scale. */
    host?: number | null;
    format: (n: number) => string;
    /** VMs to draw in the warning colour. */
    hot?: string[];
  } = $props();

  const bar = $derived(hostBar(items, host));
  let over = $state<string | null>(null);
  const said = (b: Block) =>
    b.allocated == null ? `${b.name}, not running: ${format(b.used)}` : `${b.name}: ${format(b.used)} of ${format(b.allocated)}`;
  const option = (b: Block) => ({ key: b.name, said: said(b) });
  const arrows = new ArrowStop(
    () => `${name}: ${format(bar.used)} in use, ${format(bar.allocated)} allocated${host ? `, ${format(host)} on this computer` : ''}`,
    () => bar.blocks.map(option),
  );
  // The pointer's, else the keyboard's.
  const read = $derived(over ?? arrows.at);
  const overBlock = $derived(bar.blocks.find((b) => b.name === read));
  const uid = $props.id();
  const idOf = (vm: string) => `${uid}-${vm}`;
  // From a gap between two blocks, the one before is still what's read.
  function point(e: PointerEvent) {
    over = (e.target as Element).closest('[data-block]')?.getAttribute('data-block') ?? over;
  }
</script>

<div class="capacity num">
  <p>
    <span class="serif name">{name}</span>
    {#if overBlock}
      <strong>{overBlock.name}</strong> <span class="muted">{overBlock.allocated == null ? `not running · ${format(overBlock.used)}` : `${format(overBlock.used)} of ${format(overBlock.allocated)}`}</span>
    {:else}
      <strong>{format(bar.used)}</strong> <span class="muted">in use · {format(bar.allocated)} allocated{host ? ` · ${format(host)} on this computer` : ''}</span>
    {/if}
  </p>
  <!-- No tooltip for the focus: the line above says what it's at. -->
  <div class="bar" role="listbox" tabindex="0" aria-orientation="horizontal" aria-label={arrows.name}
    aria-activedescendant={arrows.at == null ? undefined : idOf(arrows.at)}
    onfocus={arrows.focus} onblur={arrows.blur} onkeydown={(e) => { if (arrows.press(e)) over = null; }}
    onpointerover={point} onpointerleave={() => (over = null)}>
    {#each bar.blocks as b (b.name)}
      <span class="block" class:hot={hot.includes(b.name)} class:off={b.allocated == null} class:over={read === b.name}
        style:left={`${b.x}%`} style:right={`${Math.max(0, 100 - b.x - b.w)}%`} data-tip={said(b)} data-block={b.name}
        role="option" id={idOf(b.name)} aria-selected={arrows.at === b.name} aria-label={arrows.said(option(b))}>
        <span class="fill" class:some={b.used > 0} style:width={`${b.fill}%`}></span>
      </span>
    {/each}
  </div>
</div>

<style>
  .capacity { display: grid; gap: 0.35rem; min-width: 0; }
  p { margin: 0; font-size: 0.9rem; line-height: 1.3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .name { font-size: 1.2rem; font-weight: 500; margin-right: 0.2rem; }
  .bar { position: relative; height: 12px; background: var(--track); }
  .bar:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; }
  /* A block's left and right edges where its share starts and ends, less a 1.5px gap before the next,
     and no narrower than 2px; a fill no narrower than 1px. Lengths, not calc() or max(), which WebKit
     leaks when computed every poll (styles.test.ts). */
  .block { position: absolute; top: 0; bottom: 0; margin-right: 1.5px; min-width: 2px; background: color-mix(in srgb, var(--soft) 60%, var(--track)); }
  .fill { position: absolute; inset: 0 auto 0 0; background: var(--bar); }
  .fill.some { min-width: 1px; }
  .hot .fill { background: var(--warn); }
  .off .fill { background: var(--soft); }
  .block.over { outline: 1.5px solid var(--fg); outline-offset: 1px; z-index: 1; }
</style>
