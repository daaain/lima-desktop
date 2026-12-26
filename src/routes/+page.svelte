<script lang="ts">
  import { live } from '$lib/live.svelte';
  import { bytes, cores, permille } from '$lib/format';
  import type { Instance, VmLive } from '$lib/api';
  import { band, bandRise, containersPart, countWord, cpuTip, fleetHeadline, gauges, hostRamSentence, memoryFlags, memoryTip, partSaid, partsLabel, restartNote, share, vmSentence, type Part } from '$lib/almanac';
  import type { RichTip } from '$lib/richTip';
  import { richTip } from '$lib/richTip.svelte';
  import { History } from '$lib/history.svelte';
  import { range } from '$lib/range.svelte';
  import { theLast } from '$lib/ranges';
  import Bar from '$lib/Bar.svelte';
  import Guarded from '$lib/Guarded.svelte';
  import { visible } from '$lib/visible';
  import Capacity from '$lib/Capacity.svelte';
  import Sketch from '$lib/Sketch.svelte';
  import VmActions from '$lib/VmActions.svelte';
  import OrderPicker from '$lib/OrderPicker.svelte';
  import SortHead from '$lib/SortHead.svelte';
  import { glide } from '$lib/motion';
  import { Ordering } from '$lib/ordering.svelte';
  import { focusWithin, passingWithin } from '$lib/focusWithin';
  import { Held, heldOrder } from '$lib/heldOrder';
  import { BY_NAME, sortRunning, sortStopped, VM_COLUMNS, VM_SORTS, type VmSort } from '$lib/vmSort';

  const vms = $derived(live.snapshot?.vms ?? []);
  // By name unless a column head was chosen; the choice is kept for next time. A live order (the
  // fullest memory first, say) can change at every measurement: the rows glide to their places.
  const ordering = new Ordering('vms', VM_SORTS, BY_NAME);
  const sorted = $derived(sortRunning(vms.filter((v) => v.instance.status === 'Running'), ordering.current));
  // While the keyboard is in a VM's row, the rows keep the order they had as it came in, so the one
  // it's on doesn't jump away (or lose the focus) as a live order changes (heldOrder.ts).
  // Where the focus is, is looked at each poll and as it moves in or out of the rows.
  let fleet = $state<HTMLElement>();
  let focusMoved = $state(0);
  const held = new Held<VmLive[]>();
  const running = $derived.by(() => {
    void focusMoved;
    return held.shown(sorted, focusWithin(fleet, 'article.row.vm'), (now, was) => heldOrder(now, was, (v) => v.instance.name));
  });
  const others = $derived(sortStopped(vms.filter((v) => v.instance.status !== 'Running'), ordering.current));
  const heads = $derived<{ key: VmSort; text: string }[]>([
    { key: 'name', text: `${countWord(running.length)} ${running.length === 1 ? 'is' : 'are'} running` },
    { key: 'memory', text: 'Memory' },
    { key: 'cpu', text: 'CPU' },
    { key: 'disk', text: 'Disk' },
    { key: 'containers', text: 'Containers' },
  ]);
  const largest = $derived(Math.max(1, ...others.map((v) => v.instance.memory)));
  const host = $derived(live.snapshot?.host);

  const history = new History();
  history.follow(() => running.map((v) => v.entity));

  // Action failures per VM, shown under its sentence.
  let actionErrors = $state<Record<string, string | null>>({});

  function problems(vm: VmLive): string[] {
    return [
      vm.probeError && `metrics: ${vm.probeError}`,
      vm.podmanError && `podman: ${vm.podmanError}`,
      actionErrors[vm.instance.name],
    ].filter((p): p is string => !!p);
  }
  const href = (i: Instance) => `/vm/${encodeURIComponent(i.name)}`;
  const spec = (i: Instance) => `${i.cpus} CPU · ${bytes(i.memory, 0)} · ${bytes(i.disk, 0)} disk`;
  // On the host a disk is what its image really takes (a sparse file's blocks), whether or not
  // the VM runs; a running VM is also promised the rest of its size.
  const diskHoldings = $derived([
    ...running.map((v) => ({ name: v.instance.name, used: v.latest.host_disk_alloc ?? v.latest.store_used ?? v.latest.disk_used ?? 0, allocated: v.instance.disk })),
    ...others.map((v) => ({ name: v.instance.name, used: v.latest.host_disk_alloc ?? 0 })),
  ]);
  const ram = $derived(hostRamSentence(running));
  const hotVms = (what: 'memory' | 'cpu' | 'disk') => running.filter((v) => gauges(v)[what].hot).map((v) => v.instance.name);
</script>

{#snippet badges(vm: VmLive)}
  {@const i = vm.instance}
  {#if i.marker.state === 'active'}<span class="badge managed" title={i.marker.hint}>{i.marker.manager}</span>{/if}
  {#if i.marker.state === 'unreadable'}<span class="badge alert" title="Its managed-by marker can't be read; every change is locked">unreadable marker</span>{/if}
  {#if vm.stalledSince}
    <a class="badge alert" href={`${href(i)}#oom`} title="It has stopped responding, though Lima still says it's running — see what memory looked like before">stalled</a>
  {/if}
  {#if (vm.latest.oom_kills ?? 0) > 0}
    <a class="badge alert" href={`${href(i)}#oom`} title="Processes killed for lack of memory since the VM booted — see which">{vm.latest.oom_kills} OOM</a>
  {/if}
{/snippet}

{#if !live.snapshot}
  <p class="muted">Looking for Lima instances…</p>
{:else if live.snapshot.limaProblem && vms.length === 0}
  <!-- The problem panel above says what's wrong; there are no VMs to show yet. -->
{:else if vms.length === 0}
  <h1 class="headline">No Lima instances yet.</h1>
  <p class="lede">Create one with <code>limactl create template://podman</code>, then start it here.</p>
{:else}
  <div class="top">
    <h1 class="headline">{fleetHeadline(running)}</h1>
    {#if running.length}
      <div class="capacities">
        <Capacity name="Memory" items={running.map((v) => ({ name: v.instance.name, used: v.latest.mem_used ?? 0, allocated: v.latest.mem_total ?? v.instance.memory }))}
          host={host?.memory} format={(n) => bytes(n)} hot={hotVms('memory')} />
        {#if ram}<p class="note ram" data-ram>{ram}</p>{/if}
        <Capacity name="CPU" items={running.map((v) => ({ name: v.instance.name, used: v.latest.cpu_mc ?? 0, allocated: v.instance.cpus * 1000 }))}
          host={host ? host.cpus * 1000 : undefined} format={(n) => `${cores(n)} cores`} hot={hotVms('cpu')} />
        <Capacity name="Disk" items={diskHoldings} host={host?.disk} format={(n) => bytes(n)} hot={hotVms('disk')} />
        <p class="note">A block per VM: solid is in use, pale the rest of its allocation. Disk counts what each image really takes on this computer, stopped VMs' included. Full width: this computer.</p>
      </div>
    {/if}
  </div>

  {#if running.length}
    <section class="fleet" bind:this={fleet} onfocusin={() => focusMoved++} onfocusout={(e) => { if (!passingWithin(e)) focusMoved++; }}>
      <!-- A head orders the list by its column: the rule under the chosen one is drawn heavier. -->
      <div class="row heads column-heads" role="group" aria-label="Order the VMs by">
        {#each heads as h (h.key)}
          <SortHead column={VM_COLUMNS[h.key]} active={ordering.current.by === h.key} reversed={ordering.current.reversed}
            onclick={() => ordering.choose(h.key)}>{h.text}</SortHead>
        {/each}
      </div>
      <!-- Where the heads aren't there to click, the order is chosen in words. -->
      <div class="narrow-order"><OrderPicker columns={VM_COLUMNS} {ordering} /></div>
      <!-- Under a meter its bar's parts, each by a swatch of how it's drawn: its containers' solid,
           what runs the VM paler, the rest hatched; then, for memory, a line for each part worth a look
           (almanac.memoryFlags). Pointed at, the bar's card. -->
      {#snippet part(what: 'memory' | 'cpu', p: Part, tip: RichTip)}
        {@const said = partSaid(what, p)}
        <p class="label part" use:richTip={tip}>
          <span><span class="sw in"></span>{said.inside}</span>
          {#if said.others}<span><span class="sw others"></span>{said.others}</span>{/if}
          <span><span class="sw out"></span>{said.outside}</span>
          {#if what === 'memory'}{#each memoryFlags(p) as flag (flag)}<span class="flag">{flag}</span>{/each}{/if}
        </p>
      {/snippet}
      {#each running as vm (vm.instance.name)}
        <!-- Named here, not by the link in it, which isn't there when the row can't be drawn. -->
        <article class="row vm" aria-label={vm.instance.name} animate:glide>
          <!-- One VM's report that can't be drawn leaves its row saying so, not the window blank. -->
          <Guarded said={`Something ${vm.instance.name} reported couldn't be drawn.`} retry={vm}>
            {@const i = vm.instance}
            {@const l = vm.latest}
            {@const restart = restartNote(vm.instance.vmType, l.host_rss, l.mem_used)}
            {@const g = gauges(vm)}
            {@const h = history.get(vm.entity)}
            {@const ctRunning = vm.containers.filter((c) => c.state === 'running').length}
            {@const issues = problems(vm)}
            {@const parts = containersPart(vm)}
            {@const memTip = parts.memory && memoryTip(i.name, g.memory, parts.memory, i.vmType)}
            {@const cpuCard = parts.cpu && cpuTip(i.name, g.cpu, parts.cpu, i.cpus)}
            <div class="who">
              <div class="name-line"><a class="name serif" href={href(i)} title={i.name}>{i.name}</a>{@render badges(vm)}</div>
              <p class="sentence serif" class:hot={g.memory.hot || g.disk.hot} class:alert={vm.stalledSince != null}>{vmSentence(vm, range.key, bandRise(band(h, 'oom_kills')), live.snapshot?.updated)}</p>
              {#if issues.length}<p class="error" title={issues.join('\n')}>{issues.join(' · ')}</p>{/if}
              <VmActions inst={i} inlineError={false} bind:error={actionErrors[i.name]} />
            </div>
            <div class="meter num">
              <span class="label narrow">Memory</span>
              <p class="figure"><strong class:hot={g.memory.hot}>{bytes(g.memory.used)}</strong> <span class="muted">of {bytes(g.memory.size)}</span></p>
              <Sketch band={band(h, 'mem_used')} ts={h?.ts} scale={g.memory.size} say={(v) => bytes(v)} of={`of ${bytes(g.memory.size)}`} hot={g.memory.hot} label="Memory" />
              <Bar pct={g.memory.pct} inside={parts.memory && share(parts.memory.inside, g.memory.size)} others={parts.memory?.others != null ? share(parts.memory.others, g.memory.size) : undefined} label={`Memory: ${g.memory.pct.toFixed(0)} % of the allocation${partsLabel('memory', parts.memory)}`} tip={memTip} />
              <p class="label" title="Pressure (Linux's PSI): the share of the last measurement in which at least one task waited for memory">{g.memory.pct.toFixed(0)} % · waiting {permille(l.psi_mem_some)}</p>
              {#if parts.memory && memTip}{@render part('memory', parts.memory, memTip)}{/if}
            </div>
            <div class="meter num">
              <span class="label narrow">CPU</span>
              <p class="figure"><strong class:hot={g.cpu.hot}>{cores(l.cpu_mc)}</strong> <span class="muted">of {i.cpus} cores</span></p>
              <Sketch band={band(h, 'cpu_mc')} ts={h?.ts} scale={g.cpu.size} say={cores} of={`of ${i.cpus} cores`} hot={g.cpu.hot} label="CPU" />
              <Bar pct={g.cpu.pct} inside={parts.cpu && share(parts.cpu.inside, g.cpu.size)} label={`CPU: ${g.cpu.pct.toFixed(0)} % of the cores${partsLabel('cpu', parts.cpu)}`} tip={cpuCard} />
              <p class="label" title="Pressure (Linux's PSI): the share of the last measurement in which at least one task waited for a CPU">{g.cpu.pct.toFixed(0)} % · waiting {permille(l.psi_cpu_some)}</p>
              {#if parts.cpu && cpuCard}{@render part('cpu', parts.cpu, cpuCard)}{/if}
            </div>
            <div class="meter num">
              <span class="label narrow">Disk</span>
              <p class="figure"><strong class:hot={g.disk.hot}>{bytes(g.disk.used)}</strong> <span class="muted">of {bytes(g.disk.size)}</span></p>
              <Sketch band={band(h, l.store_used != null ? 'store_used' : 'disk_used')} ts={h?.ts} scale={g.disk.size} say={(v) => bytes(v)} of={`of ${bytes(g.disk.size)}`} hot={g.disk.hot} label="Disk" />
              <Bar pct={g.disk.pct} label={`Disk: ${g.disk.pct.toFixed(0)} % of the allocation`} />
              <p class="label">{g.disk.pct.toFixed(0)} %</p>
            </div>
            <div class="containers num">
              <span class="label narrow">Containers</span>
              <div class="dots" role="img" aria-label={`${ctRunning} of ${vm.containers.length} containers running`}>
                {#each vm.containers as c}<span class="dot" class:off={c.state !== 'running'} title={`${visible(c.composeService ?? c.name)}: ${c.state}`}></span>{/each}
              </div>
              {#if vm.podmanError || !i.podmanSocket}
                <span class="muted">{vm.podmanError ? 'podman not readable' : 'no podman socket'}</span>
              {:else}
                <a href={`/containers?vm=${encodeURIComponent(i.name)}`}>{ctRunning} of {vm.containers.length} running</a>
              {/if}
              <p class="label" title="What the VM costs this computer right now: the memory its virtual machine process holds, as Activity Monitor counts it">{bytes(l.host_rss)} RAM on your computer</p>
              {#if restart}
                <p class="label restart" title="On vz the VM keeps what its guest has used and freed, and its file cache; Lima has no way to ask for it back while it runs">{restart}</p>
              {/if}
            </div>
          </Guarded>
        </article>
      {/each}
      <p class="note">
        Above each bar: {theLast(range.key)}, left to right, on a ground that rises to the highest value reached, under a dashed line
        at the full scale. Hover one to read a moment. Bars are notched at quarters of the allocation; past the third they turn.
      </p>
    </section>
  {/if}

  {#if others.length}
    <section class="stopped">
      <h2 class="head muted">{countWord(others.length)} {others.length === 1 ? 'is' : 'are'} not running.</h2>
      <p class="note">Bars show the memory each is set to, against the largest.</p>
      {#if !running.length}<OrderPicker columns={VM_COLUMNS} {ordering} />{/if}
      <div class="list">
        {#each others as vm (vm.instance.name)}
          {@const i = vm.instance}
          {@const err = actionErrors[i.name]}
          <div class="item" animate:glide>
            <div class="name-line">
              <a class="name serif" href={href(i)} title={i.name}>{i.name}</a>
              {#if i.status !== 'Stopped'}<span class="badge" class:alert={i.status === 'Broken'}>{i.status}</span>{/if}
              {@render badges(vm)}
            </div>
            <div class="size num">
              <Bar pct={share(i.memory, largest)} quiet plain />
              <p class="label">{spec(i)}</p>
              {#if err}<p class="error">{err}</p>{/if}
            </div>
            <VmActions inst={i} inlineError={false} bind:error={actionErrors[i.name]} />
          </div>
        {/each}
      </div>
    </section>
  {/if}
{/if}

<style>
  .top { display: grid; grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr); gap: 2rem 4rem; align-items: end; }
  .capacities { display: grid; gap: 0.9rem; }
  .fleet { margin-top: 1.3rem; } /* 0.3rem less: SortHead's min-height */
  /* The last column is at least wide enough for its head and a reversed order's words beside it. */
  .row { display: grid; grid-template-columns: minmax(15rem, 1.25fr) repeat(3, minmax(0, 1fr)) minmax(12.5rem, 0.85fr); column-gap: 2.2rem; }
  .vm { padding: 1.6rem 0; border-bottom: 1px solid var(--border); align-items: start; }
  .who { display: grid; gap: 0.5rem; min-width: 0; justify-items: start; }
  .name-line { display: flex; align-items: center; gap: 0.5rem; min-width: 0; max-width: 100%; }
  .name { font-size: 1.7rem; font-weight: 600; line-height: 1.15; color: var(--fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  a.badge { color: var(--alert); }
  .sentence { margin: 0; font-size: 1.25rem; line-height: 1.3; }
  .sentence.alert { color: var(--alert); }
  .meter, .containers { display: grid; gap: 0.5rem; min-width: 0; align-content: start; }
  .figure { margin: 0; font-size: 1.05rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .figure strong { font-size: 1.55rem; font-weight: 600; }
  p.label { margin: 0; }
  /* The swatches: the bar's solid part, and its hatch (Bar.svelte), hot or not, as the key is to a shape. */
  /* A line each: side by side, the meter's column cuts the second short. */
  .part { display: grid; gap: 0.1rem; }
  .part > span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sw { display: inline-block; width: 9px; height: 9px; margin-right: 0.3rem; vertical-align: -1px; }
  .sw.in { background: var(--bar); }
  .sw.others { background: var(--soft); }
  .part .flag { color: var(--warn); }
  .sw.out { background: repeating-linear-gradient(135deg, var(--bar) 0 2px, transparent 2px 4px); box-shadow: inset 0 0 0 1px var(--bar); }
  .narrow { display: none; }
  .dots { display: flex; flex-wrap: wrap; gap: 4px; padding-top: 0.6rem; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--bar); box-sizing: border-box; }
  .dot.off { background: none; border: 1.5px solid var(--warn); }
  .fleet > .note { margin-top: 0.9rem; max-width: 60rem; }
  /* What the VMs hold of this computer's RAM, close under the memory bar it's about. */
  .note.ram { margin: -0.15rem 0 0.2rem; }
  .narrow-order { display: none; }

  .stopped { margin-top: 2.4rem; display: grid; gap: 0.4rem; }
  .list { display: grid; grid-template-columns: repeat(auto-fit, minmax(30rem, 1fr)); column-gap: 4rem; border-top: 1px solid var(--border); margin-top: 0.5rem; }
  .item { display: grid; grid-template-columns: minmax(8rem, 0.8fr) minmax(0, 1fr) auto; gap: 1rem; align-items: center; padding: 0.7rem 0; border-bottom: 1px solid var(--border); }
  .item .name { font-size: 1.3rem; font-weight: 500; }
  .size { display: grid; gap: 0.35rem; min-width: 0; }

  @media (max-width: 980px) {
    .top { grid-template-columns: minmax(0, 1fr); }
    .heads { display: none; }
    .narrow-order { display: block; padding: 0.7rem 0 0.2rem; }
    .fleet { border-top: 1px solid var(--fg); }
    .row.vm { grid-template-columns: repeat(3, minmax(0, 1fr)); row-gap: 1.2rem; column-gap: 1.2rem; }
    .who, .containers { grid-column: 1 / -1; }
    .narrow { display: block; font-family: var(--serif); font-size: 1.2rem; color: var(--fg); }
    .dots { padding-top: 0; }
    .list { grid-template-columns: minmax(0, 1fr); }
  }
  @media (max-width: 560px) {
    .row.vm { grid-template-columns: minmax(0, 1fr); }
    .item { grid-template-columns: minmax(0, 1fr) auto; }
    .item .size { grid-column: 1 / -1; grid-row: 2; }
  }
</style>
