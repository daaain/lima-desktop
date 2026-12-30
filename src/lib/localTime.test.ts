// The times the app says are this computer's, not UTC. CI's own clock is on UTC, where the two are
// the same and a mix-up wouldn't show, so these run on Auckland's: 13 hours ahead in November.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { momentSaid, stretchSaid, unsavedSaid } from './almanac';
import { moment } from './format';
import { fetchedSentence, logLines, logTime } from './logs';
import { day } from './releaseNotes';

/** A time on 9 November in UTC. From 11:00 it's the 10th in Auckland. */
const utc = (h: number, m: number, s = 0) => Date.UTC(2026, 10, 9, h, m, s);
const MIN = 60_000;

beforeEach(() => void vi.stubEnv('TZ', 'Pacific/Auckland'));
afterEach(() => void vi.unstubAllEnvs());

describe("times are said by this computer's clock", () => {
  it('(which these tests did put on Auckland time)', () => {
    expect(new Date(utc(12, 0)).getHours()).toBe(1);
  });
  it('in a date', () => {
    expect(moment(utc(12, 5))).toMatch(/^10 Nov 2026(,| at) 01:05$/);
  });
  it("in a log's lines, the day changing at midnight here", () => {
    const lines = logLines(['2026-11-09T10:59:58Z late', '2026-11-09T11:00:01Z early'].map((line) => ({ stream: 'stdout', line })));
    expect(lines.map((l) => [l.day, logTime(l.at!)])).toEqual([['Monday 9 November', '23:59:58'], ['Tuesday 10 November', '00:00:01']]);
  });
  it('in how far back a log was fetched, with the day where it was yesterday here', () => {
    const from = (at: number) => fetchedSentence({ n: 5, tail: 500, over: null, paged: { from: at, more: true, full: false }, now: utc(12, 0) });
    expect(from(utc(10, 30))).toContain('from 9 Nov 23:30 to now');
    expect(from(utc(11, 30))).toContain('from 00:30 to now');
  });
  it("on the charts, a moment and a column's stretch", () => {
    expect(momentSaid(utc(12, 5), 5 * MIN, '7d')).toBe('10 Nov 01:05');
    expect(stretchSaid(utc(10, 30), 60 * MIN, '7d')).toBe('9 Nov 23:30–10 Nov 00:30');
  });
  it("in since when the history hasn't been saved", () => {
    const said = (since: number) => unsavedSaid({ since, why: 'other', dropped: false, closed: false }, utc(12, 0)).what;
    expect(said(utc(10, 30))).toContain('since 9 Nov at 23:30');
    expect(said(utc(11, 30))).toContain('since 00:30');
  });
});

it("a release's day is the one in the changelog, wherever it's read", () => {
  for (const zone of ['Pacific/Auckland', 'Pacific/Pago_Pago']) {
    vi.stubEnv('TZ', zone);
    expect(day('2026-11-20')).toBe('20 Nov 2026');
  }
});
