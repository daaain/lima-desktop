import { describe, expect, it } from 'vitest';
import { keyFor } from './arrowStop';

const row = ['atlas', 'harbor', 'quill'];
const move = (key: string, at: string | null, keys = row, was = keys, down = false) => keyFor(key, at, keys, was, down);

describe('keyFor', () => {
  it('steps to the next and the one before, and stops at the ends', () => {
    expect(move('ArrowRight', 'atlas')).toBe('harbor');
    expect(move('ArrowRight', 'quill')).toBe('quill');
    expect(move('ArrowLeft', 'harbor')).toBe('atlas');
    expect(move('ArrowLeft', 'atlas')).toBe('atlas');
  });

  it('goes to the ends with Home and End', () => {
    expect(move('Home', 'quill')).toBe('atlas');
    expect(move('End', 'atlas')).toBe('quill');
  });

  it('takes up and down too for what is listed downwards, and leaves them to the page otherwise', () => {
    expect(move('ArrowDown', 'atlas', row, row, true)).toBe('harbor');
    expect(move('ArrowUp', 'harbor', row, row, true)).toBe('atlas');
    expect(move('ArrowRight', 'atlas', row, row, true)).toBe('harbor');
    expect(move('ArrowDown', 'atlas')).toBeNull();
    expect(move('ArrowUp', 'harbor')).toBeNull();
  });

  it('starts at the first when it is at none', () => {
    expect(move('ArrowRight', null)).toBe('atlas');
    expect(move('ArrowLeft', null)).toBe('atlas');
  });

  it('steps by where its item is now, though the order has changed', () => {
    expect(move('ArrowRight', 'atlas', ['harbor', 'atlas', 'quill'], row)).toBe('quill');
  });

  it('goes on from where an item that is gone was', () => {
    expect(move('ArrowRight', 'harbor', ['atlas', 'quill'], row)).toBe('quill');
    expect(move('ArrowLeft', 'harbor', ['atlas', 'quill'], row)).toBe('atlas');
    // None left on that side: the nearest on the other.
    expect(move('ArrowRight', 'quill', ['atlas', 'harbor'], row)).toBe('harbor');
    expect(move('ArrowLeft', 'atlas', ['harbor', 'quill'], row)).toBe('harbor');
    // None it knew is left.
    expect(move('ArrowRight', 'quill', ['ember'], row)).toBe('ember');
  });

  it('takes no other key, and nothing with nothing to go to', () => {
    expect(move('Enter', 'atlas')).toBeNull();
    expect(move('Tab', 'atlas')).toBeNull();
    expect(move('ArrowRight', null, [])).toBeNull();
    expect(move('End', 'atlas', [], row)).toBeNull();
  });
});
