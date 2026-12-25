import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The `system df` calls not answered yet, in the order they were made. */
const asked: { vm: string; size(bytes: number): Promise<void>; fail(error: string): Promise<void> }[] = [];
const settled = () => new Promise<void>((go) => setTimeout(go));
vi.mock('./api', () => ({
  api: {
    systemDf: (vm: string) =>
      new Promise((ok, no) =>
        asked.push({
          vm,
          size: (Size) => (ok({ Images: [], Containers: [], Volumes: [{ VolumeName: 'data', Links: 0, Size, ReclaimableSize: Size }] }), settled()),
          fail: (error) => (no(error), settled()),
        }),
      ),
  },
}));

describe('measured', () => {
  let measured: typeof import('./measured.svelte').measured;
  const size = (vm: string) => measured.byVm[vm]?.volumes.get('data')?.size;
  beforeEach(async () => {
    asked.length = 0;
    vi.resetModules();
    ({ measured } = await import('./measured.svelte'));
  });

  it('measures a VM again after a removal in it, if it was measured', async () => {
    measured.changed('atlas');
    expect(asked).toHaveLength(0);
    measured.measure(['atlas']);
    await asked[0].size(10);
    measured.changed('atlas');
    await asked[1].size(5);
    expect(size('atlas')).toBe(5);
    expect(measured.measuring).toBe(false);
  });

  it('measures it again too after a removal while the first measurement is still under way', async () => {
    measured.measure(['atlas', 'borg']);
    measured.changed('atlas');
    expect(asked.map((a) => a.vm)).toEqual(['atlas', 'borg', 'atlas']);
    await asked[0].size(10);
    await asked[1].size(20);
    await asked[2].size(5);
    expect([size('atlas'), size('borg')]).toEqual([5, 20]);
  });

  it('keeps the last asked for, though one asked before the removal is answered after it', async () => {
    measured.measure(['atlas']);
    measured.changed('atlas');
    await asked[1].size(5);
    await asked[0].size(10);
    expect(size('atlas')).toBe(5);
    expect(measured.measuring).toBe(false);
  });

  it("keeps it when the one before fails late, whose error isn't shown", async () => {
    measured.measure(['atlas']);
    measured.changed('atlas');
    await asked[1].size(5);
    await asked[0].fail('no answer');
    expect(size('atlas')).toBe(5);
    expect(measured.failed).toEqual([]);
  });

  it("keeps the last one's error when the one before is answered late", async () => {
    measured.measure(['atlas']);
    measured.changed('atlas');
    await asked[1].fail('no answer');
    await asked[0].size(10);
    expect(size('atlas')).toBeUndefined();
    expect(measured.failed).toEqual([{ vm: 'atlas', error: 'no answer' }]);
  });
});
