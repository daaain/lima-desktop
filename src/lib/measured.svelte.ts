// `system df` per VM: what each image holds alone, and each volume's size and how many containers
// use it. It walks every volume, so it runs once per VM when the app first sees it running
// (podmanLists.svelte.ts), then only when asked; the Images and Volumes views share one
// measurement, and a VM that was measured is measured again after something is removed from it.
import { api } from './api';
import { imageOwnSizes } from './images';
import { fromEachVm, type VmError } from './perVm';
import { press } from './press';
import { volumeUsage, type VolumeUsage } from './volumes';

export interface Measurement {
  /** When it was taken, ms. */
  at: number;
  /** Image id → bytes it holds alone. */
  images: Map<string, number>;
  volumes: Map<string, VolumeUsage>;
}

class Measured {
  byVm = $state<Record<string, Measurement>>({});
  failed = $state<VmError[]>([]);
  #pending = $state(0);
  /** VM → when it was last asked to be measured, ms. */
  #tried = new Map<string, number>();
  #asks = 0;
  /** VM → the last measurement asked of it, while that's under way. */
  #underWay = new Map<string, number>();

  get measuring() {
    return this.#pending > 0;
  }

  /** Measure those of `vms` never measured, unless tried within `retryMs`. */
  once(vms: string[], retryMs: number) {
    const now = Date.now();
    const due = vms.filter((vm) => !this.byVm[vm] && now - (this.#tried.get(vm) ?? -Infinity) >= retryMs);
    return this.measure(due);
  }

  async measure(vms: string[]) {
    if (vms.length === 0) return;
    const ask = ++this.#asks;
    for (const vm of vms) {
      this.#tried.set(vm, Date.now());
      this.#underWay.set(vm, ask);
    }
    this.#pending++;
    const { ok, failed } = await fromEachVm(vms, api.systemDf);
    const at = Date.now();
    // It re-sorts the lines, one of which may be being clicked.
    await press.over();
    // A VM asked again since (after a removal) has a newer answer, or one coming: this one is stale.
    const last = ({ vm }: { vm: string }) => this.#underWay.get(vm) === ask;
    const next = { ...this.byVm };
    for (const { vm, value } of ok.filter(last)) next[vm] = { at, images: imageOwnSizes(value), volumes: volumeUsage(value) };
    for (const { vm } of failed.filter(last)) delete next[vm];
    this.byVm = next;
    this.failed = [...this.failed.filter((f) => !last(f)), ...failed.filter(last)];
    for (const vm of vms) if (last({ vm })) this.#underWay.delete(vm);
    this.#pending--;
  }

  /** After a removal or prune in `vm`: its sizes are stale, so measure it again if it was measured, or is being. */
  async changed(vm: string) {
    if (this.byVm[vm] || this.#underWay.has(vm)) await this.measure([vm]);
  }

  /** The measurement of each of `vms`, or null unless every one of them has one. */
  every(vms: string[]): Measurement[] | null {
    const all = vms.map((vm) => this.byVm[vm]);
    return vms.length && all.every(Boolean) ? all : null;
  }

  /** When the oldest measurement of `vms` was taken. */
  oldest(vms: string[]): number | null {
    const at = vms.map((vm) => this.byVm[vm]?.at).filter((t): t is number => t != null);
    return at.length ? Math.min(...at) : null;
  }
}

export const measured = new Measured();
