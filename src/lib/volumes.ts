// The Volumes view.
import type { Volume } from './api';
import { moment } from './format';
import { matches } from './search';
import { visible } from './visible';

export interface VolumeRow {
  vm: string;
  v: Volume;
  /** Unix seconds. */
  created: number;
}

export function volumeRows(vm: string, volumes: Volume[]): VolumeRow[] {
  return volumes
    .map((v) => ({ vm, v, created: Date.parse(v.createdAt) / 1000 }))
    .sort((a, b) => a.v.name.localeCompare(b.v.name));
}

/** Where a volume is in its VM and when it was created, for its detail and its line's tooltip; the path (empty where podman gives none) apart, as the detail sets it in the monospaced face. */
export function volumeAbout(v: Volume): { lead: string; path: string; rest: string } {
  const created = moment(v.createdAt);
  return {
    lead: v.mountpoint ? 'In the VM at ' : "podman doesn't say where in the VM it is",
    path: visible(v.mountpoint),
    rest: created ? ` · created ${created}` : '',
  };
}

export function filterVolumes(rows: VolumeRow[], f: { vm: string | null; query: string }): VolumeRow[] {
  return rows.filter((r) => (f.vm == null || r.vm === f.vm) && matches(f.query, r.v.name, r.vm));
}

export interface VolumeUsage {
  size: number;
  /** How many containers use it. */
  users: number;
}

/** Per-volume size and users from libpod's `system/df` — slow (it walks every volume), so on demand. */
export function volumeUsage(df: Record<string, unknown>): Map<string, VolumeUsage> {
  const rows = (df.Volumes ?? []) as { VolumeName: string; Links?: number; Size?: number }[];
  return new Map(rows.map((r) => [r.VolumeName, { size: r.Size ?? 0, users: r.Links ?? 0 }]));
}
