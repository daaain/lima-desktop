import { describe, expect, it } from 'vitest';
import {
  bandPeak, bandRise, containersHeadline, containersSentence, countWord, projectSaid, exitedSentence, startedAgainSaid, fullWindow, holdsSentence, intervalPhrase, ownLimit, pressureSentence, rowMemory, unsavedSaid,
  restartNote, runsSentence, stretchSaid, sketchCard, sketchLabel, shareCard, shareLabel, bandAverage, averageSaid, chartName, chartSummary, momentSaid, readingSaid, containersPart, partSaid, partsLabel, memoryFlags, memoryTip, cpuTip, fleetHeadline, hostBar, hostRamSentence, quarters, selfMemory, vzMemoryNote, share, shareChart, sketch, unusedHeadline, unusedLede, vmHeadline, vmSentence, vmHeadMemory, stalledSaid,
} from './almanac';
import type { Latest, Unsaved, UnsavedWhy } from './api';
import type { Hint } from './rightsize';
import { container, vm } from './testing';
import { bytes, cores } from './format';

const GiB = 1024 ** 3;
const running = (name: string, memUsed: number, extra: Record<string, number> = {}) => ({
  ...vm({ name, memory: 8 * GiB }),
  latest: { mem_used: memUsed * GiB, mem_total: 8 * GiB, ...extra },
});

describe('quarters', () => {
  it('names the quarter a share has passed', () => {
    expect(quarters(6)).toBe('Less than a quarter');
    expect(quarters(25)).toBe('Less than a quarter');
    expect(quarters(34)).toBe('More than a quarter');
    expect(quarters(51)).toBe('More than half');
    expect(quarters(75)).toBe('More than half');
    expect(quarters(85)).toBe('More than three quarters');
  });
});

describe('intervalPhrase', () => {
  it('says a second as a word, more in digits (it is never the first word)', () => {
    expect(intervalPhrase(1)).toBe('every second');
    expect(intervalPhrase(5)).toBe('every 5 seconds');
    expect(intervalPhrase(60)).toBe('every minute');
  });
});

describe('share', () => {
  it('is 0 without a reading or a whole, and never over 100', () => {
    expect(share(undefined, 10)).toBe(0);
    expect(share(5, 0)).toBe(0);
    expect(share(20, 10)).toBe(100);
    expect(share(1, 4)).toBe(25);
  });
});

describe('fleetHeadline', () => {
  it('says when nothing runs or nothing is tight', () => {
    expect(fleetHeadline([])).toBe('No VM is running.');
    expect(fleetHeadline([running('a', 2), running('b', 3)])).toBe('Every running VM has room to spare.');
    expect(fleetHeadline([running('a', 2)])).toBe('The running VM has room to spare.');
  });
  it('counts the VMs past three quarters, and of what', () => {
    expect(fleetHeadline([running('a', 7), running('b', 3)])).toBe('One VM is past three quarters of its memory.');
    expect(fleetHeadline([running('a', 7), running('b', 6.5)])).toBe('Two VMs are past three quarters of their memory.');
    const fullDisk = running('c', 1, { store_used: 90, store_size: 100 });
    expect(fleetHeadline([fullDisk])).toBe('One VM is past three quarters of its disk.');
    expect(fleetHeadline([fullDisk, running('a', 7)])).toBe('Two VMs are past three quarters of their memory or disk.');
  });
});

describe('fleetHeadline while a VM is stalled', () => {
  const stalled = (name: string, memUsed: number) => ({ ...running(name, memUsed), stalledSince: 1_000 });
  it("names a VM that isn't answering before anything else", () => {
    expect(fleetHeadline([stalled('ember', 1), running('a', 7)])).toBe("ember isn't answering.");
    expect(fleetHeadline([stalled('ember', 1), stalled('harbor', 2)])).toBe("Two VMs aren't answering.");
  });
  it("doesn't count a stalled VM's last reading as room to spare", () => {
    expect(fleetHeadline([stalled('ember', 1)])).toBe("ember isn't answering.");
  });
});

describe('vmSentence', () => {
  it("says a stalled VM isn't answering, and that its figures are from before", () => {
    const v = { ...running('ember', 1), stalledSince: Date.UTC(2026, 10, 10, 14, 26) };
    expect(vmSentence(v, '24h', 0, Date.UTC(2026, 10, 10, 14, 30))).toBe(
      "It hasn't answered for 4 min, though Lima still says it's running. Its figures are from before.",
    );
  });

  it('leads with memory in quarters', () => {
    expect(vmSentence(running('a', 1), '24h')).toBe('Less than a quarter of its memory is in use.');
  });
  it('adds a full disk, OOM kills in the range and exited containers', () => {
    const v = { ...running('a', 7, { store_used: 80, store_size: 100, oom_kills: 5 }), containers: [container({ state: 'exited' })] };
    expect(vmSentence(v, '6h', 2)).toBe(
      'More than three quarters of its memory is in use. Its disk is past three quarters too. Two processes were killed for lack of memory in the last 6 h. One container has exited.',
    );
    expect(vmSentence(running('a', 1), '1h', 1)).toBe('Less than a quarter of its memory is in use. One process was killed for lack of memory in the last hour.');
  });
  it('says nothing of kills before the range, or until its history says', () => {
    const v = running('a', 1, { oom_kills: 3 });
    expect(vmSentence(v, '15m', 0)).toBe('Less than a quarter of its memory is in use.');
    expect(vmSentence(v, '15m')).toBe('Less than a quarter of its memory is in use.');
  });
  it('says when there is no reading', () => {
    expect(vmSentence(vm({ name: 'a' }), '24h')).toBe('No memory reading yet.');
  });
});

describe('bandRise', () => {
  const b = (min: (number | null)[], max: (number | null)[]) => ({ min, max, avg: max });
  it("is how far a counter went up in the band: the range's OOM kills", () => {
    expect(bandRise(b([3, 3, null, 4], [3, 4, null, 5]))).toBe(2);
    expect(bandRise(b([3], [3]))).toBe(0);
  });
  it('is unknown without samples', () => {
    expect(bandRise(b([null], [null]))).toBeUndefined();
    expect(bandRise(undefined)).toBeUndefined();
  });
});

describe('countWord', () => {
  it('spells small counts', () => {
    expect(countWord(1)).toBe('One');
    expect(countWord(8)).toBe('Eight');
    expect(countWord(13)).toBe('13');
  });
});

describe('hostBar', () => {
  it('gives each VM a block as wide as its allocation, running and largest first', () => {
    const bar = hostBar([{ name: 'small', used: 1, allocated: 10 }, { name: 'off', used: 5 }, { name: 'big', used: 15, allocated: 20 }], 100);
    expect(bar.blocks.map((b) => b.name)).toEqual(['big', 'small', 'off']);
    expect(bar.blocks[0]).toMatchObject({ x: 0, w: 20, fill: 75 });
    expect(bar.blocks[1]).toMatchObject({ x: 20, w: 10, fill: 10 });
    // Not running: only what it uses, all of it solid.
    expect(bar.blocks[2]).toMatchObject({ x: 30, w: 5, fill: 100 });
    expect(bar).toMatchObject({ used: 21, allocated: 30, scale: 100 });
  });
  it('scales to the holdings when they are more than the host has, or the host is unknown', () => {
    expect(hostBar([{ name: 'a', used: 1, allocated: 12 }, { name: 'b', used: 1, allocated: 12 }], 16).scale).toBe(24);
    expect(hostBar([{ name: 'a', used: 1, allocated: 8 }]).blocks[0].w).toBe(100);
  });
  it('leaves out a VM that holds nothing', () => {
    expect(hostBar([{ name: 'a', used: 0 }], 10).blocks).toEqual([]);
  });
});

describe('fullWindow', () => {
  const b = (xs: (number | null)[]) => ({ min: xs, max: xs, avg: xs });
  it('pads a short history so its columns sit at their time, at full-window width', () => {
    // 10 buckets of 10 over [0, 100): samples only in buckets 6 and 7.
    const s = fullWindow({ sampleSecs: 60, ts: [60, 70], metrics: { mem: b([5, 6]) } }, 0, 100, 10);
    expect(s.ts).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90]);
    expect(s.metrics.mem.avg).toEqual([null, null, null, null, null, null, 5, 6, null, null]);
    expect(sketch(s.metrics.mem, 10)?.columns.length).toBe(10);
  });
  it('leaves a full or empty one alone', () => {
    const full = { sampleSecs: 60, ts: [0, 50], metrics: { mem: b([1, 2]) } };
    expect(fullWindow(full, 0, 100, 2)).toBe(full);
    const empty = { sampleSecs: 60, ts: [], metrics: {} };
    expect(fullWindow(empty, 0, 100, 10)).toBe(empty);
  });
});

describe('sketch', () => {
  const b = { min: [1, 1, 5, null], max: [2, 2, 9, null], avg: [2, 2, 8, null] };
  it('is nothing without samples or a scale', () => {
    expect(sketch(undefined, 10)).toBeNull();
    expect(sketch(b, 0)).toBeNull();
    expect(sketch({ min: [null], max: [null], avg: [null] }, 10)).toBeNull();
  });
  it('gives columns over time and the maximum', () => {
    const s = sketch(b, 10)!;
    expect(s).toEqual({ columns: [20, 20, 80, null], max: 90 });
  });
});

describe('stretchSaid', () => {
  // In local time, as it is said: built from local parts, so the tests hold in any time zone.
  const at = new Date(2026, 10, 10, 13, 32).getTime();
  const min = 60_000;
  it("says a column's stretch of time, from its start", () => {
    expect(stretchSaid(at, 14.4 * min, '24h')).toBe('13:32–13:46');
  });
  it('says seconds where a column is shorter than two minutes', () => {
    expect(stretchSaid(at, 36_000, '1h')).toBe('13:32:00–13:32:36');
  });
  it('says the day past a day, and the end day only where it differs', () => {
    expect(stretchSaid(at, 101 * min, '7d')).toBe('10 Nov 13:32–15:13');
    expect(stretchSaid(new Date(2026, 10, 10, 23, 30).getTime(), 7.2 * 60 * min, '30d')).toBe('10 Nov 23:30–11 Nov 06:42');
  });
  it('is nothing without a time', () => {
    expect(stretchSaid(undefined, min, '1h')).toBe('');
  });
});

describe('sketchCard', () => {
  const GiB = 1024 ** 3;
  const card = (avg: number | null, max: number | null) =>
    sketchCard({ label: 'Memory', stretch: '13:32–13:46', avg, max, peak: 3.1 * GiB, over: '24h', say: (v) => bytes(v), of: 'of 7.8 GiB', column: '14 min' });
  it("says the column's stretch, its average and highest, and what the grey and the dashes are", () => {
    const t = card(2.4 * GiB, 2.9 * GiB);
    expect([t.title, t.figure]).toEqual(['Memory, 13:32–13:46', 'of 7.8 GiB']);
    expect(t.rows.map((r) => [r.name, r.value, r.swatch])).toEqual([
      ['Average in these 14 min', '2.4 GiB', 'solid'],
      ['Highest in these 14 min', '2.9 GiB', undefined],
      ['Peak in the last 24 h', '3.1 GiB', 'ground'],
    ]);
    expect(t.rows[2].sub).toBe('the grey behind the columns');
    expect(t.foot).toBe('The dashed line is its full scale.');
  });
  it('leaves out a highest that says no more than the average', () => {
    expect(card(2.4 * GiB, 2.42 * GiB).rows.map((r) => r.name)).toEqual(['Average in these 14 min', 'Peak in the last 24 h']);
  });
  it('says when the stretch has no readings', () => {
    expect(card(null, null).rows.map((r) => r.name)).toEqual(['No readings in these 14 min', 'Peak in the last 24 h']);
  });
});

describe('what a chart says without being seen', () => {
  const GiB = 1024 ** 3;
  const min = 60_000;
  const at = new Date(2026, 10, 10, 13, 32).getTime();
  const flat = (...xs: (number | null)[]) => ({ min: xs, avg: xs, max: xs });
  const mem = { min: [1 * GiB, null, 2 * GiB], avg: [1.2 * GiB, null, 3 * GiB], max: [3.9 * GiB, null, 3.1 * GiB] };
  const say = (v: number) => bytes(v);

  it('averages the stretches that have readings', () => {
    expect(bandAverage(flat(1, null, 3))).toBe(2);
    expect(bandAverage(flat(null))).toBeUndefined();
    expect(bandAverage(undefined)).toBeUndefined();
  });

  it("a chart above a bar gives the range's average and highest, against its scale", () => {
    expect(sketchLabel({ label: 'Memory', over: '1h', band: mem, say, of: 'of 7.8 GiB' }))
      .toBe('Memory, the last hour: 2.1 GiB on average, 3.9 GiB at its highest, of 7.8 GiB');
  });
  it("leaves out a peak that's said beside it, and says one figure once", () => {
    expect(sketchLabel({ label: 'Memory', over: '1h', band: mem, say, of: 'of 7.8 GiB', peakBeside: true }))
      .toBe('Memory, the last hour: 2.1 GiB on average, of 7.8 GiB');
    expect(sketchLabel({ label: 'Disk', over: '24h', band: flat(GiB, GiB), say, of: 'of 59.9 GiB' }))
      .toBe('Disk, the last 24 h: 1.0 GiB on average and at its highest, of 59.9 GiB');
  });
  it("a container's memory chart gives its average, whose it is and the VM's memory", () => {
    expect(shareLabel({ over: '24h', who: 'this container', me: mem, vmMemory: 48 * GiB }))
      .toBe("Memory, the last 24 h: this container 2.1 GiB on average, of the VM's 48.0 GiB");
    expect(shareLabel({ over: '24h', who: 'this project', me: flat(null), vmMemory: 48 * GiB }))
      .toBe('Memory, the last 24 h: no readings of this project');
  });

  it('a full chart is named for what it measures, whose, and over what', () => {
    expect(chartName({ label: 'Block I/O', whose: 'harbor-app-1', over: '6h' })).toBe('Block I/O chart, harbor-app-1, the last 6 h');
  });

  it('a moment is a time, with seconds where they tell two apart, and its day past a day', () => {
    expect(momentSaid(at, 3 * min, '24h')).toBe('13:32');
    expect(momentSaid(at, 6_000, '1h')).toBe('13:32:00');
    expect(momentSaid(at, 17 * min, '7d')).toBe('10 Nov 13:32');
  });

  const ts = [at, at + 3 * min, at + 6 * min];
  const series = { sampleSecs: 60, ts, metrics: { mem_used: mem, host_rss: flat(4 * GiB, null, null), psi: flat(5, null, 8), none: flat(null, null, null) } };
  const summary = (o: Partial<Parameters<typeof chartSummary>[0]> = {}) =>
    chartSummary({ series, over: '24h', lines: [{ key: 'mem_used', label: 'used in the guest' }], say, markers: [], ...o });
  it('sums up each line: its latest, its average, and its highest with when it was', () => {
    expect(summary({ ceiling: 8 * GiB, lines: [{ key: 'mem_used', label: 'used in the guest' }, { key: 'host_rss', label: 'RAM on your computer' }] })).toBe(
      'used in the guest: latest 3.0 GiB, 2.1 GiB on average, 3.9 GiB at its highest (13:32). ' +
      'RAM on your computer: latest 4.0 GiB, 4.0 GiB on average and at its highest. allocated: 8.0 GiB.',
    );
  });
  it('gives the figures as the chart plots them, says a line with no readings, and leaves out one never measured', () => {
    expect(summary({ say: (v) => `${v.toFixed(1)} %`, lines: [{ key: 'psi', label: 'cpu', scale: 0.1 }, { key: 'none', label: 'all' }, { key: 'missing', label: 'x' }] }))
      .toBe('cpu: latest 0.8 %, 0.7 % on average, 0.8 % at its highest (13:38). all: no readings.');
    expect(summary({ series: null })).toBe('');
    expect(summary({ series: { sampleSecs: 0, ts: [], metrics: {} }, ceiling: GiB })).toBe('');
  });
  it("counts what's marked on it, in the time it covers", () => {
    const oom = { ts: at + 1 * min, label: 'OOM node' };
    const stall = { ts: at + 3 * min, until: at + 5 * min, label: 'stalled' };
    expect(summary({ markers: [oom] })).toMatch(/ Marked on it: OOM node \(13:33\)\.$/);
    expect(summary({ markers: [stall, oom] })).toMatch(/ 2 marked on it, the latest stalled \(13:35\)\.$/);
    expect(summary({ markers: [{ ts: at - 60 * min, label: 'OOM node' }] })).not.toMatch(/arked/);
  });

  it("a moment's reading says when, each line's value, and what's marked on it", () => {
    const lines = [{ label: 'used', value: '3.0 GiB' }, { label: 'peak (cgroup)', value: null }];
    expect(readingSaid({ when: '13:32', lines, marks: [] })).toBe('13:32: used 3.0 GiB, peak (cgroup) no reading');
    expect(readingSaid({ when: '13:32', end: 'latest', lines: lines.slice(0, 1), marks: ['OOM node', 'OOM node', 'stalled'] }))
      .toBe('Latest, 13:32: used 3.0 GiB; OOM node; stalled');
    expect(readingSaid({ when: '13:32', lines: [{ label: 'used', value: '3.0 GiB', highest: '6.0 GiB' }], marks: [] })).toBe('13:32: used 3.0 GiB, up to 6.0 GiB, its highest');
    expect(readingSaid({ when: '13:32', lines: [{ label: 'used', value: '6.0 GiB', highest: '6.0 GiB' }], marks: [] })).toBe('13:32: used 6.0 GiB');
    expect(readingSaid({ when: '13:32', end: 'earliest', lines: lines.slice(0, 1), marks: [] })).toBe('Earliest, 13:32: used 3.0 GiB');
  });
});

describe('averageSaid', () => {
  const said = (v: number) => `${v.toFixed(1)} cores`;
  it('has the highest beside the average, where the two read differently', () => {
    expect(averageSaid(2.3, 2.4, said)).toBe('2.3 cores, up to 2.4 cores');
    expect(averageSaid(2.31, 2.34, said)).toBe('2.3 cores');
  });
  it('is the average alone at no moment, and a dash without one', () => {
    expect(averageSaid(2.3, null, said)).toBe('2.3 cores');
    expect(averageSaid(null, 2.4, said)).toBe('–');
  });
});

describe('vmHeadline', () => {
  const hint = (dimension: Hint['dimension'], verdict: Hint['verdict']): Hint => ({ dimension, verdict, reason: '' });
  const ok = [hint('memory', 'ok'), hint('cpu', 'ok'), hint('disk', 'ok')];
  it('says a VM that is not running is just that', () => {
    expect(vmHeadline(vm({ name: 'a', status: 'Stopped' }), [], '24h')).toBe('a is stopped.');
  });
  it('leads with what it needs more of', () => {
    expect(vmHeadline(running('a', 7), [hint('memory', 'grow'), hint('cpu', 'grow'), hint('disk', 'ok')], '6h')).toBe(
      'a needs more memory and CPU, judging by the last 6 h.',
    );
  });
  it('then what is past three quarters, then what is too much, then that it fits', () => {
    expect(vmHeadline(running('a', 7), ok, '24h')).toBe('a fits, but its memory is past three quarters.');
    expect(vmHeadline(running('a', 7, { store_used: 9, store_size: 10 }), ok, '24h')).toBe('a fits, but its memory and disk are past three quarters.');
    expect(vmHeadline(running('a', 1), [hint('memory', 'shrink'), hint('cpu', 'ok')], '30d')).toBe('a has more memory than it uses, judging by the last 30 days.');
    expect(vmHeadline(running('a', 1), ok, '1h')).toBe('a fits its allocation, judging by the last hour.');
    expect(vmHeadline(running('a', 1), ok, '15m')).toBe('a fits its allocation, judging by the last 15 min.');
    expect(vmHeadline(running('a', 1), [], '24h')).toBe('a is running.');
  });
  it('says first that a running VM has stopped answering, whatever else it needs', () => {
    const stalled = { ...running('a', 7), stalledSince: 1_000 };
    expect(vmHeadline(stalled, [hint('memory', 'grow')], '24h')).toBe("a isn't answering.");
    expect(vmHeadline(stalled, [], '24h')).toBe("a isn't answering.");
    expect(vmHeadline({ ...running('a', 1), stalledSince: null }, ok, '24h')).toBe('a fits its allocation, judging by the last 24 h.');
  });
});

describe('containersSentence', () => {
  const c = (composeProject?: string) => ({ composeProject });
  it('counts them and says how they are grouped', () => {
    expect(containersSentence([])).toBe('No containers.');
    expect(containersSentence([c()])).toBe('One container.');
    expect(containersSentence([c('shop')])).toBe('One container, in shop.');
    expect(containersSentence([c('shop'), c('shop')])).toBe('Two containers, all in shop.');
    expect(containersSentence([c('shop'), c('shop'), c()])).toBe('Three containers, 2 of them in shop.');
    expect(containersSentence([c('shop'), c('blog')])).toBe('Two containers, in 2 compose projects.');
  });
  it("spells out what in a project's name would hide or turn round the sentence", () => {
    // A guest names its compose project: an override in it would reverse the rest of the headline.
    expect(containersSentence([c('web\u202Eexe.gpj'), c('web\u202Eexe.gpj')])).toBe('Two containers, all in web⟨U+202E⟩exe.gpj.');
    expect(containersSentence([c('web\u202E'), c()])).toBe('Two containers, 1 of them in web⟨U+202E⟩.');
  });
});

describe('projectSaid', () => {
  it("says how many of a compose project's containers run, and how many have exited", () => {
    expect(projectSaid({ running: 1, exited: 0 })).toBe('one running');
    expect(projectSaid({ running: 12, exited: 0 })).toBe('twelve running');
    expect(projectSaid({ running: 3, exited: 1 })).toBe('three running, one exited');
    expect(projectSaid({ running: 0, exited: 2 })).toBe('none running, two exited');
  });
});

describe('the Containers view in sentences', () => {
  const c = (name: string, state = 'running', composeProject?: string) => ({ name, state, composeProject });
  it("spells out what in a project's name would hide or turn round the sentence", () => {
    expect(runsSentence([c('a', 'running', 'web\u202Eexe.gpj'), c('b', 'running', 'web\u202Eexe.gpj')])).toBe('runs two, all in web⟨U+202E⟩exe.gpj.');
    expect(runsSentence([c('a', 'running', 'x\u200B')])).toBe('runs one, in x⟨U+200B⟩.');
  });
  it('says what a VM runs', () => {
    expect(runsSentence([])).toBe('runs nothing.');
    expect(runsSentence([c('a', 'exited')])).toBe('runs nothing; one has exited.');
    expect(runsSentence([c('a')])).toBe('runs one.');
    expect(runsSentence([c('a', 'running', 'shop'), c('b', 'running', 'shop'), c('d', 'exited')])).toBe('runs two, all in shop, and one has exited.');
    expect(runsSentence([c('a', 'running', 'shop'), c('b')])).toBe('runs two.');
  });
  it('counts the running ones in the headline', () => {
    expect(containersHeadline([])).toBe('No containers in any running VM.');
    expect(containersHeadline([{ c: c('a') }, { c: c('b') }])).toBe('All 2 containers are running.');
    expect(containersHeadline([{ c: c('a') }, { c: c('b', 'exited') }])).toBe('1 of 2 containers are running.');
  });
  it('names the ones that are not, while they are few', () => {
    expect(exitedSentence([{ vm: 'x', c: c('a') }])).toBe('');
    expect(exitedSentence([{ vm: 'x', c: c('a', 'exited') }, { vm: 'y', c: c('b', 'created') }])).toBe('Two are not running: a in x and b in y.');
    const many = ['a', 'b', 'd', 'e'].map((n) => ({ vm: 'x', c: c(n, 'exited') }));
    expect(exitedSentence(many)).toBe('Four are not running.');
  });
});

describe('images and volumes', () => {
  const used = (n: number) => Array.from({ length: n }, () => ({ used: true }));
  const unused = (n: number) => Array.from({ length: n }, () => ({ used: false }));
  it('counts what no container uses in the headline', () => {
    expect(unusedHeadline('image', [], ['a'])).toBe('No images in any running VM.');
    expect(unusedHeadline('image', [...unused(7), ...used(16)], ['a', 'b'])).toBe("Seven of 23 images aren't used by any container.");
    expect(unusedHeadline('image', [...unused(1), ...used(22)], ['a'])).toBe("One of 23 images isn't used by any container.");
    expect(unusedHeadline('volume', used(12), ['a'])).toBe('All 12 volumes are in use.');
    expect(unusedHeadline('volume', used(1), ['a'])).toBe('The one volume is in use.');
    expect(unusedHeadline('volume', unused(3), ['a'])).toBe('None of the 3 volumes is used by a container.');
  });
  it('says how many and where while use is unknown (volumes, until measured)', () => {
    const unknown = [{}, {}, { used: true }];
    expect(unusedHeadline('volume', unknown, ['a', 'b', 'c', 'd'])).toBe('Four VMs hold three volumes.');
    expect(unusedHeadline('volume', unknown, ['atlas'])).toBe('atlas holds three volumes.');
    expect(unusedHeadline('volume', Array.from({ length: 13 }, () => ({})), ['a', 'b'])).toBe('Two VMs hold 13 volumes.');
  });
  it("says what one VM holds, after its name", () => {
    expect(holdsSentence('image', 0, 0)).toBe('holds no images.');
    expect(holdsSentence('image', 14, 3)).toBe("holds 14 images; three aren't used.");
    expect(holdsSentence('image', 4, 1)).toBe("holds four images; one isn't used.");
    expect(holdsSentence('image', 12, 0)).toBe('holds twelve images, all in use.');
    expect(holdsSentence('image', 1, 0)).toBe('holds one image, in use.');
    expect(holdsSentence('volume', 1, 1)).toBe('holds one volume, unused.');
    expect(holdsSentence('volume', 3, 3)).toBe('holds three volumes, none of them in use.');
    expect(holdsSentence('volume', 3)).toBe('holds three volumes.');
  });
  it('leads with full disks, then dangling images, then what removing would free', () => {
    expect(unusedLede({ hot: [] })).toBe('');
    expect(unusedLede({ hot: ['quill'], dangling: 3, freeable: 5.7 * GiB, atLeast: true })).toBe(
      "quill's disk is past three quarters. Three unused images are dangling: untagged, left behind when a newer build or pull took the tag. Removing the unused ones would free at least 5.7 GiB.",
    );
    expect(unusedLede({ hot: ['harbor', 'quill'], dangling: 1 })).toBe(
      "harbor's and quill's disks are past three quarters. One unused image is dangling: untagged, left behind when a newer build or pull took the tag.",
    );
    expect(unusedLede({ hot: [], freeable: 1024 ** 2 })).toBe('Removing the unused ones would free 1.0 MiB.');
    expect(unusedLede({ hot: [], freeable: 0 })).toBe('');
  });
});

describe("a container's memory", () => {
  const MiB = 1024 ** 2;
  const VM = 46.9 * GiB;
  const NOW = 1_000_000_000_000;
  const started = NOW / 1000 - 180; // 3 min ago
  const b = (max: (number | null)[]) => ({ min: max, max, avg: max });

  describe('ownLimit', () => {
    it('is a limit only when below the VM: an unlimited container reports the VM as its limit', () => {
      expect(ownLimit(GiB, VM)).toBe(GiB);
      expect(ownLimit(0, VM)).toBeUndefined();
      expect(ownLimit(undefined, VM)).toBeUndefined();
      expect(ownLimit(46.5 * GiB, VM)).toBeUndefined();
    });
  });

  describe('bandPeak', () => {
    it('is the most a band reached, or nothing without samples', () => {
      expect(bandPeak(b([1, null, 7, 3]))).toBe(7);
      expect(bandPeak(b([null, null]))).toBeUndefined();
      expect(bandPeak(undefined)).toBeUndefined();
    });
  });

  describe('rowMemory', () => {
    const restarted = { mem: 242.2 * MiB, mem_peak: 300.5 * MiB, mem_limit: VM };
    it("is drawn against the VM, its 24 h peak from history even when the cgroup's peak has reset", () => {
      const m = rowMemory(restarted, { vmMemory: VM, over: '24h', history: b([null, 30.3 * GiB, 18 * GiB, null, 240 * MiB]), startedAt: started, now: NOW });
      expect(m.scale).toBe(VM);
      expect(m.limit).toBeUndefined();
      expect(m.peak).toBe(30.3 * GiB);
      expect(m.pct).toBeCloseTo(0.504, 2);
      expect(m.behind).toBeCloseTo(0.626, 2);
      expect(m.tick).toBeCloseTo(64.6, 1);
      expect(m.hot).toBe(false);
      expect(m.of).toBe('of VM');
      expect(m.peakSaid).toBe('peak 30.3 GiB in 24 h');
      expect(m.label).toBe(
        "Memory 242.2 MiB now; peak 30.3 GiB in the last 24 h, 300.5 MiB since it started 3 min ago; full width is the VM's 46.9 GiB",
      );
    });
    it('is drawn against its own limit when it has one, in the warning colour past three quarters of it', () => {
      const m = rowMemory({ mem: 900 * MiB, mem_peak: 1000 * MiB, mem_limit: GiB }, { vmMemory: VM, over: '24h', history: b([950 * MiB]), startedAt: started, now: NOW });
      expect(m.scale).toBe(GiB);
      expect(m.limit).toBe(GiB);
      expect(m.hot).toBe(true);
      expect(m.of).toBe('of 1.0 GiB limit');
      expect(m.label).toMatch(/; full width is its 1\.0 GiB limit$/);
      expect(rowMemory({ mem: 500 * MiB, mem_limit: GiB }, { vmMemory: VM, over: '24h', startedAt: started, now: NOW }).hot).toBe(false);
    });
    it('falls back to the peak since it started until there is history, without claiming 24 h', () => {
      const m = rowMemory(restarted, { vmMemory: VM, over: '24h', history: b([null, null]), startedAt: started, now: NOW });
      expect(m.peak).toBe(300.5 * MiB);
      expect(m.peakSaid).toBe('peak 300.5 MiB');
      expect(m.label).toBe("Memory 242.2 MiB now; peak 300.5 MiB since it started 3 min ago; full width is the VM's 46.9 GiB");
    });
    it('never says a 24 h peak below what it uses now (history lags the live reading)', () => {
      expect(rowMemory(restarted, { vmMemory: VM, over: '24h', history: b([100 * MiB]), startedAt: started, now: NOW }).peak).toBe(242.2 * MiB);
    });
    it('leaves out when it started if that is unknown', () => {
      expect(rowMemory(restarted, { vmMemory: VM, over: '24h', history: b([GiB]), startedAt: null, now: NOW }).label).toMatch(/300\.5 MiB since it started;/);
    });
    it("draws the processes' own memory inside it, and says what the rest is", () => {
      const m = rowMemory({ mem: 6.7 * GiB, mem_own: 2 * GiB }, { vmMemory: VM, over: '30d', history: b([16 * GiB]), startedAt: started, now: NOW });
      expect(m.own).toBeCloseTo(4.26, 2);
      expect(m.label).toBe(
        "Memory 6.7 GiB now, 2.0 GiB of it the processes' own memory, the rest file cache and kernel memory, most of which the VM can reclaim; peak 16.0 GiB in the last 30 days; full width is the VM's 46.9 GiB",
      );
    });
    it("is drawn and said as before without a reading of the processes' own memory", () => {
      const m = rowMemory(restarted, { vmMemory: VM, over: '24h', history: b([GiB]), startedAt: started, now: NOW });
      expect(m.own).toBeUndefined();
      expect(m.label).toMatch(/^Memory 242\.2 MiB now; peak /);
    });
    it("never draws the processes' own memory past the figure (the two are read moments apart)", () => {
      const m = rowMemory({ mem: GiB, mem_own: 1.1 * GiB }, { vmMemory: VM, over: '24h', startedAt: started, now: NOW });
      expect(m.own).toBe(m.pct);
      expect(m.label).toMatch(/^Memory 1\.0 GiB now, 1\.0 GiB of it the processes' own memory, /);
    });
    it('says the range its peak is from', () => {
      const m = rowMemory(restarted, { vmMemory: VM, over: '6h', history: b([GiB]), startedAt: started, now: NOW });
      expect(m.peakSaid).toBe('peak 1.0 GiB in 6 h');
      expect(m.label).toMatch(/; peak 1\.0 GiB in the last 6 h, /);
      expect(rowMemory(restarted, { vmMemory: VM, over: '30d', history: b([GiB]), startedAt: started, now: NOW }).peakSaid).toBe('peak 1.0 GiB in 30 days');
    });
  });

  describe('shareChart', () => {
    it('is nothing without the VM memory or any samples', () => {
      expect(shareChart(b([1]), b([2]), 0)).toBeNull();
      expect(shareChart(undefined, undefined, 100)).toBeNull();
      expect(shareChart(b([null]), b([null]), 100)).toBeNull();
    });
    it("draws the VM in use and this container in front as stepped areas on the VM's scale, gaps left open", () => {
      // Four columns, 25 wide; the scale keeps 8 % headroom over the VM's memory for its dashed line.
      const s = shareChart(b([null, 25, 50, null]), b([50, 50, 100, null]), 100)!;
      expect(s.ceiling).toBe(8);
      expect(s.columns).toBe(4);
      expect(s.vm).toBe('M0,100V54H25V54H50V8H75V100Z');
      expect(s.me).toBe('M25,100V77H50V54H75V100Z');
    });
    it('keeps a gap in the middle as a gap', () => {
      const s = shareChart(b([50, null, 50, 50]), b([50, null, 50, 50]), 100)!;
      expect(s.me).toBe('M0,100V54H25V100ZM50,100V54H75V54H100V100Z');
    });
    it('clamps what goes past the VM', () => {
      expect(shareChart(b([200]), b([200]), 100)!.me).toBe('M0,100V8H100V100Z');
    });
  });

  describe('shareCard', () => {
    it("says the stretch, this container's highest and its share of the VM, and the VM's highest", () => {
      const t = shareCard({ stretch: '14:10–14:24', me: 30.3 * GiB, vm: 40 * GiB, vmMemory: VM, who: 'this container', column: '14 min', peak: 31 * GiB, over: '24h' });
      expect([t.title, t.figure]).toEqual(['Memory, 14:10–14:24', 'of the VM\'s 46.9 GiB']);
      expect(t.rows.map((r) => [r.name, r.value, r.sub, r.swatch])).toEqual([
        ["This container's highest in these 14 min", '30.3 GiB', '65 % of the VM', 'solid'],
        ["The VM's highest in these 14 min", '40.0 GiB', 'in use', 'soft'],
        ["This container's peak in the last 24 h", '31.0 GiB', 'the tick on the bar', undefined],
      ]);
      expect(t.foot).toBe("The dashed line is the VM's memory.");
    });
    it('says what was not measured', () => {
      const t = shareCard({ stretch: '14:10–14:24', me: null, vm: 5.3 * GiB, vmMemory: VM, who: 'this project', column: '14 min', peak: 2 * GiB, over: '24h' });
      expect(t.rows.map((r) => [r.name, r.value])).toEqual([['Nothing from this project in these 14 min', undefined], ["The VM's highest in these 14 min", '5.3 GiB'], ["This project's peak in the last 24 h", '2.0 GiB']]);
      // With no readings in the stretch, its peak in the range still stands.
      expect(shareCard({ stretch: '14:10–14:24', me: null, vm: null, vmMemory: VM, who: 'this container', column: '14 min', peak: 31 * GiB, over: '24h' }).rows.map((r) => r.name))
        .toEqual(['No readings in these 14 min', "This container's peak in the last 24 h"]);
      // And none without history of it.
      expect(shareCard({ stretch: '14:10–14:24', me: null, vm: null, vmMemory: VM, who: 'this container', column: '14 min', peak: undefined, over: '24h' }).rows.map((r) => r.name)).toEqual(['No readings in these 14 min']);
    });
  });

  describe('selfMemory', () => {
    const now = { mem: 242.2 * MiB, mem_peak: 300.5 * MiB };
    it('is drawn against its own peak in the range: now, and the peak since it started', () => {
      const m = selfMemory(now, { over: '24h', range: b([30.3 * GiB, 240 * MiB]), startedAt: started, now: NOW })!;
      expect(m.sentence).toBe('It uses less than a quarter of its peak in the last 24 h.');
      expect(m.figures).toBe('242.2 MiB now · peak 30.3 GiB in the last 24 h, 300.5 MiB since it started 3 min ago');
      expect(m.pct).toBeCloseTo(0.78, 2);
      expect(m.behind).toBeCloseTo(0.97, 2);
      expect(m.tick).toBeUndefined();
      expect(m.hot).toBe(false);
      expect(m.label).toBe(`${m.figures}; full width is its peak in the last 24 h`);
    });
    it('is drawn against its limit when that is higher, marked, and warns past three quarters of it', () => {
      const m = selfMemory({ mem: 900 * MiB, mem_peak: 1000 * MiB }, { over: '24h', range: b([950 * MiB]), limit: GiB, startedAt: started, now: NOW })!;
      expect(m.sentence).toBe('It uses more than three quarters of its 1.0 GiB limit.');
      expect(m.tick).toBe(100);
      expect(m.hot).toBe(true);
      expect(m.label).toMatch(/; full width is its 1\.0 GiB limit$/);
    });
    it("says what of it is the processes' own memory, and draws it inside the bar", () => {
      const m = selfMemory({ ...now, mem_own: 100 * MiB }, { over: '24h', range: b([300 * MiB]), startedAt: started, now: NOW })!;
      expect(m.ownSaid).toBe("100.0 MiB of the 242.2 MiB is the processes' own memory; the rest is file cache and kernel memory, most of which the VM can reclaim.");
      expect(m.own).toBeCloseTo(33.3, 1);
      expect(m.label).toBe(
        "242.2 MiB now, 100.0 MiB of it the processes' own memory · peak 300.0 MiB in the last 24 h, 300.5 MiB since it started 3 min ago; full width is its peak in the last 24 h",
      );
      const before = selfMemory(now, { over: '24h', range: b([300 * MiB]), startedAt: started, now: NOW })!;
      expect([before.own, before.ownSaid]).toEqual([undefined, undefined]);
    });
    it('says when it is at its peak', () => {
      expect(selfMemory({ mem: GiB, mem_peak: GiB }, { over: '24h', range: b([GiB]), startedAt: started, now: NOW })!.sentence).toBe('It is at its peak for the last 24 h.');
    });
    it('has only the peak since it started without history in the range, and nothing without a reading', () => {
      const m = selfMemory(now, { over: '24h', range: b([null]), startedAt: started, now: NOW })!;
      expect(m.sentence).toBe('No history in the last 24 h yet.');
      expect(m.figures).toBe('242.2 MiB now · peak 300.5 MiB since it started 3 min ago');
      expect(m.behind).toBe(100);
      expect(selfMemory({}, { over: '24h', range: b([GiB]), startedAt: started, now: NOW })).toBeNull();
    });
    it('says the range it is measured over', () => {
      const m = selfMemory(now, { over: '1h', range: b([30.3 * GiB]), startedAt: started, now: NOW })!;
      expect(m.sentence).toBe('It uses less than a quarter of its peak in the last hour.');
      expect(m.figures).toMatch(/^242\.2 MiB now · peak 30\.3 GiB in the last hour, /);
      expect(selfMemory(now, { over: '7d', range: b([null]), startedAt: started, now: NOW })!.sentence).toBe('No history in the last 7 days yet.');
    });
  });
});

describe('pressureSentence', () => {
  const sum = (cpu: number, mem: number) => ({ psi_cpu_some: { max: cpu, samples: 1 }, psi_mem_some: { max: mem, samples: 1 } });
  it('waits for the history', () => {
    expect(pressureSentence(null, '6h')).toBe('Collecting history…');
  });
  it('says nothing waited, over the range', () => {
    expect(pressureSentence(sum(5, 0), '6h')).toBe('Nothing waited long for CPU or memory in the last 6 h.');
    expect(pressureSentence({}, '1h')).toBe('Nothing waited long for CPU or memory in the last hour.');
  });
  it('says what waited, and the worst of it, over the range', () => {
    expect(pressureSentence(sum(30, 250), '24h')).toBe('In the last 24 h, work waited on CPU up to 3.0 % of the time, and on memory up to 25.0 %.');
    expect(pressureSentence(sum(0, 250), '7d')).toBe('In the last 7 days, work waited on memory up to 25.0 % of the time.');
  });
});

describe('hostRamSentence', () => {
  const on = (name: string, rss: number, mem?: number) => running(name, 1, { host_rss: rss * GiB, ...(mem != null && { host_mem: mem * GiB }) });

  it("says what the running VMs hold of this computer's RAM, and how much less with compressed memory at its compressed size", () => {
    expect(hostRamSentence([on('a', 47.1, 33), on('b', 16.2, 12)])).toBe(
      "The running VMs hold 63.3 GiB of this computer's RAM, as Activity Monitor counts it; 45.0 GiB with what macOS has compressed counted at its compressed size.",
    );
  });

  it('says nothing where compression changes nothing, or before both were measured', () => {
    expect(hostRamSentence([on('a', 8, 8)])).toBeNull();
    expect(hostRamSentence([on('a', 8)])).toBeNull();
    expect(hostRamSentence([])).toBeNull();
  });
});

describe("what a VM holds beyond its guest's need, and that restarting gives it back", () => {
  const costs = "On vz, guest memory is only backed as it's touched, and isn't given back when the guest frees it: right now this VM costs your computer";
  it("says what the guest needs and that a restart gives back most of the rest, under the VM page's memory chart", () => {
    expect(vzMemoryNote(47.5 * GiB, 7.5 * GiB)).toBe(`${costs} 47.5 GiB of RAM, and its guest needs 7.5 GiB. Restarting the VM gives back most of the rest.`);
    // Under 1 GiB more, the gap is mostly the hypervisor's own and Lima's processes, which a restart doesn't give back.
    expect(vzMemoryNote(4 * GiB, 3.4 * GiB)).toBe(`${costs} 4.0 GiB of RAM, and its guest needs 3.4 GiB.`);
    // Nothing to give back: the guest needs all it holds (or more, read a moment apart).
    expect(vzMemoryNote(4 * GiB, 4.2 * GiB)).toBe(`${costs} 4.0 GiB of RAM.`);
    // Without the guest's reading.
    expect(vzMemoryNote(4 * GiB, undefined)).toBe(`${costs} 4.0 GiB of RAM.`);
  });
  it('nudges a restart on the overview only where a vz VM holds far more than its guest needs', () => {
    expect(restartNote('vz', 47.5 * GiB, 7.5 * GiB)).toBe('40.0 GiB more than it needs: restart to free it');
    // A guest's own cache and a moment's growth aren't worth a restart: at least twice, and 4 GiB over.
    expect(restartNote('vz', 9 * GiB, 5 * GiB)).toBe('');
    expect(restartNote('vz', 7 * GiB, 3.5 * GiB)).toBe('');
    expect(restartNote('vz', 8.1 * GiB, 4 * GiB)).toBe('4.1 GiB more than it needs: restart to free it');
    expect(restartNote('vz', undefined, 7.5 * GiB)).toBe('');
    expect(restartNote('vz', 47.5 * GiB, undefined)).toBe('');
    // Why only a restart gives it back is vz's (Lima never inflates its balloon; Apple's has no free page
    // reporting), and the tooltip says so: on another VM type it isn't known to hold.
    expect(restartNote('qemu', 47.5 * GiB, 7.5 * GiB)).toBe('');
    expect(restartNote(undefined, 47.5 * GiB, 7.5 * GiB)).toBe('');
  });
});

describe('vmHeadMemory', () => {
  const GiB = 1024 ** 3;
  const tangible = { ...vm({ name: 'tangible', memory: 48 * GiB }), latest: { mem_used: 15.6 * GiB, mem_total: 46.9 * GiB } };
  it("says the VM's memory in use against what it has, as the overview does", () => {
    const m = vmHeadMemory(tangible, undefined, '24h');
    expect([m.figure, m.of]).toEqual(['15.6 GiB', 'of 46.9 GiB']);
    expect(m.pct).toBeCloseTo((15.6 / 46.9) * 100);
    expect(m.hot).toBe(false);
  });
  it("says its peak in the range once the history has one, and nothing until then", () => {
    expect(vmHeadMemory(tangible, undefined, '24h').peakSaid).toBe('');
    const band = { min: [10 * GiB, 12 * GiB], max: [18.7 * GiB, 16 * GiB], avg: [11 * GiB, 14 * GiB] };
    expect(vmHeadMemory(tangible, band as never, '24h').peakSaid).toBe('peak 18.7 GiB in 24 h');
  });
  it('warns past three quarters', () => {
    expect(vmHeadMemory({ ...tangible, latest: { mem_used: 40 * GiB, mem_total: 46.9 * GiB } }, undefined, '1h').hot).toBe(true);
  });
  it('is a dash without a reading yet', () => {
    expect(vmHeadMemory({ ...tangible, latest: {} }, undefined, '1h').figure).toBe('–');
  });
});

describe('stalledSaid', () => {
  it("says how long a VM hasn't answered and that its figures are from before, as the overview does", () => {
    const now = Date.UTC(2026, 10, 10, 14, 30);
    expect(stalledSaid(now - 4 * 60_000, now)).toBe("It hasn't answered for 4 min, though Lima still says it's running. Its figures are from before.");
  });
  it("is the overview's sentence for a stalled VM", () => {
    const now = Date.UTC(2026, 10, 10, 14, 30);
    const v = { ...vm({ name: 'ember' }), stalledSince: now - 4 * 60_000 };
    expect(vmSentence(v, '24h', undefined, now)).toBe(stalledSaid(now - 4 * 60_000, now));
  });
});

describe('containersPart', () => {
  const GiB = 1024 ** 3;
  const up = (id: string, latest: Latest) => container({ id, latest });
  const tangible = (containers: ReturnType<typeof container>[], latest: Latest = { mem_used: 13.6 * GiB, cpu_mc: 6300 }) =>
    ({ ...vm({ name: 'tangible', cpus: 8 }, containers), latest });

  it("splits the VM's CPU into what its running containers use and the rest", () => {
    const p = containersPart(tangible([up('a', { cpu_mc: 300 }), up('b', { cpu_mc: 100 })]));
    expect(p.cpu).toEqual({ inside: 400, outside: 5900 });
  });
  it("counts the containers' memory as their processes' own, which the VM's in-use figure counts too", () => {
    const p = containersPart(tangible([up('a', { mem: 9 * GiB, mem_own: 8 * GiB }), up('b', { mem: 5 * GiB, mem_own: 2.8 * GiB })]));
    expect(p.memory!.inside / GiB).toBeCloseTo(10.8);
    expect(p.memory!.outside / GiB).toBeCloseTo(2.8);
    expect(p.memory!.others).toBeUndefined();
  });
  it("parts the rest of the memory into other processes' own and the kernel's and cache, from the VM's own", () => {
    const vmOwn = { mem_used: 13.7 * GiB, mem_own: 11.4 * GiB, cpu_mc: 6300 };
    const p = containersPart(tangible([up('a', { mem_own: 8 * GiB, cpu_mc: 100 }), up('b', { mem_own: 2.8 * GiB })], vmOwn));
    expect(p.memory!.inside / GiB).toBeCloseTo(10.8);
    expect(p.memory!.others! / GiB).toBeCloseTo(0.6);
    expect(p.memory!.outside / GiB).toBeCloseTo(2.3);
    // CPU has no such part.
    expect(p.cpu!.others).toBeUndefined();
  });
  it('holds the other processes to what is left, as the VM and its containers are read a moment apart', () => {
    const behind = { mem_used: 10 * GiB, mem_own: 7 * GiB, cpu_mc: 100 };
    expect(containersPart(tangible([up('a', { mem_own: 8 * GiB })], behind)).memory).toEqual({ inside: 8 * GiB, others: 0, outside: 2 * GiB });
    const over = { mem_used: 10 * GiB, mem_own: 12 * GiB, cpu_mc: 100 };
    expect(containersPart(tangible([up('a', { mem_own: 8 * GiB })], over)).memory).toEqual({ inside: 8 * GiB, others: 2 * GiB, outside: 0 });
  });
  it("leaves the memory unsplit where a running container's own memory isn't read", () => {
    expect(containersPart(tangible([up('a', { mem: GiB, mem_own: GiB }), up('b', { mem: GiB })])).memory).toBeUndefined();
  });
  it("counts a running container's CPU that wasn't read yet as nothing, while others were read", () => {
    // Just started, or recreated: no rate yet. A container that keeps restarting is mostly this.
    const p = containersPart(tangible([up('a', { cpu_mc: 300 }), up('b', {})]));
    expect(p.cpu).toEqual({ inside: 300, outside: 6000 });
  });
  it("doesn't split the CPU while no running container has been read, as just after the app starts", () => {
    expect(containersPart(tangible([up('a', { mem_own: GiB }), up('b', { mem_own: GiB })])).cpu).toBeUndefined();
  });
  it("counts a paused container's memory with the containers', not its CPU", () => {
    const paused = container({ id: 'p', state: 'paused', latest: { mem_own: 2 * GiB, cpu_mc: 900 } });
    const p = containersPart(tangible([up('a', { mem_own: GiB, cpu_mc: 300 }), paused]));
    expect(p.memory!.inside).toBe(3 * GiB);
    expect(p.cpu).toEqual({ inside: 300, outside: 6000 });
    // Paused alone: its memory is the containers', and there's no CPU of theirs to split.
    const only = containersPart(tangible([paused]));
    expect(only.memory!.inside).toBe(2 * GiB);
    expect(only.cpu).toBeUndefined();
  });
  it('leaves out what has stopped', () => {
    const p = containersPart(tangible([up('a', { cpu_mc: 300 }), container({ id: 'b', state: 'exited', latest: { cpu_mc: 900 } })]));
    expect(p.cpu).toEqual({ inside: 300, outside: 6000 });
  });
  it('never puts more in the containers than the VM uses: they are read a moment apart', () => {
    expect(containersPart(tangible([up('a', { cpu_mc: 7000 })])).cpu).toEqual({ inside: 6300, outside: 0 });
  });
  it('splits nothing for a VM running no containers, where everything would be outside them', () => {
    expect(containersPart(tangible([]))).toEqual({});
    expect(containersPart(tangible([container({ state: 'exited', latest: { cpu_mc: 10 } })]))).toEqual({});
  });
  it("splits nothing while podman can't be read: its containers' last readings are from before", () => {
    const vm = { ...tangible([up('a', { cpu_mc: 300, mem_own: GiB })]), podmanError: 'connection refused' };
    expect(containersPart(vm)).toEqual({});
  });
  it('splits nothing without a reading of the VM', () => {
    expect(containersPart(tangible([up('a', { cpu_mc: 300, mem_own: GiB })], {}))).toEqual({});
  });
});

describe('partSaid', () => {
  it('says each part, in the figures of the meter it splits', () => {
    expect(partSaid('cpu', { inside: 400, outside: 5900 })).toEqual({ inside: '0.40 in containers', outside: '5.9 outside them' });
    expect(partSaid('memory', { inside: 10.8 * 1024 ** 3, outside: 2.8 * 1024 ** 3 })).toEqual({ inside: '10.8 GiB in containers', outside: '2.8 GiB outside them' });
  });
  it("names the memory's rest for what it is once other processes are told apart from it", () => {
    expect(partSaid('memory', { inside: 10.8 * 1024 ** 3, others: 0.6 * 1024 ** 3, outside: 2.3 * 1024 ** 3 }))
      .toEqual({ inside: '10.8 GiB in containers', others: '614.4 MiB running the VM', outside: '2.3 GiB kernel and cache' });
  });
});

describe('what runs the VM', () => {
  const MiB = 1024 ** 2;
  const GiB = 1024 ** 3;
  const own = (n: number) => container({ id: `c${n}`, latest: { mem_own: n * MiB } });
  // tangible: 10.8 GiB in its containers, 676 MiB more of its own, 2.2 GiB the kernel's and cache.
  const latest = { mem_used: 13.6 * GiB, mem_total: 45.8 * GiB, mem_own: 11.47 * GiB, mem_runtime: 500 * MiB, mem_system: 138 * MiB, mem_ssh: 4 * MiB, ssh_sessions: 2, cpu_mc: 6300 };
  const tangible = { ...vm({ name: 'tangible', cpus: 8, memory: 48 * GiB }, [own(10.8 * 1024)]), latest };

  it("parts what runs the VM into podman, its system, ssh sessions and other processes", () => {
    const r = containersPart(tangible).memory!.running!;
    expect(r.runtime / MiB).toBeCloseTo(500);
    expect(r.system / MiB).toBeCloseTo(138);
    expect(r.ssh / MiB).toBeCloseTo(4);
    expect(r.sessions).toBe(2);
    expect(r.other / MiB).toBeCloseTo(0.67 * 1024 - 642, 0);
  });
  it('holds the parts to what runs the VM, as they are read a moment apart', () => {
    const over = { ...tangible, latest: { ...latest, mem_runtime: 900 * MiB } };
    const p = containersPart(over).memory!;
    const r = p.running!;
    expect(r.runtime + r.system + r.ssh + r.other).toBeCloseTo(p.others!);
    expect(r.other).toBe(0);
  });
  it('leaves what runs the VM whole without the probe that parts it', () => {
    const { mem_runtime: _, ...older } = latest;
    expect(containersPart({ ...tangible, latest: older }).memory!.running).toBeUndefined();
  });

  it("doesn't flag one busy shell: what a shell runs counts as its session's, and a leak shows as many sessions", () => {
    const shell = { ...tangible, latest: { ...latest, mem_ssh: 300 * MiB, ssh_sessions: 1, mem_own: 11.8 * GiB } };
    expect(memoryFlags(containersPart(shell).memory!)).toEqual([]);
    const t = memoryTip('tangible', { used: 13.6 * GiB, size: 45.8 * GiB, pct: 29.7, hot: false }, containersPart(shell).memory!, 'vz');
    expect(t.rows.find((r) => r.name === 'SSH sessions')!.flag).toBe(false);
    expect(t.rows.find((r) => r.name === 'SSH sessions')!.sub).toMatch(/^1 open: .*what a shell runs counts here/);
  });
  it('flags ssh sessions holding more than a few, and other processes holding a lot', () => {
    expect(memoryFlags(containersPart(tangible).memory!)).toEqual([]);
    const leaky = { ...tangible, latest: { ...latest, mem_ssh: 247 * MiB, ssh_sessions: 64, mem_own: 11.7 * GiB } };
    expect(memoryFlags(containersPart(leaky).memory!)).toEqual(['247.0 MiB in 64 ssh sessions']);
    const busy = { ...tangible, latest: { ...latest, mem_own: 11.47 * GiB + 400 * MiB, mem_used: 14 * GiB } };
    expect(memoryFlags(containersPart(busy).memory!)).toEqual([`${(0.67 * 1024 - 642 + 400).toFixed(1)} MiB in other processes`]);
  });

  it("cards the VM's memory: the figure, the bar again, a row per part and what runs the VM parted under its own", () => {
    const t = memoryTip('tangible', { used: 13.6 * GiB, size: 45.8 * GiB, pct: 29.7, hot: false }, containersPart(tangible).memory!, 'vz');
    expect(t.title).toBe("tangible's memory");
    expect(t.figure).toBe('13.6 GiB of 45.8 GiB in use');
    expect(t.bar!.pct).toBeCloseTo(29.7);
    expect(t.rows.map((r) => [r.name, r.value, r.indent ?? false])).toEqual([
      ['Containers', '10.8 GiB', false],
      ['Running the VM', '686.1 MiB', false],
      ['Podman and your services', '500.0 MiB', true],
      ["The VM's system", '138.0 MiB', true],
      ['SSH sessions', '4.0 MiB', true],
      ['Other processes', '44.1 MiB', true],
      ['Kernel and cache', '2.1 GiB', false],
    ]);
    expect(t.rows.find((r) => r.name === 'SSH sessions')!.sub).toMatch(/^2 open: /);
    expect(t.rows.find((r) => r.name === 'Podman and your services')!.sub).toBe('API server, a port forwarder for each container that publishes ports, networking');
    expect(t.rows.find((r) => r.name === 'Other processes')!.sub).toMatch(/tmpfs/);
    expect(t.foot).toMatch(/on this Mac it can still hold memory until a restart/);
  });
  it("says what this computer holds until a restart only for vz, where that's known to hold", () => {
    for (const type of ['qemu', undefined]) {
      const t = memoryTip('tangible', { used: 13.6 * GiB, size: 45.8 * GiB, pct: 29.7, hot: false }, containersPart(tangible).memory!, type);
      expect(t.foot).toBe("In use is what the guest doesn't count as available.");
    }
  });
  it('flags the row worth a look', () => {
    const leaky = { ...tangible, latest: { ...latest, mem_ssh: 247 * MiB, ssh_sessions: 64, mem_own: 11.7 * GiB } };
    const t = memoryTip('tangible', { used: 13.6 * GiB, size: 45.8 * GiB, pct: 29.7, hot: false }, containersPart(leaky).memory!, 'vz');
    expect(t.rows.filter((r) => r.flag).map((r) => r.name)).toEqual(['SSH sessions']);
  });
  it("cards the VM's CPU: its containers' part and what runs outside them", () => {
    const t = cpuTip('tangible', { used: 6300, size: 8000, pct: 78.75, hot: true }, { inside: 400, outside: 5900 }, 8);
    expect(t.title).toBe("tangible's CPU");
    expect(t.figure).toBe('6.3 of 8 cores');
    expect(t.rows.map((r) => [r.name, r.value])).toEqual([['In containers', '0.40'], ['Outside them', '5.9']]);
    expect(t.bar).toMatchObject({ pct: 78.75, inside: 5, hot: true });
  });
});

describe("a container's memory card", () => {
  const GiB = 1024 ** 3;
  it('says now, its own and the rest, its peaks and what full width is, in rows', () => {
    const m = rowMemory({ mem: 6.7 * GiB, mem_own: 2 * GiB, mem_peak: 9.3 * GiB }, { vmMemory: 45.8 * GiB, over: '24h', history: { min: [1], max: [9.1 * GiB], avg: [1] }, startedAt: null });
    expect(m.tip.title).toBe('Memory');
    expect(m.tip.figure).toBe('6.7 GiB of the VM\'s 45.8 GiB');
    expect(m.tip.rows.map((r) => [r.name, r.value])).toEqual([
      ["Its processes' own", '2.0 GiB'],
      ['File cache and kernel', '4.7 GiB'],
      ['Peak in the last 24 h', '9.1 GiB'],
      ['Peak since it started', '9.3 GiB'],
    ]);
    expect(m.tip.foot).toBe("Full width is the VM's 45.8 GiB: the container has no limit below it.");
  });
  it('against its own limit, and without a reading of its own memory', () => {
    const m = rowMemory({ mem: 900 * 1024 ** 2, mem_limit: 1024 ** 3 }, { vmMemory: 8 * GiB, over: '1h', startedAt: null });
    expect(m.tip.figure).toBe('900.0 MiB of its 1.0 GiB limit');
    expect(m.tip.rows.map((r) => r.name)).toEqual(['Now']);
    expect(m.tip.foot).toBe('Full width is its 1.0 GiB limit.');
  });
  it("cards a compose project's memory too, saying only what full width is: a project has no limit", () => {
    const m = rowMemory({ mem: 3 * GiB, mem_own: 2 * GiB }, { vmMemory: 8 * GiB, over: '24h', history: { min: [1], max: [4 * GiB], avg: [1] }, startedAt: null, project: true });
    expect(m.tip.rows.map((r) => r.name)).toEqual(["Its processes' own", 'File cache and kernel', 'Peak in the last 24 h']);
    expect(m.tip.foot).toBe("Full width is the VM's 8.0 GiB.");
  });
  it('says no peak it has no reading of: now is all that is known', () => {
    const m = rowMemory({ mem: 900 * 1024 ** 2 }, { vmMemory: 8 * GiB, over: '1h', startedAt: null });
    expect(m.tip.rows.map((r) => r.name)).toEqual(['Now']);
  });
  it("says full width is the VM's without claiming there's no limit, as one near the VM's reads as none", () => {
    // Podman gives an unlimited container the guest's memory as its limit, a little under the VM's.
    const m = rowMemory({ mem: GiB, mem_limit: 7.8 * GiB }, { vmMemory: 8 * GiB, over: '1h', startedAt: null });
    expect(m.tip.foot).toBe("Full width is the VM's 8.0 GiB: the container has no limit below it.");
  });
});

describe('partsLabel', () => {
  it("goes on a bar's label with its parts, where it has them", () => {
    expect(partsLabel('cpu', { inside: 400, outside: 5900 })).toBe(': 0.40 in containers, 5.9 outside them');
    expect(partsLabel('memory', undefined)).toBe('');
  });
});

describe('unsavedSaid', () => {
  const at = (h: number, m: number, day = 26) => new Date(2026, 11, day, h, m).getTime();
  const said = (why: UnsavedWhy, u: Partial<Unsaved> = {}) =>
    unsavedSaid({ since: at(14, 5), why, dropped: false, closed: false, ...u }, at(14, 30));

  it('says why first, then what that stops', () => {
    expect(said('diskFull').what).toBe("The disk is full, so readings since 14:05 aren't being saved.");
    expect(said('locked').what).toBe("Another program is using the history file, so readings since 14:05 aren't being saved.");
    expect(said('notWritable').what).toBe("The history file can't be written to, so readings since 14:05 aren't being saved.");
    expect(said('damaged').what).toBe("The history file is damaged, so readings since 14:05 aren't being saved.");
    expect(said('other').what).toBe("Readings since 14:05 aren't being saved.");
  });

  it('names the day when it was not today', () => {
    expect(said('other', { since: at(23, 5, 25) }).what).toBe("Readings since 25 Dec at 23:05 aren't being saved.");
  });

  it("says when the history can't be opened, so what was recorded before is missing", () => {
    expect(said('diskFull', { closed: true }).what).toBe("The disk is full, so history from before 14:05 can't be shown, and readings since aren't being saved.");
    expect(said('other', { closed: true }).what).toBe("History from before 14:05 can't be shown, and readings since aren't being saved.");
  });

  it('says what to do where that is known, what quitting would lose, and what is lost already', () => {
    expect(said('diskFull').risk).toBe("Free some space before you quit the app, or they'll be lost.");
    expect(said('locked').risk).toBe("If you quit the app now, they'll be lost.");
    expect(said('diskFull', { dropped: true }).risk).toBe('The oldest are already lost. Free some space before you quit the app, or the rest will be too.');
    expect(said('locked', { dropped: true }).risk).toBe('The oldest are already lost. If you quit the app now, the rest will be too.');
  });
});

describe('startedAgainSaid', () => {
  const at = new Date(2026, 11, 26, 14, 5).getTime();
  it('says when the new history began, by its day when that was not today', () => {
    expect(startedAgainSaid(at, at + 60_000)).toBe('The history file was damaged, so a new one was started at 14:05. The old one is kept as');
    expect(startedAgainSaid(at, at + 86_400_000)).toBe('The history file was damaged, so a new one was started on 26 Dec at 14:05. The old one is kept as');
  });
});
