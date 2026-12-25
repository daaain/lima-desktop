import { describe, expect, it } from 'vitest';
import { highestAt, latestMeasured, marksAt, measuredMoments, momentFor, nearestMoment } from './chart';

describe('the latest measurement', () => {
  const xs = [1, 2, 3, 4];
  it('is the last moment any measured line has a value', () => {
    expect(latestMeasured([xs, [5, null, 6, null], [null, 7, null, null]], [1, 2])).toBe(2);
  });
  it("isn't read off a line drawn at every moment, as the allocation is", () => {
    const allocated = [8, 8, 8, 8];
    expect(latestMeasured([xs, [5, 6, null, null], allocated], [1])).toBe(1);
  });
  it('is none when nothing was measured', () => {
    expect(latestMeasured([xs, [null, null, null, null], [8, 8, 8, 8]], [1])).toBeNull();
    expect(latestMeasured([[]], [])).toBeNull();
  });
});

describe('the moments a keyboard steps between', () => {
  const xs = [10, 20, 30, 40, 50];
  it('are those any measured line has a value at, so a gap is stepped over', () => {
    expect(measuredMoments([xs, [5, null, null, 6, null], [null, 7, null, null, null], [8, 8, 8, 8, 8]], [1, 2])).toEqual([0, 1, 3]);
    expect(measuredMoments([[]], [1])).toEqual([]);
  });
  it('find a time again as the nearest of them, however the data has moved on', () => {
    expect(nearestMoment(xs, [0, 1, 3], 21)).toBe(1);
    expect(nearestMoment(xs, [0, 1, 3], 34)).toBe(2);
    expect(nearestMoment(xs, [0, 1, 3], 99)).toBe(2);
  });
  it('give the earliest for a time gone from the range, and none without any', () => {
    expect(nearestMoment(xs, [1, 3], 2)).toBe(0);
    expect(nearestMoment(xs, [], 2)).toBe(-1);
  });
});

describe('the keys that step', () => {
  it('go one moment, a tenth of them, or to either end', () => {
    expect(momentFor('ArrowLeft', 50, 100)).toBe(49);
    expect(momentFor('ArrowRight', 50, 100)).toBe(51);
    expect(momentFor('PageDown', 50, 100)).toBe(40);
    expect(momentFor('PageUp', 50, 100)).toBe(60);
    expect(momentFor('Home', 50, 100)).toBe(0);
    expect(momentFor('End', 50, 100)).toBe(99);
  });
  it('stop at the ends', () => {
    expect(momentFor('ArrowLeft', 0, 100)).toBe(0);
    expect(momentFor('ArrowRight', 99, 100)).toBe(99);
    expect(momentFor('PageDown', 3, 100)).toBe(0);
    expect(momentFor('PageUp', 1, 3)).toBe(2);
  });
  it('are left alone otherwise: Tab goes on, the up and down arrows scroll the page', () => {
    for (const key of ['Tab', 'ArrowUp', 'ArrowDown', 'Enter', ' ', 'Escape']) expect(momentFor(key, 50, 100)).toBeNull();
    expect(momentFor('ArrowLeft', -1, 0)).toBeNull();
  });
});

describe('what is marked at a moment', () => {
  // Seconds, as the chart's columns have them; markers are in ms.
  const xs = [10, 20, 30, 40, 50];
  const all = [0, 1, 2, 3, 4];
  const kill = { ts: 21_000, label: 'OOM node' };
  it('is each kill at the one moment nearest it', () => {
    expect(all.map((i) => marksAt([kill], xs, all, i))).toEqual([[], ['OOM node'], [], [], []]);
  });
  it('is a stall all through it, and at its last reading before, though nothing was measured in it', () => {
    const stall = { ts: 12_000, until: 38_000, label: 'stalled' };
    expect(all.map((i) => marksAt([stall], xs, all, i).length)).toEqual([1, 1, 1, 0, 0]);
    expect([0, 1].map((i) => marksAt([stall], xs, [0, 3], i).length)).toEqual([1, 0]);
  });
  it('is a stall at the reading before it, however near the next one is', () => {
    const stall = { ts: 143_000, until: 143_500, label: 'stalled' };
    expect([0, 1, 2].map((i) => marksAt([stall], [0, 144, 288], [0, 1, 2], i).length)).toEqual([1, 0, 0]);
    expect([0, 1].map((i) => marksAt([{ ...stall, until: 200_000 }], [0, 144, 288], [0, 1, 2], i).length)).toEqual([1, 1]);
    // Nothing measured before it: at the first reading after.
    expect(marksAt([stall], [0, 144, 288], [1, 2], 0).length).toBe(1);
  });
  it('is a stall from before the range at the first reading, as it is drawn from the edge', () => {
    const stall = { ts: 50_000, until: 120_000, label: 'stalled' };
    expect([0, 1].map((i) => marksAt([stall], [100, 244, 388], [1, 2], i).length)).toEqual([1, 0]);
  });
  it('leaves out what the chart does not reach', () => {
    expect(marksAt([{ ts: 1_000, label: 'OOM node' }, { ts: 90_000, label: 'OOM node' }], xs, all, 0)).toEqual([]);
    expect(marksAt([{ ts: 1_000, label: 'OOM node' }, { ts: 90_000, label: 'OOM node' }], xs, all, 4)).toEqual([]);
  });
});

describe('highestAt', () => {
  it('is where the highest is, the first of several, gaps aside', () => {
    expect(highestAt([null, 2, 5, undefined, 5, 1])).toBe(2);
    expect(highestAt([0, -1])).toBe(0);
    expect(highestAt([null, null])).toBe(-1);
    expect(highestAt([])).toBe(-1);
  });
});
