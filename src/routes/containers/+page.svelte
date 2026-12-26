<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { live } from '$lib/live.svelte';
  import { containersHeadline, countWord, exitedSentence, runsSentence } from '$lib/almanac';
  import { History } from '$lib/history.svelte';
  import { range, rangeWindow } from '$lib/range.svelte';
  import { theLast } from '$lib/ranges';
  import { BY_MEMORY, CONTAINER_COLUMNS, CONTAINER_SORTS, containerRows, filterContainers, groupContainers, holdGroups, lineHistory, readContainerFilter, type ContainerGroup, type ContainerRow, type ContainerSort } from '$lib/containers';
  import type { ContainerLive } from '$lib/api';
  import { distinctKeys } from '$lib/keys';
  import Guarded from '$lib/Guarded.svelte';
  import { visible } from '$lib/visible';
  import { podmanFailures, podmanScope } from '$lib/perVm';
  import { withParam } from '$lib/url';
  import ContainerLine from '$lib/ContainerLine.svelte';
  import ContainerDetail from '$lib/ContainerDetail.svelte';
  import ProjectGroup from '$lib/ProjectGroup.svelte';
  import VmHead from '$lib/VmHead.svelte';
  import UnlistedVms from '$lib/UnlistedVms.svelte';
  import VmSelect from '$lib/VmSelect.svelte';
  import OrderPicker from '$lib/OrderPicker.svelte';
  import SortHead from '$lib/SortHead.svelte';
  import { glide, unfold } from '$lib/motion';
  import { keepPlace } from '$lib/keepPlace';
  import { closeOnEscape, detailId } from '$lib/opener';
  import { focusWithin, passingWithin } from '$lib/focusWithin';
  import { Held } from '$lib/heldOrder';
  import { Ordering } from '$lib/ordering.svelte';
  import { folds, vmFolds } from '$lib/folds.svelte';
  import { listsLines } from '$lib/folds';

  let query = $state('');
  let actionError = $state<string | null>(null);
  // Open details, any number, each under its own line, keyed `vm/id`.
  let open = $state<Record<string, true>>({});
  // Open details show the app's range, as a VM's page does: they share one clock, ticking (for a
  // range short enough to follow live) only while one is open.
  const span = rangeWindow(() => Object.keys(open).length > 0);

  const urlFilter = $derived(readContainerFilter(page.url.searchParams));
  const scope = $derived(podmanScope(live.snapshot));
  const all = $derived(containerRows(live.snapshot));
  const rows = $derived(filterContainers(all, { ...urlFilter, query }));
  // A folded VM or project lists its lines while a search is typed: what it finds is never hidden.
  // A VM's are listed too when the list is narrowed to it, which would otherwise be its heading alone.
  const searching = $derived(query.trim() !== '');
  // Every container of each compose project, keyed `vm/project`, whatever the filter: a project's
  // heading describes the whole project, as its range (compose_series) does, and the filter only
  // decides which of its lines are listed under it.
  const projectContainers = $derived.by(() => {
    const byProject = new Map<string, ContainerLive[]>();
    for (const { vm, c } of all) {
      if (!c.composeProject) continue;
      const key = keyOf(vm, c.composeProject);
      const project = byProject.get(key);
      if (project) project.push(c);
      else byProject.set(key, [c]);
    }
    return byProject;
  });

  const history = new History();
  // Each running container's line's range (containers.lineHistory), each compose project's, and
  // their VMs': a line draws its memory as its part of the VM's.
  history.follow(() => {
    const up = rows.filter((r) => r.c.state === 'running');
    const projects = rows.filter((r) => r.c.composeProject).map((r) => ({ vm: r.vm, project: r.c.composeProject! }));
    return [...up.map((r) => lineHistory(r.vm, r.c)), ...projects, ...new Set(rows.map((r) => live.vm(r.vm)?.entity))];
  });
  // One group per VM, split by compose project (those in none first, under no heading). By default
  // the VM using the most memory first, then its projects, then the largest container in each; a
  // column head orders all three by its column (containers.ts).
  const ordering = new Ordering('containers', CONTAINER_SORTS, BY_MEMORY);
  const sorted = $derived(groupContainers(rows, ordering.current));
  // While the keyboard is in the list, its lines keep the order they had as it came in, so the one
  // it's on doesn't jump away (or lose the focus) as the memory each uses changes (heldOrder.ts).
  // Where the focus is, is looked at each poll and as it moves in or out of the list.
  let list = $state<HTMLElement>();
  let focusMoved = $state(0);
  const held = new Held<ContainerGroup[]>();
  const groups = $derived.by(() => {
    void focusMoved;
    return held.shown(sorted, focusWithin(list), holdGroups).map((g) => ({ ...g, live: live.vm(g.vm) }));
  });
  const heads = $derived<{ key: ContainerSort; text: string; span?: number }[]>([
    { key: 'name', text: `${countWord(groups.length)} ${groups.length === 1 ? 'VM' : 'VMs'}` },
    { key: 'memory', text: 'Memory', span: 2 },
    { key: 'cpu', text: 'CPU', span: 2 },
    { key: 'up', text: 'Up' },
  ]);

  function setParam(key: string, value: string | null) {
    goto(withParam(page.url, key, value), { replaceState: true, keepFocus: true, noScroll: true });
  }
  const keyOf = (vm: string, id: string) => `${vm}/${id}`;
  function toggle(key: string) {
    if (key in open) close(key);
    else open = { ...open, [key]: true };
  }
  function close(key: string) {
    const { [key]: _, ...rest } = open;
    open = rest;
  }
</script>

<h1 class="headline">{live.snapshot ? containersHeadline(all) : 'Containers'}</h1>
{#if all.length}
  <div class="summary">
    <div class="dots" role="img" aria-label={containersHeadline(all)}>
      {#each all as { vm, c }}<span class="dot" class:off={c.state !== 'running'} title={`${visible(c.composeService ?? c.name)} in ${vm}: ${c.state}`}></span>{/each}
    </div>
    {#if exitedSentence(all)}<p class="lede">{exitedSentence(all)}</p>{/if}
  </div>
{/if}

<div class="toolbar">
  <VmSelect vms={scope.running} value={urlFilter.vm} onchange={(vm) => setParam('vm', vm)} />
  <label class="check">
    <input type="checkbox" checked={urlFilter.runningOnly} onchange={(e) => setParam('running', e.currentTarget.checked ? '1' : null)} />
    running only
  </label>
  <input type="search" placeholder="Search name, service, project, image" aria-label="Search containers" bind:value={query} />
  <span class="muted num">{rows.length} of {all.length}</span>
</div>

<UnlistedVms {scope} what="containers" failed={podmanFailures(live.snapshot)} />
{#if urlFilter.vm && !scope.running.includes(urlFilter.vm)}
  <p class="note">'{urlFilter.vm}' isn't running — <a href={`/vm/${encodeURIComponent(urlFilter.vm)}`}>start it</a> to see its containers.</p>
{/if}
{#if actionError}<p class="error">{actionError}</p>{/if}

{#if !live.snapshot}
  <p class="muted">Loading…</p>
{:else if rows.length === 0}
  <p class="note">{all.length === 0 ? 'Nothing to list.' : 'No containers match.'}</p>
{:else}
  <div class="column-heads containers-grid" role="group" aria-label="Order the containers by">
    {#each heads as h (h.key)}
      <SortHead column={CONTAINER_COLUMNS[h.key]} active={ordering.current.by === h.key} reversed={ordering.current.reversed}
        span={h.span} onclick={() => ordering.choose(h.key)}>{h.text}</SortHead>
    {/each}
    <span></span>
  </div>
  <div class="narrow-order"><OrderPicker columns={CONTAINER_COLUMNS} {ordering} /></div>
  {#snippet lines(g: (typeof groups)[number], rows: ContainerRow[])}
    {@const keys = distinctKeys(rows, (r) => keyOf(r.vm, r.c.id))}
    {#each rows as { vm, c }, i (keys[i])}
      {@const key = keyOf(vm, c.id)}
      {@const detail = detailId(keys[i])}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div data-line animate:glide onkeydown={(e) => key in open && closeOnEscape(e, detail, () => close(key))}>
        <ContainerLine {vm} {c} history={history.get(lineHistory(vm, c))} vmHistory={history.get(g.live?.entity)} vmCpus={g.live?.instance.cpus ?? 1} vmMemory={g.live?.instance.memory ?? 0} second="image"
          now={live.snapshot?.updated} selected={key in open} controls={detail} onselect={() => toggle(key)} onerror={(e) => (actionError = e)} />
        {#if open[key] != null}
          <div transition:unfold>
            <ContainerDetail id={detail} {vm} {c} from={span.from} to={span.to} over={range.key} vmMemory={g.live?.instance.memory ?? 0} onclose={() => close(key)} />
          </div>
        {/if}
      </div>
    {/each}
  {/snippet}
  <div class="lines" bind:this={list} use:keepPlace onfocusin={() => focusMoved++} onfocusout={(e) => { if (!passingWithin(e)) focusMoved++; }}>
    {#each groups as g (g.vm)}
      {@const listed = listsLines({ folded: vmFolds.containers.has(g.vm), searching: searching || urlFilter.vm != null })}
      <section animate:glide>
        <Guarded said={`Something ${g.vm} reported couldn't be drawn.`} retry={g}>
          <VmHead vm={g.vm} live={g.live} sentence={runsSentence(g.rows.map((r) => r.c))} history={history.get(g.live?.entity)}
            folded={vmFolds.containers.has(g.vm)} listed={listed} now={live.snapshot?.updated} ontoggle={() => vmFolds.containers.toggle(g.vm)} />
          {#if listed}
          <div class="vm-lines" transition:unfold>
            {#each g.projects as p (p.project)}
              <div animate:glide>
                {#if p.project}
                  {@const project = p.project}
                  <ProjectGroup {project} containers={projectContainers.get(keyOf(g.vm, project)) ?? []} history={history.get({ vm: g.vm, project })}
                    vmHistory={history.get(g.live?.entity)} vmMemory={g.live?.instance.memory ?? 0} vmCpus={g.live?.instance.cpus ?? 1}
                    folded={folds.has(g.vm, project)} ontoggle={() => folds.toggle(g.vm, project)} listed={listsLines({ folded: folds.has(g.vm, project), searching })}>
                    {@render lines(g, p.rows)}
                  </ProjectGroup>
                {:else}
                  <div class="rows">{@render lines(g, p.rows)}</div>
                {/if}
              </div>
            {/each}
          </div>
          {/if}
        </Guarded>
      </section>
    {/each}
  </div>
  <p class="note">
    Memory: full width is the container's own limit, else its VM's memory; the bar is what it uses now, its strongest part, where that's read, what its processes hold themselves (the rest is file cache and kernel memory, most of which the VM can reclaim), and faintest behind it the peak since it started; the tick is the peak in {theLast(range.key)}.
    Above it, its VM over {theLast(range.key)}: the VM's memory in use, soft, and this container's part of it in front; hover to read a moment.
    CPU bars are scaled to the cores of the container's VM, with {theLast(range.key)} above; hover any chart to read a moment.
  </p>
{/if}


<style>
  .summary { display: flex; flex-wrap: wrap; align-items: center; gap: 0.8rem 2.5rem; }
  .dots { display: flex; flex-wrap: wrap; gap: 6px; }
  .dot { width: 12px; height: 12px; border-radius: 50%; background: var(--bar); box-sizing: border-box; }
  .dot.off { background: none; border: 2px solid var(--warn); }
  .check { display: flex; align-items: center; gap: 0.3rem; font-size: 0.9rem; }
  .lines, .containers-grid { --container-columns: minmax(13rem, 1.3fr) minmax(9rem, 1fr) 9.5rem minmax(7rem, 0.6fr) 5.5rem 6.5rem 10rem; }
  .containers-grid { grid-template-columns: var(--container-columns); column-gap: 1.4rem; margin-top: 0.3rem; } /* 0.3rem less: SortHead's min-height */
  .lines { display: grid; gap: 2.2rem; }
  section { border-top: 1px solid var(--fg); border-bottom: 1px solid var(--border); }
  section:first-child { border-top: 0; }
  /* The VM's heading has the rule over its first line or project. */
  .vm-lines > div:first-child > .rows > div:first-child > :global(.line),
  .vm-lines > div:first-child > :global(.compose) > :global(.project) { border-top: 0; }
  .narrow-order { display: none; }
  @media (max-width: 860px) {
    .column-heads { display: none; }
    .narrow-order { display: block; }
    section:first-child { border-top: 1px solid var(--fg); }
  }
</style>
