import { describe, expect, it } from 'vitest';
import { DELAY_MS, GRACE_MS, placeTip, Tips, type Shown } from './tips';

/** A controller on a clock the test moves by hand. */
function rig() {
  let now = 0;
  let timer: { at: number; fn: () => void } | null = null;
  const shown: (Shown | null)[] = [];
  const tips = new Tips({
    now: () => now,
    schedule: (fn, ms) => {
      timer = { at: now + ms, fn };
      return () => (timer = null);
    },
    render: (s) => shown.push(s),
  });
  const advance = (ms: number) => {
    now += ms;
    if (timer && timer.at <= now) {
      const { fn } = timer;
      timer = null;
      fn();
    }
  };
  return { tips, advance, last: () => shown.at(-1) ?? null, renders: () => shown.length };
}

const a = {};
const b = {};

describe('Tips', () => {
  it('waits a moment before showing, so sweeping the pointer across the page shows nothing', () => {
    const { tips, advance, last } = rig();
    tips.point(a, 'Memory', 10, 20);
    advance(DELAY_MS - 1);
    expect(last()).toBeNull();
    advance(1);
    expect(last()).toMatchObject({ text: 'Memory', x: 10, y: 20 });
  });

  it('shows nothing for something only passed over', () => {
    const { tips, advance, last } = rig();
    tips.point(a, 'Memory', 10, 20);
    advance(DELAY_MS / 2);
    tips.point(null, null, 0, 0);
    advance(DELAY_MS);
    expect(last()).toBeNull();
  });

  it('follows the pointer and the text over one thing without starting the wait again', () => {
    const { tips, advance, last } = rig();
    tips.point(a, '13:00 · 1 GiB', 10, 20);
    advance(DELAY_MS / 2);
    tips.point(a, '13:15 · 2 GiB', 30, 20);
    advance(DELAY_MS / 2);
    expect(last()).toMatchObject({ text: '13:15 · 2 GiB', x: 30, y: 20 });
    tips.point(a, '13:30 · 3 GiB', 40, 21);
    expect(last()).toMatchObject({ text: '13:30 · 3 GiB', x: 40, y: 21 });
  });

  it('moves straight to a neighbour once one is showing, and for a moment after it hides', () => {
    const { tips, advance, last } = rig();
    tips.point(a, 'one', 0, 0);
    advance(DELAY_MS);
    tips.point(b, 'two', 5, 0);
    expect(last()).toMatchObject({ text: 'two', x: 5, y: 0 });
    tips.point(null, null, 0, 0);
    expect(last()).toBeNull();
    advance(GRACE_MS - 1);
    tips.point(a, 'one', 0, 0);
    expect(last()).toMatchObject({ text: 'one', x: 0, y: 0 });
  });

  it('waits again once the pointer has rested on nothing for a while', () => {
    const { tips, advance, last } = rig();
    tips.point(a, 'one', 0, 0);
    advance(DELAY_MS);
    tips.point(null, null, 0, 0);
    advance(GRACE_MS);
    tips.point(b, 'two', 0, 0);
    expect(last()).toBeNull();
    advance(DELAY_MS);
    expect(last()).toMatchObject({ text: 'two', x: 0, y: 0 });
  });

  it('treats empty text as nothing to show', () => {
    const { tips, advance, last, renders } = rig();
    tips.point(a, '', 0, 0);
    advance(DELAY_MS);
    expect(last()).toBeNull();
    expect(renders()).toBe(0);
  });

  it('says what it shows is for, so its card can be found', () => {
    const { tips, advance, last } = rig();
    tips.point(a, 'one', 0, 0);
    advance(DELAY_MS);
    expect(last()?.target).toBe(a);
  });
});

describe('Tips, by the keyboard', () => {
  const at = { x: 100, y: 60, above: 40 };

  it('shows for what the focus is on after the same rest, at the element, not the pointer', () => {
    const { tips, advance, last } = rig();
    tips.focus(a, 'Stop it first', at);
    advance(DELAY_MS - 1);
    expect(last()).toBeNull();
    advance(1);
    expect(last()).toEqual({ target: a, text: 'Stop it first', x: 100, y: 60, above: 40 });
    expect(tips.focused).toBe(a);
  });

  it('stays while the pointer rests, though the page scrolls something else under it, or is on nothing', () => {
    const { tips, advance, last } = rig();
    tips.point(null, null, 5, 5);
    tips.focus(a, 'one', at);
    advance(DELAY_MS);
    tips.point(b, 'two', 5, 5); // the browser says a move, but the pointer is where it was
    expect(last()?.text).toBe('one');
    tips.point(null, null, 9, 9);
    expect(last()?.text).toBe('one');
  });

  it('gives way to what the pointer is moved to', () => {
    const { tips, advance, last } = rig();
    tips.point(null, null, 5, 5);
    tips.focus(a, 'one', at);
    advance(DELAY_MS);
    tips.point(b, 'two', 6, 5);
    expect(last()).toMatchObject({ target: b, text: 'two', x: 6, y: 5 });
    expect(last()?.above).toBeUndefined();
    expect(tips.focused).toBeNull();
  });

  it('goes as the focus does, leaving alone one the pointer shows', () => {
    const { tips, advance, last } = rig();
    tips.focus(a, 'one', at);
    advance(DELAY_MS);
    tips.blur();
    expect(last()).toBeNull();
    tips.point(b, 'two', 1, 1);
    tips.blur();
    expect(last()?.text).toBe('two');
  });

  it('is not put away by something the pointer leaves', () => {
    const { tips, advance, last } = rig();
    tips.focus(a, 'one', at);
    advance(DELAY_MS);
    tips.leave(b);
    expect(last()?.text).toBe('one');
    tips.point(b, 'two', 1, 1);
    tips.leave(b);
    expect(last()).toBeNull();
  });

  it('goes when what it is for has nothing more to say', () => {
    const { tips, advance, last } = rig();
    tips.focus(a, 'Stop it first', at);
    advance(DELAY_MS);
    tips.focus(a, '', at);
    expect(last()).toBeNull();
    expect(tips.focused).toBeNull();
  });
});

describe('Tips, as what is said changes', () => {
  const at = { x: 100, y: 60, above: 40 };

  it('says the new text where it is, whichever opened it, and goes with nothing left to say', () => {
    for (const open of [(t: Tips) => t.point(a, 'one', 3, 4), (t: Tips) => t.focus(a, 'one', at)]) {
      const { tips, advance, last } = rig();
      open(tips);
      advance(DELAY_MS);
      const was = last();
      tips.say(a, 'two');
      expect(last()).toEqual({ ...was, text: 'two' });
      tips.say(a, undefined);
      expect(last()).toBeNull();
    }
  });

  it('says the new text once it shows, if it was still waiting', () => {
    const { tips, advance, last } = rig();
    tips.point(a, 'one', 3, 4);
    tips.say(a, 'two');
    expect(last()).toBeNull();
    advance(DELAY_MS);
    expect(last()?.text).toBe('two');
  });

  it("leaves another's alone", () => {
    const { tips, advance, last } = rig();
    tips.point(a, 'one', 3, 4);
    advance(DELAY_MS);
    tips.say(b, 'two');
    tips.say(b, undefined);
    expect(last()?.text).toBe('one');
  });

  it('draws nothing again for the same text in the same place', () => {
    const { tips, advance, renders } = rig();
    tips.focus(a, 'one', at);
    advance(DELAY_MS);
    tips.focus(a, 'one', { ...at });
    expect(renders()).toBe(1);
    tips.focus(a, 'one', { ...at, y: 61 });
    expect(renders()).toBe(2);
  });
});

describe('placeTip', () => {
  const page = { width: 1000, height: 600 };
  const tip = { width: 200, height: 50 };
  const of = { target: a, text: 'one' };

  it('puts one for the pointer beside it, on the side with the room', () => {
    expect(placeTip({ ...of, x: 100, y: 100 }, tip, page)).toEqual({ left: 112, top: 116 });
    expect(placeTip({ ...of, x: 950, y: 580 }, tip, page)).toEqual({ left: 738, top: 522 });
  });

  it('puts one for the focus under its element, clear of the focus ring, or above it with no room under', () => {
    expect(placeTip({ ...of, x: 100, y: 100, above: 80 }, tip, page)).toEqual({ left: 100, top: 108 });
    expect(placeTip({ ...of, x: 100, y: 580, above: 550 }, tip, page)).toEqual({ left: 100, top: 492 });
  });

  it('keeps one for the focus within the page sideways', () => {
    expect(placeTip({ ...of, x: 950, y: 100, above: 80 }, tip, page)?.left).toBe(792);
    expect(placeTip({ ...of, x: -30, y: 100, above: 80 }, tip, page)?.left).toBe(8);
  });

  it('draws none for an element scrolled out of sight', () => {
    expect(placeTip({ ...of, x: 100, y: -5, above: -25 }, tip, page)).toBeNull();
    expect(placeTip({ ...of, x: 100, y: 640, above: 620 }, tip, page)).toBeNull();
  });
});
