import { describe, expect, it } from 'vitest';
import { age, bytes, decimalBytes, moment, prunedText, shortId, uptime } from './format';

describe('decimalBytes', () => {
  it('says a size in powers of 1000, as Finder does', () => {
    expect(decimalBytes(994.66e9)).toBe('994.7 GB');
    expect(decimalBytes(1.2e12)).toBe('1.2 TB');
    expect(decimalBytes(1_000_000)).toBe('1.0 MB');
    expect(decimalBytes(512)).toBe('512 B');
    expect(decimalBytes(null)).toBe('–');
    expect(decimalBytes(-1)).toBe('–');
  });
  it('differs from the binary units the rest of the app says', () => {
    expect(bytes(994.66e9)).toBe('926.3 GiB');
  });
});

describe('moment', () => {
  it('is a date with its year and a time', () => {
    // "," or " at " between them, by the engine's own idea of British English.
    expect(moment(new Date(2026, 10, 10, 14, 27).getTime())).toMatch(/^10 Nov 2026(,| at) 14:27$/);
    // As a guest writes one, with its own offset; said in this computer's time, wherever the test runs.
    expect(moment('2026-11-01T12:00:00+01:00')).toBe(moment(Date.UTC(2026, 10, 1, 11)));
  });
  it('is nothing for what is no date', () => {
    expect(moment('soon')).toBeNull();
    expect(moment(NaN)).toBeNull();
  });
});

describe('age', () => {
  const now = Date.parse('2026-11-09T12:00:00Z');
  const ago = (s: number) => now / 1000 - s;
  it('reads unix seconds as a rough age', () => {
    expect(age(ago(20), now)).toBe('just now');
    expect(age(ago(60), now)).toBe('1 minute ago');
    expect(age(ago(5 * 3600), now)).toBe('5 hours ago');
    expect(age(ago(3 * 86_400), now)).toBe('3 days ago');
    expect(age(ago(90 * 86_400), now)).toBe('3 months ago');
    expect(age(ago(800 * 86_400), now)).toBe('2 years ago');
  });
  it("shows nothing for an unknown time (reproducible builds say 1970)", () => {
    expect(age(0, now)).toBe('–');
    expect(age(NaN, now)).toBe('–');
  });
});

describe('uptime', () => {
  const now = Date.parse('2026-11-09T12:00:00Z');
  const since = (s: number) => now / 1000 - s;
  it('is compact, with the second unit only where it still says something', () => {
    expect(uptime(since(45), now)).toBe('45 s');
    expect(uptime(since(12 * 60 + 30), now)).toBe('12 min');
    expect(uptime(since(3 * 3600 + 20 * 60), now)).toBe('3 h 20 min');
    expect(uptime(since(3 * 3600), now)).toBe('3 h');
    expect(uptime(since(2 * 86_400 + 4 * 3600 + 59 * 60), now)).toBe('2 d 4 h');
    expect(uptime(since(40 * 86_400), now)).toBe('40 d');
  });
  it('is unknown without a start, and never negative (a clock a little ahead)', () => {
    expect(uptime(null, now)).toBe('–');
    expect(uptime(undefined, now)).toBe('–');
    expect(uptime(since(-3), now)).toBe('0 s');
  });
});

describe('shortId', () => {
  it('is the first 12 hex digits, without an algorithm prefix', () => {
    expect(shortId('sha256:56ec3db60e93abcdef')).toBe('56ec3db60e93');
    expect(shortId('56ec3db60e93abcdef')).toBe('56ec3db60e93');
  });
});

describe('prunedText', () => {
  it('says what went and how much space came back', () => {
    expect(prunedText({ removed: 3, reclaimed: 2 * 1024 ** 3, errors: [] }, 'image')).toBe('Removed 3 images, freeing 2.0 GiB.');
    expect(prunedText({ removed: 1, reclaimed: 0, errors: [] }, 'volume')).toBe('Removed 1 volume.');
    expect(prunedText({ removed: 0, reclaimed: 0, errors: [] }, 'image')).toBe('Nothing to remove.');
  });
  it('lists what podman refused', () => {
    expect(prunedText({ removed: 0, reclaimed: 0, errors: ['x: in use'] }, 'image')).toBe('Nothing to remove. Not removed: x: in use');
  });
});
