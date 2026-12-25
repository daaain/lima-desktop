<script lang="ts">
  import { tick } from 'svelte';
  import { page } from '$app/state';
  import { live } from '$lib/live.svelte';
  import { api, type ContainerLive, type OomEvent, type Series, type VmStall } from '$lib/api';
  import { bytes } from '$lib/format';
  import { distinctKeys } from '$lib/keys';
  import { keepPlace } from '$lib/keepPlace';
  import { closeOnEscape, detailId } from '$lib/opener';
  import { containersPart, containersSentence, cpuTip, gauges, memoryTip, vmHeadline } from '$lib/almanac';
  import { History } from '$lib/history.svelte';
  import type { Hint } from '$lib/rightsize';
  import { rangeReaching, theLast, type RangeKey } from '$lib/ranges';
  import { inOrder } from '$lib/inOrder';
  import { range, rangeWindow } from '$lib/range.svelte';
  import { OOM_LEVEL_LABEL, STALL_LABEL, oomCause, oomLevel, oomMarkers, oomWho, outOfMemoryNote, stallCause, stalledNow, stallMarkers } from '$lib/oom';
  import VmActions from '$lib/VmActions.svelte';
  import Sizing from '$lib/Sizing.svelte';
  import ContainerLine from '$lib/ContainerLine.svelte';
  import Guarded from '$lib/Guarded.svelte';
  import { visible } from '$lib/visible';
  import ContainerDetail from '$lib/ContainerDetail.svelte';
  import ProjectGroup from '$lib/ProjectGroup.svelte';
  import OrderPicker from '$lib/OrderPicker.svelte';
  import SortHead from '$lib/SortHead.svelte';
  import { BY_MEMORY, byProject, CONTAINER_COLUMNS, CONTAINER_SORTS, lineHistory, type ContainerSort } from '$lib/containers';
  import { Ordering } from '$lib/ordering.svelte';
  import { folds } from '$lib/folds.svelte';
  import { glide, unfold } from '$lib/motion';
  import { textTip } from '$lib/textTip';

  const name = $derived(decodeURIComponent(page.params.name ?? ''));
  const vm = $derived(live.vm(name));

  // The app's range, chosen in the masthead: short ones follow live, longer ones are fetched once.
  const span = rangeWindow();
  const to = $derived(span.to);
  const from = $derived(span.from);
  let series = $state<Series | null>(null);
  // The VM the charts are of: another's never stand in, even for a moment after going to this one.
  let seriesFor = $state<string | null>(null);
  const seriesShown = $derived(seriesFor === name ? series : null);
  // Its range: the last one's charts stay until the one just chosen's land.
  let seriesOver = $state<RangeKey>(range.key);
  // Open container details, any number, each under its own line.
  let open = $state<string[]>([]);
  let actionError = $state<string | null>(null);
  let df = $state<Record<string, unknown> | null>(null);
  let hints = $state<Hint[]>([]);

  const history = new History();
  // Each running container's range, and the VM's: a line draws its memory as its part of the VM's.
  // The VM's, each running container's line's (containers.lineHistory) and each compose project's.
  history.follow(() => {
    const cs = vm?.containers ?? [];
    const projects = [...new Set(cs.map((c) => c.composeProject).filter((p) => p != null))];
    return [vm?.entity, ...cs.filter((c) => c.state === 'running').map((c) => lineHistory(name, c)), ...projects.map((project) => ({ vm: name, project }))];
  });

  // Derived on its own: `vm` is a new object at every snapshot, and the series would otherwise be
  // fetched again every second whatever the range.
  const entity = $derived(vm?.entity);
  // A live range's refreshes overlap: inOrder() keeps a late one from replacing a newer one. And an
  // answer for a range (or VM) no longer on screen is dropped, or a week's charts could land
  // after, and stay under, the day chosen since.
  const seriesInOrder = inOrder();
  $effect(() => {
    if (entity == null) return;
    const asked = { vm: name, over: range.key };
    const current = () => asked.vm === name && asked.over === range.key;
    seriesInOrder(api.series(entity, from, to)).then(
      (s) => {
        if (current()) (series = s), (seriesFor = asked.vm), (seriesOver = asked.over);
      },
      // Failed for what's on screen: no charts, rather than another range's beside this one's figures.
      () => {
        if (current()) (series = null), (seriesFor = asked.vm), (seriesOver = asked.over);
      },
    );
  });

  // OOM kills and stalls in the range; when there are none, when the latest was (to offer a range
  // that has it). A stall beginning or ending fetches them again.
  let oom = $state<OomEvent[]>([]);
  let stalls = $state<VmStall[]>([]);
  let latestTs = $state<number | null>(null);
  let oomError = $state<string | null>(null);
  // The VM and range the kills and stalls are for, and the error: apart, so a failed lookup for a
  // range just chosen never makes the previous range's kills look like its own. What's shown, and
  // what Sizing judges alongside a summary of the same, is only what's for the selection on screen.
  type Selection = { vm: string; over: RangeKey };
  let dataFor = $state<Selection | null>(null);
  let errorFor = $state<Selection | null>(null);

  /** The kills and stalls in [f, t]; when there are none, also when the latest was. */
  async function outOfMemory(vmName: string, f: number, t: number) {
    const [events, found] = await Promise.all([api.oomEvents(vmName, f, t), api.stalls(vmName, f, t)]);
    let latest: number | null = null;
    if (!events.length && !found.length) {
      const [kill, stall] = await Promise.all([api.oomEvents(vmName, 0, Date.now(), 1), api.stalls(vmName, 0, Date.now(), 1)]);
      const times = [kill[0]?.ts, stall[0]?.start].filter((t): t is number => t != null);
      latest = times.length ? Math.max(...times) : null;
    }
    return { events, found, latest };
  }

  // A range chosen, or a stall begun or ended, while an earlier fetch is on its way: that one's
  // answer, or failure, mustn't replace the newer one's when it lands after it.
  const oomInOrder = inOrder();
  $effect(() => {
    const [vmName, f, t] = [name, from, to];
    const asked = { vm: vmName, over: range.key };
    void vm?.stalledSince;
    oomInOrder(outOfMemory(vmName, f, t)).then(
      ({ events, found, latest }) => {
        oom = events;
        stalls = found;
        latestTs = latest;
        dataFor = asked;
        oomError = null;
        errorFor = null;
      },
      // Either step failing ends the loading as an error, so nothing waits on it for ever.
      (e) => {
        oomError = String(e);
        errorFor = asked;
      },
    );
  });
  // Whether what has landed is for the VM and range on screen. inOrder() keeps one selection's
  // overlapping refreshes in order, but a range just chosen can have the previous range's answer
  // (or failure) land before its own: until its own does, nothing is listed under its name.
  const onScreen = (s: Selection | null) => s?.vm === name && s?.over === range.key;
  const oomCurrent = $derived(onScreen(dataFor));
  const errorShown = $derived(onScreen(errorFor) ? oomError : null);
  // For Sizing: this selection's kills and stalls; null when they couldn't be had; undefined until then.
  const eventsShown = $derived(errorShown ? null : oomCurrent ? { oom, stalls } : undefined);
  // Kills and stalls in one list, newest first.
  type OomRow = { ts: number; kill: OomEvent; stall?: never } | { ts: number; stall: VmStall; kill?: never };
  const oomRows: OomRow[] = $derived(
    !oomCurrent ? [] : [...oom.map((kill) => ({ ts: kill.ts, kill })), ...stalls.map((stall) => ({ ts: stall.start, stall }))].sort((a, b) => b.ts - a.ts),
  );
  const now = $derived(live.snapshot?.updated ?? to);
  // Only a stall going on follows the clock, so the chart isn't redrawn every poll for nothing.
  const memoryMarkers = $derived(
    !oomCurrent ? [] : [...oomMarkers(oom), ...stallMarkers(stalls, stalls.some((s) => s.endReason == null) ? now : to)],
  );
  const latestShown = $derived(oomCurrent ? latestTs : null);
  const arrivedForOom = $derived(page.url.hash === '#oom');

  /** The shortest range that reaches back to `ts`: the app's, so every page then shows it too. */
  function showRangeFor(ts: number) {
    range.choose(rangeReaching(Date.now() - ts));
  }

  // Arriving from an OOM or stalled badge (/vm/<name>#oom): widen the app's range to the latest
  // kill or stall if need be — that is what was asked to be seen — then scroll to the panel once it exists.
  let arrivedHandled = false;
  $effect(() => {
    if (!arrivedForOom || !(oomCurrent || errorShown) || arrivedHandled) return;
    arrivedHandled = true;
    if (!oomRows.length && latestShown != null) showRangeFor(latestShown);
    tick().then(() => document.getElementById('oom')?.scrollIntoView({ block: 'start' }));
  });

  function when(ts: number): string {
    return new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  }

  // Where its memory and CPU go now, as the overview's bars say it (almanac.containersPart).
  const parts = $derived(vm ? containersPart(vm) : {});
  const memoryParts = $derived(vm && parts.memory ? memoryTip(name, gauges(vm).memory, parts.memory, vm.instance.vmType) : undefined);
  const cpuParts = $derived(vm && parts.cpu ? cpuTip(name, gauges(vm).cpu, parts.cpu, vm.instance.cpus) : undefined);

  const ordering = new Ordering('vm-containers', CONTAINER_SORTS, BY_MEMORY);
  // Those in no compose project first, under no heading; then each project, ordered as its
  // containers are, by the column chosen (the most memory first by default).
  const groups = $derived(byProject(vm?.containers ?? [], (c) => c, ordering.current));
  const heads: { key: ContainerSort; text: string; span?: number }[] = [
    { key: 'name', text: 'Name' }, { key: 'memory', text: 'Memory', span: 2 }, { key: 'cpu', text: 'CPU', span: 2 }, { key: 'up', text: 'Up' },
  ];
  function toggle(id: string) {
    open = open.includes(id) ? open.filter((o) => o !== id) : [...open, id];
  }
  /**
   * From an OOM kill: open its container's detail (if it isn't, unfolding its project) and bring it
   * into view, the focus with it, on its heading: left in the table, the next Tab would go on there
   * and take the page back up.
   */
  function show(id: string) {
    if (!open.includes(id)) open = [...open, id];
    const project = vm?.containers.find((c) => c.id === id)?.composeProject;
    if (project && folds.has(name, project)) folds.toggle(name, project);
    tick().then(() => {
      const detail = document.getElementById(detailId(id));
      detail?.querySelector<HTMLElement>('h3')?.focus({ preventScroll: true });
      detail?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
  }

  const whyNotDf = $derived(vm?.instance.status === 'Running' ? undefined : 'Start the VM to see its disk usage');
  async function loadDf() {
    try {
      df = await api.systemDf(name);
    } catch (e) {
      actionError = String(e);
    }
  }
  function dfTotal(key: string, sizeKey = 'Size'): number {
    const rows = (df?.[key] as Record<string, number>[] | undefined) ?? [];
    return rows.reduce((n, r) => n + (r[sizeKey] ?? 0), 0);
  }
</script>

{#if !vm}
  <p class="muted">{live.snapshot ? `No Lima instance named '${name}'.` : 'Loading…'}</p>
{:else}
  {@const i = vm.instance}
  {@const l = vm.latest}
  <div class="crumbs">
    <span class="muted"><a href="/">All VMs</a> · {i.status.toLowerCase()} · {i.vmType} · {i.arch} · Lima {i.limaVersion}</span>
  </div>

  <div class="title">
    <h1 class="headline">{vmHeadline(vm, hints, range.key)}</h1>
    <VmActions inst={i} />
  </div>

  {#if i.marker.state === 'active'}
    <p class="lede">
      Managed by <strong>{i.marker.manager}</strong>{#if i.marker.group} (group <code>{i.marker.group}</code>){/if}.
      {#if i.marker.hint}{i.marker.hint}{/if}
      {#if i.marker.locked.length}<span class="muted"> Left to it here: {i.marker.locked.join(', ')}.</span>{/if}
    </p>
  {:else if i.marker.state === 'inherited'}
    <p class="lede muted">This VM carries a {i.marker.manager} marker written for another instance (it was cloned) — nothing is locked.</p>
  {:else if i.marker.state === 'unreadable'}
    <p class="error">Its managed-by marker can't be read, so every change is locked here. Use <code>limactl</code> directly, or fix <code>{i.dir}/managed-by.json</code>.</p>
  {/if}
  {#if vm.stalledSince}<p class="error">{stalledNow(name, vm.stalledSince, now)}</p>{/if}
  {#if vm.probeError}<p class="error">metrics: {vm.probeError}</p>{/if}
  {#if vm.podmanError}<p class="error">podman: {vm.podmanError}</p>{/if}

  <Sizing inst={i} entity={vm.entity} latest={l} {from} {to} over={range.key} series={seriesShown} {seriesOver} markers={memoryMarkers} memoryParts={memoryParts} cpuParts={cpuParts}
    oomEvents={eventsShown === undefined ? undefined : eventsShown && eventsShown.oom} stalls={eventsShown === undefined ? undefined : eventsShown && eventsShown.stalls}
    eventsFor={eventsShown === undefined ? null : { vm: name, over: range.key }} bind:hints />

  {#if oomRows.length || latestShown != null || errorShown || arrivedForOom || vm.stalledSince}
    <section class="panel" id="oom">
      <h2 class="head">Out of memory</h2>
      {#if oomRows.length}<p class="note">{outOfMemoryNote(oom, stalls, range.key)}</p>{/if}
      {#if errorShown}<p class="error">{errorShown}</p>{/if}
      {#if vm.oomDetailError}
        <p class="note">No kernel detail: {vm.oomDetailError}. Kills are still counted, but not always which container, or why.</p>
      {/if}
      {#if !oomCurrent}
        {#if !errorShown}<p class="note">…</p>{/if}
      {:else if !oomRows.length}
        <p class="note">
          {#if latestShown != null}
            None in {theLast(range.key)}; the latest was {when(latestShown)}.
            <button class="link" onclick={() => latestShown != null && showRangeFor(latestShown)}>Show it</button>
          {:else}
            No OOM kills or stalls recorded in this VM.
          {/if}
        </p>
      {:else}
        <table class="list">
          <thead><tr><th>time</th><th>container</th><th>process</th><th>level</th><th>cause</th></tr></thead>
          <tbody>
            {#each oomRows as row}
              {@const ref = row.kill ?? row.stall}
              {@const who = ref.containerId ? oomWho(ref, vm.containers) : null}
              {@const shown = who && !who.removed ? ref.containerId : null}
              <tr class:clickable={!!shown} onclick={() => { if (shown) show(shown); }}>
                <td class="when num">{when(row.ts)}</td>
                <td>
                  {#if who}
                    <!-- The row opens the detail for a pointer; its name is the button a keyboard reaches. -->
                    {#if shown}<button class="open cname" onclick={(e) => { e.stopPropagation(); show(shown); }}><bdi>{who.name}</bdi></button>{:else}<bdi class="cname">{who.name}</bdi>{/if}{#if who.context}<bdi class="muted cid">{who.context}</bdi>{/if}
                    {#if who.removed}<span class="badge" title="This container no longer exists; its name comes from the history.">removed</span>{/if}
                  {:else if row.kill}
                    <span class="cname">not in a container</span>
                  {:else}<span class="none">–</span>{/if}
                  {#if row.stall && who}
                    <span class="muted cid" title="The container using the most memory at the last reading before the VM stopped responding: the first place to look, not necessarily the cause.">largest, {bytes(row.stall.containerMem)}</span>
                  {/if}
                </td>
                {#if row.kill}
                  {@const e = row.kill}
                  {@const level = oomLevel(e)}
                  <td>
                    <bdi>{e.process != null ? visible(e.process) : '–'}</bdi>{#if e.pid != null}<span class="muted cid">pid {e.pid}</span>{/if}
                    {#if e.anonRss != null}<span class="muted cid" title="anon-rss: the killed process's own memory">{bytes(e.anonRss)}</span>{/if}
                  </td>
                  <td><span class="badge" class:alert={level === 'vm'}>{OOM_LEVEL_LABEL[level]}</span></td>
                  <td class="cause">{oomCause(e, i.memory)}</td>
                {:else}
                  <td class="none">–</td>
                  <td><span class="badge alert">{STALL_LABEL}</span></td>
                  <td class="cause">{stallCause(row.stall, i.memory, now)}</td>
                {/if}
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    </section>
  {/if}

  <section class="panel containers">
    <div class="title small">
      <h2 class="head">{i.status === 'Running' ? containersSentence(vm.containers) : 'Start the VM to see its containers.'}</h2>
      <button onclick={() => !whyNotDf && loadDf()} aria-disabled={whyNotDf ? true : undefined} use:textTip={whyNotDf}>Disk usage</button>
    </div>
    {#if df}
      <p class="note num">images {bytes(dfTotal('Images'))} · containers {bytes(dfTotal('Containers', 'RWSize'))} · volumes {bytes(dfTotal('Volumes', 'Size'))}</p>
    {/if}
    {#if actionError}<p class="error">{actionError}</p>{/if}
    {#if vm.containers.length}
      <p class="note">
        Memory: full width is the container's own limit, else this VM's {bytes(i.memory)}; the bar is what it uses now, its strongest part, where that's read, what its processes hold themselves (the rest is file cache and kernel memory, most of which the VM can reclaim), and faintest behind it the peak since it started; the tick is the peak in {theLast(range.key)}.
        Above it, the VM over {theLast(range.key)}: its memory in use, soft, and this container's part in front. CPU: full width is this VM's {i.cpus} cores, with {theLast(range.key)} above. Compose projects are read-only groups; click one's heading to fold it. <a href={`/containers?vm=${encodeURIComponent(name)}`}>Filter and search them in Containers.</a>
      </p>
      {#snippet lines(rows: ContainerLive[])}
        {@const keys = distinctKeys(rows, (c) => c.id)}
        {#each rows as c, n (keys[n])}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div class="row" data-line animate:glide onkeydown={(e) => open.includes(c.id) && closeOnEscape(e, detailId(keys[n]), () => toggle(c.id))}>
            <ContainerLine vm={name} {c} history={history.get(lineHistory(name, c))} vmHistory={history.get(vm.entity)} vmCpus={i.cpus} vmMemory={i.memory} second="activity" now={live.snapshot?.updated}
              selected={open.includes(c.id)} controls={detailId(keys[n])} onselect={() => toggle(c.id)} onerror={(e) => (actionError = e)} />
            {#if open.includes(c.id)}
              <div transition:unfold>
                <ContainerDetail id={detailId(keys[n])} vm={name} {c} {from} {to} over={range.key} vmMemory={i.memory} oomMarkers={oomCurrent ? oomMarkers(oom, c.id) : []} onclose={() => toggle(c.id)} />
              </div>
            {/if}
          </div>
        {/each}
      {/snippet}
      <Guarded said={`Something ${name}'s containers reported couldn't be drawn.`} retry={vm}>
        <div class="lines" use:keepPlace>
          <div class="narrow-order"><OrderPicker columns={CONTAINER_COLUMNS} {ordering} /></div>
          <div class="column-heads" role="group" aria-label="Order the containers by">
            {#each heads as h (h.key)}
              <SortHead column={CONTAINER_COLUMNS[h.key]} active={ordering.current.by === h.key} reversed={ordering.current.reversed}
                span={h.span} onclick={() => ordering.choose(h.key)}>{h.text}</SortHead>
            {/each}
            <span></span>
          </div>
          {#each groups as g (g.project)}
            {#if g.project}
              {@const project = g.project}
              <ProjectGroup {project} containers={g.rows} history={history.get({ vm: name, project })} vmHistory={history.get(vm.entity)} vmMemory={i.memory} vmCpus={i.cpus}
                folded={folds.has(name, project)} ontoggle={() => folds.toggle(name, project)} listed={!folds.has(name, project)}>
                {@render lines(g.rows)}
              </ProjectGroup>
            {:else}
              <div class="rows">{@render lines(g.rows)}</div>
            {/if}
          {/each}
        </div>
      </Guarded>
    {/if}
  </section>

{/if}

<style>
  .crumbs { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.6rem 1.5rem; font-size: 0.9rem; }
  .title { display: flex; align-items: flex-end; justify-content: space-between; gap: 1rem 2rem; flex-wrap: wrap; }
  .title .headline { flex: 1 1 30rem; }
  .title.small { align-items: baseline; }
  .title.small .head { flex: 1 1 20rem; }
  .panel { display: grid; gap: 0.7rem; margin-top: 1.4rem; }
  .lines { --container-columns: minmax(13rem, 1.3fr) minmax(9rem, 1fr) 9.5rem minmax(7rem, 0.6fr) 5.5rem 6.5rem 10rem; border-bottom: 1px solid var(--border); }
  .column-heads { grid-template-columns: var(--container-columns); column-gap: 1.4rem; margin-top: 0.1rem; } /* 0.3rem less: SortHead's min-height */
  .column-heads + :global(.compose) > :global(.project), .column-heads + .rows > .row:first-child > :global(.line) { border-top: 0; }
  .narrow-order { display: none; }
  .cname { font-weight: 500; }
  /* As the name it is, not a button's chrome: the row says it opens. */
  button.open { all: unset; cursor: pointer; font-weight: 500; }
  button.open:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .cid { margin-left: 0.4rem; }
  #oom tbody tr.clickable { cursor: pointer; }
  #oom .when { white-space: nowrap; }
  #oom .badge { margin-left: 0.3rem; }
  button.link { border: none; background: none; padding: 0; height: auto; color: var(--accent); cursor: pointer; font-size: inherit; }
  @media (max-width: 860px) {
    .column-heads { display: none; }
    .narrow-order { display: block; padding-bottom: 0.5rem; }
  }
  /* Five columns don't fit a phone: the time, the badges and a process with its pid and size are
     as narrow as they get, and together wider than the page (which would then scroll sideways).
     Each kill or stall wraps instead: its time, who, process and level on as few lines as fit, why
     on lines of its own; a dash for what a stall has none of goes. */
  @media (max-width: 640px) {
    #oom table, #oom tbody, #oom tr { display: block; }
    #oom thead { display: none; }
    #oom tr { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.25rem 0.6rem; padding: 0.6rem 0; border-bottom: 1px solid var(--border); }
    #oom td { display: block; padding: 0; border: 0; }
    #oom td.cause { flex-basis: 100%; }
    #oom .none { display: none; }
    #oom .badge { margin-left: 0; }
  }
</style>
