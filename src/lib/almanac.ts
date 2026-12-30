// The words and small drawings of the UI (docs/design/ui.md): how full something is, said in
// quarters; who is past three quarters; and a series turned into columns, and a moment of it read out.
import type { Band, Latest, Series, Summary, Unsaved, UnsavedWhy, VmLive } from './api';
import type { Hint } from './rightsize';
import { bytes, cores, MiB, permille, uptime } from './format';
import type { RichTip, TipRow } from './richTip';
import { inRange, rangeMs, theLast, type RangeKey } from './ranges';
import type { Marker } from './oom';
import { visible } from './visible';

/** Past this share of an allocation a figure, its bar and its sentence turn to the warning colour. */
export const WARN_PCT = 75;

/** Share of `whole` in percent, 0–100; 0 when either is missing. */
export function share(part: number | undefined | null, whole: number | undefined | null): number {
  if (part == null || !whole || whole <= 0 || part < 0) return 0;
  return Math.min(100, (part / whole) * 100);
}

export const isHot = (pct: number) => pct > WARN_PCT;

/** How full, in quarters: the precision a sentence can carry. */
export function quarters(pct: number): string {
  if (pct > 75) return 'More than three quarters';
  if (pct > 50) return 'More than half';
  if (pct > 25) return 'More than a quarter';
  return 'Less than a quarter';
}

const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve'];
/** "One", "Two", … for a sentence's first word; digits past twelve. */
export const countWord = (n: number) => WORDS[n] ?? String(n);

/** How often, mid-sentence: "every second", "every 5 seconds", "every minute". */
export const intervalPhrase = (secs: number) =>
  secs === 1 ? 'every second' : secs === 60 ? 'every minute' : `every ${secs} seconds`;

export interface Gauge {
  used: number | undefined;
  size: number | undefined;
  pct: number;
  hot: boolean;
}
const gauge = (used: number | undefined, size: number | undefined): Gauge => {
  const pct = share(used, size);
  return { used, size, pct, hot: isHot(pct) };
};

/** A running VM's three allocations and how much of each is in use. */
export function gauges(vm: VmLive): { memory: Gauge; cpu: Gauge; disk: Gauge } {
  const l = vm.latest;
  return {
    memory: gauge(l.mem_used, l.mem_total ?? vm.instance.memory),
    cpu: gauge(l.cpu_mc, vm.instance.cpus * 1000),
    disk: gauge(l.store_used ?? l.disk_used, l.store_size ?? l.disk_size),
  };
}

/** Of what a VM uses now, the part its running containers account for, and the rest; of the
 * memory's rest, where the VM's own is read, its other processes' own (`others`), leaving the
 * kernel's and cache (`outside`). */
export interface Part {
  inside: number;
  others?: number;
  outside: number;
  /** Of `others`, who holds it, where the probe parts it (its `S` lines). */
  running?: Running;
}

/** What runs a VM besides its containers, by who holds it, in bytes; `sessions` a count. */
export interface Running {
  /** Podman (rootless: the user's systemd instance, less the containers inside it). */
  runtime: number;
  /** Lima's guest agent, systemd and its services. */
  system: number;
  /** The login sessions, and how many: Lima's own and the app's use one or two. */
  ssh: number;
  sessions: number;
  /** The rest: anything run in the VM itself. */
  other: number;
}

/**
 * A VM's memory and CPU in use now, split into its containers' part and the rest. CPU's rest is what
 * runs outside them (the guest agent, podman starting and stopping containers, the kernel, a build
 * run in the VM itself). Memory counts the containers' processes' own (anon and shmem), which the
 * VM's in-use figure counts too: podman's figure takes in file cache the VM counts as available, and
 * on a busy VM adds up to more than it uses. A paused container still holds its memory, so counts
 * toward the memory part; CPU is the running ones'. Where the VM's own processes' memory is read (its
 * anon and shmem), the rest is parted again: what else holds memory in the VM (podman's own
 * processes, which grow with the containers that publish ports; Lima's guest agent; anything run in
 * the VM itself; and files in its tmpfs, which no process holds), and the kernel's and cache the
 * guest can't give back at once.
 *
 * Neither is split for a VM with no containers holding any, where it would all be outside them, nor
 * where the VM has no reading, nor while podman can't be read (its containers' readings are the
 * last it gave). A paused container's own memory is the probe's, as podman's stats leave it out.
 * Memory isn't split where one of them has no reading of its own. CPU isn't split
 * while none of the running ones has a reading (just after the app starts); one with none yet while
 * others have (it just started, or was recreated, as a container that keeps restarting mostly is)
 * counts as using nothing, which is near enough. The VM and its containers are read a moment apart,
 * so each part is held to what is left of the whole.
 */
export function containersPart(vm: VmLive): { memory?: Part; cpu?: Part } {
  // Podman unreadable: its containers' readings are the last it gave, from before.
  if (vm.podmanError) return {};
  const holding = vm.containers.filter((c) => c.state === 'running' || c.state === 'paused');
  const running = holding.filter((c) => c.state === 'running');
  const part = (total: number | null | undefined, each: (number | null | undefined)[]): Part | undefined => {
    if (total == null || each.length === 0 || each.some((n) => n == null)) return undefined;
    const inside = Math.min(total, each.reduce<number>((sum, n) => sum + (n ?? 0), 0));
    return { inside, outside: total - inside };
  };
  let memory = part(vm.latest.mem_used, holding.map((c) => c.latest.mem_own));
  const own = vm.latest.mem_own;
  if (memory && own != null) {
    const others = Math.max(0, Math.min(own, memory.inside + memory.outside) - memory.inside);
    memory = { inside: memory.inside, others, outside: memory.outside - others };
    const l = vm.latest;
    if (l.mem_runtime != null && l.mem_system != null && l.mem_ssh != null) {
      // Each part held to what is left of what runs the VM, in turn.
      let left = others;
      const take = (n: number) => {
        const t = Math.max(0, Math.min(n, left));
        left -= t;
        return t;
      };
      const runtime = take(l.mem_runtime);
      const system = take(l.mem_system);
      const ssh = take(l.mem_ssh);
      memory.running = { runtime, system, ssh, sessions: l.ssh_sessions ?? 0, other: left };
    }
  }
  const read = running.some((c) => c.latest.cpu_mc != null);
  const cpu = read ? part(vm.latest.cpu_mc, running.map((c) => c.latest.cpu_mc ?? 0)) : undefined;
  return { ...(memory ? { memory } : {}), ...(cpu ? { cpu } : {}) };
}

/** Each part, as figures: "0.40 in containers", "5.9 outside them"; memory's rest, where it's
 * parted, "614.4 MiB in other processes" and "2.3 GiB kernel and cache". */
export function partSaid(what: 'memory' | 'cpu', p: Part): { inside: string; others?: string; outside: string } {
  const say = what === 'memory' ? (n: number) => bytes(n) : cores;
  const inside = `${say(p.inside)} in containers`;
  if (p.others == null) return { inside, outside: `${say(p.outside)} outside them` };
  return { inside, others: `${say(p.others)} running the VM`, outside: `${say(p.outside)} kernel and cache` };
}

/** SSH sessions worth a look: many of them (Lima's own and the app's use one or two, and a few
 * shells are ordinary) holding more than a few do (a few MiB each). What a shell runs counts as its
 * session's, so one busy shell is work, not a leak: a leak shows as many sessions. Other processes
 * holding a lot, in a VM that otherwise runs containers. */
export const SSH_FLAG = 64 * MiB;
export const SSH_SESSIONS_FLAG = 4;
export const OTHER_FLAG = 256 * MiB;
const sshFlagged = (r: Running) => r.sessions > SSH_SESSIONS_FLAG && r.ssh >= SSH_FLAG;

/** What in a VM's memory is worth a look, as a line each: "247 MiB in 64 ssh sessions". */
export function memoryFlags(p: Part): string[] {
  const r = p.running;
  if (!r) return [];
  return [
    ...(sshFlagged(r) ? [`${bytes(r.ssh)} in ${r.sessions} ssh sessions`] : []),
    ...(r.other >= OTHER_FLAG ? [`${bytes(r.other)} in other processes`] : []),
  ];
}

/** The card for a VM's memory bar: the figure, the bar again, a row per part, and what runs the VM
 * parted under its own row where the probe parts it. */
export function memoryTip(vm: string, g: Gauge, p: Part, vmType?: string): RichTip {
  const r = p.running;
  const rows: TipRow[] = [{ name: 'Containers', value: bytes(p.inside), sub: "their processes' own memory", swatch: 'solid' }];
  if (p.others != null) {
    rows.push({ name: 'Running the VM', value: bytes(p.others), sub: r ? undefined : 'its processes outside the containers', swatch: 'soft' });
    if (r) {
      rows.push(
        { name: 'Podman and your services', value: bytes(r.runtime), sub: 'API server, a port forwarder for each container that publishes ports, networking', indent: true },
        { name: "The VM's system", value: bytes(r.system), sub: "Lima's guest agent, systemd and its services", indent: true },
        { name: 'SSH sessions', value: bytes(r.ssh), sub: `${r.sessions} open: Lima's own and the app's use one or two, and what a shell runs counts here; many more are usually left behind by clients that didn't close them`, indent: true, flag: sshFlagged(r) },
        { name: 'Other processes', value: bytes(r.other), sub: 'anything else run in the VM, outside a shell, and files in its tmpfs', indent: true, flag: r.other >= OTHER_FLAG },
      );
    }
  }
  rows.push({ name: p.others != null ? 'Kernel and cache' : 'Outside them', value: bytes(p.outside), sub: p.others != null ? "the kernel's own, and cache it can't drop at once" : undefined, swatch: 'hatch' });
  return {
    title: `${vm}'s memory`,
    figure: `${bytes(g.used)} of ${bytes(g.size)} in use`,
    bar: { pct: g.pct, inside: share(p.inside, g.size), ...(p.others != null ? { others: share(p.others, g.size) } : {}), hot: g.hot },
    rows,
    // On vz, what a guest has touched stays held on the Mac until a restart (vzMemoryNote); for
    // another type, or a Linux host, that isn't known to hold, so it isn't said.
    foot: vmType === 'vz'
      ? "In use is what the guest doesn't count as available. Its file cache, which it does, isn't counted here; on this Mac it can still hold memory until a restart."
      : "In use is what the guest doesn't count as available.",
  };
}

/** The card for a VM's CPU bar: its containers' part and what runs outside them. */
export function cpuTip(vm: string, g: Gauge, p: Part, cpus: number): RichTip {
  return {
    title: `${vm}'s CPU`,
    figure: `${cores(g.used)} of ${cpus} cores`,
    bar: { pct: g.pct, inside: share(p.inside, g.size), hot: g.hot },
    rows: [
      { name: 'In containers', value: cores(p.inside), swatch: 'solid' },
      { name: 'Outside them', value: cores(p.outside), sub: "Lima's guest agent, podman starting and stopping containers, the kernel, anything run in the VM itself", swatch: 'hatch' },
    ],
  };
}

/** A bar's label goes on with its parts, where it has them: ": 0.40 in containers, 5.9 outside them". */
export function partsLabel(what: 'memory' | 'cpu', p: Part | undefined): string {
  if (!p) return '';
  const said = partSaid(what, p);
  return `: ${[said.inside, said.others, said.outside].filter(Boolean).join(', ')}`;
}


/** A VM that has stopped answering, said wherever its last figures are drawn: they're from before. */
export const stalledSaid = (since: number, now: number = Date.now()) =>
  `It hasn't answered for ${uptime(since / 1000, now)}, though Lima still says it's running. Its figures are from before.`;

/**
 * One sentence about a running VM: its memory in quarters, then what else is worth a look. What
 * is now is said as now; processes killed are those in the range (`kills`, from its history), and
 * left out until the history has said.
 */
export function vmSentence(vm: VmLive, over: RangeKey, kills?: number, now: number = Date.now()): string {
  // Silent, its last reading says nothing about now: say so rather than describe it.
  if (vm.stalledSince != null) return stalledSaid(vm.stalledSince, now);
  const g = gauges(vm);
  const parts = [g.memory.used == null ? 'No memory reading yet.' : `${quarters(g.memory.pct)} of its memory is in use.`];
  if (g.disk.hot) parts.push('Its disk is past three quarters too.');
  if (kills != null && kills > 0) {
    parts.push(`${kills === 1 ? 'One process was' : `${countWord(kills)} processes were`} killed for lack of memory in ${theLast(over)}.`);
  }
  const exited = vm.containers.filter((c) => c.state !== 'running').length;
  if (exited > 0) parts.push(`${exited === 1 ? 'One container has' : `${countWord(exited)} containers have`} exited.`);
  return parts.join(' ');
}

/** The overview's headline: how many running VMs are past three quarters of their memory or disk. */
export function fleetHeadline(running: VmLive[]): string {
  if (running.length === 0) return 'No VM is running.';
  // A VM that has stopped answering comes first, and its last reading counts for nothing.
  const stalled = running.filter((v) => v.stalledSince != null);
  if (stalled.length === 1) return `${stalled[0].instance.name} isn't answering.`;
  if (stalled.length > 1) return `${countWord(stalled.length)} VMs aren't answering.`;
  const hot = running.map(gauges).filter((g) => g.memory.hot || g.disk.hot);
  if (hot.length === 0) return running.length === 1 ? 'The running VM has room to spare.' : 'Every running VM has room to spare.';
  const memory = hot.some((g) => g.memory.hot);
  const disk = hot.some((g) => g.disk.hot);
  const what = memory && disk ? 'memory or disk' : memory ? 'memory' : 'disk';
  return hot.length === 1
    ? `One VM is past three quarters of its ${what}.`
    : `${countWord(hot.length)} VMs are past three quarters of their ${what}.`;
}

/** What one VM holds of a host resource: what it uses, and what it's allocated while it runs. */
export interface Holding {
  name: string;
  used: number;
  /** Absent for a VM that isn't running: it holds only what it uses (its disk image). */
  allocated?: number;
}
export interface Block extends Holding {
  /** Left edge and width in percent of the scale. */
  x: number;
  w: number;
  /** How much of the block is in use, in percent of the block. */
  fill: number;
}
export interface HostBar {
  blocks: Block[];
  used: number;
  allocated: number;
  /** What the full width stands for: the host, or the holdings when they add up to more. */
  scale: number;
}

/**
 * Under the overview's memory bar, where compression makes a difference: what the running VMs hold
 * of this computer's RAM as Activity Monitor counts it (host_rss, their footprints), and what that
 * is with their compressed memory counted at the size the compressor keeps it in (host_mem, as the
 * computer's "Memory Used" counts it). Nothing until every running VM has both.
 */
export function hostRamSentence(running: readonly VmLive[]): string | null {
  const both = running.map((v) => [v.latest.host_rss, v.latest.host_mem] as const);
  if (!both.length || both.some(([r, m]) => r == null || m == null)) return null;
  const [rss, mem] = both.reduce(([a, b], [r, m]) => [a + r!, b + m!], [0, 0]);
  if (bytes(rss) === bytes(mem)) return null;
  return `The running VMs hold ${bytes(rss)} of this computer's RAM, as Activity Monitor counts it; ${bytes(mem)} with what macOS has compressed counted at its compressed size.`;
}

/**
 * A host resource as one bar of blocks, a block per VM: as wide as its allocation (or, not
 * running, as what it uses), running VMs first and the largest first within each.
 */
export function hostBar(items: Holding[], host?: number | null): HostBar {
  const width = (i: Holding) => Math.max(i.allocated ?? 0, i.used, 0);
  const held = items.filter((i) => width(i) > 0);
  const order = (i: Holding) => (i.allocated == null ? 1 : 0);
  const sorted = [...held].sort((a, b) => order(a) - order(b) || width(b) - width(a));
  const total = sorted.reduce((n, i) => n + width(i), 0);
  const scale = Math.max(host ?? 0, total) || 1;
  let x = 0;
  const blocks = sorted.map((i) => {
    const w = (width(i) / scale) * 100;
    const block = { ...i, x, w, fill: Math.min(100, (Math.max(0, i.used) / width(i)) * 100) };
    x += w;
    return block;
  });
  return {
    blocks,
    used: held.reduce((n, i) => n + Math.max(0, i.used), 0),
    allocated: held.reduce((n, i) => n + (i.allocated ?? 0), 0),
    scale,
  };
}

export interface Sketch {
  /** One column per time bucket, oldest first: its height in percent of the scale (null: no sample). */
  columns: (number | null)[];
  /** The highest value in the window, in percent of the scale. */
  max: number;
}

/** A metric's recent history as columns over time, each its bucket's average, on the bar's scale. */
export function sketch(band: Band | undefined, scale: number | undefined): Sketch | null {
  if (!band || !scale || scale <= 0) return null;
  const pct = (v: number | null) => (v == null || v < 0 ? null : Math.min(100, (v / scale) * 100));
  const columns = band.avg.map(pct);
  const seen = columns.filter((c): c is number => c != null);
  if (seen.length === 0) return null;
  const peaks = band.max.map(pct).filter((c): c is number => c != null);
  return { columns, max: Math.max(...peaks, ...seen) };
}

/** A time of day, with seconds where moments `width` apart need them to be told apart. */
const clock = (t: number, width: number) =>
  new Date(t).toLocaleTimeString('en-GB', width < 120_000 ? { hour: '2-digit', minute: '2-digit', second: '2-digit' } : { hour: '2-digit', minute: '2-digit' });
const day = (t: number) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

/** A chart column's stretch of time, from its start `at`, `width` long: "13:32–13:46"; with seconds
 * where a column is under two minutes, and past a day its day too (the end's only where it differs). */
export function stretchSaid(at: number | undefined, width: number, over: RangeKey): string {
  if (at == null) return '';
  const end = at + width;
  const time = (t: number) => clock(t, width);
  if (rangeMs(over) <= 86_400_000) return `${time(at)}–${time(end)}`;
  return `${day(at)} ${time(at)}–${day(end) === day(at) ? '' : `${day(end)} `}${time(end)}`;
}

/** A moment on a full chart, whose moments are `width` apart, as short as `stretchSaid`'s: "13:32",
 * "13:32:06", and past a day "10 Nov 13:32". */
export const momentSaid = (at: number, width: number, over: RangeKey) =>
  rangeMs(over) <= 86_400_000 ? clock(at, width) : `${day(at)} ${clock(at, width)}`;

/** How long a chart's column is: "36 s", "14 min", "1.7 h". */
export function columnSaid(width: number): string {
  const s = width / 1000;
  if (s < 60) return `${Math.round(s)} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  const h = s / 3600;
  return `${h < 10 ? h.toFixed(1) : Math.round(h)} h`;
}

/** The card for the column of a chart above a bar (Sketch) under the pointer: its stretch, its
 * average (the column drawn) and highest, the range's peak (the grey ground the columns stand
 * on), and what the dashed line is. */
export function sketchCard(o: {
  label: string; stretch: string; avg: number | null | undefined; max: number | null | undefined; peak: number;
  over: RangeKey; say: (v: number) => string; of: string; column: string;
}): RichTip {
  const { say } = o;
  // Each row says what span it's about: the column's slice ("these 14 min"), or the whole range.
  const slice = `in these ${o.column}`;
  const rows: TipRow[] = o.avg == null
    ? [{ name: `No readings ${slice}` }]
    : [
        { name: `Average ${slice}`, value: say(o.avg), swatch: 'solid' },
        ...(o.max != null && o.max > o.avg && say(o.max) !== say(o.avg) ? [{ name: `Highest ${slice}`, value: say(o.max) }] : []),
      ];
  rows.push({ name: `Peak in ${theLast(o.over)}`, value: say(o.peak), sub: 'the grey behind the columns', swatch: 'ground' });
  return { title: `${o.label}, ${o.stretch}`, figure: o.of, rows, foot: 'The dashed line is its full scale.' };
}

/**
 * `series` over the whole of [from, to] in `points` buckets: the backend leaves out the empty ones
 * before the first sample and after the last, so a container with an hour of history would come
 * back as a few columns stretched across the day. Padded with nulls, its columns keep their width
 * and sit at their time.
 */
export function fullWindow(series: Series, from: number, to: number, points: number): Series {
  const n = series.ts.length;
  if (n === 0 || n >= points) return series;
  const width = Math.max(1, Math.floor((to - from) / points));
  const lead = Math.max(0, Math.min(points - n, Math.round((series.ts[0] - from) / width)));
  const trail = points - n - lead;
  const nulls = (k: number) => new Array<null>(k).fill(null);
  const pad = <T,>(xs: T[]) => [...nulls(lead), ...xs, ...nulls(trail)];
  const metrics: Series['metrics'] = {};
  for (const [k, b] of Object.entries(series.metrics)) metrics[k] = { min: pad(b.min), max: pad(b.max), avg: pad(b.avg) };
  const ts = [...Array.from({ length: lead }, (_, i) => from + i * width), ...series.ts, ...Array.from({ length: trail }, (_, i) => from + (lead + n + i) * width)];
  return { ...series, ts, metrics };
}

export const band = (series: Series | undefined | null, key: string): Band | undefined => series?.metrics[key];

/** The most a band reached anywhere in it; undefined without a sample. */
export function bandPeak(band: Band | undefined): number | undefined {
  let peak: number | undefined;
  for (const v of band?.max ?? []) if (v != null && (peak == null || v > peak)) peak = v;
  return peak;
}

/** A band's average over the range, of the stretches with readings; undefined without any. */
export function bandAverage(band: Band | undefined): number | undefined {
  const seen = (band?.avg ?? []).filter((v) => v != null);
  return seen.length ? seen.reduce((a, b) => a + b, 0) / seen.length : undefined;
}

// What a chart says to who can't see it (docs/accessibility.md): facts, the same ones in the same
// words for the small charts above the bars and the full ones. No "rising" or "steady": that would
// be a judgement, often of noise.

/** A band over the range: "2.1 GiB on average, 3.9 GiB at its highest", the highest with `when` it
 * was if asked; null without readings. */
function rangeSaid(band: Band | undefined, say: (v: number) => string, when?: (i: number) => string): string | null {
  const average = bandAverage(band);
  if (average == null) return null;
  const said = `${say(average)} on average`;
  const peak = bandPeak(band);
  if (peak == null) return said;
  if (say(peak) === say(average)) return `${said} and at its highest`;
  return `${said}, ${say(peak)} at its highest${when ? ` (${when(band!.max.indexOf(peak))})` : ''}`;
}

/** A chart above a bar (Sketch) in words. Not its latest figure, which each is drawn beside;
 * `peakBeside` where its highest is too. */
export function sketchLabel(o: { label: string; over: RangeKey; band: Band | undefined; say: (v: number) => string; of: string; peakBeside?: boolean }): string {
  const said = rangeSaid(o.peakBeside && o.band ? { ...o.band, max: [] } : o.band, o.say);
  return `${o.label}, ${theLast(o.over)}: ${said ? `${said}, ${o.of}` : 'no readings'}`;
}

/** A container's (or project's) memory chart (MemoryShare) in words: its average, as its latest and
 * its peak are beside it, and its VM's figures in the VM's own heading or page. */
export function shareLabel(o: { over: RangeKey; who: string; me: Band | undefined; vmMemory: number }): string {
  const average = bandAverage(o.me);
  const said = average == null ? `no readings of ${o.who}` : `${o.who} ${bytes(average)} on average, of the VM's ${bytes(o.vmMemory)}`;
  return `Memory, ${theLast(o.over)}: ${said}`;
}

/** A full chart's name: "Memory chart, harbor, the last 24 h". */
export const chartName = (o: { label: string; whose: string; over: RangeKey }) => `${o.label} chart, ${o.whose}, ${theLast(o.over)}`;

/** How far apart a series' moments are, in ms: 0 with fewer than two. */
export const momentWidth = (ts: number[]) => (ts.length > 1 ? (ts[ts.length - 1] - ts[0]) / (ts.length - 1) : 0);

/** A full chart in a sentence a line, before anyone steps through it: its latest figure, its
 * average, and its highest with when it was; then the allocation, and what's marked on it. */
export function chartSummary(o: {
  series: Series | null | undefined; over: RangeKey; lines: { key: string; label: string; scale?: number }[];
  say: (v: number) => string; ceiling?: number; markers: readonly Marker[];
}): string {
  if (!o.series?.ts.length) return '';
  const { ts, metrics } = o.series;
  const when = (t: number) => momentSaid(t, momentWidth(ts), o.over);
  const said = o.lines.filter((l) => metrics[l.key]).map((l) => {
    const band = metrics[l.key];
    const say = (v: number) => o.say(v * (l.scale ?? 1));
    const latest = band.avg.findLast((v) => v != null);
    const range = rangeSaid(band, say, (i) => when(ts[i]));
    return latest == null || !range ? `${l.label}: no readings.` : `${l.label}: latest ${say(latest)}, ${range}.`;
  });
  if (o.ceiling != null) said.push(`allocated: ${o.say(o.ceiling)}.`);
  // Those drawn on it: a stall that began before the range is shaded from its start.
  const marked = o.markers.filter((m) => m.ts <= ts[ts.length - 1] && (m.until ?? m.ts) >= ts[0]);
  if (marked.length) {
    const last = marked.reduce((a, b) => (b.ts > a.ts ? b : a));
    said.push(`${marked.length === 1 ? 'Marked on it:' : `${marked.length} marked on it, the latest`} ${last.label} (${when(last.ts)}).`);
  }
  return said.join(' ');
}

/** An average as a full chart's legend has it, with the highest it's of where that reads differently
 * ("2.3 cores, up to 2.4 cores"): the band's top, which is drawn too pale to go by. */
export function averageSaid(average: number | null, highest: number | null | undefined, format: (v: number) => string): string {
  if (average == null) return '–';
  const said = format(average);
  return highest == null || format(highest) === said ? said : `${said}, up to ${format(highest)}`;
}

/** One moment of a full chart: "13:32: used 3.0 GiB, peak (cgroup) 3.9 GiB; OOM node", its ends
 * said as such ("Latest, 13:32: …"), so it's known there's nothing further that way. A line's
 * `highest` over the range, given where it was, is said beside the moment's average, or it would
 * seem to be missing from where the summary has it; not every moment's, which would double each. */
export function readingSaid(o: { when: string; end?: 'latest' | 'earliest'; lines: { label: string; value: string | null; highest?: string }[]; marks: string[] }): string {
  const end = o.end ? `${o.end === 'latest' ? 'Latest' : 'Earliest'}, ` : '';
  const highest = (l: { value: string | null; highest?: string }) => (l.highest && l.highest !== l.value ? `, up to ${l.highest}, its highest` : '');
  const read = o.lines.map((l) => `${l.label} ${l.value ?? 'no reading'}${highest(l)}`).join(', ');
  return [`${end}${o.when}: ${read}`, ...new Set(o.marks)].join('; ');
}

/** A VM's heading over its containers: its memory in use now against what it has, as the overview
 * says it, and its peak in the range (`history`, its `mem_used` band) once the history has one. */
export function vmHeadMemory(vm: VmLive, history: Band | undefined, over: RangeKey) {
  const g = gauges(vm).memory;
  const peak = bandPeak(history);
  return { figure: bytes(g.used), of: `of ${bytes(g.size)}`, pct: g.pct, hot: g.hot, peakSaid: peak == null ? '' : `peak ${bytes(peak)} ${inRange(over)}` };
}

/** How far a counter's band went up across it (a VM's OOM kills); undefined without a sample. */
export function bandRise(band: Band | undefined): number | undefined {
  const peak = bandPeak(band);
  let low: number | undefined;
  for (const v of band?.min ?? []) if (v != null && (low == null || v < low)) low = v;
  return peak == null || low == null ? undefined : peak - low;
}

// A container's memory, measured two ways. Its line in a list answers "who is eating this VM?",
// so it is drawn against what the container may use: its own limit, else the whole VM (as its CPU
// is drawn against the VM's cores). Its detail answers "is this unusual for it?", so it is drawn
// against itself. The cgroup's own peak (`mem_peak`) starts again when the container does: a
// container that filled the VM and was restarted would show only its new, small peak, so the peak
// that matters here comes from the history.
//
// The figure is podman's: the cgroup's memory less its inactive file cache. That still counts
// active file cache and reclaimable kernel memory (a devbox's 6.7 GiB was 2.0 GiB of its processes'
// own), so where the probe read it, the bar draws the processes' own memory (`mem_own`: anon and
// shmem, what only swap could take away) as the strongest part of the figure, and the label says so.

/** A container's own memory limit: an unlimited one reports its VM's memory, or near it, as its limit. */
export const ownLimit = (memLimit: number | undefined | null, vmMemory: number): number | undefined =>
  memLimit != null && memLimit > 0 && memLimit < vmMemory * 0.95 ? memLimit : undefined;

const since = (startedAt: number | null, now: number | undefined) =>
  startedAt == null ? 'since it started' : `since it started ${uptime(startedAt, now)} ago`;

/** Of `mem`, its processes' own memory; never more than `mem`, which is read a moment apart from it. */
const ownOf = (mem: number, own: number | undefined) => (own == null ? undefined : Math.min(own, mem));

/** "1.2 GiB now", and what of it is the processes' own where that is known. */
const nowSaid = (mem: number, own: number | undefined) =>
  own == null ? `${bytes(mem)} now` : `${bytes(mem)} now, ${bytes(own)} of it the processes' own memory`;
const REST = 'file cache and kernel memory, most of which the VM can reclaim';

export interface RowMemory {
  /** Bytes at full width: its limit, else the VM's memory. */
  scale: number;
  limit?: number;
  /** The most in the range (or, until there is history, since it started). */
  peak: number;
  /** In percent of the scale: now, the peak since it started, the peak in the range. */
  pct: number;
  behind: number;
  tick: number;
  /** In percent of the scale, the processes' own part of now; undefined without a reading of it. */
  own?: number;
  /** Past three quarters of its own limit. */
  hot: boolean;
  /** What follows the figure: "of VM", "of 1.0 GiB limit". */
  of: string;
  /** The line under it: "peak 30.3 GiB in 24 h", in the range chosen. */
  peakSaid: string;
  label: string;
  /** The same as a card, for its tooltip. */
  tip: RichTip;
}

/** A container's memory in its line: now, against its limit or else its VM, with its peaks. */
export function rowMemory(
  l: Latest,
  o: { vmMemory: number; over: RangeKey; history?: Band; startedAt: number | null; now?: number; project?: boolean },
): RowMemory {
  const mem = l.mem ?? 0;
  const own = ownOf(mem, l.mem_own);
  const limit = ownLimit(l.mem_limit, o.vmMemory);
  const scale = limit ?? o.vmMemory;
  const seen = bandPeak(o.history);
  // History is fetched once a minute, so the live reading can be past its newest point.
  const peak = seen != null ? Math.max(seen, mem) : Math.max(l.mem_peak ?? 0, mem);
  const whole = limit ? `its ${bytes(limit)} limit` : `the VM's ${bytes(o.vmMemory)}`;
  const sinceStart = l.mem_peak == null ? '' : `${bytes(l.mem_peak)} ${since(o.startedAt, o.now)}`;
  const peaks = seen != null
    ? `peak ${bytes(peak)} in ${theLast(o.over)}${sinceStart ? `, ${sinceStart}` : ''}`
    : `peak ${sinceStart || bytes(peak)}`;
  return {
    scale, limit, peak,
    pct: share(mem, scale),
    behind: share(l.mem_peak, scale),
    tick: share(peak, scale),
    own: own == null ? undefined : share(own, scale),
    hot: limit != null && isHot(share(mem, limit)),
    of: limit ? `of ${bytes(limit)} limit` : 'of VM',
    // "since start" wouldn't fit the column; the label says it.
    peakSaid: seen != null ? `peak ${bytes(peak)} ${inRange(o.over)}` : `peak ${bytes(peak)}`,
    label: `Memory ${nowSaid(mem, own)}${own == null ? '' : `, the rest ${REST}`}; ${peaks}; full width is ${whole}`,
    tip: {
      title: 'Memory',
      figure: limit ? `${bytes(mem)} of its ${bytes(limit)} limit` : `${bytes(mem)} of the VM's ${bytes(o.vmMemory)}`,
      bar: { pct: share(mem, scale), behind: share(l.mem_peak, scale), ...(own == null ? {} : { own: share(own, scale) }), tick: share(peak, scale), hot: limit != null && isHot(share(mem, limit)) },
      rows: [
        ...(own == null
          ? [{ name: 'Now', value: bytes(mem), swatch: 'solid' as const }]
          : [
              { name: "Its processes' own", value: bytes(own), swatch: 'strong' as const },
              { name: 'File cache and kernel', value: bytes(mem - own), sub: 'most of which the VM can reclaim', swatch: 'solid' as const },
            ]),
        ...(seen != null ? [{ name: `Peak in ${theLast(o.over)}`, value: bytes(peak) }] : []),
        // Only a peak it has a reading of: without one, now is all that's known.
        ...(l.mem_peak != null ? [{ name: `Peak ${since(o.startedAt, o.now)}`, value: bytes(l.mem_peak) }] : []),
      ],
      // An unlimited container reports the guest's memory as its limit, a little under the VM's, so a
      // limit within reach of the VM's reads as none (ownLimit): say only that there's none below it.
      // A compose project's heading (`project`) has no limit to speak of.
      foot: limit
        ? `Full width is its ${bytes(limit)} limit.`
        : `Full width is the VM's ${bytes(o.vmMemory)}${o.project ? '' : ': the container has no limit below it'}.`,
    },
  };
}

/** Of a chart's height above a bar, the full scale: the rest is room for the dashed line drawn at it
 * (Sketch, MemoryShare), so a chart that reaches the whole scale still shows where that is. */
export const CHART_HEADROOM = 0.92;

export interface ShareChart {
  /** Path data in a 100 × 100 box, one stepped area per run of samples, gaps left open. */
  vm: string;
  me: string;
  /** Where the VM's memory is, from the top. */
  ceiling: number;
  columns: number;
}

/**
 * A container's history over the range as its part of its VM: the VM's memory in use and the
 * container's own, both on the VM's scale. Each column is the most in its stretch of time, so the
 * highest the container's area reaches is its peak in the range (the bar's tick).
 */
export function shareChart(me: Band | undefined, vm: Band | undefined, vmMemory: number): ShareChart | null {
  if (!(vmMemory > 0)) return null;
  const columns = Math.max(me?.max.length ?? 0, vm?.max.length ?? 0);
  if (bandPeak(me) == null && bandPeak(vm) == null) return null;
  const w = 100 / columns;
  const n = (x: number) => String(+x.toFixed(2));
  const y = (v: number) => n(100 - share(v, vmMemory) * CHART_HEADROOM);
  const area = (values: (number | null)[] | undefined) => {
    let d = '';
    let open = false;
    for (let i = 0; i < columns; i++) {
      const v = values?.[i];
      if (v == null || v < 0) {
        if (open) d += 'V100Z';
        open = false;
        continue;
      }
      d += `${open ? '' : `M${n(i * w)},100`}V${y(v)}H${n((i + 1) * w)}`;
      open = true;
    }
    return open ? `${d}V100Z` : d;
  };
  return { vm: area(vm?.max), me: area(me?.max), ceiling: +(100 * (1 - CHART_HEADROOM)).toFixed(2), columns };
}

const percent = (p: number) => `${p < 1 ? p.toFixed(1) : p.toFixed(0)} %`;

/** The card for the column of a container's memory chart (MemoryShare) under the pointer: its
 * stretch, and the most this container (or project) and its VM held in it, as the chart draws them;
 * and its peak in the range (the bar's tick), which stands whatever the stretch has. */
export function shareCard(o: {
  stretch: string; me: number | null | undefined; vm: number | null | undefined; vmMemory: number; who: string; column: string;
  peak: number | undefined; over: RangeKey;
}): RichTip {
  const Who = o.who.charAt(0).toUpperCase() + o.who.slice(1);
  // Each row says what span it's about: the column's slice ("these 14 min"), or the whole range.
  const slice = `in these ${o.column}`;
  const rows: TipRow[] = o.me == null && o.vm == null
    ? [{ name: `No readings ${slice}` }]
    : [
        o.me == null
          ? { name: `Nothing from ${o.who} ${slice}` }
          : { name: `${Who}'s highest ${slice}`, value: bytes(o.me), sub: `${percent(share(o.me, o.vmMemory))} of the VM`, swatch: 'solid' },
        ...(o.vm == null ? [] : [{ name: `The VM's highest ${slice}`, value: bytes(o.vm), sub: 'in use', swatch: 'soft' as const }]),
      ];
  if (o.peak != null) rows.push({ name: `${Who}'s peak in ${theLast(o.over)}`, value: bytes(o.peak), sub: 'the tick on the bar' });
  return { title: `Memory, ${o.stretch}`, figure: `of the VM's ${bytes(o.vmMemory)}`, rows, foot: "The dashed line is the VM's memory." };
}

export interface SelfMemory {
  sentence: string;
  figures: string;
  /** In percent of the scale: now, the peak since it started, and its limit (when it has one). */
  pct: number;
  behind: number;
  tick?: number;
  /** In percent of the scale, the processes' own part of now, and a sentence on it; undefined without a reading of it. */
  own?: number;
  ownSaid?: string;
  hot: boolean;
  label: string;
}

/**
 * A container against itself over a range: now and its peak since it started, drawn against the
 * most it used in the range, or its limit if that is higher. Nothing without a reading now.
 */
export function selfMemory(
  l: Latest, o: { over: RangeKey; range?: Band; limit?: number; startedAt: number | null; now?: number },
): SelfMemory | null {
  if (l.mem == null) return null;
  const mem = l.mem;
  const own = ownOf(mem, l.mem_own);
  const last = theLast(o.over);
  const seen = bandPeak(o.range);
  const peak = seen != null ? Math.max(seen, mem) : undefined;
  const scale = Math.max(peak ?? l.mem_peak ?? 0, o.limit ?? 0, mem);
  const byLimit = o.limit != null && o.limit >= scale;
  const pct = share(mem, scale);
  const sinceStart = l.mem_peak == null ? '' : `${bytes(l.mem_peak)} ${since(o.startedAt, o.now)}`;
  const peaks = peak != null ? `peak ${bytes(peak)} in ${last}${sinceStart ? `, ${sinceStart}` : ''}` : sinceStart && `peak ${sinceStart}`;
  const figures = [`${bytes(mem)} now`, peaks].filter(Boolean).join(' · ');
  // The bar's label has the processes' own part on its figure, as a line's does.
  const labelled = [nowSaid(mem, own), peaks].filter(Boolean).join(' · ');
  const sentence = byLimit
    ? `It uses ${quarters(pct).toLowerCase()} of its ${bytes(o.limit)} limit.`
    : peak == null
      ? `No history in ${last} yet.`
      : pct >= 99.5
        ? `It is at its peak for ${last}.`
        : `It uses ${quarters(pct).toLowerCase()} of its peak in ${last}.`;
  const whole = byLimit ? `its ${bytes(o.limit)} limit` : peak != null ? `its peak in ${last}` : 'its peak since it started';
  return {
    sentence, figures, pct,
    behind: share(l.mem_peak, scale),
    tick: o.limit != null ? share(o.limit, scale) : undefined,
    own: own == null ? undefined : share(own, scale),
    ownSaid: own == null ? undefined : `${bytes(own)} of the ${bytes(mem)} is the processes' own memory; the rest is ${REST}.`,
    hot: o.limit != null && isHot(share(mem, o.limit)),
    label: `${labelled}; full width is ${whole}`,
  };
}

const WHAT = { memory: 'memory', cpu: 'CPU', disk: 'disk' } as const;
/** Words as a sentence lists them: "a, b and c". */
export const list = (words: string[]) => (words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);

/**
 * A VM's page in one sentence, worst news first: that it has stopped answering, else what it needs
 * more of, else what is past three quarters, else what it has too much of, else that it fits.
 * `hints` is empty until history arrives; a verdict from them says the range they judged.
 */
export function vmHeadline(vm: VmLive, hints: Hint[], over: RangeKey): string {
  const name = vm.instance.name;
  if (vm.instance.status !== 'Running') return `${name} is ${vm.instance.status.toLowerCase()}.`;
  // Lima says it's running but it doesn't answer: readings from before the silence can't say it fits.
  if (vm.stalledSince != null) return `${name} isn't answering.`;
  const of = (verdict: Hint['verdict']) => hints.filter((h) => h.verdict === verdict).map((h) => WHAT[h.dimension]);
  const judged = `, judging by ${theLast(over)}.`;
  const grow = of('grow');
  if (grow.length) return `${name} needs more ${list(grow)}${judged}`;
  const g = gauges(vm);
  const tight = [g.memory.hot && 'memory', g.disk.hot && 'disk'].filter((w): w is string => !!w);
  if (tight.length) return `${name} fits, but its ${list(tight)} ${tight.length === 1 ? 'is' : 'are'} past three quarters.`;
  const shrink = of('shrink');
  if (shrink.length) return `${name} has more ${list(shrink)} than it uses${judged}`;
  return hints.length ? `${name} fits its allocation${judged}` : `${name} is running.`;
}

/** How long work waited on CPU and memory at worst in the range (PSI "some", ‰), in a sentence. */
export function pressureSentence(summary: Record<string, Summary> | null, over: RangeKey): string {
  if (!summary) return 'Collecting history…';
  const [cpu, mem] = [summary.psi_cpu_some?.max ?? 0, summary.psi_mem_some?.max ?? 0];
  if (cpu < 10 && mem < 10) return `Nothing waited long for CPU or memory in ${theLast(over)}.`;
  const parts = [cpu >= 10 && `on CPU up to ${permille(cpu)}`, mem >= 10 && `on memory up to ${permille(mem)}`].filter(Boolean);
  // "of the time" once, after the first: "on CPU up to 3.0 % of the time, and on memory up to 25.0 %."
  const [first, ...rest] = parts;
  return `In ${theLast(over)}, work waited ${first} of the time${rest.map((p) => `, and ${p}`).join('')}.`;
}

/** How a VM's containers are grouped, said once: "13 containers, all in atlas." */
export function containersSentence(containers: { composeProject?: string }[]): string {
  const n = containers.length;
  if (n === 0) return 'No containers.';
  const count = `${countWord(n)} ${n === 1 ? 'container' : 'containers'}`;
  // A guest names its projects: spelt out, so one can't hide or turn round the rest of the sentence.
  const projects = [...new Set(containers.map((c) => c.composeProject).filter((p): p is string => !!p))].map(visible);
  const inProjects = containers.filter((c) => c.composeProject).length;
  if (projects.length === 0) return `${count}.`;
  if (projects.length === 1 && inProjects === n) return n === 1 ? `${count}, in ${projects[0]}.` : `${count}, all in ${projects[0]}.`;
  if (projects.length === 1) return `${count}, ${inProjects} of them in ${projects[0]}.`;
  return `${count}, in ${projects.length} compose projects.`;
}

/** Under a compose project's name: "three running, one exited". */
export function projectSaid({ running, exited }: { running: number; exited: number }): string {
  const up = running === 0 ? 'none running' : `${countWord(running).toLowerCase()} running`;
  return exited === 0 ? up : `${up}, ${countWord(exited).toLowerCase()} exited`;
}

type Listed = { name: string; state: string; composeProject?: string; composeService?: string };

/** What one VM runs, to follow its name: "runs 12, all in atlas, and one has exited." */
export function runsSentence(containers: Listed[]): string {
  const up = containers.filter((c) => c.state === 'running');
  const down = containers.length - up.length;
  const exited = down === 0 ? '' : `${down === 1 ? 'one has' : `${countWord(down).toLowerCase()} have`} exited`;
  if (up.length === 0) return down === 0 ? 'runs nothing.' : `runs nothing; ${exited}.`;
  const projects = [...new Set(up.map((c) => c.composeProject))];
  const only = projects.length === 1 && projects[0] ? visible(projects[0]) : '';
  const where = only ? (up.length === 1 ? `, in ${only}` : `, all in ${only}`) : '';
  return `runs ${countWord(up.length).toLowerCase()}${where}${exited ? `, and ${exited}` : ''}.`;
}

/** The Containers view's headline. */
export function containersHeadline(rows: { c: Listed }[]): string {
  const n = rows.length;
  if (n === 0) return 'No containers in any running VM.';
  const up = rows.filter((r) => r.c.state === 'running').length;
  if (up === n) return n === 1 ? 'The one container is running.' : `All ${n} containers are running.`;
  return `${up} of ${n} containers are running.`;
}

/** Which ones aren't running, by name while they're few. */
export function exitedSentence(rows: { vm: string; c: Listed }[]): string {
  const down = rows.filter((r) => r.c.state !== 'running');
  if (down.length === 0) return '';
  if (down.length > 3) return `${countWord(down.length)} are not running.`;
  const named = down.map((r) => `${visible(r.c.composeService ?? r.c.name)} in ${r.vm}`);
  return `${down.length === 1 ? 'One is' : `${countWord(down.length)} are`} not running: ${list(named)}.`;
}

// The Images and Volumes views: what no container uses, said as counts. An image's size counts
// layers it shares with others, so image sizes are never added up here; only what `system df`
// says each holds alone is (and that only once measured).

type Store = 'image' | 'volume';
const lower = (n: number) => countWord(n).toLowerCase();
const plural = (n: number, noun: string) => `${noun}${n === 1 ? '' : 's'}`;

/**
 * The headline: how many of the listed images or volumes no container uses. `used` is unknown
 * (undefined) until measured, for volumes; then it says how many there are, and where.
 */
export function unusedHeadline(noun: Store, items: { used?: boolean }[], vms: string[]): string {
  const n = items.length;
  if (n === 0) return `No ${noun}s in any running VM.`;
  if (items.some((i) => i.used == null)) {
    const where = vms.length === 1 ? `${vms[0]} holds` : `${countWord(vms.length)} VMs hold`;
    return `${where} ${n > 12 ? n : lower(n)} ${plural(n, noun)}.`;
  }
  const unused = items.filter((i) => !i.used).length;
  if (unused === 0) return n === 1 ? `The one ${noun} is in use.` : `All ${n} ${noun}s are in use.`;
  if (unused === n) return n === 1 ? `The one ${noun} isn't used by any container.` : `None of the ${n} ${noun}s is used by a container.`;
  return `${countWord(unused)} of ${n} ${noun}s ${unused === 1 ? "isn't" : "aren't"} used by any container.`;
}

/** What one VM holds, to follow its name: "holds 14 images; three aren't used." */
export function holdsSentence(noun: Store, n: number, unused?: number): string {
  const count = `${n > 12 ? n : lower(n)} ${plural(n, noun)}`;
  if (n === 0) return `holds no ${noun}s.`;
  if (unused == null) return `holds ${count}.`;
  if (unused === 0) return n === 1 ? `holds one ${noun}, in use.` : `holds ${count}, all in use.`;
  if (unused === n) return n === 1 ? `holds one ${noun}, unused.` : `holds ${count}, none of them in use.`;
  return `holds ${count}; ${lower(unused)} ${unused === 1 ? "isn't" : "aren't"} used.`;
}

/**
 * The sentences under the headline: whose disk is past three quarters (of the VMs with something
 * unused), how many unused images are dangling, and what removing the unused would free.
 */
export function unusedLede(o: { hot: string[]; dangling?: number; freeable?: number; atLeast?: boolean }): string {
  const parts: string[] = [];
  if (o.hot.length) {
    const whose = list(o.hot.map((vm) => `${vm}'s`));
    parts.push(`${whose} ${o.hot.length === 1 ? 'disk is' : 'disks are'} past three quarters.`);
  }
  const d = o.dangling ?? 0;
  if (d > 0) parts.push(`${d === 1 ? 'One unused image is' : `${countWord(d)} unused images are`} dangling: untagged, left behind when a newer build or pull took the tag.`);
  if (o.freeable != null && o.freeable > 0) {
    parts.push(`Removing the unused ones would free ${o.atLeast ? 'at least ' : ''}${bytes(o.freeable)}.`);
  }
  return parts.join(' ');
}

/** On vz, the start of what's said under a VM's memory chart. */
const VZ_BACKED = "On vz, guest memory is only backed as it's touched, and isn't given back when the guest frees it";

/**
 * Below this much more than its guest needs, what a VM costs the computer is mostly the hypervisor's
 * own and Lima's processes (both in `host_rss`), which a restart doesn't give back.
 */
const RESTART_FLOOR = 1024 ** 3;

/** Where a history's charts would be, while it can't be read. */
export const HISTORY_UNREAD = "The history couldn't be read.";
/** Above those last read, while a refresh of them fails. */
export const LATEST_UNREAD = "The latest history couldn't be read, so the charts may be behind.";

/**
 * Under a vz VM's memory chart: what it costs the computer (`hostRss`, its footprint and Lima's
 * processes') and, where its guest needs less (`needed`, its total less what it says is available),
 * what that is; and where it's 1 GiB or more less, that a restart gives most of the rest back. Nothing
 * else does: Lima never inflates the balloon, and Apple's offers no free page reporting.
 */
export function vzMemoryNote(hostRss: number, needed: number | undefined): string {
  const costs = `${VZ_BACKED}: right now this VM costs your computer ${bytes(hostRss)} of RAM`;
  if (needed == null || needed >= hostRss) return `${costs}.`;
  const restart = hostRss - needed >= RESTART_FLOOR ? ' Restarting the VM gives back most of the rest.' : '';
  return `${costs}, and its guest needs ${bytes(needed)}.${restart}`;
}

/** Below these, what a VM holds beyond its guest's need is its cache and a moment's growth: not worth a restart. */
const RESTART_FACTOR = 2;
const RESTART_SPARE = 4 * 1024 ** 3;

/**
 * On the overview, under what a vz VM costs the computer: how much more it holds than its guest needs,
 * and that a restart frees it ("40.0 GiB more than it needs: restart to free it"), only where it holds
 * at least twice its need and 4 GiB more; '' otherwise, without either reading, or on another VM type,
 * where why only a restart frees it (vz's balloon, never inflated) isn't known to hold.
 */
export function restartNote(vmType: string | undefined, hostRss: number | undefined, needed: number | undefined): string {
  if (vmType !== 'vz' || hostRss == null || needed == null) return '';
  const spare = hostRss - needed;
  if (hostRss < RESTART_FACTOR * needed || spare < RESTART_SPARE) return '';
  return `${bytes(spare)} more than it needs: restart to free it`;
}

const UNSAVED_WHY: Record<UnsavedWhy, string> = {
  diskFull: 'The disk is full',
  locked: 'Another program is using the history file',
  notWritable: "The history file can't be written to",
  damaged: 'The history file is damaged',
  other: '',
};

/** A time of day, with its day when that isn't today. */
function moment(at: number, now: number): string {
  const time = clock(at, Infinity);
  return day(at) === day(now) ? time : `${day(at)} at ${time}`;
}

/** That the history was damaged and a new one started; what it's kept as follows it. */
export function startedAgainSaid(at: number, now: number): string {
  const on = day(at) === day(now) ? 'at' : 'on';
  return `The history file was damaged, so a new one was started ${on} ${moment(at, now)}. The old one is kept as`;
}

/** That the history can't be saved: `what`, why and since when; and `risk`, what quitting now would lose and what to do. */
export function unsavedSaid(u: Unsaved, now: number): { what: string; risk: string } {
  const since = moment(u.since, now);
  const why = UNSAVED_WHY[u.why];
  const [first, rest] = u.closed
    ? ['history', `from before ${since} can't be shown, and readings since aren't being saved.`]
    : ['readings', `since ${since} aren't being saved.`];
  const [gone, lost] = u.dropped ? ['The oldest are already lost. ', 'the rest will be too'] : ['', "they'll be lost"];
  return {
    what: why ? `${why}, so ${first} ${rest}` : `${first[0].toUpperCase()}${first.slice(1)} ${rest}`,
    risk: gone + (u.why === 'diskFull' ? `Free some space before you quit the app, or ${lost}.` : `If you quit the app now, ${lost}.`),
  };
}
