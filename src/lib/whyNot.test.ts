import { describe, expect, it } from 'vitest';
import type { Instance, Marker } from './api';
import { whyNot } from './whyNot';

const vm = (status: string, o: Partial<Instance> = {}, marker: Partial<Marker> = {}) =>
  ({ name: 'harbor', status, protected: false, marker: { state: 'none', locked: [], ...marker }, ...o }) as Instance;
const foldyard = { state: 'active', manager: 'foldyard', hint: 'Use `fy` to stop it.' } as Partial<Marker>;

describe('whyNot', () => {
  it('says nothing of what can be done', () => {
    expect(whyNot(vm('Running'), 'stop')).toBeUndefined();
    expect(whyNot(vm('Running'), 'restart')).toBeUndefined();
    expect(whyNot(vm('Stopped'), 'start')).toBeUndefined();
    expect(whyNot(vm('Stopped'), 'delete')).toBeUndefined();
    expect(whyNot(vm('Stopped'), 'resize')).toBeUndefined();
    // A broken VM can still be deleted.
    expect(whyNot(vm('Broken'), 'delete')).toBeUndefined();
  });

  it('says what to do first', () => {
    expect(whyNot(vm('Running'), 'delete')).toBe('Stop it first');
    expect(whyNot(vm('Running'), 'resize')).toBe('Stop the VM to resize it');
  });

  it('says why a VM that neither runs nor is stopped can be neither started nor resized', () => {
    expect(whyNot(vm('Broken'), 'start')).toBe('Lima says its status is Broken: only a stopped VM can be started');
    expect(whyNot(vm('Broken'), 'resize')).toBe('Lima says its status is Broken: only a stopped VM can be resized');
  });

  it("names the tool it's managed by, before anything that stopping it wouldn't change", () => {
    const said = 'Managed by foldyard — Use `fy` to stop it.';
    expect(whyNot(vm('Running', {}, { ...foldyard, locked: ['stop'] }), 'stop')).toBe(said);
    expect(whyNot(vm('Running', {}, { ...foldyard, locked: ['delete'] }), 'delete')).toBe(said);
    expect(whyNot(vm('Running', {}, { ...foldyard, locked: ['resize'] }), 'resize')).toBe(said);
    expect(whyNot(vm('Stopped', {}, { state: 'unreadable', locked: ['start'] } as Partial<Marker>), 'start')).toBe('Managed by another tool');
  });

  it('takes a restart for a stop and a start', () => {
    expect(whyNot(vm('Running', {}, { ...foldyard, locked: ['start'] }), 'restart')).toMatch(/^Managed by foldyard/);
    expect(whyNot(vm('Running', {}, { ...foldyard, locked: ['stop'] }), 'restart')).toMatch(/^Managed by foldyard/);
  });

  it('says a VM is protected, where that is what keeps it', () => {
    expect(whyNot(vm('Stopped', { protected: true }, { locked: ['delete'] }), 'delete')).toBe('Protected with `limactl protect`');
  });
});
