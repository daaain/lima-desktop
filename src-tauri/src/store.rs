//! The metrics history: SQLite, one row per (entity, minute) of samples (1 Hz unless Settings asks
//! for fewer), compressed.
//!
//! Layout (measured in docs/design/metrics-storage.md): a row per sample costs ~13 B, a row per
//! entity per tick ~4 B, a minute chunk of delta+varint+zstd columns <1 B per sample — ~0.5 GB for
//! a week of 10 VMs and 100 containers at 1 Hz. Rollups (per-minute min/max/avg, in hour chunks)
//! keep the long tail: max is what right-sizing needs, and it survives the rollup.
//!
//! Writes are in memory until `flush` (the collector calls it every few seconds), which upserts the
//! touched chunks in one transaction; a chunk already on disk is loaded and extended, so a restart
//! mid-minute loses nothing that was flushed.

use rusqlite::{Connection, ErrorCode, OptionalExtension, params};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

use crate::oom::{OomEvent, Source};
use crate::stall::{End, Stall};

/// A value the sample didn't have (PSI on a kernel without it, a counter's first reading).
pub const ABSENT: i64 = -1;
const CODEC_VERSION: u64 = 1;
const ZSTD_LEVEL: i32 = 3;
pub const MINUTE: i64 = 60_000;
const HOUR: i64 = 3_600_000;
/// Spans up to this long are answered from raw samples; longer ones from minute rollups.
const RAW_QUERY_SPAN: i64 = 6 * HOUR;
/// Samples kept in memory while they can't be saved: some 40 MB of them. At one a second, hours of a
/// few containers, or half an hour of a hundred.
const MAX_UNSAVED_ROWS: usize = 200_000;
/// Saves failing one after another before it's said (half a minute of them): one or two may only
/// have met another program's lock.
const FAILED_SAVES_SAID: u32 = 3;

/// With less than this free, it's for want of room that the history doesn't open: APFS keeps some
/// back, and calls a megabyte free where not one more byte can be written.
const ROOM_TO_OPEN: u64 = 16 << 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Vm,
    Container,
    /// The computer itself (`host_use.rs`): one entity.
    Host,
    /// A compose project in a VM: its running containers added up at each stats round, as the
    /// collector samples them (keyed by the project's name).
    Project,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Kind::Vm => "vm",
            Kind::Container => "container",
            Kind::Host => "host",
            Kind::Project => "project",
        }
    }
    fn parse(s: &str) -> Kind {
        match s {
            "vm" => Kind::Vm,
            "host" => Kind::Host,
            "project" => Kind::Project,
            _ => Kind::Container,
        }
    }
    /// Column names, in storage order. Only ever APPEND to these: old chunks decode with the
    /// columns they had, the rest read as absent.
    pub fn metrics(self) -> &'static [&'static str] {
        match self {
            Kind::Vm => VM_METRICS,
            Kind::Container | Kind::Project => CT_METRICS,
            Kind::Host => HOST_METRICS,
        }
    }
}

/// Guest-side unless prefixed `host_`. cpu in millicores; memory/disk in bytes (mem_own: the
/// guest's anon + shmem, its processes' own memory, as a container's is; of it, mem_runtime held by
/// the user's systemd instance less its containers (rootless podman), mem_system by system.slice
/// and init.scope, mem_ssh by the login sessions, of which there are ssh_sessions); psi in ‰ of the
/// interval stalled (`some`: at least one task, `full`: all tasks); oom_kills cumulative.
pub const VM_METRICS: &[&str] = &[
    "cpu_mc",
    "mem_used",
    "mem_avail",
    "mem_total",
    "swap_used",
    "psi_mem_some",
    "psi_mem_full",
    "psi_cpu_some",
    "oom_kills",
    "disk_used",
    "disk_size",
    "store_used",
    "store_size",
    "host_rss",
    "host_cpu_mc",
    "host_disk_alloc",
    "host_mem",
    "mem_own",
    "mem_runtime",
    "mem_system",
    "mem_ssh",
    "ssh_sessions",
];
/// cpu in millicores; memory in bytes (mem: podman's figure, the cgroup's memory less its inactive
/// file cache; mem_peak: the cgroup's high-water mark since start; mem_own: its anon + shmem, the
/// part only swap could take away); *_bps in bytes/s; oom_kills cumulative.
pub const CT_METRICS: &[&str] = &[
    "cpu_mc",
    "mem",
    "mem_limit",
    "mem_peak",
    "oom_kills",
    "pids",
    "net_rx_bps",
    "net_tx_bps",
    "blk_r_bps",
    "blk_w_bps",
    "mem_own",
];

/// The whole computer (`host_use.rs`): memory in bytes (used as Activity Monitor counts it, total,
/// wired, compressed), cpu in millicores (busy, and all the cores), and the disk Lima's instances
/// are on in bytes (used, total).
pub const HOST_METRICS: &[&str] = &[
    "mem_used",
    "mem_total",
    "mem_wired",
    "mem_compressed",
    "cpu_mc",
    "cpu_total_mc",
    "disk_used",
    "disk_total",
    "mem_stored",
];

/// Decoded chunk rows: `(ts_ms, values)`.
pub type Rows = Vec<(i64, Vec<i64>)>;
/// A chart bucket being filled: per column min, max, weighted sum, weight.
type Bucket = (Vec<i64>, Vec<i64>, Vec<i128>, Vec<i128>);

// ---- encoding -------------------------------------------------------------------------------

fn zigzag(n: i64) -> u64 {
    ((n << 1) ^ (n >> 63)) as u64
}
fn unzigzag(n: u64) -> i64 {
    ((n >> 1) as i64) ^ -((n & 1) as i64)
}
fn put_varint(mut n: u64, out: &mut Vec<u8>) {
    while n >= 0x80 {
        out.push((n as u8) | 0x80);
        n >>= 7;
    }
    out.push(n as u8);
}
fn get_varint(buf: &[u8], pos: &mut usize) -> Option<u64> {
    let mut n = 0u64;
    let mut shift = 0;
    loop {
        let b = *buf.get(*pos)?;
        *pos += 1;
        n |= ((b & 0x7F) as u64) << shift;
        if b < 0x80 {
            return Some(n);
        }
        shift += 7;
        if shift > 63 {
            return None;
        }
    }
}

/// Rows of `(ts_ms, values)`, all with `ncols` values. Column-major deltas compress best: a gauge
/// that barely moves becomes a run of small numbers, an idle container's a run of zeros.
pub fn encode(rows: &[(i64, Vec<i64>)], ncols: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(rows.len() * (ncols + 1) * 2);
    put_varint(CODEC_VERSION, &mut out);
    put_varint(rows.len() as u64, &mut out);
    put_varint(ncols as u64, &mut out);
    let mut prev = 0;
    for (ts, _) in rows {
        put_varint(zigzag(ts - prev), &mut out);
        prev = *ts;
    }
    for c in 0..ncols {
        let mut prev = 0;
        for (_, vals) in rows {
            let v = vals.get(c).copied().unwrap_or(ABSENT);
            put_varint(zigzag(v.wrapping_sub(prev)), &mut out);
            prev = v;
        }
    }
    zstd::bulk::compress(&out, ZSTD_LEVEL).expect("zstd compress into memory")
}

pub fn decode(blob: &[u8]) -> Option<(Rows, usize)> {
    let buf = zstd::stream::decode_all(blob).ok()?;
    let mut pos = 0;
    if get_varint(&buf, &mut pos)? != CODEC_VERSION {
        return None;
    }
    let n = get_varint(&buf, &mut pos)? as usize;
    let ncols = get_varint(&buf, &mut pos)? as usize;
    let mut rows: Vec<(i64, Vec<i64>)> = Vec::with_capacity(n);
    let mut ts = 0;
    for _ in 0..n {
        ts += unzigzag(get_varint(&buf, &mut pos)?);
        rows.push((ts, Vec::with_capacity(ncols)));
    }
    for _ in 0..ncols {
        let mut v = 0i64;
        for row in rows.iter_mut() {
            v = v.wrapping_add(unzigzag(get_varint(&buf, &mut pos)?));
            row.1.push(v);
        }
    }
    Some((rows, ncols))
}

/// A minute's samples on disk, and those in memory from after them.
fn joined(mut on_disk: Vec<(i64, Vec<i64>)>, mut new: Vec<(i64, Vec<i64>)>) -> Vec<(i64, Vec<i64>)> {
    let first_new = new.first().map_or(i64::MAX, |r| r.0);
    on_disk.retain(|r| r.0 < first_new);
    on_disk.append(&mut new);
    on_disk
}

/// One minute's aggregate of raw rows: `[n, min0, max0, avg0, min1, …]`, ABSENT where a column had
/// no value all minute.
fn rollup_minute(rows: &[(i64, Vec<i64>)], ncols: usize) -> Vec<i64> {
    let mut out = Vec::with_capacity(1 + 3 * ncols);
    out.push(rows.len() as i64);
    for c in 0..ncols {
        let vals = rows.iter().map(|(_, v)| v.get(c).copied().unwrap_or(ABSENT)).filter(|&v| v != ABSENT);
        let (mut min, mut max, mut sum, mut n) = (i64::MAX, i64::MIN, 0i128, 0i128);
        for v in vals {
            min = min.min(v);
            max = max.max(v);
            sum += v as i128;
            n += 1;
        }
        if n == 0 {
            out.extend([ABSENT, ABSENT, ABSENT]);
        } else {
            out.extend([min, max, (sum / n) as i64]);
        }
    }
    out
}

/// How far apart samples taken at `ts` (in order) come while they come steadily: the widest gap
/// that the next one repeats to within a quarter. The interval can change mid-window, so the
/// sparsest steady run counts; a lone long gap (the app or the VM was down) doesn't. 0 when no two
/// gaps agree.
fn steady_spacing(ts: impl Iterator<Item = i64>) -> i64 {
    let ts: Vec<i64> = ts.collect();
    let gaps: Vec<i64> = ts.windows(2).map(|w| w[1] - w[0]).collect();
    gaps.windows(2)
        .filter(|g| g[0] > 0 && g[1] > 0 && (g[0] - g[1]).abs() * 4 <= g[0].max(g[1]))
        .map(|g| g[0].max(g[1]))
        .max()
        .unwrap_or(0)
}

// ---- the store ------------------------------------------------------------------------------

/// Schema evolution for a database an older build created.
fn add_column(db: &Connection, table: &str, column: &str, decl: &str) -> rusqlite::Result<()> {
    let exists = db.prepare(&format!("SELECT 1 FROM pragma_table_info('{table}') WHERE name=?1"))?.exists([column])?;
    if !exists {
        db.execute(&format!("ALTER TABLE {table} ADD COLUMN {column} {decl}"), [])?;
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entity {
    pub id: i64,
    pub kind: Kind,
    pub vm: String,
    pub key: String,
    pub name: String,
    pub first_seen: i64,
    pub last_seen: i64,
}

#[derive(Default)]
struct Chunk {
    rows: Vec<(i64, Vec<i64>)>,
    loaded: bool,
}

/// That nothing measured since `since` (ms) could be saved, and why.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Unsaved {
    pub since: i64,
    pub why: Why,
    /// Past [`MAX_UNSAVED_ROWS`]: the oldest of what was measured since is lost already.
    pub dropped: bool,
    /// The file couldn't even be opened, so what was recorded before can't be read either.
    pub closed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Why {
    DiskFull,
    Locked,
    NotWritable,
    Damaged,
    Other,
}

impl From<&rusqlite::Error> for Why {
    fn from(e: &rusqlite::Error) -> Why {
        match e.sqlite_error_code() {
            Some(ErrorCode::DiskFull) => Why::DiskFull,
            Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => Why::Locked,
            Some(ErrorCode::ReadOnly | ErrorCode::PermissionDenied | ErrorCode::CannotOpen) => Why::NotWritable,
            Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) => Why::Damaged,
            _ => Why::Other,
        }
    }
}

/// That the history was damaged, so was set aside for a new one: when (ms), and what it's kept as.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartedAgain {
    pub at: i64,
    pub kept: String,
}

/// What this run knows of an entity it was asked for ([`Store::entity`]), to have it again in a new
/// history when the one it's in turns out damaged.
struct Known {
    kind: Kind,
    vm: String,
    key: String,
    name: String,
    project: Option<String>,
    service: Option<String>,
}

/// Rename the damaged history at `path` out of the way, and SQLite's files beside it: left there,
/// they'd be read as the new one's. What it's kept as.
fn set_aside(path: &Path, now: i64) -> std::io::Result<PathBuf> {
    // By the day here, as the app says when.
    let day = chrono::DateTime::from_timestamp_millis(now)
        .map_or_else(String::new, |t| t.with_timezone(&chrono::Local).date_naive().to_string());
    let stem = path.file_stem().unwrap_or_default().to_string_lossy();
    let kept = (1..)
        .map(|n| if n == 1 { String::new() } else { format!("-{n}") })
        .map(|nth| path.with_file_name(format!("{stem}-damaged-{day}{nth}.db")))
        .find(|p| !p.exists())
        .expect("one of any number is free");
    let beside = |p: &Path, end: &str| PathBuf::from(format!("{}{end}", p.display()));
    // The history itself last: until it has gone, the rest is still its own.
    for end in ["-wal", "-shm", ""] {
        match std::fs::rename(beside(path, end), beside(&kept, end)) {
            Err(e) if !end.is_empty() && e.kind() == std::io::ErrorKind::NotFound => {}
            done => done?,
        }
    }
    Ok(kept)
}

impl Why {
    /// Why the history at `path` couldn't be opened. SQLite needs room beside the file to open it
    /// (for its shared memory), and without any only says it can't.
    fn not_opened(e: &rusqlite::Error, path: &Path) -> Why {
        Why::from(e).with_free(room_for(path))
    }

    /// With this much room free, if that's known.
    fn with_free(self, free: Option<u64>) -> Why {
        match self {
            Why::NotWritable | Why::Other if free.is_some_and(|b| b < ROOM_TO_OPEN) => Why::DiskFull,
            why => why,
        }
    }
}

/// The room free where `path` is, or will be: the nearest folder there is may be some way up.
fn room_for(path: &Path) -> Option<u64> {
    path.ancestors().skip(1).find_map(crate::host_use::statvfs).map(|(available, _)| available)
}

/// The table an entity's row is in: one that couldn't be saved yet has an id below 0.
fn table_of(entity: i64) -> &'static str {
    if entity < 0 { "entity_unsaved" } else { "entity" }
}

pub struct Store {
    db: Connection,
    /// The history's file; `None` for one only ever in memory.
    path: Option<PathBuf>,
    /// While the file can't be opened ([`Store::open_or_keep`]); `db` is in memory.
    closed: bool,
    kinds: HashMap<i64, Kind>,
    /// The entities asked for in this run, by the id each has now.
    known: HashMap<i64, Known>,
    /// Damage met looking an entity up, which leaves nothing to save: the next flush counts as failed.
    lookup_damaged: bool,
    /// Flushes failed one after another for damage.
    damaged: u32,
    started_again: Option<StartedAgain>,
    raw: HashMap<(i64, i64), Chunk>,
    rollup: HashMap<(i64, i64), Chunk>,
    /// The chunks of `raw` with samples not saved yet. Reads add them to what's on disk.
    dirty_raw: HashSet<(i64, i64)>,
    seen: HashMap<i64, i64>,
    /// A sighting with no row to write it with ([`Store::saw`]), or an entity that couldn't be
    /// saved as it was first seen ([`Store::entity`]).
    seen_pending: bool,
    /// The ids (below 0) of entities that couldn't be saved at first, and what each was saved as
    /// since. Whoever was given one goes on using it for as long as the app runs.
    saved_as: HashMap<i64, i64>,
    last_unsaved_id: i64,
    /// When a flush last worked, and the ones that have failed since, how many.
    saved_at: Option<i64>,
    failing: Option<(Unsaved, u32)>,
}

/// A series answer shaped for a chart: one timestamp axis, per metric min/max/avg arrays.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Series {
    /// Seconds between the samples where they come steadily (the sparsest, if the interval
    /// changed in the range); a minute beyond 6 h, where minutes are kept. 0 until there are
    /// enough samples to tell.
    pub sample_secs: i64,
    pub ts: Vec<i64>,
    pub metrics: HashMap<String, Band>,
}

/// One of the computer's resources over a range, for the menu bar's stacked chart: the whole
/// computer's use and size, and each VM's own part, all on the computer's buckets (`ts`, bucket
/// starts). Values are bucket averages; `None` where nothing was measured.
#[derive(Debug, Default, Serialize)]
pub struct Stack {
    pub ts: Vec<i64>,
    pub used: Vec<Option<i64>>,
    pub total: Vec<Option<i64>>,
    /// Memory only: the computer's wired memory (the kernel's, the GPU's and drivers'), which is
    /// never paged out or compressed. No VM's process has any, so it's drawn on top of the VMs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wired: Option<Vec<Option<i64>>>,
    pub vms: Vec<StackVm>,
}

#[derive(Debug, Serialize)]
pub struct StackVm {
    pub name: String,
    pub avg: Vec<Option<i64>>,
    /// The most it reached in the range.
    pub peak: Option<i64>,
}

/// What a stack of one resource reads: the computer's used and total columns, its wired one (memory
/// only), and a VM's own part, and where that wasn't kept yet, what stands in for it.
pub struct StackColumns {
    pub used: &'static str,
    pub total: &'static str,
    pub wired: Option<&'static str>,
    pub part: &'static str,
    pub before: Option<&'static str>,
    /// A VM's part holds its nearest reading through its gaps while the VM was there (from when it
    /// was first seen to [`HELD_PAST`] after it was last): a disk image stays while its VM is
    /// stopped, and a stopped one's is saved once a minute, not at every tick. A VM deleted and
    /// made again under the same name is one entity, so the time between is held as well.
    pub holds: bool,
}

/// How many buckets in a row a VM may be missing a reading because it's late or lost, not because
/// the VM stopped: each guest's come over ssh, each at its own moment after the computer's own, so
/// the newest bucket often has the computer's reading and not yet a VM's.
const LATE_BUCKETS: usize = 2;

/// The buckets (of `n`) where a VM wasn't measured though it ran: up to [`LATE_BUCKETS`] between
/// two of its readings, or after its newest. A stack shows the computer there as a gap rather
/// than with a VM that uses nothing, which would drop its band, and those above it, to nothing.
/// A longer while without a reading, it was stopped: the computer goes on without it.
fn unmeasured_vms(vms: &[StackVm], n: usize) -> Vec<usize> {
    let mut gap = vec![false; n];
    for v in vms {
        let known: Vec<usize> = (0..n).filter(|&j| v.avg[j].is_some()).collect();
        for w in known.windows(2) {
            if w[1] - w[0] - 1 <= LATE_BUCKETS {
                gap[w[0] + 1..w[1]].fill(true);
            }
        }
        if let Some(&last) = known.last() {
            gap[last + 1..n.min(last + 1 + LATE_BUCKETS)].fill(true);
        }
    }
    (0..n).filter(|&j| gap[j]).collect()
}

/// How long after a VM was last seen its held part goes on: the collector says it's seen at each
/// `limactl list`, every 3 s, and a stack writes what's pending before it reads, so a VM that's
/// still there is never further behind than this.
const HELD_PAST: i64 = 20_000;

/// Each gap holds the reading before it, the first ones the first reading, in the buckets (each
/// starting at its `ts`, `width` wide) that overlap [`from`, `to`]; the rest are left empty.
fn hold(values: &mut [Option<i64>], ts: &[i64], width: i64, from: i64, to: i64) {
    let mut last = values.iter().flatten().next().copied();
    for (v, &t) in values.iter_mut().zip(ts) {
        match v {
            Some(x) => last = Some(*x),
            None if t + width > from && t <= to => *v = last,
            None => {}
        }
    }
}

pub fn stack_columns(metric: &str) -> Option<StackColumns> {
    // A VM's memory: its share of the computer's use (host_mem); before that was kept, its
    // footprint (host_rss), which counts its compressed memory at full size.
    let (used, total, wired, part, before, holds) = match metric {
        "mem" => ("mem_used", "mem_total", Some("mem_wired"), "host_mem", Some("host_rss"), false),
        "cpu" => ("cpu_mc", "cpu_total_mc", None, "host_cpu_mc", None, false),
        "disk" => ("disk_used", "disk_total", None, "host_disk_alloc", None, true),
        _ => return None,
    };
    Some(StackColumns { used, total, wired, part, before, holds })
}

#[derive(Debug, Default, Serialize)]
pub struct Band {
    pub min: Vec<Option<i64>>,
    pub max: Vec<Option<i64>>,
    pub avg: Vec<Option<i64>>,
}

/// An OOM kill as the UI shows it: the event, and its container's name and compose labels from
/// the entity table — still there after the container itself is gone.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OomRecord {
    #[serde(flatten)]
    pub event: OomEvent,
    pub container_name: Option<String>,
    pub compose_project: Option<String>,
    pub compose_service: Option<String>,
}

/// A VM stall as the UI shows it: the stall, and its largest container's name and compose labels
/// from the entity table.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StallRecord {
    #[serde(flatten)]
    pub stall: Stall,
    pub container_name: Option<String>,
    pub compose_project: Option<String>,
    pub compose_service: Option<String>,
}

/// Right-sizing summary of one metric over a window.
#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub min: Option<i64>,
    pub max: Option<i64>,
    pub avg: Option<i64>,
    /// From raw samples only; `None` when the window is answered from rollups.
    pub p95: Option<i64>,
    pub samples: u64,
}

impl Store {
    pub fn open(path: &Path) -> rusqlite::Result<Store> {
        let mut store = Self::init(Connection::open(path)?)?;
        store.path = Some(path.to_owned());
        Ok(store)
    }

    /// The history at `path`, or where it can't be opened (a full disk), one in memory that joins it
    /// at the first flush that can open it. Everything in that one counts as not saved. A damaged one
    /// is set aside, and a new one started.
    pub fn open_or_keep(path: &Path, now: i64) -> rusqlite::Result<Store> {
        let e = match Self::open_or_start_again(path, now) {
            Ok(store) => return Ok(store),
            Err(e) => e,
        };
        let why = Why::not_opened(&e, path);
        log::error!("opening the history, kept in memory until it opens: {e} ({why:?})");
        let mut store = Self::in_memory()?;
        // Said at once: what was recorded before is missing from every chart.
        store.failing = Some((Unsaved { since: now, why, dropped: false, closed: true }, FAILED_SAVES_SAID));
        store.path = Some(path.to_owned());
        store.closed = true;
        Ok(store)
    }

    /// The history at `path`; a damaged one is set aside first, for a new one.
    fn open_or_start_again(path: &Path, now: i64) -> rusqlite::Result<Store> {
        let e = match Self::open_in_folder(path) {
            Err(e) if Why::from(&e) == Why::Damaged => e,
            opened => return opened,
        };
        match set_aside(path, now) {
            Ok(kept) => {
                log::warn!("the history was damaged ({e}): kept as {}, and a new one started", kept.display());
                let mut store = Self::open(path)?;
                store.started_again = Some(StartedAgain { at: now, kept: kept.display().to_string() });
                Ok(store)
            }
            Err(moving) => {
                log::error!("setting the damaged history aside: {moving}");
                Err(e)
            }
        }
    }

    /// The history opens, but can't be saved to for damage in it: set it aside, and carry on in a new
    /// one with what this run knows and hasn't saved. What it had that could still be read goes with
    /// it, as nothing would be recorded from here on otherwise.
    fn start_again(&mut self, now: i64) -> rusqlite::Result<()> {
        let Some(path) = self.path.clone() else {
            return Ok(());
        };
        // Already in memory where the file opened late, and the damage was met joining the two.
        if !self.closed {
            self.leave_file(now)?;
        }
        match set_aside(&path, now) {
            Ok(kept) => {
                log::warn!("the history is damaged: kept as {}, and a new one started", kept.display());
                self.started_again = Some(StartedAgain { at: now, kept: kept.display().to_string() });
            }
            // Opened again as it is, to be tried again after as many failed saves.
            Err(e) => log::error!("setting the damaged history aside: {e}"),
        }
        self.open_closed(now)
    }

    /// Go on in memory, with the entities this run knows. That closes the file, so it can be moved:
    /// closing it, SQLite deletes what it knows as the files beside it, by then the new one's.
    fn leave_file(&mut self, now: i64) -> rusqlite::Result<()> {
        let since = self.failing.map_or(now, |(u, _)| u.since);
        let memory = Self::in_memory()?;
        for (&id, k) in &self.known {
            memory.db.execute(
                &format!(
                    "INSERT INTO {}(id, kind, vm, key, name, first_seen, last_seen, project, service)
                     VALUES (?1,?2,?3,?4,?5,?6,?6,?7,?8)",
                    table_of(id)
                ),
                params![id, k.kind.as_str(), k.vm, k.key, k.name, since, k.project, k.service],
            )?;
        }
        self.db = memory.db;
        self.closed = true;
        self.kinds = self.known.iter().map(|(&id, k)| (id, k.kind)).collect();
        Ok(())
    }

    /// Set once the history has been damaged, and a new one started, in this run.
    pub fn started_again(&self) -> Option<&StartedAgain> {
        self.started_again.as_ref()
    }

    /// [`Store::open`], making the folder it goes in, which SQLite doesn't. Where that can't be made,
    /// the file can't be opened, which says so.
    fn open_in_folder(path: &Path) -> rusqlite::Result<Store> {
        if let Some(folder) = path.parent()
            && let Err(e) = std::fs::create_dir_all(folder)
        {
            log::error!("making {}: {e}", folder.display());
        }
        Self::open(path)
    }

    /// Open the file that couldn't be, and carry on in it with what's in memory: the entities, all
    /// still unsaved ([`Store::entity`]), are the file's own where it has them, and the others are
    /// saved with every reading by the flush this is part of.
    fn open_closed(&mut self, now: i64) -> rusqlite::Result<()> {
        let Some(path) = self.path.as_ref().filter(|_| self.closed) else {
            return Ok(());
        };
        let mut file = Self::open_or_start_again(path, now)?;
        let kills: Vec<OomEvent> =
            self.oom_events(None, i64::MIN, i64::MAX, i64::MAX as usize)?.into_iter().map(|r| r.event).collect();
        // All or none: a stall going on that was left in the file would be closed at the next try.
        let tx = file.db.transaction()?;
        Self::insert_oom_events(&tx, &kills)?;
        for r in self.stalls(None, i64::MIN, i64::MAX, i64::MAX as usize)? {
            Self::insert_stall(&tx, &r.stall)?;
        }
        // One the file knows is itself again at once, its past with it; this flush may yet fail, and
        // the rest wait for one that doesn't.
        let mut known = HashMap::new();
        {
            let mut from = self.db.prepare(
                "SELECT id, kind, vm, key, name, first_seen, last_seen, project, service FROM entity_unsaved",
            )?;
            let mut find = tx.prepare("SELECT id FROM entity WHERE kind=?1 AND vm=?2 AND key=?3")?;
            let mut update = tx.prepare(
                "UPDATE entity SET name=?2, project=?3, service=?4
                 WHERE id=?1 AND (name IS NOT ?2 OR project IS NOT ?3 OR service IS NOT ?4)",
            )?;
            let mut add = tx.prepare("INSERT INTO entity_unsaved VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)")?;
            let mut rows = from.query([])?;
            while let Some(r) = rows.next()? {
                let row: Vec<rusqlite::types::Value> = (0..9).map(|i| r.get(i)).collect::<Result<_, _>>()?;
                let saved: Option<i64> = find.query_row(params![row[1], row[2], row[3]], |r| r.get(0)).optional()?;
                match saved {
                    Some(id) => {
                        update.execute(params![id, row[4], row[7], row[8]])?;
                        known.insert(r.get(0)?, id);
                    }
                    None => {
                        add.execute(rusqlite::params_from_iter(row))?;
                    }
                }
            }
        }
        // Those that had an id in a file since set aside keep it: the collector goes on using it.
        {
            let mut from = self
                .db
                .prepare("SELECT id, kind, vm, key, name, first_seen, last_seen, project, service FROM entity")?;
            let mut there = tx.prepare("SELECT 1 FROM entity WHERE id=?1 AND kind=?2 AND vm=?3 AND key=?4")?;
            let mut add = tx.prepare(
                "INSERT INTO entity(id, kind, vm, key, name, first_seen, last_seen, project, service)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            )?;
            let mut rows = from.query([])?;
            while let Some(r) = rows.next()? {
                let row: Vec<rusqlite::types::Value> = (0..9).map(|i| r.get(i)).collect::<Result<_, _>>()?;
                if !there.exists(params![row[0], row[1], row[2], row[3]])? {
                    add.execute(rusqlite::params_from_iter(row))?;
                }
            }
        }
        tx.commit()?;
        self.kinds.extend(file.kinds);
        self.db = file.db;
        self.closed = false;
        self.started_again = file.started_again.or(self.started_again.take());
        self.rename_saved(known);
        log::info!("the history is open");
        Ok(())
    }

    pub fn in_memory() -> rusqlite::Result<Store> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(db: Connection) -> rusqlite::Result<Store> {
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=NORMAL;
             CREATE TABLE IF NOT EXISTS entity(
               id INTEGER PRIMARY KEY, kind TEXT NOT NULL, vm TEXT NOT NULL, key TEXT NOT NULL,
               name TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
               UNIQUE(kind, vm, key));
             CREATE TABLE IF NOT EXISTS raw(
               entity INTEGER NOT NULL, t0 INTEGER NOT NULL, blob BLOB NOT NULL,
               PRIMARY KEY(entity, t0)) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS rollup(
               entity INTEGER NOT NULL, t0 INTEGER NOT NULL, blob BLOB NOT NULL,
               PRIMARY KEY(entity, t0)) WITHOUT ROWID;
             -- One row per OOM kill; `key` (see oom.rs) makes a re-read of the journal a no-op.
             CREATE TABLE IF NOT EXISTS oom_event(
               vm TEXT NOT NULL, key TEXT NOT NULL, ts INTEGER NOT NULL, source TEXT NOT NULL,
               oom_constraint TEXT, container_id TEXT, cgroup TEXT, process TEXT, pid INTEGER,
               mem_limit INTEGER, anon_rss INTEGER, detail TEXT,
               PRIMARY KEY(vm, key)) WITHOUT ROWID;
             CREATE INDEX IF NOT EXISTS oom_event_by_time ON oom_event(vm, ts);
             -- One row per VM stall (see stall.rs), written when it begins; `end_reason` is NULL
             -- while it goes on.
             CREATE TABLE IF NOT EXISTS vm_stall(
               vm TEXT NOT NULL, start INTEGER NOT NULL, end_ts INTEGER, end_reason TEXT,
               mem_used INTEGER, mem_total INTEGER, psi_mem_some INTEGER, psi_mem_full INTEGER,
               container_id TEXT, container_mem INTEGER,
               PRIMARY KEY(vm, start)) WITHOUT ROWID;",
        )?;
        // A stall still open is one an earlier run of the app was watching when it quit: when it
        // ended can't be known now, only that nobody saw it end.
        db.execute("UPDATE vm_stall SET end_reason=?1 WHERE end_reason IS NULL", [End::Unknown.as_str()])?;
        // Compose labels, so a removed container still reads as its project's service.
        add_column(&db, "entity", "project", "TEXT")?;
        add_column(&db, "entity", "service", "TEXT")?;
        // Entities first seen while nothing can be saved, in this connection's memory until they
        // can be ([`Store::entity`]); `entity_all` has them with the saved ones.
        db.execute_batch(
            "PRAGMA temp_store=MEMORY;
             CREATE TEMP TABLE IF NOT EXISTS entity_unsaved(
               id INTEGER PRIMARY KEY, kind TEXT NOT NULL, vm TEXT NOT NULL, key TEXT NOT NULL,
               name TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
               project TEXT, service TEXT, UNIQUE(kind, vm, key));
             CREATE TEMP VIEW IF NOT EXISTS entity_all AS
               SELECT id, kind, vm, key, name, first_seen, last_seen, project, service FROM entity
               UNION ALL
               SELECT id, kind, vm, key, name, first_seen, last_seen, project, service FROM entity_unsaved;",
        )?;
        let mut kinds = HashMap::new();
        {
            let mut st = db.prepare("SELECT id, kind FROM entity")?;
            let rows = st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows {
                let (id, kind) = row?;
                kinds.insert(id, Kind::parse(&kind));
            }
        }
        Ok(Store {
            db,
            path: None,
            closed: false,
            kinds,
            known: HashMap::new(),
            lookup_damaged: false,
            damaged: 0,
            started_again: None,
            raw: HashMap::new(),
            rollup: HashMap::new(),
            dirty_raw: HashSet::new(),
            seen: HashMap::new(),
            seen_pending: false,
            saved_as: HashMap::new(),
            last_unsaved_id: 0,
            saved_at: None,
            failing: None,
        })
    }

    /// The id for (kind, vm, key), creating it; `name` is kept current. One that can't be saved (a
    /// full disk, a locked database) is kept in memory, with an id below 0, and saved with the next
    /// flush that works, so what's measured of it meanwhile isn't lost.
    pub fn entity(&mut self, kind: Kind, vm: &str, key: &str, name: &str, now: i64) -> rusqlite::Result<i64> {
        // One not saved yet comes first: its readings are under that id until they are.
        let known = self.lookup(kind, vm, key);
        self.lookup_damaged |= known.as_ref().is_err_and(|e| Why::from(e) == Why::Damaged);
        let known = known?;
        let id = match known {
            Some((id, was)) => {
                // Only a new name is written: finding one that's known takes no lock.
                if was != name
                    && let Err(e) =
                        self.db.execute(&format!("UPDATE {} SET name=?2 WHERE id=?1", table_of(id)), params![id, name])
                {
                    log::warn!("renaming {was} to {name}: {e}");
                }
                id
            }
            None => {
                let add = |table: &str, id: Option<i64>| {
                    self.db.execute(
                        &format!(
                            "INSERT INTO {table}(id, kind, vm, key, name, first_seen, last_seen)
                             VALUES (?1,?2,?3,?4,?5,?6,?6)"
                        ),
                        params![id, kind.as_str(), vm, key, name, now],
                    )
                };
                // Not tried where the last save failed: each try could wait seconds for a lock.
                let saved =
                    if self.failing.is_some() || self.entities_wait() { None } else { Some(add("entity", None)) };
                if let Some(Ok(_)) = saved {
                    self.db.last_insert_rowid()
                } else {
                    let id = self.last_unsaved_id - 1;
                    add("entity_unsaved", Some(id))?;
                    if let Some(Err(e)) = saved {
                        log::warn!("{name}, first seen now, is kept in memory until it can be saved: {e}");
                    }
                    self.last_unsaved_id = id;
                    self.seen_pending = true;
                    id
                }
            }
        };
        self.kinds.insert(id, kind);
        let known = self.known.entry(id).or_insert_with(|| Known {
            kind,
            vm: vm.into(),
            key: key.into(),
            name: String::new(),
            project: None,
            service: None,
        });
        if known.name != name {
            known.name = name.into();
        }
        Ok(id)
    }

    fn lookup(&self, kind: Kind, vm: &str, key: &str) -> rusqlite::Result<Option<(i64, String)>> {
        self.db
            .prepare_cached("SELECT id, name FROM entity_all WHERE kind=?1 AND vm=?2 AND key=?3 ORDER BY id LIMIT 1")?
            .query_row(params![kind.as_str(), vm, key], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()
    }

    /// Whether any entity is still to be saved: they all are at once, but for those a file that opens
    /// late already has, and the save has failed until then.
    fn entities_wait(&self) -> bool {
        self.last_unsaved_id < 0 && !self.saved_as.contains_key(&self.last_unsaved_id)
    }

    /// The id `entity` has now: what it was saved as, if it couldn't be at first.
    fn current(&self, entity: i64) -> i64 {
        self.saved_as.get(&entity).copied().unwrap_or(entity)
    }

    pub fn entities(&self, vm: Option<&str>) -> rusqlite::Result<Vec<Entity>> {
        let mut st = self.db.prepare(
            "SELECT id, kind, vm, key, name, first_seen, last_seen FROM entity_all
             WHERE ?1 IS NULL OR vm = ?1 ORDER BY kind, vm, name",
        )?;
        let rows = st.query_map(params![vm], |r| {
            Ok(Entity {
                id: r.get(0)?,
                kind: Kind::parse(&r.get::<_, String>(1)?),
                vm: r.get(2)?,
                key: r.get(3)?,
                name: r.get(4)?,
                first_seen: r.get(5)?,
                last_seen: r.get(6)?,
            })
        })?;
        let mut out: Vec<Entity> = rows.collect::<Result<_, _>>()?;
        for e in out.iter_mut() {
            e.last_seen = self.last_seen(e.id, e.last_seen);
        }
        Ok(out)
    }

    /// When `entity` was last seen, given what is saved of it: a later sighting may not be yet.
    fn last_seen(&self, entity: i64, saved: i64) -> i64 {
        self.seen.get(&entity).map_or(saved, |&t| t.max(saved))
    }

    fn ncols(&self, entity: i64) -> usize {
        self.kinds.get(&entity).map(|k| k.metrics().len()).unwrap_or(0)
    }

    /// Record one sample. `values` follows `Kind::metrics()` order.
    pub fn ingest(&mut self, entity: i64, ts: i64, values: Vec<i64>) {
        let entity = self.current(entity);
        let t0 = ts - ts.rem_euclid(MINUTE);
        let chunk = self.raw.entry((entity, t0)).or_default();
        // Out-of-order or duplicate timestamps (a clock step back) are dropped, not reordered.
        if chunk.rows.last().is_some_and(|(last, _)| *last >= ts) {
            return;
        }
        chunk.rows.push((ts, values));
        self.dirty_raw.insert((entity, t0));
        self.seen.insert(entity, ts);
    }

    /// `entity` was there at `ts`, though nothing was measured of it (a stopped VM between its
    /// saved minutes): its `last_seen`, written with the next flush.
    pub fn saw(&mut self, entity: i64, ts: i64) {
        let last = self.seen.entry(self.current(entity)).or_insert(ts);
        *last = (*last).max(ts);
        self.seen_pending = true;
    }

    fn load(db: &Connection, table: &str, key: (i64, i64)) -> rusqlite::Result<Vec<(i64, Vec<i64>)>> {
        let blob: Option<Vec<u8>> = db
            .query_row(&format!("SELECT blob FROM {table} WHERE entity=?1 AND t0=?2"), params![key.0, key.1], |r| {
                r.get(0)
            })
            .optional()?;
        Ok(blob.and_then(|b| decode(&b)).map(|(rows, _)| rows).unwrap_or_default())
    }

    /// Write every touched chunk (and its minute's rollup) in one transaction. Minutes that are
    /// over (older than `now`'s) are dropped from memory once written. One that fails (a full disk,
    /// a locked database) keeps what it couldn't write for the next, up to [`MAX_UNSAVED_ROWS`].
    pub fn flush(&mut self, now: i64) -> rusqlite::Result<()> {
        let mut wrote = self.open_closed(now).and_then(|()| self.write_dirty());
        if std::mem::take(&mut self.lookup_damaged) && wrote.is_ok() {
            wrote = Err(rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CORRUPT), None));
        }
        let damaged = wrote.as_ref().is_err_and(|e| Why::from(e) == Why::Damaged);
        self.damaged = if damaged { self.damaged + 1 } else { 0 };
        if self.damaged >= FAILED_SAVES_SAID {
            self.damaged = 0;
            wrote = self.start_again(now).and_then(|()| self.write_dirty());
        }
        match &wrote {
            Ok(()) => (self.saved_at, self.failing) = (Some(now), None),
            Err(e) => {
                let forgot = self.forget_unsaved_past(MAX_UNSAVED_ROWS);
                let (since, dropped, failed) = match self.failing {
                    Some((u, n)) => (u.since, u.dropped, n),
                    None => (self.saved_at.unwrap_or(now), false, 0),
                };
                let why = match &self.path {
                    Some(path) if self.closed => Why::not_opened(e, path),
                    _ => e.into(),
                };
                let unsaved = Unsaved { since, why, dropped: dropped || forgot, closed: self.closed };
                self.failing = Some((unsaved, failed + 1));
            }
        }
        let current_minute = now - now.rem_euclid(MINUTE);
        let current_hour = now - now.rem_euclid(HOUR);
        let dirty = &self.dirty_raw;
        self.raw.retain(|k, _| k.1 >= current_minute || dirty.contains(k));
        self.rollup.retain(|k, _| k.1 >= current_hour);
        wrote
    }

    /// Set while saving fails, once it has a few times in a row.
    pub fn unsaved(&self) -> Option<Unsaved> {
        self.failing.filter(|(_, failed)| *failed >= FAILED_SAVES_SAID).map(|(unsaved, _)| unsaved)
    }

    /// Drop the oldest unsaved minutes until at most `max` samples are left unsaved. Whether any were.
    fn forget_unsaved_past(&mut self, max: usize) -> bool {
        let mut unsaved: Vec<(i64, i64)> = self.dirty_raw.iter().copied().collect();
        unsaved.sort_unstable_by_key(|k| std::cmp::Reverse(k.1));
        let (mut kept, mut forgotten) = (0, 0);
        for key in unsaved {
            let n = self.raw.get(&key).map_or(0, |c| c.rows.len());
            if forgotten == 0 && kept + n <= max {
                kept += n;
                continue;
            }
            forgotten += n;
            self.dirty_raw.remove(&key);
            self.raw.remove(&key);
        }
        if forgotten > 0 {
            log::warn!("too many unsaved samples to keep: forgot the oldest {forgotten}");
        }
        forgotten > 0
    }

    /// Write every touched chunk without evicting anything from memory. What's unsaved is so until
    /// the whole of it is committed.
    fn write_dirty(&mut self) -> rusqlite::Result<()> {
        if self.dirty_raw.is_empty() && !self.seen_pending {
            return Ok(());
        }
        let tx = self.db.transaction()?;
        let saved = Self::save_entities(&tx)?;
        // On disk under the id it's saved as; in memory under the one it had until all is committed.
        let on_disk = |entity: i64| saved.get(&entity).copied().unwrap_or(entity);
        for &key in &self.dirty_raw {
            let id = on_disk(key.0);
            let ncols = self.kinds.get(&key.0).map(|k| k.metrics().len()).unwrap_or(0);
            let chunk = self.raw.get_mut(&key).expect("dirty chunk in memory");
            if !chunk.loaded {
                chunk.rows = joined(Self::load(&tx, "raw", (id, key.1))?, std::mem::take(&mut chunk.rows));
                chunk.loaded = true;
            }
            tx.execute(
                "INSERT INTO raw(entity, t0, blob) VALUES (?1,?2,?3)
                 ON CONFLICT(entity, t0) DO UPDATE SET blob=excluded.blob",
                params![id, key.1, encode(&chunk.rows, ncols)],
            )?;
            // The minute's rollup row, inside its hour chunk.
            let agg = rollup_minute(&chunk.rows, ncols);
            let hour = key.1 - key.1.rem_euclid(HOUR);
            let rkey = (key.0, hour);
            let rchunk = self.rollup.entry(rkey).or_default();
            if !rchunk.loaded {
                rchunk.rows = Self::load(&tx, "rollup", (id, hour))?;
                rchunk.loaded = true;
            }
            match rchunk.rows.iter_mut().find(|r| r.0 == key.1) {
                Some(row) => row.1 = agg,
                None => {
                    rchunk.rows.push((key.1, agg));
                    rchunk.rows.sort_by_key(|r| r.0);
                }
            }
            tx.execute(
                "INSERT INTO rollup(entity, t0, blob) VALUES (?1,?2,?3)
                 ON CONFLICT(entity, t0) DO UPDATE SET blob=excluded.blob",
                params![id, hour, encode(&rchunk.rows, 1 + 3 * ncols)],
            )?;
        }
        for (id, ts) in &self.seen {
            tx.execute("UPDATE entity SET last_seen=?2 WHERE id=?1 AND last_seen<?2", params![on_disk(*id), ts])?;
        }
        tx.commit()?;
        self.dirty_raw.clear();
        self.seen_pending = false;
        self.rename_saved(saved);
        Ok(())
    }

    /// Save the entities that couldn't be as they were first seen: what each is saved as, by the id
    /// it had. One another run of the app has saved meanwhile is that one.
    fn save_entities(tx: &rusqlite::Transaction) -> rusqlite::Result<HashMap<i64, i64>> {
        let ids: Vec<i64> = tx
            .prepare_cached("SELECT id FROM entity_unsaved")?
            .query_map([], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        let mut saved = HashMap::with_capacity(ids.len());
        for id in ids {
            let now = tx
                .prepare_cached(
                    "INSERT INTO entity(kind, vm, key, name, first_seen, last_seen, project, service)
                     SELECT kind, vm, key, name, first_seen, last_seen, project, service FROM entity_unsaved WHERE id=?1
                     ON CONFLICT(kind, vm, key) DO UPDATE SET first_seen=min(first_seen, excluded.first_seen),
                       name=excluded.name, project=excluded.project, service=excluded.service
                     RETURNING id",
                )?
                .query_row([id], |r| r.get(0))?;
            saved.insert(id, now);
        }
        if !saved.is_empty() {
            tx.execute("DELETE FROM entity_unsaved", [])?;
        }
        Ok(saved)
    }

    /// What's in memory of the entities just saved, under the ids they're saved as.
    fn rename_saved(&mut self, saved: HashMap<i64, i64>) {
        if saved.is_empty() {
            return;
        }
        for chunks in [&mut self.raw, &mut self.rollup] {
            let old: Vec<(i64, i64)> = chunks.keys().filter(|k| saved.contains_key(&k.0)).copied().collect();
            for key in old {
                let chunk = chunks.remove(&key).expect("listed");
                chunks.insert((saved[&key.0], key.1), chunk);
            }
        }
        let now = |entity: i64| saved.get(&entity).copied().unwrap_or(entity);
        self.dirty_raw = self.dirty_raw.drain().map(|(entity, t0)| (now(entity), t0)).collect();
        for (old, id) in &saved {
            if let Some(ts) = self.seen.remove(old) {
                self.seen.insert(*id, ts);
            }
            if let Some(kind) = self.kinds.remove(old) {
                self.kinds.insert(*id, kind);
            }
            if let Some(known) = self.known.remove(old) {
                self.known.insert(*id, known);
            }
        }
        self.saved_as.extend(saved);
    }

    /// Drop raw chunks older than `raw_ms`, rollups, OOM kills and stalls older than `rollup_ms`,
    /// then entities with nothing left. Returns rows deleted.
    pub fn retain(&mut self, now: i64, raw_ms: i64, rollup_ms: i64) -> rusqlite::Result<usize> {
        let mut n = self.db.execute("DELETE FROM raw WHERE t0 < ?1", params![now - raw_ms])?;
        n += self.db.execute("DELETE FROM rollup WHERE t0 < ?1", params![now - rollup_ms])?;
        n += self.db.execute("DELETE FROM oom_event WHERE ts < ?1", params![now - rollup_ms])?;
        n += self.db.execute(
            "DELETE FROM vm_stall WHERE COALESCE(end_ts, start) < ?1 AND end_reason IS NOT NULL",
            params![now - rollup_ms],
        )?;
        let empty: Vec<(i64, i64)> = self
            .db
            .prepare(
                "SELECT id, last_seen FROM entity WHERE last_seen < ?1
                   AND id NOT IN (SELECT entity FROM raw) AND id NOT IN (SELECT entity FROM rollup)",
            )?
            .query_map(params![now - rollup_ms], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        for (id, saved) in empty {
            // Seen since, with that not saved yet: its readings are still to be saved under this id.
            if self.last_seen(id, saved) < now - rollup_ms {
                n += self.db.execute("DELETE FROM entity WHERE id=?1", params![id])?;
            }
        }
        Ok(n)
    }

    fn rows_between(
        &self,
        table: &str,
        entity: i64,
        from: i64,
        to: i64,
        span: i64,
    ) -> rusqlite::Result<Vec<(i64, Vec<i64>)>> {
        let mut st = self.db.prepare_cached(&format!(
            "SELECT blob FROM {table} WHERE entity=?1 AND t0 >= ?2 AND t0 <= ?3 ORDER BY t0"
        ))?;
        let blobs = st.query_map(params![entity, from - span, to], |r| r.get::<_, Vec<u8>>(0))?;
        let mut out = Vec::new();
        for blob in blobs {
            if let Some((rows, _)) = decode(&blob?) {
                out.extend(rows.into_iter().filter(|r| r.0 >= from && r.0 <= to));
            }
        }
        Ok(out)
    }

    /// Chart data for `entity` in [from, to], at most `points` buckets. Raw samples for spans up
    /// to 6 h, minute rollups beyond; a bucket keeps the min, max and average of what fell in it.
    /// `metric` ("mem", "cpu" or "disk") over [from, to]: the computer's use and size, and the part
    /// of every VM measured in the range, on the computer's buckets. Empty before the computer
    /// has been measured.
    pub fn stack(&mut self, metric: &str, from: i64, to: i64, points: usize) -> rusqlite::Result<Stack> {
        let Some(cols) = stack_columns(metric) else {
            return Ok(Stack::default());
        };
        let host: Option<i64> = self
            .db
            .query_row("SELECT id FROM entity_all WHERE kind='host' ORDER BY id LIMIT 1", [], |r| r.get(0))
            .optional()?;
        let Some(host) = host else {
            return Ok(Stack::default());
        };
        let (mut h, width) = self.bucketed(host, from, to, points, None)?;
        let band = |s: &mut Series, col: &str| s.metrics.remove(col).unwrap_or_default();
        let (mut used, mut total) = (band(&mut h, cols.used).avg, band(&mut h, cols.total).avg);
        let mut wired = cols.wired.map(|c| band(&mut h, c).avg);
        let at: HashMap<i64, usize> = h.ts.iter().enumerate().map(|(i, &t)| (t, i)).collect();
        let vms: Vec<(i64, String, i64, i64)> = {
            let mut st = self
                .db
                .prepare("SELECT id, name, first_seen, last_seen FROM entity_all WHERE kind='vm' ORDER BY name")?;
            st.query_map([], |r| {
                let id = r.get(0)?;
                Ok((id, r.get(1)?, r.get(2)?, self.last_seen(id, r.get(3)?)))
            })?
            .filter(|vm| vm.as_ref().map_or(true, |vm| vm.3 >= from))
            .collect::<Result<_, _>>()?
        };
        let mut out = Vec::new();
        for (id, name, first_seen, last_seen) in vms {
            // On the computer's buckets, not ones of its own: each VM is measured at its own
            // moment, with ssh's jitter, so its own would be wider and skip some of the computer's.
            let (mut s, _) = self.bucketed(id, from, to, points, Some(width))?;
            let mut b = band(&mut s, cols.part);
            if let Some(before) = cols.before {
                let old = band(&mut s, before);
                let or = |new: &mut Vec<Option<i64>>, old: Vec<Option<i64>>| {
                    for (n, o) in new.iter_mut().zip(old) {
                        *n = n.or(o);
                    }
                };
                or(&mut b.avg, old.avg);
                or(&mut b.max, old.max);
            }
            let mut avg = vec![None; h.ts.len()];
            for (i, t) in s.ts.iter().enumerate() {
                if let (Some(&j), Some(v)) = (at.get(t), b.avg.get(i).copied().flatten()) {
                    avg[j] = Some(v);
                }
            }
            if cols.holds {
                hold(&mut avg, &h.ts, width, first_seen, last_seen + HELD_PAST);
            }
            if avg.iter().any(Option::is_some) {
                let peak = b.max.iter().flatten().copied().max();
                out.push(StackVm { name, avg, peak });
            }
        }
        // Where a part is held, a missing reading is filled, not a gap.
        let unmeasured = if cols.holds { vec![] } else { unmeasured_vms(&out, h.ts.len()) };
        for j in unmeasured {
            used[j] = None;
            total[j] = None;
            if let Some(w) = wired.as_mut() {
                w[j] = None;
            }
        }
        Ok(Stack { ts: h.ts, used, total, wired, vms: out })
    }

    pub fn series(&mut self, entity: i64, from: i64, to: i64, points: usize) -> rusqlite::Result<Series> {
        Ok(self.bucketed(entity, from, to, points, None)?.0)
    }

    /// [`Store::series`], and the width of its buckets: `width` if given, so another entity's
    /// series can be on the same buckets, else as `series` picks it.
    fn bucketed(
        &mut self,
        entity: i64,
        from: i64,
        to: i64,
        points: usize,
        width: Option<i64>,
    ) -> rusqlite::Result<(Series, i64)> {
        let entity = self.current(entity);
        let ncols = self.ncols(entity);
        let names = self.kinds.get(&entity).map(|k| k.metrics()).unwrap_or(&[]);
        let use_raw = to - from <= RAW_QUERY_SPAN;
        let rows = self.rows_for(entity, from, to, use_raw)?;
        Ok(bucket(&rows, ncols, names, from, to, points, width, use_raw))
    }

    /// An entity's rows in [from, to]: raw samples, else minute rollups (`[n, min, max, avg, …]`).
    /// Those not saved yet are added from memory rather than saved first: a chart can be read when
    /// nothing can be written (a full disk, a locked database).
    fn rows_for(&self, entity: i64, from: i64, to: i64, use_raw: bool) -> rusqlite::Result<Vec<(i64, Vec<i64>)>> {
        let (table, span) = if use_raw { ("raw", MINUTE) } else { ("rollup", HOUR) };
        let mut rows = self.rows_between(table, entity, from, to, span)?;
        let unsaved = |t0: i64| self.dirty_raw.contains(&(entity, t0));
        // An unsaved minute is read as it will be saved, in place of what is on disk of it.
        rows.retain(|r| !unsaved(r.0 - r.0.rem_euclid(MINUTE)));
        let ncols = self.ncols(entity);
        for &(e, t0) in &self.dirty_raw {
            if e != entity || t0 > to || t0 + MINUTE <= from {
                continue;
            }
            let minute = self.whole_minute((e, t0))?;
            if use_raw {
                rows.extend(minute);
            } else {
                rows.push((t0, rollup_minute(&minute, ncols)));
            }
        }
        rows.retain(|r| r.0 >= from && r.0 <= to);
        rows.sort_by_key(|r| r.0);
        Ok(rows)
    }

    /// A minute in memory with what is on disk of it: a run that ended within it left its start there.
    fn whole_minute(&self, key: (i64, i64)) -> rusqlite::Result<Vec<(i64, Vec<i64>)>> {
        let Some(chunk) = self.raw.get(&key) else {
            return Ok(Vec::new());
        };
        if chunk.loaded {
            return Ok(chunk.rows.clone());
        }
        Ok(joined(Self::load(&self.db, "raw", key)?, chunk.rows.clone()))
    }

    /// A compose project in `vm` over [from, to], on [`Store::series`]'s buckets; with `line` (a
    /// service and a name), that line of it: the containers that have had them, one after another.
    /// A project is read from its own series (`Kind::Project`: the collector adds its containers up
    /// at each stats round), so a bucket's least, average and peak are what they used together at
    /// one moment, at any range. Before that series began (a build that kept none), its lines are
    /// added up instead ([`Store::summed_series`]).
    pub fn compose_series(
        &mut self,
        vm: &str,
        project: &str,
        line: Option<(&str, &str)>,
        from: i64,
        to: i64,
        points: usize,
    ) -> rusqlite::Result<Series> {
        let lines = self.compose_entities(vm, project, line, from, to)?;
        let own = match line {
            Some(_) => None,
            None => self.project_entity(vm, project)?,
        };
        let Some((id, first_seen)) = own else {
            return self.summed_series(&lines, from, to, points);
        };
        // Its own from its first whole minute: the one it began in, only part there, is its lines'.
        let since = first_seen + (MINUTE - first_seen.rem_euclid(MINUTE)) % MINUTE;
        let use_raw = to - from <= RAW_QUERY_SPAN;
        let mut rows =
            if from < since { self.summed_rows(&lines, from, to.min(since - 1), use_raw)? } else { Vec::new() };
        rows.extend(self.rows_for(id, from.max(since), to, use_raw)?);
        Ok(bucket(&rows, CT_METRICS.len(), CT_METRICS, from, to, points, None, use_raw).0)
    }

    /// The id and first sample time of compose `project`'s own series in `vm`, if it has one.
    fn project_entity(&self, vm: &str, project: &str) -> rusqlite::Result<Option<(i64, i64)>> {
        self.db
            .query_row(
                "SELECT id, first_seen FROM entity_all WHERE kind='project' AND vm=?1 AND key=?2",
                params![vm, project],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
    }

    /// Compose containers as one series, on [`Store::series`]'s buckets: `lines` ([`Store::summed_rows`]).
    fn summed_series(&mut self, lines: &[Vec<i64>], from: i64, to: i64, points: usize) -> rusqlite::Result<Series> {
        let Some(&first) = lines.iter().flatten().next() else {
            return Ok(Series::default());
        };
        let ncols = self.ncols(first);
        let names = self.kinds.get(&first).map(|k| k.metrics()).unwrap_or(&[]);
        let use_raw = to - from <= RAW_QUERY_SPAN;
        let rows = self.summed_rows(lines, from, to, use_raw)?;
        Ok(bucket(&rows, ncols, names, from, to, points, None, use_raw).0)
    }

    /// `lines`, each the containers one line has been (one after another, never two at once),
    /// added up over [from, to] moment by moment, each counted only where it has a sample, so a
    /// moment's sum is what they used together. A VM's containers are sampled on the same ticks.
    /// Beyond 6 h (`!use_raw`), minute rollups are added up instead (`add_minute`, `sum_minute`),
    /// which can't tell lines there at once from lines taking turns within a minute: exact for one
    /// line, an approximation for several (a project's history from before it had its own series).
    fn summed_rows(&mut self, lines: &[Vec<i64>], from: i64, to: i64, use_raw: bool) -> rusqlite::Result<Rows> {
        let Some(&first) = lines.iter().flatten().next() else {
            return Ok(Vec::new());
        };
        let ncols = self.ncols(first);
        Ok(if use_raw {
            let mut at: BTreeMap<i64, Vec<i64>> = BTreeMap::new();
            for &e in lines.iter().flatten() {
                for (ts, vals) in self.rows_for(e, from, to, true)? {
                    add_sample(at.entry(ts).or_insert_with(|| vec![ABSENT; ncols]), &vals);
                }
            }
            at.into_iter().collect()
        } else {
            // Each minute, each line's part of it, column by column.
            let mut at: BTreeMap<i64, Vec<Vec<Option<Part>>>> = BTreeMap::new();
            for (l, line) in lines.iter().enumerate() {
                for &e in line {
                    for (t0, vals) in self.rows_for(e, from, to, false)? {
                        let minute = at.entry(t0).or_insert_with(|| vec![vec![None; ncols]; lines.len()]);
                        add_minute(&mut minute[l], &vals);
                    }
                }
            }
            at.into_iter().map(|(t0, parts)| (t0, sum_minute(&parts, ncols))).collect()
        })
    }

    /// The containers of compose `project` in `vm` seen in [from, to], removed ones and those
    /// recreated under a new id included (the store keeps their labels), as lines: each the
    /// containers that have had one service and name, one after another. With `line` (a service
    /// and a name), only that one.
    pub fn compose_entities(
        &mut self,
        vm: &str,
        project: &str,
        line: Option<(&str, &str)>,
        from: i64,
        to: i64,
    ) -> rusqlite::Result<Vec<Vec<i64>>> {
        let (service, name) = line.unzip();
        let rows = {
            let mut st = self.db.prepare_cached(
                "SELECT id, coalesce(service, ''), name, last_seen FROM entity_all
                 WHERE kind='container' AND vm=?1 AND project=?2
                   AND (?3 IS NULL OR service=?3) AND (?4 IS NULL OR name=?4)
                   AND first_seen <= ?5
                 ORDER BY first_seen",
            )?;
            st.query_map(params![vm, project, service, name, to], |r| {
                let id = r.get::<_, i64>(0)?;
                let key = (r.get::<_, String>(1)?, r.get::<_, String>(2)?);
                Ok((id, key, self.last_seen(id, r.get(3)?)))
            })?
            .collect::<Result<Vec<_>, _>>()?
        };
        let mut lines: Vec<((String, String), Vec<i64>)> = Vec::new();
        for (id, key, last_seen) in rows {
            if last_seen < from {
                continue;
            }
            // Known as a container even when gone before this run, so its columns are named.
            self.kinds.insert(id, Kind::Container);
            match lines.iter_mut().find(|(k, _)| *k == key) {
                Some((_, ids)) => ids.push(id),
                None => lines.push((key, vec![id])),
            }
        }
        Ok(lines.into_iter().map(|(_, ids)| ids).collect())
    }
}

/// A raw sample's values added into `sum`, column by column where it has one.
pub fn add_sample(sum: &mut [i64], vals: &[i64]) {
    for (slot, &v) in sum.iter_mut().zip(vals) {
        if v != ABSENT {
            *slot = if *slot == ABSENT { v } else { *slot + v };
        }
    }
}

/// One line's part of a minute in one column: how many samples, their total, the least and the most.
#[derive(Debug, Clone, Copy)]
struct Part {
    n: i64,
    total: i128,
    lo: i64,
    hi: i64,
}

/// A minute rollup (`[n, min, max, avg, …]`) of one of a line's containers into the line's part
/// of that minute. Its containers never run at once, so their samples add up.
fn add_minute(parts: &mut [Option<Part>], vals: &[i64]) {
    let n = vals.first().copied().unwrap_or(0);
    if n <= 0 {
        return;
    }
    for (c, slot) in parts.iter_mut().enumerate() {
        let at = |k: usize| vals.get(1 + 3 * c + k).copied().unwrap_or(ABSENT);
        let (lo, hi, avg) = (at(0), at(1), at(2));
        if avg == ABSENT {
            continue;
        }
        let p = slot.get_or_insert(Part { n: 0, total: 0, lo: i64::MAX, hi: i64::MIN });
        p.n += n;
        p.total += avg as i128 * n as i128;
        p.lo = p.lo.min(lo);
        p.hi = p.hi.max(hi);
    }
}

/// Lines' parts of one minute as one rollup row. Lines run side by side, so the minute had as
/// many ticks as the line with the most samples in it; one with fewer was there for part of it,
/// adding nothing the rest of the time. So the average is all their samples' total over those
/// ticks, the least adds up only the lines there throughout (one there for part of the minute may
/// have been gone at its least moment), and the most adds up each line's (a bound: they may have
/// peaked at different seconds).
fn sum_minute(lines: &[Vec<Option<Part>>], ncols: usize) -> Vec<i64> {
    let mut row = vec![ABSENT; 1 + 3 * ncols];
    row[0] = 0;
    for c in 0..ncols {
        let parts: Vec<Part> = lines.iter().filter_map(|l| l.get(c).copied().flatten()).collect();
        let Some(ticks) = parts.iter().map(|p| p.n).max() else {
            continue;
        };
        let total: i128 = parts.iter().map(|p| p.total).sum();
        row[0] = row[0].max(ticks);
        row[1 + 3 * c] = parts.iter().filter(|p| p.n == ticks).map(|p| p.lo).sum();
        row[2 + 3 * c] = parts.iter().map(|p| p.hi).sum();
        row[3 + 3 * c] = (total / ticks as i128) as i64;
    }
    row
}

/// `rows` (raw samples, else minute rollups) in at most `points` buckets over [from, to], each
/// `width` wide if given; a bucket keeps the min, max and average of what fell in it.
#[allow(clippy::too_many_arguments)]
fn bucket(
    rows: &[(i64, Vec<i64>)],
    ncols: usize,
    names: &[&str],
    from: i64,
    to: i64,
    points: usize,
    width: Option<i64>,
    use_raw: bool,
) -> (Series, i64) {
    // A bucket is never narrower than the samples are apart (5 s or 10 s ones in a 15 min
    // window), with a quarter to spare for late ones: else most buckets would be empty, and
    // the chart's line nothing but breaks. Fewer buckets, then.
    let spacing = steady_spacing(rows.iter().map(|r| r.0));
    let width = width.unwrap_or_else(|| ((to - from) / points.max(1) as i64).max(spacing + spacing / 4)).max(1);
    let points = ((to - from + width - 1) / width).max(1) as usize;
    let sample_secs = if use_raw { (spacing + 500) / 1000 } else { MINUTE / 1000 };
    let mut buckets: Vec<Option<Bucket>> = (0..points).map(|_| None).collect();
    for (ts, vals) in rows {
        let b = (((ts - from) / width) as usize).min(points - 1);
        let acc = buckets[b]
            .get_or_insert_with(|| (vec![i64::MAX; ncols], vec![i64::MIN; ncols], vec![0; ncols], vec![0; ncols]));
        for c in 0..ncols {
            let (lo, hi, avg, weight) = if use_raw {
                let v = vals.get(c).copied().unwrap_or(ABSENT);
                (v, v, v, 1)
            } else {
                let n = vals.first().copied().unwrap_or(0);
                let at = |k: usize| vals.get(1 + 3 * c + k).copied().unwrap_or(ABSENT);
                (at(0), at(1), at(2), n)
            };
            if avg == ABSENT || weight <= 0 {
                continue;
            }
            acc.0[c] = acc.0[c].min(lo);
            acc.1[c] = acc.1[c].max(hi);
            acc.2[c] += avg as i128 * weight as i128;
            acc.3[c] += weight as i128;
        }
    }
    let mut series = Series { sample_secs, ts: Vec::new(), metrics: HashMap::new() };
    let mut bands: Vec<Band> = (0..ncols).map(|_| Band::default()).collect();
    // Empty buckets stay in as nulls (from the first sample on), so a chart breaks its line
    // over a gap (the app or the VM was down) instead of drawing through it.
    let first = buckets.iter().position(Option::is_some).unwrap_or(buckets.len());
    let last = buckets.iter().rposition(Option::is_some).map_or(0, |i| i + 1);
    for (i, b) in buckets.iter().enumerate().take(last).skip(first) {
        series.ts.push(from + i as i64 * width);
        let Some((lo, hi, sum, n)) = b else {
            for band in bands.iter_mut() {
                band.min.push(None);
                band.max.push(None);
                band.avg.push(None);
            }
            continue;
        };
        for c in 0..ncols {
            let has = n[c] > 0;
            bands[c].min.push(has.then_some(lo[c]));
            bands[c].max.push(has.then_some(hi[c]));
            bands[c].avg.push(has.then(|| (sum[c] / n[c]) as i64));
        }
    }
    for (c, band) in bands.into_iter().enumerate() {
        if let Some(name) = names.get(c) {
            series.metrics.insert(name.to_string(), band);
        }
    }
    (series, width)
}

impl Store {
    /// Max / average / p95 of every metric of `entity` over [from, to] — the right-sizing numbers.
    /// p95 is computed from raw samples when the window still has them (≤ raw retention).
    pub fn summary(
        &mut self,
        entity: i64,
        from: i64,
        to: i64,
        raw_available_from: i64,
    ) -> rusqlite::Result<HashMap<String, Summary>> {
        let entity = self.current(entity);
        let ncols = self.ncols(entity);
        let names = self.kinds.get(&entity).map(|k| k.metrics()).unwrap_or(&[]);
        let mut out = HashMap::new();
        if from >= raw_available_from {
            let rows = self.rows_for(entity, from, to, true)?;
            for (c, name) in names.iter().enumerate().take(ncols) {
                let mut vals: Vec<i64> =
                    rows.iter().map(|r| r.1.get(c).copied().unwrap_or(ABSENT)).filter(|&v| v != ABSENT).collect();
                vals.sort_unstable();
                let n = vals.len();
                let s = Summary {
                    min: vals.first().copied(),
                    max: vals.last().copied(),
                    avg: (n > 0).then(|| (vals.iter().map(|&v| v as i128).sum::<i128>() / n as i128) as i64),
                    p95: (n > 0).then(|| vals[((n - 1) as f64 * 0.95).round() as usize]),
                    samples: n as u64,
                };
                out.insert(name.to_string(), s);
            }
        } else {
            let rows = self.rows_for(entity, from, to, false)?;
            for (c, name) in names.iter().enumerate().take(ncols) {
                let (mut min, mut max, mut sum, mut n) = (None::<i64>, None::<i64>, 0i128, 0i128);
                for (_, v) in &rows {
                    let w = v.first().copied().unwrap_or(0);
                    let lo = v.get(1 + 3 * c).copied().unwrap_or(ABSENT);
                    let hi = v.get(2 + 3 * c).copied().unwrap_or(ABSENT);
                    let avg = v.get(3 + 3 * c).copied().unwrap_or(ABSENT);
                    if avg == ABSENT || w <= 0 {
                        continue;
                    }
                    min = Some(min.map_or(lo, |m: i64| m.min(lo)));
                    max = Some(max.map_or(hi, |m: i64| m.max(hi)));
                    sum += avg as i128 * w as i128;
                    n += w as i128;
                }
                out.insert(
                    name.to_string(),
                    Summary { min, max, avg: (n > 0).then(|| (sum / n) as i64), p95: None, samples: n as u64 },
                );
            }
        }
        Ok(out)
    }

    /// Keep a container entity's compose project and service.
    pub fn label_entity(&mut self, id: i64, project: Option<&str>, service: Option<&str>) -> rusqlite::Result<()> {
        let id = self.current(id);
        if let Some(known) = self.known.get_mut(&id) {
            (known.project, known.service) = (project.map(String::from), service.map(String::from));
        }
        let differ = "id=?1 AND (project IS NOT ?2 OR service IS NOT ?3)";
        // Looked at first: an UPDATE takes the lock, and may wait seconds for it, even to change nothing.
        let changed = self
            .db
            .prepare_cached(&format!("SELECT 1 FROM entity_all WHERE {differ}"))?
            .exists(params![id, project, service])?;
        if changed {
            self.db.execute(
                &format!("UPDATE {} SET project=?2, service=?3 WHERE {differ}", table_of(id)),
                params![id, project, service],
            )?;
        }
        Ok(())
    }

    /// Record OOM kills, skipping any already recorded. Returns how many were new.
    pub fn add_oom_events(&mut self, events: &[OomEvent]) -> rusqlite::Result<usize> {
        let tx = self.db.transaction()?;
        let added = Self::insert_oom_events(&tx, events)?;
        tx.commit()?;
        Ok(added)
    }

    fn insert_oom_events(db: &Connection, events: &[OomEvent]) -> rusqlite::Result<usize> {
        let mut added = 0;
        {
            let mut st = db.prepare_cached(
                "INSERT OR IGNORE INTO oom_event(vm, key, ts, source, oom_constraint, container_id,
                   cgroup, process, pid, mem_limit, anon_rss, detail)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            )?;
            for e in events {
                added += st.execute(params![
                    e.vm,
                    e.key,
                    e.ts,
                    e.source.as_str(),
                    e.constraint,
                    e.container_id,
                    e.cgroup,
                    e.process,
                    e.pid,
                    e.mem_limit,
                    e.anon_rss,
                    e.detail
                ])?;
            }
        }
        Ok(added)
    }

    /// OOM kills in [from, to], newest first, at most `limit`; every VM's when `vm` is `None`.
    pub fn oom_events(&self, vm: Option<&str>, from: i64, to: i64, limit: usize) -> rusqlite::Result<Vec<OomRecord>> {
        let mut st = self.db.prepare_cached(
            "SELECT o.vm, o.key, o.ts, o.source, o.oom_constraint, o.container_id, o.cgroup,
                    o.process, o.pid, o.mem_limit, o.anon_rss, o.detail, e.name, e.project, e.service
             FROM oom_event o
             LEFT JOIN entity e ON e.kind='container' AND e.vm=o.vm AND e.key=o.container_id
             WHERE (?1 IS NULL OR o.vm=?1) AND o.ts BETWEEN ?2 AND ?3
             ORDER BY o.ts DESC LIMIT ?4",
        )?;
        let rows = st.query_map(params![vm, from, to, limit as i64], |r| {
            Ok(OomRecord {
                event: OomEvent {
                    vm: r.get(0)?,
                    key: r.get(1)?,
                    ts: r.get(2)?,
                    source: Source::parse(&r.get::<_, String>(3)?),
                    constraint: r.get(4)?,
                    container_id: r.get(5)?,
                    cgroup: r.get(6)?,
                    process: r.get(7)?,
                    pid: r.get(8)?,
                    mem_limit: r.get(9)?,
                    anon_rss: r.get(10)?,
                    detail: r.get(11)?,
                },
                container_name: r.get(12)?,
                compose_project: r.get(13)?,
                compose_service: r.get(14)?,
            })
        })?;
        rows.collect()
    }

    /// Record a stall as it begins.
    pub fn add_stall(&mut self, s: &Stall) -> rusqlite::Result<()> {
        Self::insert_stall(&self.db, s)
    }

    fn insert_stall(db: &Connection, s: &Stall) -> rusqlite::Result<()> {
        db.execute(
            "INSERT OR IGNORE INTO vm_stall(vm, start, end_ts, end_reason, mem_used, mem_total,
               psi_mem_some, psi_mem_full, container_id, container_mem)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
            params![
                s.vm,
                s.start,
                s.end,
                s.end_reason.map(End::as_str),
                s.mem_used,
                s.mem_total,
                s.psi_mem_some,
                s.psi_mem_full,
                s.container_id,
                s.container_mem
            ],
        )?;
        Ok(())
    }

    /// Record how and when a stall ended; all of it, if its beginning is in a history since set aside.
    pub fn end_stall(&mut self, s: &Stall) -> rusqlite::Result<()> {
        let known = self.db.execute(
            "UPDATE vm_stall SET end_ts=?3, end_reason=?4 WHERE vm=?1 AND start=?2",
            params![s.vm, s.start, s.end, s.end_reason.map(End::as_str)],
        )?;
        if known == 0 {
            Self::insert_stall(&self.db, s)?;
        }
        Ok(())
    }

    /// Forget a stall that turned out not to be one.
    pub fn drop_stall(&mut self, vm: &str, start: i64) -> rusqlite::Result<()> {
        self.db.execute("DELETE FROM vm_stall WHERE vm=?1 AND start=?2", params![vm, start])?;
        Ok(())
    }

    /// Stalls overlapping [from, to] (those going on included), newest first, at most `limit`;
    /// every VM's when `vm` is `None`.
    pub fn stalls(&self, vm: Option<&str>, from: i64, to: i64, limit: usize) -> rusqlite::Result<Vec<StallRecord>> {
        let mut st = self.db.prepare_cached(
            "SELECT s.vm, s.start, s.end_ts, s.end_reason, s.mem_used, s.mem_total, s.psi_mem_some,
                    s.psi_mem_full, s.container_id, s.container_mem, e.name, e.project, e.service
             FROM vm_stall s
             LEFT JOIN entity e ON e.kind='container' AND e.vm=s.vm AND e.key=s.container_id
             WHERE (?1 IS NULL OR s.vm=?1) AND s.start <= ?3
               AND (s.end_ts >= ?2 OR s.end_reason IS NULL
                    OR (s.end_ts IS NULL AND s.start >= ?2))
             ORDER BY s.start DESC LIMIT ?4",
        )?;
        let rows = st.query_map(params![vm, from, to, limit as i64], |r| {
            Ok(StallRecord {
                stall: Stall {
                    vm: r.get(0)?,
                    start: r.get(1)?,
                    end: r.get(2)?,
                    end_reason: r.get::<_, Option<String>>(3)?.as_deref().and_then(End::parse),
                    mem_used: r.get(4)?,
                    mem_total: r.get(5)?,
                    psi_mem_some: r.get(6)?,
                    psi_mem_full: r.get(7)?,
                    container_id: r.get(8)?,
                    container_mem: r.get(9)?,
                },
                container_name: r.get(10)?,
                compose_project: r.get(11)?,
                compose_service: r.get(12)?,
            })
        })?;
        rows.collect()
    }

    pub fn file_size(&self) -> rusqlite::Result<i64> {
        let pages: i64 = self.db.query_row("PRAGMA page_count", [], |r| r.get(0))?;
        let size: i64 = self.db.query_row("PRAGMA page_size", [], |r| r.get(0))?;
        Ok(pages * size)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A store that can't grow: every save that needs a new page fails, as on a full disk.
    fn fill_disk(s: &Store) {
        let pages: i64 = s.db.query_row("PRAGMA page_count", [], |r| r.get(0)).unwrap();
        s.db.query_row(&format!("PRAGMA max_page_count={pages}"), [], |r| r.get::<_, i64>(0)).unwrap();
    }

    fn free_disk(s: &Store) {
        s.db.query_row("PRAGMA max_page_count=1000000", [], |r| r.get::<_, i64>(0)).unwrap();
    }

    /// A minute of samples, a second apart, that don't pack small.
    fn noisy_minute(s: &mut Store, entity: i64, m: i64) {
        let ncols = s.ncols(entity) as i64;
        for i in 0..60 {
            let row = (0..ncols).map(|c| ((i + 1) * 7919 * (m + 3) * (c + 5) * 104_729) % 1_000_000_007 * 97).collect();
            s.ingest(entity, m * MINUTE + i * 1000, row);
        }
    }

    /// Minutes from `m` on, until one can't be saved: that one.
    fn until_full(s: &mut Store, entity: i64, m: i64) -> i64 {
        fill_disk(s);
        (m..m + 100)
            .find(|&m| {
                noisy_minute(s, entity, m);
                s.flush((m + 1) * MINUTE).is_err()
            })
            .expect("the disk fills")
    }

    #[test]
    fn a_save_that_fails_loses_nothing_once_one_works() {
        let mut s = Store::in_memory().unwrap();
        let vm = s.entity(Kind::Vm, "a", "a", "a", 0).unwrap();
        let full = until_full(&mut s, vm, 0);
        for m in full + 1..full + 4 {
            noisy_minute(&mut s, vm, m);
            assert!(s.flush((m + 1) * MINUTE).is_err());
        }
        free_disk(&s);
        s.flush((full + 5) * MINUTE).unwrap();
        assert!(s.raw.is_empty() && s.dirty_raw.is_empty());
        let end = (full + 4) * MINUTE;
        assert_eq!(s.rows_between("raw", vm, 0, end, MINUTE).unwrap().len() as i64, (full + 4) * 60);
        assert_eq!(s.rows_between("rollup", vm, 0, end, HOUR).unwrap().len() as i64, full + 4);
    }

    #[test]
    fn a_chart_is_read_though_nothing_can_be_saved() {
        let mut s = Store::in_memory().unwrap();
        let vm = s.entity(Kind::Vm, "a", "a", "a", 0).unwrap();
        let full = until_full(&mut s, vm, 0);
        noisy_minute(&mut s, vm, full + 1);
        let end = (full + 2) * MINUTE;
        assert_eq!(s.rows_for(vm, 0, end, true).unwrap().len() as i64, (full + 2) * 60);
        let read =
            |s: &mut Store| [0, end - 7 * HOUR].map(|from| serde_json::json!(s.series(vm, from, end, 5000).unwrap()));
        let unsaved = read(&mut s);
        assert!(s.flush(end).is_err(), "still full");
        free_disk(&s);
        s.flush(end).unwrap();
        assert_eq!(read(&mut s), unsaved);
    }

    /// What isn't saved yet is read as it will be once it is, whatever asks.
    #[test]
    fn unsaved_samples_read_as_saved_ones_do() {
        let dir = std::env::temp_dir().join(format!("lima-desktop-unsaved-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("metrics.db");
        let _ = std::fs::remove_file(&path);
        let start = 100 * HOUR;
        let ids = |s: &mut Store| {
            let host = s.entity(Kind::Host, "", "host", "this computer", start).unwrap();
            let vm = s.entity(Kind::Vm, "a", "a", "a", start).unwrap();
            let db = ct(s, "a", "1", "shop-db-1", "shop", "db", start);
            [host, vm, db]
        };
        {
            let mut s = Store::open(&path).unwrap();
            for e in ids(&mut s) {
                for i in 0..150 {
                    let row = vec![i * 1000 + e; s.ncols(e)];
                    s.ingest(e, start + i * 1000, row);
                }
            }
            s.flush(start + 150_000).unwrap();
        }
        // Started again within a minute that is part on disk: the rest of it, and more, in memory.
        let mut s = Store::open(&path).unwrap();
        for e in ids(&mut s) {
            for i in 150..400 {
                let row = vec![i * 1000 + e; s.ncols(e)];
                s.ingest(e, start + i * 1000, row);
            }
        }
        let [_, vm, db] = ids(&mut s);
        let read = |s: &mut Store| {
            let end = start + 400_000;
            let mut out = Vec::new();
            // From the start, from within the minute that is in both, and from after all that is saved.
            for from in [start, start + 130_000, start + 200_000, end - 7 * HOUR] {
                for e in [vm, db] {
                    out.push(serde_json::json!(s.series(e, from, end, 5000).unwrap()));
                    out.push(serde_json::json!(s.summary(e, from, end, 0).unwrap()));
                }
                out.push(serde_json::json!(s.compose_series("a", "shop", None, from, end, 5000).unwrap()));
                out.push(serde_json::json!(
                    s.compose_series("a", "shop", Some(("db", "shop-db-1")), from, end, 5000).unwrap()
                ));
                out.push(serde_json::json!(s.stack("mem", from, end, 500).unwrap()));
            }
            out
        };
        // Another program's lock on it is no matter, as reading saves nothing.
        let other = Connection::open(&path).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        s.db.busy_timeout(std::time::Duration::ZERO).unwrap();
        let before = read(&mut s);
        assert!(s.flush(start + 400_000).is_err(), "locked");
        other.execute_batch("ROLLBACK").unwrap();
        assert!(!s.dirty_raw.is_empty(), "reading saves nothing");
        s.flush(start + 400_000).unwrap();
        let after = read(&mut s);
        for (i, (b, a)) in before.iter().zip(&after).enumerate() {
            assert_eq!(b, a, "read {i}");
        }
        drop(s);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn what_cant_be_saved_is_kept_up_to_a_limit_the_oldest_going_first() {
        let mut s = Store::in_memory().unwrap();
        let vm = s.entity(Kind::Vm, "a", "a", "a", 0).unwrap();
        for m in 0..10 {
            noisy_minute(&mut s, vm, m);
        }
        assert!(!s.forget_unsaved_past(600));
        assert!(s.forget_unsaved_past(200));
        let mut left: Vec<i64> = s.dirty_raw.iter().map(|k| k.1 / MINUTE).collect();
        left.sort_unstable();
        assert_eq!(left, [7, 8, 9]);
        assert_eq!(s.raw.len(), 3);
    }

    #[test]
    fn a_history_that_cant_be_saved_says_so_after_a_few_tries_until_it_can() {
        let mut s = Store::in_memory().unwrap();
        let vm = s.entity(Kind::Vm, "a", "a", "a", 0).unwrap();
        let bad = until_full(&mut s, vm, 0);
        s.flush(bad * MINUTE).unwrap_err();
        // Freed again: from here on it's known when a save last worked.
        free_disk(&s);
        let saved = (bad + 1) * MINUTE;
        s.flush(saved).unwrap();
        assert_eq!(s.unsaved(), None);

        let bad = until_full(&mut s, vm, bad + 1);
        assert_eq!(s.unsaved(), None, "one that failed may only have met a lock");
        s.flush(bad * MINUTE + 10_000).unwrap_err();
        assert_eq!(s.unsaved(), None);
        s.flush(bad * MINUTE + 20_000).unwrap_err();
        let said = s.unsaved().unwrap();
        assert_eq!((said.why, said.dropped), (Why::DiskFull, false));
        assert!(said.since >= saved && said.since < bad * MINUTE + 10_000, "since the last that worked");

        free_disk(&s);
        s.flush(bad * MINUTE + 30_000).unwrap();
        assert_eq!(s.unsaved(), None);
    }

    #[test]
    fn a_history_locked_by_another_program_says_that() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.db");
        let mut s = Store::open(&path).unwrap();
        let vm = s.entity(Kind::Vm, "a", "a", "a", 0).unwrap();
        let other = Connection::open(&path).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        s.db.busy_timeout(std::time::Duration::ZERO).unwrap();
        noisy_minute(&mut s, vm, 0);
        for i in 1..=3 {
            s.flush(i * 10_000).unwrap_err();
        }
        assert_eq!(s.unsaved().unwrap().why, Why::Locked);
    }

    #[test]
    fn a_known_one_is_found_while_another_program_holds_the_lock() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.db");
        let mut s = Store::open(&path).unwrap();
        let vm = s.entity(Kind::Vm, "a", "a", "a", 0).unwrap();
        s.flush(0).unwrap();
        let other = Connection::open(&path).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        s.db.busy_timeout(std::time::Duration::ZERO).unwrap();
        assert_eq!(s.entity(Kind::Vm, "a", "a", "a", 1).unwrap(), vm);
    }

    #[test]
    fn what_is_first_seen_while_nothing_can_be_saved_is_kept_until_it_can() {
        let mut s = Store::in_memory().unwrap();
        let vm = s.entity(Kind::Vm, "a", "a", "a", 0).unwrap();
        let m = until_full(&mut s, vm, 0) + 1;
        let start = m * MINUTE;
        // More than one page's worth, so some can't be inserted, whatever room its page has left.
        let ids: Vec<i64> = (0..200)
            .map(|i| {
                let (key, name) = (format!("{i:064}"), format!("shop-web-{i}"));
                let id = s.entity(Kind::Container, "a", &key, &name, start).unwrap();
                s.label_entity(id, Some("shop"), Some("web")).unwrap();
                assert_eq!(s.entity(Kind::Container, "a", &key, &name, start + 1000).unwrap(), id, "the same one");
                s.ingest(id, start + 1000, ct_row(i));
                id
            })
            .collect();
        let last = *ids.last().unwrap();
        let mem = |s: &mut Store, id| s.series(id, start, start + MINUTE, 1).unwrap().metrics["mem"].avg.clone();
        for i in 1..=3 {
            s.flush(start + i * 10_000).unwrap_err();
            assert_eq!(mem(&mut s, last), [Some(199)], "its chart is read meanwhile");
        }
        assert_eq!(s.entities(Some("a")).unwrap().len(), 201);
        assert_eq!(s.compose_entities("a", "shop", None, start, start + MINUTE).unwrap().len(), 200);

        free_disk(&s);
        s.flush(start + 40_000).unwrap();
        // By the id it was given then, as whoever was given it goes on using it.
        s.ingest(last, start + 50_000, ct_row(201));
        s.saw(last, start + 55_000);
        assert_eq!(mem(&mut s, last), [Some(200)]);
        s.flush(start + 2 * MINUTE).unwrap();
        assert_eq!(mem(&mut s, last), [Some(200)]);
        let saved = s.entity(Kind::Container, "a", &format!("{:064}", 199), "shop-web-199", start).unwrap();
        assert_eq!(s.rows_between("raw", saved, start, start + MINUTE, MINUTE).unwrap().len(), 2);
        let of: Vec<Entity> = s.entities(Some("a")).unwrap();
        assert_eq!(of.len(), 201);
        let e = of.iter().find(|e| e.id == saved).unwrap();
        assert_eq!((e.first_seen, e.last_seen), (start, start + 55_000));
        assert_eq!(
            s.compose_entities("a", "shop", Some(("web", "shop-web-199")), start, start + MINUTE).unwrap(),
            [[saved]]
        );
    }

    #[test]
    fn a_known_containers_labels_take_no_lock_unless_they_change() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.db");
        let mut s = Store::open(&path).unwrap();
        let web = s.entity(Kind::Container, "a", "web", "web", 0).unwrap();
        let bare = s.entity(Kind::Container, "a", "bare", "bare", 0).unwrap();
        s.label_entity(web, Some("shop"), Some("web")).unwrap();
        s.flush(0).unwrap();
        let other = Connection::open(&path).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        s.db.busy_timeout(std::time::Duration::ZERO).unwrap();
        s.label_entity(web, Some("shop"), Some("web")).unwrap();
        s.label_entity(bare, None, None).unwrap();
        s.label_entity(web, Some("shop"), Some("db")).unwrap_err();
        other.execute_batch("ROLLBACK").unwrap();
        s.label_entity(web, None, Some("db")).unwrap();
        assert_eq!(s.compose_entities("a", "shop", None, 0, MINUTE).unwrap().len(), 0);
    }

    #[test]
    fn only_the_first_of_many_first_seen_waits_for_a_lock() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.db");
        let mut s = Store::open(&path).unwrap();
        let other = Connection::open(&path).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        s.db.busy_timeout(std::time::Duration::from_millis(200)).unwrap();
        let began = std::time::Instant::now();
        for i in 0..20 {
            s.entity(Kind::Container, "a", &i.to_string(), "web", 0).unwrap();
        }
        assert!(began.elapsed() < std::time::Duration::from_secs(2), "{:?}", began.elapsed());
    }

    #[test]
    fn a_save_that_cant_even_say_what_was_seen_counts_as_failed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.db");
        let mut s = Store::open(&path).unwrap();
        let other = Connection::open(&path).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        s.db.busy_timeout(std::time::Duration::ZERO).unwrap();
        s.entity(Kind::Host, "", "host", "this computer", 0).unwrap();
        for i in 1..=3 {
            s.flush(i * 10_000).unwrap_err();
        }
        assert_eq!(s.unsaved().unwrap().why, Why::Locked);
    }

    #[test]
    fn what_another_program_has_saved_meanwhile_is_added_to_not_saved_twice() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.db");
        let mut s = Store::open(&path).unwrap();
        s.db.busy_timeout(std::time::Duration::ZERO).unwrap();
        // A second run of the app, say.
        let other = Connection::open(&path).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        let web = s.entity(Kind::Container, "a", "web", "web", 5000).unwrap();
        s.ingest(web, 5000, ct_row(7));
        other
            .execute_batch(
                "INSERT INTO entity(id, kind, vm, key, name, first_seen, last_seen)
                   VALUES (1, 'container', 'a', 'db', 'db', 6000, 6000), (2, 'container', 'a', 'web', 'web', 6000, 6000);
                 COMMIT",
            )
            .unwrap();
        s.flush(10_000).unwrap();
        let saved = s.entity(Kind::Container, "a", "web", "web", 11_000).unwrap();
        assert_eq!(saved, 2);
        assert_eq!(s.rows_between("raw", 2, 0, MINUTE, MINUTE).unwrap().len(), 1);
        assert!(s.rows_between("raw", 1, 0, MINUTE, MINUTE).unwrap().is_empty());
        let all = s.entities(None).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all.iter().find(|e| e.id == 2).unwrap().first_seen, 5000);
    }

    #[test]
    fn a_history_that_cant_be_opened_is_kept_in_memory_and_joined_to_it_once_it_can() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.db");
        let start = 100 * MINUTE;
        {
            let mut s = Store::open(&path).unwrap();
            s.entity(Kind::Container, "a", "db", "db", 0).unwrap();
            let vm = s.entity(Kind::Vm, "a", "a", "a", 0).unwrap();
            s.ingest(vm, start + 1000, vm_row(1));
            s.flush(start + 2000).unwrap();
        }
        // Moved away, with a directory in its place, which can't be opened as a file.
        let away = dir.path().join("away.db");
        std::fs::rename(&path, &away).unwrap();
        std::fs::create_dir(&path).unwrap();
        let mut s = Store::open_or_keep(&path, start + 5000).unwrap();
        let said = s.unsaved().expect("said at once: what was recorded before can't be shown");
        assert_eq!(said, Unsaved { since: start + 5000, why: Why::NotWritable, dropped: false, closed: true });

        let vm = s.entity(Kind::Vm, "a", "a", "a", start + 6000).unwrap();
        let web = s.entity(Kind::Container, "a", "web", "web", start + 6000).unwrap();
        s.label_entity(web, Some("shop"), Some("web")).unwrap();
        s.ingest(vm, start + 6000, vm_row(3));
        s.ingest(web, start + 6000, ct_row(9));
        s.add_oom_events(&[kill("a", start + 6000, 7, Some("web"))]).unwrap();
        s.add_stall(&stall("a", start + 6000)).unwrap();
        s.flush(start + 10_000).unwrap_err();
        assert_eq!(s.unsaved(), Some(said));
        let used = |s: &mut Store, id| s.series(id, start, start + MINUTE, 1).unwrap().metrics["mem_used"].max.clone();
        assert_eq!(used(&mut s, vm), [Some(3)], "read meanwhile");

        std::fs::remove_dir(&path).unwrap();
        std::fs::rename(&away, &path).unwrap();
        s.flush(start + 20_000).unwrap();
        assert_eq!(s.unsaved(), None);
        s.ingest(vm, start + 21_000, vm_row(2));
        s.flush(start + 22_000).unwrap();
        drop(s);

        let mut s = Store::open(&path).unwrap();
        assert_eq!(s.entities(None).unwrap().len(), 3, "the VM it knew is the same one");
        let vm = s.entity(Kind::Vm, "a", "a", "a", start).unwrap();
        let rows = s.rows_between("raw", vm, 0, i64::MAX / 2, MINUTE).unwrap();
        assert_eq!(rows.iter().map(|r| r.0 - start).collect::<Vec<_>>(), [1000, 6000, 21_000], "one minute, whole");
        assert_eq!(used(&mut s, vm), [Some(3)]);
        assert_eq!(s.compose_entities("a", "shop", None, 0, start + MINUTE).unwrap().len(), 1);
        let kills = s.oom_events(None, 0, start + MINUTE, 10).unwrap();
        assert_eq!(kills.iter().map(|k| k.container_name.as_deref()).collect::<Vec<_>>(), [Some("web")]);
        assert_eq!(s.stalls(None, 0, start + MINUTE, 10).unwrap().len(), 1);
    }

    #[test]
    fn a_history_that_cant_be_opened_for_want_of_room_says_that() {
        // What a full APFS disk still calls free.
        assert_eq!(Why::NotWritable.with_free(Some(1_142_784)), Why::DiskFull);
        assert_eq!(Why::Other.with_free(Some(0)), Why::DiskFull);
        assert_eq!(Why::NotWritable.with_free(Some(1 << 30)), Why::NotWritable);
        assert_eq!(Why::NotWritable.with_free(None), Why::NotWritable);
        assert_eq!(Why::Damaged.with_free(Some(0)), Why::Damaged);
        assert_eq!(Why::Locked.with_free(Some(0)), Why::Locked);
    }

    #[test]
    fn a_history_whose_folder_couldnt_be_made_opens_once_it_can() {
        let dir = tempfile::tempdir().unwrap();
        // A file where the folder is to go.
        let folder = dir.path().join("data");
        std::fs::write(&folder, "").unwrap();
        let path = folder.join("in").join("m.db");
        let mut s = Store::open_or_keep(&path, 0).unwrap();
        assert!(s.unsaved().unwrap().closed);
        let vm = s.entity(Kind::Vm, "a", "a", "a", 0).unwrap();
        s.ingest(vm, 1000, vm_row(1));
        std::fs::remove_file(&folder).unwrap();
        s.flush(10_000).unwrap();
        assert_eq!(s.unsaved(), None);
        drop(s);
        assert_eq!(Store::open(&path).unwrap().entities(None).unwrap().len(), 1);
    }

    #[test]
    fn room_is_looked_for_where_the_folder_would_be() {
        let dir = tempfile::tempdir().unwrap();
        assert!(room_for(&dir.path().join("not").join("made").join("m.db")).is_some_and(|b| b > 0));
    }

    #[test]
    fn joining_the_file_part_way_leaves_nothing_in_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.db");
        std::fs::create_dir(&path).unwrap();
        let mut s = Store::open_or_keep(&path, 0).unwrap();
        s.add_oom_events(&[kill("a", 1000, 7, None)]).unwrap();
        s.add_stall(&stall("a", 1000)).unwrap();
        std::fs::remove_dir(&path).unwrap();
        // The stalls can't be written.
        let file = Store::open(&path).unwrap();
        file.db
            .execute_batch("CREATE TRIGGER no BEFORE INSERT ON vm_stall BEGIN SELECT RAISE(ABORT, 'no'); END")
            .unwrap();
        s.flush(10_000).unwrap_err();
        assert!(s.unsaved().unwrap().closed);
        assert!(file.oom_events(None, 0, MINUTE, 10).unwrap().is_empty());
        file.db.execute_batch("DROP TRIGGER no").unwrap();
        s.flush(20_000).unwrap();
        assert_eq!(file.oom_events(None, 0, MINUTE, 10).unwrap().len(), 1);
        assert_eq!(file.stalls(None, 0, MINUTE, 10).unwrap().len(), 1);
    }

    #[test]
    fn what_the_file_knew_is_itself_again_as_it_opens_though_nothing_can_be_saved_yet() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.db");
        let mut s = Store::open(&path).unwrap();
        let known = s.entity(Kind::Container, "a", "web", "web", 0).unwrap();
        s.ingest(known, 1000, ct_row(1));
        s.flush(2000).unwrap();
        s.db.execute_batch("CREATE TRIGGER no BEFORE INSERT ON raw BEGIN SELECT RAISE(ABORT, 'no'); END").unwrap();
        drop(s);
        let away = dir.path().join("away.db");
        std::fs::rename(&path, &away).unwrap();
        std::fs::create_dir(&path).unwrap();
        let mut s = Store::open_or_keep(&path, 3000).unwrap();
        let web = s.entity(Kind::Container, "a", "web", "web-1", 3000).unwrap();
        s.label_entity(web, Some("shop"), Some("web")).unwrap();
        s.ingest(web, 4000, ct_row(5));
        let new = s.entity(Kind::Container, "a", "db", "db", 3000).unwrap();
        s.ingest(new, 4000, ct_row(7));

        std::fs::remove_dir(&path).unwrap();
        std::fs::rename(&away, &path).unwrap();
        s.flush(10_000).unwrap_err();
        assert!(!s.unsaved().unwrap().closed, "open, though not saved to");
        let entities = s.entities(None).unwrap();
        assert_eq!(entities.len(), 2);
        let e = entities.iter().find(|e| e.key == "web").unwrap();
        assert_eq!((e.id, e.name.as_str(), e.first_seen), (known, "web-1", 0));
        assert_eq!(s.entity(Kind::Container, "a", "web", "web-1", 11_000).unwrap(), known);
        let mem = |s: &mut Store, id| {
            let m = s.series(id, 0, MINUTE, 1).unwrap().metrics.remove("mem").unwrap();
            (m.min[0], m.max[0])
        };
        assert_eq!(mem(&mut s, web), (Some(1), Some(5)), "what was recorded before, and since");
        assert_eq!(mem(&mut s, new), (Some(7), Some(7)));

        s.db.execute_batch("DROP TRIGGER no").unwrap();
        s.flush(20_000).unwrap();
        drop(s);
        let mut s = Store::open(&path).unwrap();
        assert_eq!(mem(&mut s, known), (Some(1), Some(5)));
        assert_eq!(s.compose_entities("a", "shop", None, 0, MINUTE).unwrap(), [[known]]);
        assert_eq!(s.entities(None).unwrap().len(), 2);
    }

    #[test]
    fn a_history_that_opens_is_opened() {
        let dir = tempfile::tempdir().unwrap();
        let mut s = Store::open_or_keep(&dir.path().join("m.db"), 0).unwrap();
        assert_eq!(s.unsaved(), None);
        assert!(s.entity(Kind::Vm, "a", "a", "a", 0).unwrap() > 0);
    }

    /// Overwrite the first page of a table or an index in a closed history, as a disk fault might.
    fn damage(path: &Path, name: &str) {
        let (root, size): (u64, u64) = {
            let db = Connection::open(path).unwrap();
            let root = db.query_row("SELECT rootpage FROM sqlite_master WHERE name=?1", [name], |r| r.get::<_, i64>(0));
            (root.unwrap() as u64, db.query_row("PRAGMA page_size", [], |r| r.get::<_, i64>(0)).unwrap() as u64)
        };
        use std::io::{Seek, SeekFrom, Write};
        let mut file = std::fs::OpenOptions::new().write(true).open(path).unwrap();
        file.seek(SeekFrom::Start((root - 1) * size)).unwrap();
        file.write_all(&vec![0xA5; size as usize]).unwrap();
    }

    /// What's in the folder of `path`, but for the history itself and SQLite's files beside it.
    fn kept_beside(path: &Path) -> Vec<String> {
        let own = path.file_name().unwrap().to_str().unwrap();
        let mut names: Vec<String> = std::fs::read_dir(path.parent().unwrap())
            .unwrap()
            .map(|f| f.unwrap().file_name().into_string().unwrap())
            .filter(|n| !n.starts_with(own))
            .collect();
        names.sort();
        names
    }

    /// 27 Dec 2026, 12:00 UTC.
    const NOON: i64 = 1_798_372_800_000;

    /// What a history set aside at [`NOON`] is called, by the day it is then where the tests run.
    fn aside(nth: &str) -> String {
        let day = chrono::DateTime::from_timestamp_millis(NOON).unwrap().with_timezone(&chrono::Local).date_naive();
        format!("metrics-damaged-{day}{nth}.db")
    }

    #[test]
    fn a_damaged_history_is_set_aside_as_it_is_and_a_new_one_started() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("metrics.db");
        for (nth, name) in [aside(""), aside("-2")].iter().enumerate() {
            let was = format!("not a database {nth} ").repeat(1000);
            std::fs::write(&path, &was).unwrap();
            let mut s = Store::open_or_keep(&path, NOON).unwrap();
            assert_eq!(s.unsaved(), None);
            let kept = dir.path().join(name);
            let again = s.started_again().unwrap().clone();
            assert_eq!((again.at, again.kept), (NOON, kept.display().to_string()));
            assert_eq!(std::fs::read_to_string(&kept).unwrap(), was);
            let vm = s.entity(Kind::Vm, "a", "a", "a", NOON).unwrap();
            s.ingest(vm, NOON, vm_row(1));
            s.flush(NOON + 1000).unwrap();
            drop(s);
            let s = Store::open_or_keep(&path, NOON).unwrap();
            assert_eq!(s.entities(None).unwrap().len(), 1);
            assert!(s.started_again().is_none(), "said by the run that did it");
        }
    }

    #[test]
    fn a_history_damaged_in_part_is_set_aside_once_it_cant_be_saved_to() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("metrics.db");
        let mut s = Store::open(&path).unwrap();
        for i in 0..5 {
            s.entity(Kind::Container, "a", &format!("gone{i}"), "gone", 0).unwrap();
        }
        let web = ct(&mut s, "a", "web", "shop-web-1", "shop", "web", 0);
        s.ingest(web, NOON - HOUR, ct_row(1));
        s.flush(NOON - HOUR).unwrap();
        drop(s);
        damage(&path, "raw");

        let mut s = Store::open_or_keep(&path, NOON).unwrap();
        assert!(s.started_again().is_none(), "it opens");
        let web2 = ct(&mut s, "a", "web", "shop-web-1", "shop", "web", NOON);
        assert_eq!(web2, web);
        s.ingest(web, NOON + 1000, ct_row(5));
        for i in 1..=2 {
            s.flush(NOON + i * 10_000).unwrap_err();
            assert!(s.started_again().is_none() && kept_beside(&path).is_empty());
        }
        let db = ct(&mut s, "a", "db", "shop-db-1", "shop", "db", NOON + 21_000);
        s.ingest(db, NOON + 22_000, ct_row(7));
        s.flush(NOON + 30_000).unwrap();
        assert_eq!(s.unsaved(), None);
        assert_eq!(s.started_again().unwrap().at, NOON + 30_000);
        assert_eq!(kept_beside(&path)[0], aside(""));

        // What this run had measured is in the new one, under the ids given out.
        s.ingest(web, NOON + 31_000, ct_row(6));
        s.ingest(db, NOON + 31_000, ct_row(8));
        let new = s.entity(Kind::Container, "a", "new", "new", NOON + 32_000).unwrap();
        s.ingest(new, NOON + 32_000, ct_row(9));
        s.flush(NOON + 40_000).unwrap();
        drop(s);
        let mut s = Store::open(&path).unwrap();
        assert_eq!(s.entities(None).unwrap().len(), 3);
        let mut mems = |key: &str| {
            let id = s.entity(Kind::Container, "a", key, "x", NOON).unwrap();
            let rows = s.rows_between("raw", id, 0, i64::MAX / 2, MINUTE).unwrap();
            rows.iter().map(|r| r.1[1]).collect::<Vec<_>>()
        };
        assert_eq!((mems("web"), mems("db"), mems("new")), (vec![5, 6], vec![7, 8], vec![9]));
        assert_eq!(s.compose_entities("a", "shop", None, 0, NOON + MINUTE).unwrap().len(), 2);
    }

    #[test]
    fn the_files_beside_a_history_go_aside_with_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("metrics.db");
        for end in ["", "-wal", "-shm"] {
            std::fs::write(dir.path().join(format!("metrics.db{end}")), end).unwrap();
        }
        let kept = set_aside(&path, NOON).unwrap();
        assert_eq!(kept, dir.path().join(aside("")));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 3);
        for end in ["", "-wal", "-shm"] {
            assert_eq!(std::fs::read_to_string(format!("{}{end}", kept.display())).unwrap(), end);
        }
    }

    #[test]
    fn a_history_damaged_as_it_runs_is_set_aside_though_nothing_waits_to_be_saved() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("metrics.db");
        let mut s = Store::open(&path).unwrap();
        s.entity(Kind::Vm, "a", "a", "a", 0).unwrap();
        s.flush(0).unwrap();
        s.db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(())).unwrap();
        damage(&path, "entity");
        s.db.execute_batch("PRAGMA shrink_memory").unwrap();
        for i in 1..=3 {
            s.entity(Kind::Vm, "a", "a", "a", NOON).unwrap_err();
            assert_eq!(s.flush(NOON + i * 10_000).is_ok(), i == 3);
        }
        assert!(s.started_again().is_some());
        let vm = s.entity(Kind::Vm, "a", "a", "a", NOON).unwrap();
        s.ingest(vm, NOON, vm_row(1));
        s.flush(NOON + 40_000).unwrap();
        assert_eq!(s.entities(None).unwrap().len(), 1);
    }

    #[test]
    fn a_history_that_opens_late_and_proves_damaged_is_set_aside_too() {
        let dir = tempfile::tempdir().unwrap();
        let (path, away) = (dir.path().join("metrics.db"), dir.path().join("away.db"));
        let mut s = Store::open(&away).unwrap();
        s.entity(Kind::Vm, "a", "a", "a", 0).unwrap();
        s.flush(0).unwrap();
        drop(s);
        damage(&away, "entity");
        // A folder where the file should be: it can't be opened.
        std::fs::create_dir(&path).unwrap();
        let mut s = Store::open_or_keep(&path, NOON).unwrap();
        let vm = s.entity(Kind::Vm, "a", "a", "a", NOON).unwrap();
        s.ingest(vm, NOON, vm_row(1));
        s.add_stall(&stall("a", NOON)).unwrap();
        s.flush(NOON + 10_000).unwrap_err();
        std::fs::remove_dir(&path).unwrap();
        std::fs::rename(&away, &path).unwrap();
        for i in 2..=4 {
            assert_eq!(s.flush(NOON + i * 10_000).is_ok(), i == 4);
        }
        assert_eq!((s.unsaved(), s.started_again().is_some()), (None, true));
        assert_eq!(kept_beside(&path)[0], aside(""));
        drop(s);
        let mut s = Store::open(&path).unwrap();
        let vm = s.entity(Kind::Vm, "a", "a", "a", NOON).unwrap();
        assert_eq!(s.rows_between("raw", vm, 0, i64::MAX / 2, MINUTE).unwrap().len(), 1);
        assert_eq!(s.stalls(None, 0, i64::MAX, 10).unwrap().len(), 1, "what was only in memory isn't lost");
    }

    #[test]
    fn a_stall_that_ends_after_its_history_was_set_aside_is_in_the_new_one() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("metrics.db");
        let mut s = Store::open(&path).unwrap();
        s.add_stall(&stall("a", NOON)).unwrap();
        s.start_again(NOON + 1000).unwrap();
        s.end_stall(&ended(stall("a", NOON), Some(NOON + 5000), End::Stopped)).unwrap();
        let stalls = s.stalls(None, 0, i64::MAX, 10).unwrap();
        assert_eq!(stalls.iter().map(|r| r.stall.end).collect::<Vec<_>>(), [Some(NOON + 5000)]);
    }

    #[test]
    fn only_damage_sets_a_history_aside() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("metrics.db");
        let mut s = Store::open(&path).unwrap();
        let vm = s.entity(Kind::Vm, "a", "a", "a", 0).unwrap();
        let bad = until_full(&mut s, vm, 0);
        for i in 0..5 {
            s.flush(bad * MINUTE + i * 10_000).unwrap_err();
        }
        free_disk(&s);
        s.flush((bad + 1) * MINUTE).unwrap();
        let other = Connection::open(&path).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        s.db.busy_timeout(std::time::Duration::ZERO).unwrap();
        noisy_minute(&mut s, vm, bad + 2);
        for i in 0..5 {
            s.flush((bad + 3) * MINUTE + i * 10_000).unwrap_err();
        }
        assert!(s.started_again().is_none() && kept_beside(&path).is_empty());
    }

    #[test]
    fn a_damaged_history_that_cant_be_moved_is_kept_beside_one_in_memory() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("data");
        std::fs::create_dir(&folder).unwrap();
        let path = folder.join("metrics.db");
        std::fs::write(&path, "not a database ".repeat(1000)).unwrap();
        let may = |mode| {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        may(0o555);
        if std::fs::write(folder.join("probe"), "").is_ok() {
            return; // Root may write anywhere.
        }
        let mut s = Store::open_or_keep(&path, NOON).unwrap();
        let said = s.unsaved().unwrap();
        assert_eq!((said.why, said.closed), (Why::Damaged, true));
        let vm = s.entity(Kind::Vm, "a", "a", "a", NOON).unwrap();
        s.ingest(vm, NOON, vm_row(1));
        s.flush(NOON + 10_000).unwrap_err();
        may(0o755);
        s.flush(NOON + 20_000).unwrap();
        assert_eq!((s.unsaved(), s.started_again().is_some()), (None, true));
        assert_eq!(s.entities(None).unwrap().len(), 1);
    }

    #[test]
    fn retention_keeps_an_entity_seen_since_the_last_save() {
        let mut s = Store::in_memory().unwrap();
        let vm = s.entity(Kind::Vm, "back", "back", "back", 0).unwrap();
        s.entity(Kind::Vm, "gone", "gone", "gone", 0).unwrap();
        // Back after longer than anything is kept, and its first readings can't be saved yet.
        let now = 100 * HOUR;
        noisy_minute(&mut s, vm, now / MINUTE);
        s.retain(now, HOUR, 2 * HOUR).unwrap();
        s.flush(now + MINUTE).unwrap();
        let names: Vec<_> = s.entities(None).unwrap().into_iter().map(|e| e.name).collect();
        assert_eq!(names, ["back"]);
    }

    #[test]
    fn codec_round_trips_including_absent_and_extremes() {
        let rows = vec![
            (1_000, vec![0, ABSENT, i64::MAX, 5]),
            (2_000, vec![1, 7, i64::MIN + 1, 5]),
            (3_500, vec![ABSENT, 7, 0, 5]),
        ];
        let (back, ncols) = decode(&encode(&rows, 4)).unwrap();
        assert_eq!(ncols, 4);
        assert_eq!(back, rows);
    }

    #[test]
    fn short_rows_pad_with_absent() {
        let (back, _) = decode(&encode(&[(1, vec![3])], 3)).unwrap();
        assert_eq!(back[0].1, vec![3, ABSENT, ABSENT]);
    }

    #[test]
    fn rollup_keeps_min_max_avg_and_skips_absent() {
        let rows = vec![(0, vec![10, ABSENT]), (1, vec![30, ABSENT]), (2, vec![20, ABSENT])];
        assert_eq!(rollup_minute(&rows, 2), vec![3, 10, 30, 20, ABSENT, ABSENT, ABSENT]);
    }

    fn vm_row(mem: i64) -> Vec<i64> {
        let mut v = vec![0; VM_METRICS.len()];
        v[1] = mem;
        v
    }

    fn ct_row(mem: i64) -> Vec<i64> {
        let mut v = vec![ABSENT; CT_METRICS.len()];
        v[1] = mem;
        v
    }

    /// A container of `project` in `vm`, as the collector makes one: its entity, then its labels.
    fn ct(s: &mut Store, vm: &str, id: &str, name: &str, project: &str, service: &str, now: i64) -> i64 {
        let e = s.entity(Kind::Container, vm, id, name, now).unwrap();
        s.label_entity(e, Some(project), Some(service)).unwrap();
        e
    }

    /// Two containers at 1 Hz from `start` for `secs`, at 10 each but for one 100 apiece: a's at
    /// second `a_spike`, b's at `b_spike`, sampled on the same ticks as the collector does.
    fn two_spikes(s: &mut Store, a: i64, b: i64, start: i64, secs: i64, a_spike: i64, b_spike: i64) {
        for i in 0..secs {
            let ts = start + i * 1000;
            s.ingest(a, ts, ct_row(if i == a_spike { 100 } else { 10 }));
            s.ingest(b, ts, ct_row(if i == b_spike { 100 } else { 10 }));
        }
        s.flush(start + secs * 1000).unwrap();
    }

    #[test]
    fn summed_series_peaks_at_one_moment_not_per_bucket() {
        let mut s = Store::in_memory().unwrap();
        let start = 10 * HOUR;
        let a = ct(&mut s, "acme", "a", "shop-web-1", "shop", "web", start);
        let b = ct(&mut s, "acme", "b", "shop-db-1", "shop", "db", start);
        two_spikes(&mut s, a, b, start, 120, 10, 50);
        // One bucket over both spikes: from raw samples, the sum's own peak.
        let raw = s.summed_series(&[vec![a], vec![b]], start, start + HOUR, 1).unwrap();
        assert_eq!(raw.metrics["mem"].max, vec![Some(110)]);
        assert_eq!(raw.metrics["mem"].min, vec![Some(20)]);

        // Beyond 6 h, from minute rollups: spikes a minute apart don't add up either.
        let mut s = Store::in_memory().unwrap();
        let a = ct(&mut s, "acme", "a", "shop-web-1", "shop", "web", start);
        let b = ct(&mut s, "acme", "b", "shop-db-1", "shop", "db", start);
        two_spikes(&mut s, a, b, start, 120, 10, 70);
        let day = s.summed_series(&[vec![a], vec![b]], start - 12 * HOUR, start + 12 * HOUR, 1).unwrap();
        assert_eq!(day.sample_secs, 60);
        assert_eq!(day.metrics["mem"].max, vec![Some(110)]);
    }

    #[test]
    fn summed_series_counts_each_member_where_it_has_samples() {
        let mut s = Store::in_memory().unwrap();
        let start = 10 * HOUR;
        let old = ct(&mut s, "acme", "old", "shop-web-1", "shop", "web", start);
        let new = ct(&mut s, "acme", "new", "shop-web-1", "shop", "web", start + 60_000);
        for i in 0..60 {
            s.ingest(old, start + i * 1000, ct_row(30));
            s.ingest(new, start + 60_000 + i * 1000, ct_row(50));
        }
        s.flush(start + 120_000).unwrap();
        let got = s.summed_series(&[vec![old, new]], start, start + 120_000, 2).unwrap();
        assert_eq!(got.metrics["mem"].avg, vec![Some(30), Some(50)]);
        assert!(s.summed_series(&[], start, start + 120_000, 2).unwrap().ts.is_empty());
    }

    #[test]
    fn compose_entities_finds_a_project_or_one_line_across_recreations() {
        let mut s = Store::in_memory().unwrap();
        let start = 10 * HOUR;
        let gone = ct(&mut s, "acme", "c0", "shop-web-1", "shop", "web", start);
        let web = ct(&mut s, "acme", "c1", "shop-web-1", "shop", "web", start + HOUR);
        let web2 = ct(&mut s, "acme", "c2", "shop-web-2", "shop", "web", start + HOUR);
        let db = ct(&mut s, "acme", "c3", "shop-db-1", "shop", "db", start + HOUR);
        ct(&mut s, "acme", "c4", "blog-web-1", "blog", "web", start + HOUR);
        ct(&mut s, "other", "c5", "shop-web-1", "shop", "web", start + HOUR);
        let long_ago = ct(&mut s, "acme", "c6", "shop-web-1", "shop", "web", start - 48 * HOUR);
        s.flush(start + HOUR).unwrap();
        // Lines, each its containers in order, the lines in any order.
        let lines = |mut v: Vec<Vec<i64>>| {
            v.iter_mut().for_each(|l| l.sort());
            v.sort();
            v
        };
        let range = (start - HOUR, start + 2 * HOUR);
        let project = s.compose_entities("acme", "shop", None, range.0, range.1).unwrap();
        assert_eq!(lines(project.clone()), lines(vec![vec![gone, web], vec![web2], vec![db]]));
        assert!(!project.concat().contains(&long_ago));
        let line = s.compose_entities("acme", "shop", Some(("web", "shop-web-1")), range.0, range.1).unwrap();
        assert_eq!(lines(line), vec![vec![gone, web]]);
    }

    /// `mem` from `e` at 1 Hz over seconds `secs` of the minute starting at `t0`.
    fn run(s: &mut Store, e: i64, t0: i64, secs: std::ops::Range<i64>, mem: i64) {
        for i in secs {
            s.ingest(e, t0 + i * 1000, ct_row(mem));
        }
    }

    /// One minute's `mem` as a day's range gives it (from minute rollups), in one bucket.
    fn minute(s: &mut Store, lines: &[Vec<i64>], t0: i64) -> (Option<i64>, Option<i64>, Option<i64>) {
        s.flush(t0 + MINUTE).unwrap();
        let day = s.summed_series(lines, t0 - 12 * HOUR, t0 + 12 * HOUR, 1).unwrap();
        let m = &day.metrics["mem"];
        (m.min[0], m.avg[0], m.max[0])
    }

    #[test]
    fn summed_rollups_weigh_a_part_minute_by_its_readings() {
        // a all minute at 100; b, another line, only its last second: 101 on average, not 200.
        let mut s = Store::in_memory().unwrap();
        let t0 = 10 * HOUR;
        let a = ct(&mut s, "acme", "a", "shop-web-1", "shop", "web", t0);
        let b = ct(&mut s, "acme", "b", "shop-db-1", "shop", "db", t0);
        run(&mut s, a, t0, 0..60, 100);
        run(&mut s, b, t0, 59..60, 100);
        assert_eq!(minute(&mut s, &[vec![a], vec![b]], t0), (Some(100), Some(101), Some(200)));
    }

    #[test]
    fn summed_rollups_join_a_line_recreated_within_a_minute() {
        // The old container the first half, its replacement the second: one line at 100 throughout.
        let mut s = Store::in_memory().unwrap();
        let t0 = 10 * HOUR;
        let old = ct(&mut s, "acme", "old", "shop-web-1", "shop", "web", t0);
        let new = ct(&mut s, "acme", "new", "shop-web-1", "shop", "web", t0 + 30_000);
        run(&mut s, old, t0, 0..30, 100);
        run(&mut s, new, t0, 30..60, 100);
        assert_eq!(minute(&mut s, &[vec![old, new]], t0), (Some(100), Some(100), Some(100)));
    }

    #[test]
    fn summed_rollups_leave_a_part_minute_line_out_of_the_least() {
        // b ran half the minute, so at the least moment it may not have been there at all.
        let mut s = Store::in_memory().unwrap();
        let t0 = 10 * HOUR;
        let a = ct(&mut s, "acme", "a", "shop-web-1", "shop", "web", t0);
        let b = ct(&mut s, "acme", "b", "shop-db-1", "shop", "db", t0);
        run(&mut s, a, t0, 0..60, 50);
        run(&mut s, b, t0, 0..30, 10);
        assert_eq!(minute(&mut s, &[vec![a], vec![b]], t0), (Some(50), Some(55), Some(60)));
    }

    /// One stats round as the collector writes it: each container's sample, and on the same tick
    /// their sum as `project`'s own.
    fn round(s: &mut Store, project: &str, ts: i64, samples: &[(i64, i64)]) {
        let mut sum = vec![ABSENT; CT_METRICS.len()];
        for &(e, mem) in samples {
            s.ingest(e, ts, ct_row(mem));
            add_sample(&mut sum, &ct_row(mem));
        }
        let p = s.entity(Kind::Project, "acme", project, project, ts).unwrap();
        s.ingest(p, ts, sum);
    }

    /// `mem` over [from, to] as `compose_series` gives it for the project, or one line of it.
    fn compose_mem(s: &mut Store, line: Option<(&str, &str)>, (from, to): (i64, i64), points: usize) -> Band {
        s.flush(to).unwrap();
        let mut got = s.compose_series("acme", "shop", line, from, to, points).unwrap();
        got.metrics.remove("mem").unwrap()
    }

    #[test]
    fn compose_series_reads_a_project_from_its_own_series_when_its_lines_take_turns() {
        // migrate runs the first half of the minute and exits, then web starts: never above 100.
        let mut s = Store::in_memory().unwrap();
        let t0 = 10 * HOUR;
        let migrate = ct(&mut s, "acme", "m", "shop-migrate-1", "shop", "migrate", t0);
        let web = ct(&mut s, "acme", "w", "shop-web-1", "shop", "web", t0 + 30_000);
        for i in 0..60 {
            let who = if i < 30 { migrate } else { web };
            round(&mut s, "shop", t0 + i * 1000, &[(who, 100)]);
        }
        let day = compose_mem(&mut s, None, (t0 - 12 * HOUR, t0 + 12 * HOUR), 1);
        assert_eq!((day.min[0], day.avg[0], day.max[0]), (Some(100), Some(100), Some(100)));
        let hour = compose_mem(&mut s, None, (t0, t0 + HOUR), 1);
        assert_eq!((hour.min[0], hour.avg[0], hour.max[0]), (Some(100), Some(100), Some(100)));
    }

    #[test]
    fn compose_series_adds_up_the_lines_from_before_the_project_had_a_series() {
        // The first minute recorded by a build that kept no project series: its lines added up.
        // From the second, the project's own, where lines adding up would say 200.
        let mut s = Store::in_memory().unwrap();
        let t0 = 10 * HOUR;
        let a = ct(&mut s, "acme", "a", "shop-web-1", "shop", "web", t0);
        let b = ct(&mut s, "acme", "b", "shop-db-1", "shop", "db", t0);
        run(&mut s, a, t0, 0..60, 50);
        run(&mut s, b, t0, 0..60, 10);
        let t1 = t0 + MINUTE;
        for i in 0..60 {
            let who = if i < 30 { a } else { b };
            round(&mut s, "shop", t1 + i * 1000, &[(who, 100)]);
        }
        // A day's range in minute-wide buckets.
        let range = (t0, t0 + 7 * HOUR);
        let project = compose_mem(&mut s, None, range, 420);
        assert_eq!(project.avg[..2], [Some(60), Some(100)]);
        assert_eq!(project.max[..2], [Some(60), Some(100)]);
        // One line is still its containers, the project's series aside.
        let web = compose_mem(&mut s, Some(("web", "shop-web-1")), range, 420);
        assert_eq!(web.avg[..2], [Some(50), Some(100)]);
    }

    #[test]
    fn ingest_flush_and_query_raw_and_rollup() {
        let mut s = Store::in_memory().unwrap();
        let vm = s.entity(Kind::Vm, "acme", "acme", "acme", 0).unwrap();
        let start = 10 * HOUR;
        // 3 hours at 1 Hz, memory ramping, with one spike.
        for i in 0..3 * 3600 {
            let mem = if i == 5000 { 9_000 } else { 1_000 + i / 10 };
            s.ingest(vm, start + i * 1000, vm_row(mem));
            if i % 10 == 0 {
                s.flush(start + i * 1000).unwrap();
            }
        }
        s.flush(start + 3 * HOUR).unwrap();

        let gap = s.series(vm, start - HOUR, start + HOUR, 120).unwrap();
        assert_eq!(gap.ts.len(), 60, "leading empty buckets are trimmed");
        let raw = s.series(vm, start, start + HOUR, 60).unwrap();
        assert_eq!(raw.sample_secs, 1);
        assert_eq!(raw.ts.len(), 60);
        let mem = &raw.metrics["mem_used"];
        assert_eq!(mem.min[0], Some(1_000));

        let day = s.series(vm, start - 10 * HOUR, start + 14 * HOUR, 100).unwrap();
        assert_eq!(day.sample_secs, 60);
        let peak = day.metrics["mem_used"].max.iter().flatten().max().copied();
        assert_eq!(peak, Some(9_000), "the spike survives the rollup");

        let sum = s.summary(vm, start, start + 3 * HOUR, 0).unwrap();
        assert_eq!(sum["mem_used"].max, Some(9_000));
        assert_eq!(sum["mem_used"].samples, 3 * 3600);
        assert!(sum["mem_used"].p95.unwrap() < 9_000, "p95 ignores a one-second spike");
        let sum = s.summary(vm, start, start + 3 * HOUR, i64::MAX).unwrap();
        assert_eq!(sum["mem_used"].max, Some(9_000));
        assert_eq!(sum["mem_used"].min, Some(1_000));
        assert_eq!(sum["mem_used"].p95, None);
    }

    /// Where the memory line of a 15 min chart, asked for in 600 buckets, has no value.
    fn breaks_in_fifteen_minutes(s: &mut Store, vm: i64, start: i64) -> Vec<usize> {
        let avg = &s.series(vm, start, start + 15 * MINUTE, 600).unwrap().metrics["mem_used"].avg;
        (0..avg.len()).filter(|&i| avg[i].is_none()).collect()
    }

    #[test]
    fn sparse_samples_draw_a_line_and_an_outage_still_breaks_it() {
        let mut s = Store::in_memory().unwrap();
        let vm = s.entity(Kind::Vm, "acme", "acme", "acme", 0).unwrap();
        let start = 10 * HOUR;
        // Every 10 s, a little late now and then, with a 3 minute outage in the middle.
        for i in 0..90i64 {
            if (40..58).contains(&i) {
                continue;
            }
            s.ingest(vm, start + i * 10_000 + (i % 3) * 40, vm_row(1_000 + i));
        }
        s.flush(start + 15 * MINUTE).unwrap();
        // Buckets of 12.5 s: the outage's 3 minutes and a bit, in one run, and nothing else.
        let breaks = breaks_in_fifteen_minutes(&mut s, vm, start);
        let fifteen = s.series(vm, start, start + 15 * MINUTE, 600).unwrap();
        assert_eq!(fifteen.sample_secs, 10, "late ones round to the interval");
        assert!((14..=16).contains(&breaks.len()), "{breaks:?}");
        assert_eq!(breaks.last().unwrap() - breaks[0] + 1, breaks.len(), "{breaks:?}");
    }

    #[test]
    fn a_change_of_interval_mid_window_keeps_the_sparser_part_whole() {
        let mut s = Store::in_memory().unwrap();
        let vm = s.entity(Kind::Vm, "acme", "acme", "acme", 0).unwrap();
        let start = 10 * HOUR;
        // 5 minutes every 5 s, then 10 every second.
        let ts = (0..60).map(|i| i * 5_000).chain((0..600).map(|i| 5 * MINUTE + i * 1_000));
        for t in ts {
            s.ingest(vm, start + t, vm_row(1_000));
        }
        s.flush(start + 15 * MINUTE).unwrap();
        assert_eq!(breaks_in_fifteen_minutes(&mut s, vm, start), Vec::<usize>::new());
    }

    #[test]
    fn steady_spacing_ignores_a_lone_gap() {
        assert_eq!(steady_spacing([0, 1_000, 2_000, 60_000, 61_000].into_iter()), 1_000);
        assert_eq!(steady_spacing([0, 10_000, 20_100, 21_000, 22_000].into_iter()), 10_100);
        assert_eq!(steady_spacing([0, 5_000].into_iter()), 0);
    }

    #[test]
    fn a_restart_mid_minute_extends_the_chunk_on_disk() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.db");
        let t = 7 * MINUTE;
        {
            let mut s = Store::open(&path).unwrap();
            let id = s.entity(Kind::Vm, "a", "a", "a", 0).unwrap();
            for i in 0..20 {
                s.ingest(id, t + i * 1000, vm_row(i));
            }
            s.flush(t + 20_000).unwrap();
        }
        let mut s = Store::open(&path).unwrap();
        let id = s.entity(Kind::Vm, "a", "a", "a", 0).unwrap();
        for i in 20..60 {
            s.ingest(id, t + i * 1000, vm_row(i));
        }
        s.flush(t + MINUTE).unwrap();
        let sum = s.summary(id, t, t + MINUTE, 0).unwrap();
        assert_eq!(sum["mem_used"].samples, 60);
        assert_eq!(sum["mem_used"].max, Some(59));
    }

    #[test]
    fn the_computer_keeps_its_own_columns_across_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.db");
        let t = 7 * MINUTE;
        let row = |i: i64| (0..HOST_METRICS.len() as i64).map(|c| c * 100 + i).collect::<Vec<_>>();
        {
            let mut s = Store::open(&path).unwrap();
            let id = s.entity(Kind::Host, "", "host", "this computer", 0).unwrap();
            for i in 0..30 {
                s.ingest(id, t + i * 1000, row(i));
            }
            s.flush(t + MINUTE).unwrap();
        }
        let mut s = Store::open(&path).unwrap();
        let e = s.entities(None).unwrap();
        assert_eq!((e.len(), e[0].kind), (1, Kind::Host));
        let sum = s.summary(e[0].id, t, t + MINUTE, 0).unwrap();
        assert_eq!(sum["disk_total"].max, Some(729));
        assert_eq!(sum["mem_used"].samples, 30);
    }

    #[test]
    fn a_stack_puts_each_vm_on_the_computer_s_buckets() {
        let mut s = Store::in_memory().unwrap();
        let t = 10 * MINUTE;
        let host = s.entity(Kind::Host, "", "host", "this computer", 0).unwrap();
        let web = s.entity(Kind::Vm, "web", "web", "web", 0).unwrap();
        let db = s.entity(Kind::Vm, "db", "db", "db", 0).unwrap();
        let rss = VM_METRICS.iter().position(|m| *m == "host_rss").unwrap();
        for i in 0..60 {
            let mut h = vec![ABSENT; HOST_METRICS.len()];
            h[0] = 50 + i; // mem_used
            h[1] = 100; // mem_total
            s.ingest(host, t + i * 1000, h);
            let mut v = vec![ABSENT; VM_METRICS.len()];
            v[rss] = 20 + i % 3;
            s.ingest(web, t + i * 1000, v);
            // db only for the second half.
            if i >= 30 {
                let mut v = vec![ABSENT; VM_METRICS.len()];
                v[rss] = 10;
                s.ingest(db, t + i * 1000, v);
            }
        }
        let st = s.stack("mem", t, t + MINUTE, 6).unwrap();
        assert_eq!(st.ts.len(), 6);
        assert_eq!(st.total, vec![Some(100); 6]);
        assert_eq!(st.used[0], Some(54));
        let names: Vec<&str> = st.vms.iter().map(|v| v.name.as_str()).collect();
        assert_eq!(names, ["db", "web"]);
        assert_eq!(st.vms[0].avg, [None, None, None, Some(10), Some(10), Some(10)]);
        assert!(st.vms[1].avg.iter().all(|v| v.is_some_and(|v| (20..=22).contains(&v))));
        assert_eq!(st.vms[1].peak, Some(22));
        assert!(s.stack("swap", t, t + MINUTE, 6).unwrap().ts.is_empty());
    }

    #[test]
    fn a_disk_stack_holds_a_vm_only_while_it_was_there() {
        let mut s = Store::in_memory().unwrap();
        let t = 10 * MINUTE;
        let host = s.entity(Kind::Host, "", "host", "this computer", 0).unwrap();
        // Made a minute in; its image saved at the end of the next two; then deleted.
        let vm = s.entity(Kind::Vm, "a", "a", "a", t + MINUTE).unwrap();
        let col = |m: &str| HOST_METRICS.iter().position(|c| *c == m).unwrap();
        let alloc = VM_METRICS.iter().position(|c| *c == "host_disk_alloc").unwrap();
        for i in 0..300 {
            let mut h = vec![ABSENT; HOST_METRICS.len()];
            (h[col("disk_used")], h[col("disk_total")]) = (50, 100);
            s.ingest(host, t + i * 1000, h);
        }
        for m in 1..3 {
            let mut v = vec![ABSENT; VM_METRICS.len()];
            v[alloc] = 19 + m;
            s.ingest(vm, t + m * MINUTE + MINUTE - 1, v);
        }
        let st = s.stack("disk", t, t + 5 * MINUTE, 300).unwrap();
        assert!(st.used.iter().all(Option::is_some));
        let at = |ts: i64| st.ts.iter().rposition(|&b| b <= ts).unwrap();
        let a = &st.vms[0].avg;
        assert_eq!(a[at(t + 30_000)], None); // before it was there
        assert_eq!(a[at(t + MINUTE + 10_000)], Some(20)); // there, its first reading still to come
        assert_eq!(a[at(t + 3 * MINUTE + 10_000)], Some(21)); // just after it was last seen
        assert_eq!(a[at(t + 3 * MINUTE + 30_000)], None); // gone
    }

    #[test]
    fn a_vm_seen_without_a_reading_is_seen_then() {
        let mut s = Store::in_memory().unwrap();
        let vm = s.entity(Kind::Vm, "a", "a", "a", 1_000).unwrap();
        s.saw(vm, 5 * MINUTE);
        s.flush(5 * MINUTE).unwrap();
        let e = Store::entities(&s, None).unwrap();
        assert_eq!(e[0].last_seen, 5 * MINUTE);
        // Written, not only kept in memory.
        let on_disk: i64 = s.db.query_row("SELECT last_seen FROM entity WHERE id=?1", [vm], |r| r.get(0)).unwrap();
        assert_eq!(on_disk, 5 * MINUTE);
    }

    #[test]
    fn a_disk_stack_holds_each_vm_s_nearest_reading_through_its_gaps() {
        let mut s = Store::in_memory().unwrap();
        let t = 10 * MINUTE;
        let host = s.entity(Kind::Host, "", "host", "this computer", 0).unwrap();
        let vm = s.entity(Kind::Vm, "a", "a", "a", 0).unwrap();
        let col = |m: &str| HOST_METRICS.iter().position(|c| *c == m).unwrap();
        let alloc = VM_METRICS.iter().position(|c| *c == "host_disk_alloc").unwrap();
        for i in 0..120 {
            let mut h = vec![ABSENT; HOST_METRICS.len()];
            (h[col("disk_used")], h[col("disk_total")]) = (50, 100);
            s.ingest(host, t + i * 1000, h);
        }
        // Stopped: its image once a minute, at the minute's end.
        for m in 0..2 {
            let mut v = vec![ABSENT; VM_METRICS.len()];
            v[alloc] = 20 + m;
            s.ingest(vm, t + m * MINUTE + MINUTE - 1, v);
        }
        let st = s.stack("disk", t, t + 2 * MINUTE, 120).unwrap();
        // None of the computer's readings dropped as if the VM's were late.
        assert!(st.used.iter().all(Option::is_some));
        let a = &st.vms[0].avg;
        let second_minute = st.ts.iter().position(|&ts| ts >= t + MINUTE).unwrap();
        assert_eq!(a[0], Some(20)); // before its first reading: the first
        assert_eq!(a[second_minute], Some(20)); // between: the one before
        assert_eq!(a[a.len() - 1], Some(21));
        assert!(a.iter().all(Option::is_some));
    }

    #[test]
    fn a_memory_stack_has_the_computer_s_wired_memory_too() {
        let mut s = Store::in_memory().unwrap();
        let t = 10 * MINUTE;
        let host = s.entity(Kind::Host, "", "host", "this computer", 0).unwrap();
        let col = |m: &str| HOST_METRICS.iter().position(|c| *c == m).unwrap();
        for i in 0..60 {
            let mut h = vec![ABSENT; HOST_METRICS.len()];
            h[col("mem_used")] = 50;
            h[col("mem_total")] = 100;
            // Not read for the first half.
            if i >= 30 {
                h[col("mem_wired")] = 8;
            }
            h[col("cpu_mc")] = 1;
            h[col("cpu_total_mc")] = 4;
            s.ingest(host, t + i * 1000, h);
        }
        let st = s.stack("mem", t, t + MINUTE, 6).unwrap();
        assert_eq!(st.wired, Some(vec![None, None, None, Some(8), Some(8), Some(8)]));
        // Only memory has it.
        assert_eq!(s.stack("cpu", t, t + MINUTE, 6).unwrap().wired, None);
        let json = serde_json::to_value(s.stack("cpu", t, t + MINUTE, 6).unwrap()).unwrap();
        assert!(json.get("wired").is_none());
    }

    #[test]
    fn a_bucket_the_vms_have_no_reading_in_yet_is_a_gap_not_vms_using_nothing() {
        let mut s = Store::in_memory().unwrap();
        let t = 10 * MINUTE;
        let host = s.entity(Kind::Host, "", "host", "this computer", 0).unwrap();
        let web = s.entity(Kind::Vm, "web", "web", "web", 0).unwrap();
        let col = |m: &str| HOST_METRICS.iter().position(|c| *c == m).unwrap();
        let rss = VM_METRICS.iter().position(|m| *m == "host_rss").unwrap();
        for i in 0..60 {
            let mut h = vec![ABSENT; HOST_METRICS.len()];
            h[col("mem_used")] = 50;
            h[col("mem_total")] = 100;
            h[col("mem_wired")] = 8;
            s.ingest(host, t + i * 1000, h);
            // The guest's readings come in batches, after the computer's own: none yet for the
            // last ten seconds, and a batch lost in the middle.
            if i < 50 && !(20..30).contains(&i) {
                let mut v = vec![ABSENT; VM_METRICS.len()];
                v[rss] = 20;
                s.ingest(web, t + i * 1000, v);
            }
        }
        let st = s.stack("mem", t, t + MINUTE, 6).unwrap();
        let gaps = [false, false, true, false, false, true];
        let want = |v: i64| gaps.iter().map(|&g| (!g).then_some(v)).collect::<Vec<_>>();
        assert_eq!(st.used, want(50));
        assert_eq!(st.total, want(100));
        assert_eq!(st.wired, Some(want(8)));
        assert_eq!(st.vms[0].avg, want(20));
    }

    #[test]
    fn every_vm_is_in_every_bucket_the_computer_is_drawn_in_though_each_was_measured_at_its_own_moment() {
        let mut s = Store::in_memory().unwrap();
        let t = 10 * MINUTE;
        let to = t + 2 * MINUTE;
        let host = s.entity(Kind::Host, "", "host", "this computer", 0).unwrap();
        let col = |m: &str| HOST_METRICS.iter().position(|c| *c == m).unwrap();
        let rss = VM_METRICS.iter().position(|m| *m == "host_rss").unwrap();
        let vm_row = |v: i64| {
            let mut r = vec![ABSENT; VM_METRICS.len()];
            r[rss] = v;
            r
        };
        // The computer on the dot every 2 s; each guest's readings over ssh at its own moment
        // after it, give or take a fifth of a second, and the newest of one of them still to come.
        let (a, b) = (s.entity(Kind::Vm, "a", "a", "a", 0).unwrap(), s.entity(Kind::Vm, "b", "b", "b", 0).unwrap());
        let mut at = t;
        let mut i = 0;
        while at < to {
            let mut h = vec![ABSENT; HOST_METRICS.len()];
            h[col("mem_used")] = 50;
            h[col("mem_total")] = 100;
            s.ingest(host, at, h);
            let jitter = [0, 200, -150, 100, -200][i % 5];
            s.ingest(a, at + 300 + jitter, vm_row(20));
            if at + 1_700 < to - 2_000 {
                s.ingest(b, at + 1_700 - jitter, vm_row(10));
            }
            at += 2_000;
            i += 1;
        }
        let st = s.stack("mem", t, to, 120).unwrap();
        for (j, used) in st.used.iter().enumerate() {
            if used.is_some() {
                for v in &st.vms {
                    assert!(v.avg[j].is_some(), "{} has no reading in bucket {j} of {}", v.name, st.used.len());
                }
            }
        }
        assert!(st.used.iter().filter(|u| u.is_some()).count() > st.used.len() * 9 / 10);
    }

    #[test]
    fn a_vm_s_memory_in_a_stack_is_its_share_of_the_use_or_its_footprint_before_that_was_kept() {
        let mut s = Store::in_memory().unwrap();
        let t = 10 * MINUTE;
        let host = s.entity(Kind::Host, "", "host", "this computer", 0).unwrap();
        let web = s.entity(Kind::Vm, "web", "web", "web", 0).unwrap();
        let col = |m: &str| HOST_METRICS.iter().position(|c| *c == m).unwrap();
        let vcol = |m: &str| VM_METRICS.iter().position(|c| *c == m).unwrap();
        for i in 0..60 {
            let mut h = vec![ABSENT; HOST_METRICS.len()];
            h[col("mem_used")] = 50;
            h[col("mem_total")] = 100;
            s.ingest(host, t + i * 1000, h);
            let mut v = vec![ABSENT; VM_METRICS.len()];
            v[vcol("host_rss")] = 40;
            // An older version kept only the footprint: the first half minute has no share.
            if i >= 30 {
                v[vcol("host_mem")] = 25;
            }
            s.ingest(web, t + i * 1000, v);
        }
        let st = s.stack("mem", t, t + MINUTE, 6).unwrap();
        assert_eq!(st.vms[0].avg, [Some(40), Some(40), Some(40), Some(25), Some(25), Some(25)]);
        assert_eq!(st.vms[0].peak, Some(40));
    }

    #[test]
    fn a_vm_stopped_for_a_while_leaves_the_computer_alone_meanwhile() {
        let mut s = Store::in_memory().unwrap();
        let t = 10 * MINUTE;
        let host = s.entity(Kind::Host, "", "host", "this computer", 0).unwrap();
        let web = s.entity(Kind::Vm, "web", "web", "web", 0).unwrap();
        let col = |m: &str| HOST_METRICS.iter().position(|c| *c == m).unwrap();
        let rss = VM_METRICS.iter().position(|m| *m == "host_rss").unwrap();
        for i in 0..120 {
            let mut h = vec![ABSENT; HOST_METRICS.len()];
            h[col("mem_used")] = 50;
            h[col("mem_total")] = 100;
            s.ingest(host, t + i * 1000, h);
            if !(20..100).contains(&i) {
                let mut v = vec![ABSENT; VM_METRICS.len()];
                v[rss] = 20;
                s.ingest(web, t + i * 1000, v);
            }
        }
        let st = s.stack("mem", t, t + 2 * MINUTE, 12).unwrap();
        // Its readings again after a while say it was stopped, not late: the computer alone meanwhile.
        assert!(st.used.iter().all(Option::is_some));
        assert_eq!(st.vms[0].avg.iter().filter(|v| v.is_none()).count(), 8);
    }

    #[test]
    fn after_the_vms_stop_the_computer_goes_on_alone() {
        let mut s = Store::in_memory().unwrap();
        let t = 10 * MINUTE;
        let host = s.entity(Kind::Host, "", "host", "this computer", 0).unwrap();
        let web = s.entity(Kind::Vm, "web", "web", "web", 0).unwrap();
        let col = |m: &str| HOST_METRICS.iter().position(|c| *c == m).unwrap();
        let rss = VM_METRICS.iter().position(|m| *m == "host_rss").unwrap();
        for i in 0..60 {
            let mut h = vec![ABSENT; HOST_METRICS.len()];
            h[col("mem_used")] = 50;
            h[col("mem_total")] = 100;
            s.ingest(host, t + i * 1000, h);
            if i < 20 {
                let mut v = vec![ABSENT; VM_METRICS.len()];
                v[rss] = 20;
                s.ingest(web, t + i * 1000, v);
            }
        }
        let st = s.stack("mem", t, t + MINUTE, 6).unwrap();
        // Two buckets' grace for readings still to come, then the computer alone.
        assert_eq!(st.used, [Some(50), Some(50), None, None, Some(50), Some(50)]);
    }

    #[test]
    fn no_stack_before_the_computer_is_measured() {
        let mut s = Store::in_memory().unwrap();
        s.entity(Kind::Vm, "web", "web", "web", 0).unwrap();
        let st = s.stack("cpu", 0, MINUTE, 6).unwrap();
        assert!(st.ts.is_empty() && st.vms.is_empty());
    }

    #[test]
    fn retention_drops_old_chunks_and_orphaned_entities() {
        let mut s = Store::in_memory().unwrap();
        let id = s.entity(Kind::Container, "a", "c1", "web", 0).unwrap();
        s.ingest(id, 1000, vec![0; CT_METRICS.len()]);
        s.flush(2000).unwrap();
        s.retain(100 * HOUR, HOUR, 2 * HOUR).unwrap();
        assert!(s.entities(None).unwrap().is_empty());
    }

    fn kill(vm: &str, ts: i64, pid: i64, container: Option<&str>) -> OomEvent {
        let mut e = crate::oom::counter_event(vm, ts, 0, container.map(String::from), None, "");
        e.source = crate::oom::Source::Kernel;
        e.detail = None;
        e.key = format!("boot:{pid}:{ts}");
        e.pid = Some(pid);
        e.process = Some("python3".into());
        e.constraint = Some(crate::oom::CONSTRAINT_MEMCG.into());
        e.mem_limit = Some(1 << 30);
        e
    }

    #[test]
    fn reading_the_same_kernel_record_twice_keeps_one_event() {
        let mut s = Store::in_memory().unwrap();
        let events = [kill("cabash", 1_000, 1234, None), kill("cabash", 2_000, 1300, None)];
        assert_eq!(s.add_oom_events(&events).unwrap(), 2);
        assert_eq!(s.add_oom_events(&events).unwrap(), 0, "a re-read adds nothing");
        assert_eq!(s.add_oom_events(&[kill("other", 1_000, 1234, None)]).unwrap(), 1, "another VM's");
        assert_eq!(s.oom_events(Some("cabash"), 0, 10_000, 100).unwrap().len(), 2);
        assert_eq!(s.oom_events(None, 0, 10_000, 100).unwrap().len(), 3);
    }

    #[test]
    fn a_removed_container_keeps_its_name_and_compose_labels() {
        let mut s = Store::in_memory().unwrap();
        let ct = "a".repeat(64);
        let id = s.entity(Kind::Container, "cabash", &ct, "inspect-replay-7-default-1", 0).unwrap();
        s.label_entity(id, Some("inspect-replay-7"), Some("default")).unwrap();
        s.add_oom_events(&[kill("cabash", 1_000, 1234, Some(&ct)), kill("cabash", 2_000, 99, None)]).unwrap();
        let got = s.oom_events(Some("cabash"), 0, 10_000, 100).unwrap();
        assert_eq!(got[1].container_name.as_deref(), Some("inspect-replay-7-default-1"));
        assert_eq!(got[1].compose_project.as_deref(), Some("inspect-replay-7"));
        assert_eq!(got[1].compose_service.as_deref(), Some("default"));
        assert_eq!(got[1].event.mem_limit, Some(1 << 30));
        assert_eq!(got[0].container_name, None, "not in a container");
    }

    #[test]
    fn an_older_database_gains_the_compose_columns() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE entity(
               id INTEGER PRIMARY KEY, kind TEXT NOT NULL, vm TEXT NOT NULL, key TEXT NOT NULL,
               name TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
               UNIQUE(kind, vm, key));
             INSERT INTO entity VALUES (1, 'container', 'v', 'c1', 'web', 0, 0);",
        )
        .unwrap();
        let mut s = Store::init(db).unwrap();
        s.label_entity(1, Some("shop"), Some("web")).unwrap();
        s.add_oom_events(&[kill("v", 1, 1, Some("c1"))]).unwrap();
        let got = s.oom_events(None, 0, 10, 10).unwrap();
        assert_eq!(got[0].compose_project.as_deref(), Some("shop"));
    }

    #[test]
    fn oom_events_come_newest_first_within_the_range() {
        let mut s = Store::in_memory().unwrap();
        let events: Vec<OomEvent> = (1..=5).map(|i| kill("v", i * 1000, i, None)).collect();
        s.add_oom_events(&events).unwrap();
        let ts: Vec<i64> = s.oom_events(Some("v"), 2000, 4000, 100).unwrap().iter().map(|r| r.event.ts).collect();
        assert_eq!(ts, [4000, 3000, 2000]);
        let latest = s.oom_events(Some("v"), 0, i64::MAX, 1).unwrap();
        assert_eq!(latest[0].event.ts, 5000);
    }

    #[test]
    fn oom_events_age_out_with_the_rollups() {
        let mut s = Store::in_memory().unwrap();
        s.add_oom_events(&[kill("v", 1_000, 1, None), kill("v", 50 * HOUR, 2, None)]).unwrap();
        s.retain(100 * HOUR, HOUR, 60 * HOUR).unwrap();
        let left = s.oom_events(None, 0, i64::MAX, 100).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].event.pid, Some(2));
    }

    fn stall(vm: &str, start: i64) -> Stall {
        Stall {
            vm: vm.into(),
            start,
            end: None,
            end_reason: None,
            mem_used: Some(42 << 30),
            mem_total: Some(47 << 30),
            psi_mem_some: Some(250),
            psi_mem_full: Some(40),
            container_id: None,
            container_mem: None,
        }
    }

    fn ended(mut s: Stall, end: Option<i64>, reason: End) -> Stall {
        s.end = end;
        s.end_reason = Some(reason);
        s
    }

    #[test]
    fn a_stall_is_kept_while_it_goes_on_then_closed() {
        let mut s = Store::in_memory().unwrap();
        s.add_stall(&stall("tangible", 1_000)).unwrap();
        let open = s.stalls(Some("tangible"), 0, 10_000, 10).unwrap();
        assert_eq!(open.len(), 1);
        assert_eq!(open[0].stall, stall("tangible", 1_000), "every field round-trips");
        s.end_stall(&ended(stall("tangible", 1_000), Some(5_000), End::Stopped)).unwrap();
        let closed = &s.stalls(Some("tangible"), 0, 10_000, 10).unwrap()[0];
        assert_eq!(closed.stall.end, Some(5_000));
        assert_eq!(closed.stall.end_reason, Some(End::Stopped));
    }

    #[test]
    fn a_dropped_stall_is_forgotten() {
        let mut s = Store::in_memory().unwrap();
        s.add_stall(&stall("v", 1_000)).unwrap();
        s.drop_stall("v", 1_000).unwrap();
        assert!(s.stalls(None, 0, i64::MAX, 10).unwrap().is_empty());
    }

    #[test]
    fn stalls_overlapping_the_range_come_newest_first() {
        let mut s = Store::in_memory().unwrap();
        s.add_stall(&ended(stall("v", 1_000), Some(9_000), End::Resumed)).unwrap();
        s.add_stall(&ended(stall("v", 20_000), Some(21_000), End::Resumed)).unwrap();
        s.add_stall(&stall("v", 30_000)).unwrap(); // still going on
        s.add_stall(&stall("other", 30_000)).unwrap();
        let starts = |from, to| -> Vec<i64> {
            s.stalls(Some("v"), from, to, 10).unwrap().iter().map(|r| r.stall.start).collect()
        };
        assert_eq!(starts(0, i64::MAX), [30_000, 20_000, 1_000]);
        assert_eq!(starts(5_000, 6_000), [1_000], "began before the range, ended in it");
        assert_eq!(starts(40_000, 50_000), [30_000], "still going on");
        assert_eq!(starts(10_000, 15_000), Vec::<i64>::new());
        assert_eq!(s.stalls(None, 0, i64::MAX, 10).unwrap().len(), 4);
        assert_eq!(s.stalls(Some("v"), 0, i64::MAX, 1).unwrap()[0].stall.start, 30_000);
    }

    #[test]
    fn a_stall_the_app_was_still_watching_when_it_quit_is_closed_on_opening() {
        let db = Connection::open_in_memory().unwrap();
        let mut s = Store::init(db).unwrap();
        s.add_stall(&stall("v", 1_000)).unwrap();
        s.add_stall(&ended(stall("v", 500), Some(900), End::Resumed)).unwrap();
        let s = Store::init(s.db).unwrap();
        let got = s.stalls(None, 0, i64::MAX, 10).unwrap();
        assert_eq!(got[0].stall.end_reason, Some(End::Unknown));
        assert_eq!(got[0].stall.end, None, "when it ended isn't known");
        assert_eq!(got[1].stall.end_reason, Some(End::Resumed), "a closed one is left as it was");
    }

    #[test]
    fn an_older_database_gains_the_stall_table() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE oom_event(
               vm TEXT NOT NULL, key TEXT NOT NULL, ts INTEGER NOT NULL, source TEXT NOT NULL,
               oom_constraint TEXT, container_id TEXT, cgroup TEXT, process TEXT, pid INTEGER,
               mem_limit INTEGER, anon_rss INTEGER, detail TEXT,
               PRIMARY KEY(vm, key)) WITHOUT ROWID;
             INSERT INTO oom_event(vm, key, ts, source) VALUES ('v', 'k', 1, 'kernel');",
        )
        .unwrap();
        let mut s = Store::init(db).unwrap();
        s.add_stall(&stall("v", 1_000)).unwrap();
        assert_eq!(s.stalls(None, 0, i64::MAX, 10).unwrap().len(), 1);
        assert_eq!(s.oom_events(None, 0, 10, 10).unwrap().len(), 1, "kills kept");
    }

    #[test]
    fn a_stalls_largest_container_keeps_its_name() {
        let mut s = Store::in_memory().unwrap();
        let ct = "b".repeat(64);
        let id = s.entity(Kind::Container, "v", &ct, "shop-web-1", 0).unwrap();
        s.label_entity(id, Some("shop"), Some("web")).unwrap();
        let mut st = stall("v", 1_000);
        st.container_id = Some(ct);
        st.container_mem = Some(30 << 30);
        s.add_stall(&st).unwrap();
        let got = &s.stalls(None, 0, i64::MAX, 10).unwrap()[0];
        assert_eq!(got.container_name.as_deref(), Some("shop-web-1"));
        assert_eq!(got.compose_service.as_deref(), Some("web"));
        assert_eq!(got.stall.container_mem, Some(30 << 30));
    }

    #[test]
    fn stalls_age_out_with_the_rollups() {
        let mut s = Store::in_memory().unwrap();
        s.add_stall(&ended(stall("v", 1_000), Some(2_000), End::Resumed)).unwrap();
        s.add_stall(&stall("v", 50 * HOUR)).unwrap();
        s.retain(100 * HOUR, HOUR, 60 * HOUR).unwrap();
        let left = s.stalls(None, 0, i64::MAX, 10).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].stall.start, 50 * HOUR);
    }

    #[test]
    fn out_of_order_samples_are_dropped() {
        let mut s = Store::in_memory().unwrap();
        let id = s.entity(Kind::Vm, "a", "a", "a", 0).unwrap();
        s.ingest(id, 5000, vm_row(1));
        s.ingest(id, 4000, vm_row(2));
        s.ingest(id, 5000, vm_row(3));
        let sum = s.summary(id, 0, MINUTE, 0).unwrap();
        assert_eq!(sum["mem_used"].samples, 1);
    }
}
