import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LONGEST_MS, Press } from './press';

const down = (init: Partial<PointerEvent> = {}) => Object.assign(new Event('pointerdown'), { button: 0 }, init);

describe('Press', () => {
  let page: EventTarget;
  let press: Press;
  let done: ReturnType<typeof vi.fn>;
  const wait = () => press.over().then(done as () => void);
  beforeEach(() => {
    vi.useFakeTimers();
    page = new EventTarget();
    press = new Press(page);
    done = vi.fn();
  });
  afterEach(() => void vi.useRealTimers());

  it('is over at once with no button down', async () => {
    wait();
    await Promise.resolve().then(() => {});
    expect(done).toHaveBeenCalled();
  });

  it('is over once the button is up and the click it makes has been handled', async () => {
    page.dispatchEvent(down());
    wait();
    await vi.advanceTimersByTimeAsync(200);
    expect(done).not.toHaveBeenCalled();
    page.dispatchEvent(new Event('pointerup'));
    // The click follows the pointer's coming up, in the same turn.
    page.addEventListener('click', () => expect(done).not.toHaveBeenCalled());
    await Promise.resolve();
    page.dispatchEvent(new Event('click'));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalled();
  });

  it('is over when the press becomes a drag', async () => {
    page.dispatchEvent(down());
    wait();
    page.dispatchEvent(new Event('pointercancel'));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalled();
  });

  it('waits no longer than a click could last, counted from the press, so one never heard to end holds nothing up', async () => {
    page.dispatchEvent(down());
    await vi.advanceTimersByTimeAsync(LONGEST_MS - 100);
    wait();
    await vi.advanceTimersByTimeAsync(99);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalled();
    done.mockClear();
    wait();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalled();
  });

  it("keeps what waits through a second press, when the first one's end was never heard", async () => {
    page.dispatchEvent(down());
    wait();
    await vi.advanceTimersByTimeAsync(500);
    page.dispatchEvent(down());
    await vi.advanceTimersByTimeAsync(LONGEST_MS - 1);
    expect(done).not.toHaveBeenCalled();
    page.dispatchEvent(new Event('pointerup'));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalled();
  });

  it("isn't ended by the end of the press before, when the two are heard together (a busy page)", async () => {
    page.dispatchEvent(down());
    wait();
    page.dispatchEvent(new Event('pointerup'));
    page.dispatchEvent(down());
    await vi.advanceTimersByTimeAsync(LONGEST_MS - 1);
    expect(done).not.toHaveBeenCalled();
  });

  it('lets go in the order they came, one that came as the button went up being last', async () => {
    const order: string[] = [];
    page.dispatchEvent(down());
    press.over().then(() => order.push('during'));
    page.dispatchEvent(new Event('pointerup'));
    press.over().then(() => order.push('after'));
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['during', 'after']);
  });

  it("doesn't wait for another button's press, which makes no click", async () => {
    page.dispatchEvent(down({ button: 2 }));
    wait();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalled();
  });

  it('waits for a press with Control held, a click like any other on Linux', async () => {
    page.dispatchEvent(down({ ctrlKey: true }));
    wait();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).not.toHaveBeenCalled();
  });
});
