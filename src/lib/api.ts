// The backend's commands, typed. Shapes mirror src-tauri/src/{collector,lima,marker,podman,store}.rs.
import { invoke } from '@tauri-apps/api/core';

export type MarkerState = 'none' | 'active' | 'inherited' | 'unreadable';
export interface Marker {
  state: MarkerState;
  manager?: string;
  url?: string;
  group?: string;
  hint?: string;
  locked: string[];
  source?: 'meta' | 'file';
}

export interface Instance {
  name: string;
  status: string;
  dir: string;
  vmType: string;
  arch: string;
  cpus: number;
  memory: number;
  disk: number;
  protected: boolean;
  limaVersion: string;
  podmanSocket?: string;
  marker: Marker;
}

export type Latest = Record<string, number>;

/** Compose containers whose history is drawn as one (`api.composeSeries`). */
export interface ComposeOf {
  vm: string;
  project: string;
  line?: { service: string; name: string };
}

/** Whose history a chart draws: an entity's own, or compose containers added up. */
export type HistoryOf = number | ComposeOf;

export interface ContainerLive {
  id: string;
  name: string;
  image: string;
  imageId: string;
  state: string;
  status: string;
  created: number;
  /** Unix seconds of the last start; null if it never started. */
  startedAt: number | null;
  composeProject?: string;
  composeService?: string;
  podName?: string;
  labels: Record<string, string>;
  /** What it publishes, in the guest. */
  ports: Port[];
  entity?: number;
  latest: Latest;
}

/** A published port (podman::Port): `range` ports from `hostPort` on the guest's `hostIp` (every
 *  address when empty) reach as many from `containerPort`. */
export interface Port {
  hostIp: string;
  hostPort: number;
  containerPort: number;
  range: number;
  protocol: string;
}

export interface VmLive {
  instance: Instance;
  entity?: number;
  latest: Latest;
  probeError?: string;
  podmanError?: string;
  /** Why OOM kills come without the kernel's detail (no journal, or not readable), if they do. */
  oomDetailError?: string | null;
  /** Unix ms of the last probe block, while the VM has stopped responding since. */
  stalledSince?: number | null;
  containers: ContainerLive[];
}

/**
 * A VM that stopped responding: its probe fell silent while Lima still reported it running
 * (store::StallRecord). What memory looked like comes from the last reading before.
 */
export interface VmStall {
  vm: string;
  /** Unix ms of the last probe block before the silence. */
  start: number;
  /** Unix ms; null while it goes on, or when the app quit before it ended. */
  end: number | null;
  /** How it ended; null while it goes on. */
  endReason: 'resumed' | 'stopped' | 'rebooted' | 'unknown' | null;
  /** Bytes, at the last reading. */
  memUsed: number | null;
  memTotal: number | null;
  /** ‰ of the time stalled on memory: the highest in the minute before. */
  psiMemSome: number | null;
  psiMemFull: number | null;
  /** The container using the most memory at the last reading, and how much. */
  containerId: string | null;
  containerMem: number | null;
  containerName: string | null;
  composeProject: string | null;
  composeService: string | null;
}

/** One process killed for want of memory (store::OomRecord). */
export interface OomEvent {
  ts: number;
  vm: string;
  /** 'kernel': from the kernel's own report; 'counter': only a counter rose. */
  source: 'kernel' | 'counter';
  /** The kernel's constraint: 'CONSTRAINT_MEMCG' (a cgroup's own limit), 'CONSTRAINT_NONE' (the whole VM), … */
  constraint: string | null;
  containerId: string | null;
  /** The cgroup whose limit was hit, else the killed task's. */
  cgroup: string | null;
  process: string | null;
  pid: number | null;
  /** Bytes: the cgroup's limit when it was hit. */
  memLimit: number | null;
  /** Bytes: the killed task's anonymous memory. */
  anonRss: number | null;
  /** Why there's no kernel detail (counter-derived only). */
  detail: string | null;
  containerName: string | null;
  composeProject: string | null;
  composeService: string | null;
}

/** lima.rs `LimaProblem`. */
export interface LimaProblem {
  kind: 'notInstalled' | 'failed' | 'notAnswering' | 'other';
  message: string;
  /** Where limactl was looked for, when it wasn't found. */
  searched: string[];
  /** The OS the app runs on (Rust's std::env::consts::OS: 'macos', 'linux', …). */
  os: string;
}

/** What the computer the app runs on has (collector.rs `Host`). */
export interface Host {
  cpus: number;
  /** Bytes of RAM. */
  memory: number;
  /** Bytes: the size of the filesystem Lima keeps its instances on. */
  disk: number;
}

export type UnsavedWhy = 'diskFull' | 'locked' | 'notWritable' | 'damaged' | 'other';

/** The history can't be saved: `since` when (ms), and whether some of what was measured since is lost already.
 * `closed`: its file couldn't be opened, so what was recorded before can't be shown either. */
export interface Unsaved {
  since: number;
  why: UnsavedWhy;
  dropped: boolean;
  closed: boolean;
}

/** The history was damaged, so a new one was started `at` (ms); the old one is the file `kept`. */
export interface StartedAgain {
  at: number;
  kept: string;
}

export interface Snapshot {
  vms: VmLive[];
  /** Absent when it couldn't be read. */
  host?: Host | null;
  /** What's wrong with Lima itself; the VMs are then as last seen. */
  limaProblem?: LimaProblem | null;
  updated: number;
  storeBytes: number;
  /** Set while the history can't be saved (store.rs `Unsaved`). */
  unsaved?: Unsaved | null;
  /** Set once the history was found damaged, in this run of the app (store.rs `StartedAgain`). */
  startedAgain?: StartedAgain | null;
  retention?: { rawDays: number; rollupDays: number };
  /** Seconds between measurements of each running VM; the UI polls at the same pace. */
  intervalSecs?: number;
  /** What the whole computer is using now (collector.rs `HostLive`); absent before its first reading. */
  hostUse?: HostLive | null;
}

/**
 * The whole computer's latest reading, named as `store::HOST_METRICS`: memory in bytes (`mem_used` as
 * Activity Monitor counts it, `mem_total`, `mem_wired`, `mem_compressed`), CPU in millicores (`cpu_mc`
 * busy, `cpu_total_mc` all the cores) and the disk Lima's instances are on (`disk_used`, `disk_total`).
 * A value that couldn't be read is absent. `entity` is its history's, for `series`.
 */
export interface HostLive {
  entity?: number | null;
  latest: Record<string, number>;
}

/** Light or dark: as the computer is, or always one (settings::Theme). */
export type Theme = 'system' | 'light' | 'dark';
export const THEMES: readonly Theme[] = ['system', 'light', 'dark'];

/** What one of the menu bar's items draws (settings::Drawing): a moving trace, an upright bar, or nothing. */
export type Drawing = 'off' | 'trace' | 'bar';
export const DRAWINGS: readonly Drawing[] = ['trace', 'bar', 'off'];

/** One of the menu bar's items (settings::Item): its drawing, and whether its figure is beside it. With neither, it isn't there. */
export interface MenuBarItem {
  drawing: Drawing;
  figure: boolean;
}

/**
 * The menu bar's items (settings::MenuBar): one per resource, each the whole computer's use as a figure,
 * the VMs' part drawn pale at the bottom and everything else solid above it. With all three off, the app's
 * own icon stays as the way back in. `names` puts "mem", "cpu", "disk" small under each figure, or on its
 * side beside a drawing alone.
 */
export interface MenuBar {
  memory: MenuBarItem;
  cpu: MenuBarItem;
  disk: MenuBarItem;
  names: boolean;
  warn: Warn;
}

/**
 * When each menu bar item, and the popover's figure, turns the warning colour (settings::Warn); null is
 * never. The main window's warnings are another matter: each VM's are past three quarters of its own size.
 */
export interface Warn {
  /** Past this percent of the computer's memory in use: one of `WARN_PCTS`. */
  memoryPct: number | null;
  /** Past this percent of the computer's CPU in use: one of `WARN_PCTS`. */
  cpuPct: number | null;
  /** With less than this many GB (powers of 1000, as Finder counts a disk) free: one of `WARN_FREE_GB`. */
  diskFreeGb: number | null;
}
/** The percents in use memory and CPU can warn past (settings::WARN_PCTS). */
export const WARN_PCTS = [50, 60, 70, 75, 80, 85, 90, 95] as const;
/** The GB free a disk can warn under (settings::WARN_FREE_GB). */
export const WARN_FREE_GB = [10, 25, 50, 100, 200] as const;

/** What's chosen in Settings (settings.rs). */
export interface Settings {
  /** One of `INTERVALS`. */
  intervalSecs: number;
  theme: Theme;
  menuBar: MenuBar;
  /** Closing the window leaves the app recording, in the menu bar; Quit (⌘Q, or the popover's) stops it. */
  keepRunning: boolean;
  /** Ask GitHub once a day whether a newer version is out; off, nothing is asked. */
  checkUpdates: boolean;
}
/** How often a running VM can be measured, in seconds (settings::INTERVALS). */
export const INTERVALS = [1, 2, 5, 10] as const;

export interface Band {
  min: (number | null)[];
  max: (number | null)[];
  avg: (number | null)[];
}
export interface Series {
  /** Seconds between samples where they come steadily (the sparsest, if the interval changed in
   *  the range); 60 beyond 6 h, where minutes are kept; 0 until there are enough to tell. */
  sampleSecs: number;
  ts: number[];
  metrics: Record<string, Band>;
}
export interface Summary {
  min?: number;
  max?: number;
  avg?: number;
  p95?: number;
  samples: number;
}

export interface Image {
  id: string;
  /** `repository:tag` references; empty for a dangling image. */
  tags: string[];
  /** Unix seconds; 0 when the image doesn't say (reproducible builds). */
  created: number;
  /** Bytes, counting the layers it shares with other images: sizes don't add up. */
  size: number;
  /** How many containers use it, in any state: the VM's engine's own count. */
  containers: number;
  /** The image it was built on, as libpod links them; null for a base. */
  parent: string | null;
  /**
   * A build step `podman images` hides: an untagged parent of other images no container runs.
   * Not listed, but podman removes it with the last image built on it.
   */
  intermediate: boolean;
}

/** One step of an image's history, newest first (podman.rs `Layer`). */
export interface Layer {
  /** The image this step made, when kept here; null for a pulled image's steps. */
  id: string | null;
  /** Unix seconds; 0 when the image doesn't say. */
  created: number;
  /** The instruction, as the builder recorded it. */
  createdBy: string;
  /** Bytes it added; 0 for a change to the config only. */
  size: number;
  comment: string;
  tags: string[];
}

export interface Volume {
  name: string;
  driver: string;
  /** A path inside the guest. */
  mountpoint: string;
  /** RFC 3339. */
  createdAt: string;
}

/** A folder of podman's in the guest whose files can be looked at (commands.rs `Source`). */
export type FileSource =
  | { kind: 'volume'; name: string }
  /** `layer`: which of the image's layers, newest first — the n-th history step with a size. */
  | { kind: 'layer'; image: string; layer: number };

/** A file or directory in a volume or a layer (guest_files.rs `Entry`). */
export interface FileEntry {
  name: string;
  /** 'removed': in a layer, a whiteout — it deletes what a lower layer had under this name. */
  kind: 'dir' | 'file' | 'link' | 'other' | 'removed';
  /** Bytes; meaningful for a file. */
  size: number;
  /** Unix seconds. */
  modified: number;
}
export interface FileListing {
  /** Relative to the folder: '' is its top. */
  path: string;
  entries: FileEntry[];
  /** Too many to list them all. */
  truncated: boolean;
}
export interface FilePeek {
  path: string;
  size: number;
  /** Null when it isn't text. */
  text: string | null;
  truncated: boolean;
}

export interface Pruned {
  removed: number;
  /** Bytes freed. */
  reclaimed: number;
  errors: string[];
}

/** Which of the computer's resources a stack is of: memory (bytes), CPU (millicores), the disk Lima uses (bytes). */
export type StackMetric = 'mem' | 'cpu' | 'disk';

/**
 * One resource over a range, for the menu bar's stacked chart (commands::host_stack): the whole computer's
 * use and size, and each VM's own part (what its processes hold on the host: memory footprint, CPU, disk
 * image), all on the same buckets `ts` (bucket starts, unix ms). A bucket's value is the average of its
 * samples; null where nothing was measured. A VM's `peak` is the most it reached in the range.
 * Memory has the computer's wired memory too (the kernel's, the GPU's and drivers': never paged out or
 * compressed, and none of it the VMs'). Everything else is `used` less the VMs (and wired).
 */
export interface Stack {
  ts: number[];
  used: (number | null)[];
  total: (number | null)[];
  /** Memory only. */
  wired?: (number | null)[];
  vms: { name: string; avg: (number | null)[]; peak: number | null }[];
}

/** One app on this computer (commands::top_apps): its processes added up, those in an `.app` bundle under the outermost one. */
export interface TopApp {
  name: string;
  /** Bytes of memory (its share of the memory in use), or millicores of CPU. */
  value: number;
  processes: number;
  /** Memory only: what Activity Monitor says, its processes' footprints added up, where they can be read. */
  reported?: number;
}

/** The apps using the most of a resource now, the largest first, leaving out the VMs' own processes. */
export interface TopApps {
  apps: TopApp[];
  /** CPU only: the first sample after a while, with nothing yet to measure from. */
  pending: boolean;
}

export type VmAction = 'start' | 'stop' | 'restart' | 'delete';
/** A line of a container's log as podman sent it: its RFC 3339 time, a space, the text; and its
 * stream, null for a TTY container's (one stream). */
export interface RawLogLine {
  stream: 'stdout' | 'stderr' | null;
  line: string;
  /** It was longer than the backend keeps a line (16 KiB): its start, ending with "…". */
  cut?: boolean;
  /** On the first line only: older lines were left out, to keep the answer within its size (8 MiB)
   * or the count asked for, so this isn't where the log (or the time asked from) begins. */
  earlierDropped?: boolean;
}

export type ContainerAction = 'start' | 'stop' | 'restart' | 'remove';

export const api = {
  snapshot: () => invoke<Snapshot>('snapshot'),
  settings: () => invoke<Settings>('settings'),
  /** The platform the app runs on, as Rust names it ("macos", "linux"). */
  platform: () => invoke<string>('platform'),
  setSettings: (settings: Settings) => invoke<Settings>('set_settings', { settings }),
  /** The menu bar popover's chart: `metric` over [from, to] in about `points` buckets. */
  hostStack: (metric: StackMetric, from: number, to: number, points = 120) =>
    invoke<Stack>('host_stack', { metric, from, to, points }),
  /** The `n` apps using the most memory or CPU now, for the popover to list under everything else. */
  topApps: (metric: 'mem' | 'cpu', n = 5) => invoke<TopApps>('top_apps', { metric, n }),
  /** Shows the main window, making it again if it was closed. */
  openMain: () => invoke<void>('open_main'),
  /** Quits the app, and with it the recording. */
  quit: () => invoke<void>('quit'),
  /** Sizes the menu bar's popover window to its page: `height` in logical px (the backend keeps it to 200–900). */
  fitPopover: (height: number) => invoke<void>('fit_popover', { height }),
  vmAction: (name: string, action: VmAction) => invoke<void>('vm_action', { name, action }),
  vmResize: (name: string, resize: { cpus?: number; memory?: number; disk?: number }) =>
    invoke<void>('vm_resize', { name, resize }),
  containerAction: (vm: string, id: string, action: ContainerAction) =>
    invoke<void>('container_action', { vm, id, action }),
  /** A container's newest `tail` lines (at most 20,000), only those since `since` and up to the end
   * of the millisecond `until` (both Unix ms) if given: `until` pages back (`pageUntil` sets it to
   * the end of what the oldest held line's stamp could stand for), and sends that millisecond whole,
   * lines already held included. */
  containerLogs: (vm: string, id: string, tail = 500, since: number | null = null, until: number | null = null) =>
    invoke<RawLogLine[]>('container_logs', { vm, id, tail, since, until }),
  containerInspect: (vm: string, id: string) => invoke<unknown>('container_inspect', { vm, id }),
  systemDf: (vm: string) => invoke<Record<string, unknown>>('system_df', { vm }),
  images: (vm: string) => invoke<Image[]>('images', { vm }),
  imageHistory: (vm: string, id: string) => invoke<Layer[]>('image_history', { vm, id }),
  /** `reference`: a `repository:tag` (untags it), or an id for a dangling image. */
  imageRemove: (vm: string, reference: string) => invoke<void>('image_remove', { vm, reference }),
  /** `all = false`: dangling images only; `true`: every image no container uses. */
  imagesPrune: (vm: string, all: boolean) => invoke<Pruned>('images_prune', { vm, all }),
  volumes: (vm: string) => invoke<Volume[]>('volumes', { vm }),
  /** A directory in a volume or a layer, `path` relative to its top ('' for the top). Read-only. */
  files: (vm: string, source: FileSource, path: string) => invoke<FileListing>('guest_files', { vm, source, path }),
  /** The start of a file in a volume or a layer. Read-only. */
  file: (vm: string, source: FileSource, path: string) => invoke<FilePeek>('guest_file', { vm, source, path }),
  volumeRemove: (vm: string, name: string) => invoke<void>('volume_remove', { vm, name }),
  /** Every volume no container uses. */
  volumesPrune: (vm: string) => invoke<Pruned>('volumes_prune', { vm }),
  series: (entity: number, from: number, to: number, points = 600) =>
    invoke<Series>('series', { entity, from, to, points }),
  /** A compose project's containers in a VM added up moment by moment, those removed or recreated
   *  in the range included; with `line`, one line's: the containers it has been, one after another. */
  composeSeries: ({ vm, project, line }: ComposeOf, from: number, to: number, points = 600) =>
    invoke<Series>('compose_series', { vm, project, service: line?.service ?? null, name: line?.name ?? null, from, to, points }),
  summary: (entity: number, from: number, to: number) =>
    invoke<Record<string, Summary>>('summary', { entity, from, to }),
  /** OOM kills in [from, to], newest first; every VM's when `vm` is null. */
  oomEvents: (vm: string | null, from: number, to: number, limit = 500) =>
    invoke<OomEvent[]>('oom_events', { vm, from, to, limit }),
  /** VM stalls overlapping [from, to] (one going on included), newest first; every VM's when `vm` is null. */
  stalls: (vm: string | null, from: number, to: number, limit = 500) =>
    invoke<VmStall[]>('stalls', { vm, from, to, limit }),
  /** A newer version than this one, if the last daily check found one (null with the check off). */
  updateAvailable: () => invoke<Update | null>('update_available'),
};

/** A newer Lima Desktop (updates.rs): its version ("0.3.0"), its release page on GitHub, and the notes
 * of each release since the one running, newest first (none when they couldn't be read). */
export interface Update {
  version: string;
  url: string;
  notes: Notes[];
}

/** One release's notes, as CHANGELOG.md has them: the Markdown under its heading. */
export interface Notes {
  version: string;
  date: string;
  text: string;
}

/** Is `action` locked by the instance's marker (or `limactl protect`)? */
export function locked(inst: Instance, action: string): boolean {
  return inst.marker.locked.includes(action);
}
