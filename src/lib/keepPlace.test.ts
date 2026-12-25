import { describe, expect, it } from 'vitest';
import { nearest, type Place } from './keepPlace';

const places: Place<string, string>[] = [
  { line: 'a1', group: 'atlas' },
  { line: 'a2', group: 'atlas' },
  { line: 'a3', group: 'atlas' },
  { line: 'h1', group: 'harbor' },
  { line: 'q1', group: 'quill' },
];

describe('nearest', () => {
  it("goes down the group's lines, then up from the nearest, then to the group, then to the others' lines", () => {
    expect(nearest(places, 1)).toEqual(['a3', 'a1', 'atlas', 'h1', 'q1']);
    expect(nearest(places, 0)).toEqual(['a2', 'a3', 'atlas', 'h1', 'q1']);
  });

  it("goes back from a group's last line, never on into the next group's while its own has any", () => {
    expect(nearest(places, 2)).toEqual(['a2', 'a1', 'atlas', 'h1', 'q1']);
  });

  it("goes to the group's heading from its only line", () => {
    expect(nearest(places, 3)[0]).toBe('harbor');
  });

  it("knows nowhere for a line it hasn't seen", () => {
    expect(nearest(places, -1)).toEqual([]);
  });
});
