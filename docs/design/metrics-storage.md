# Metrics storage

**Question:** how much space is a week of history for 10 VMs and 100 containers at 1 Hz, and should it live in SQLite?

**Answer:** about **0.7 GB a week** in SQLite, if samples are stored as compressed minute chunks rather than a row each. A row per sample would be ~8 GB.

## What gets stored

| entity | metrics | series |
| --- | --- | --- |
| VM (×10) | 16 — guest CPU, memory used/available/total, swap, PSI memory some/full, PSI CPU, OOM kills, root and container-store disk used/size, and host-side memory footprint, CPU and allocated disk | 160 |
| container (×100) | 11 — CPU, memory, limit, peak, OOM kills, pids, net rx/tx, block read/write, and its processes' own memory (anon + shmem) | 1,100 |
| compose project (×20) | 11 — the container metrics, its running containers added up at each stats round | 220 |

1,480 series × 604,800 s ≈ **895 M samples a week**. The layouts below were measured before compose projects had series of their own, or containers their processes' own memory, on the first 1,160 (700 M samples): add about a quarter, ~0.85 GB a week for the real store.

## Layouts measured

Synthetic but deliberately unfriendly data (random noise on every busy series; 60% of containers idle, as on a typical dev VM): `python3 tools/storage_layouts.py 1800` for the three layouts, then the real `Store` via `cargo run --release --example storage_bench 60`.

| layout | bytes/sample | a week |
| --- | --- | --- |
| a row per sample `(series, ts, value)` | 12.8 | ~7.9 GB |
| a row per entity per tick (wide) | 4.0 | ~2.4 GB |
| a row per entity per **minute**, delta + varint + zlib (Python) | 0.82 | ~0.5 GB |
| **the real store**: minute chunks with zstd **plus** per-minute rollups | **0.95** | **~0.67 GB** |

Real data compresses better than this — idle memory doesn't jitter by random pages every second — so treat 0.7 GB as an upper-ish bound for that fleet. Ingest cost: an hour of the whole fleet went through the store in 6.8 s (~0.2 % of a core in real time); a chart query over an hour of one VM decodes in ~4 ms.

## Design

- **Raw**: `raw(entity, t0, blob)` — one row per entity per minute, columns delta-encoded (zigzag varints, column-major) and zstd-compressed. Kept **7 days** by default.
- **Rollups**: per-minute `[n, min, max, avg]` per metric, in hour chunks (`rollup(entity, t0, blob)`), written alongside the raw chunk. Kept **365 days** by default — a year of rollups is a few hundred MB. Max survives the rollup, so a one-second memory spike from last month is still visible; p95 needs raw samples, so it's offered only within raw retention.
- **Writes**: samples sit in memory until a flush every 10 s upserts the touched chunks in one transaction (WAL). While that works, a crash loses at most ~10 s; a restart mid-minute extends the chunk on disk. A flush that fails (a full disk, a locked database) loses nothing: what it couldn't write stays in memory for the next, up to 200,000 samples (some 40 MB), the oldest going first past that. A VM or container first seen meanwhile has no row to be known by, so it gets an id below 0 in a table in memory (`entity_unsaved`; reads go through `entity_all`, the two together) and its own row with the next flush that works. Once three in a row have failed (half a minute), the app says so until one works, since quitting before then loses what's in memory.
- **A file that can't be opened** (SQLite needs a little room beside it, so not on a disk with none left) doesn't stop the app: the history starts in memory, everything in it unsaved, and each flush tries the file again. Once it opens, what's in memory joins it, OOM kills and stalls too. Until then what was recorded before can't be read, and the app says so at once.
- **A damaged file** (SQLite says it's corrupt, or no database at all) is set aside for a new one: renamed `metrics-damaged-<date>.db`, SQLite's files beside it too, never deleted. As the app starts if it can't be opened; or, damaged in part, once three saves in a row have failed for that, though some of it could still be read, as nothing more would ever be recorded in it. What this run hasn't saved goes on in the new one, under the ids it had. Nothing else sets a history aside: not a full disk, a lock, or a file that can't be written to. `sqlite3 <file> .recover` may get some of the old one back.
- **Reads don't write**: what isn't saved yet is added from memory to what's on disk, the minute's rollup worked out on the spot, so a chart can be read when nothing can be saved. (It can still wait behind a flush that is waiting for a lock, 5 s at most.)
- **Stopped VMs**: a stopped VM's disk image (measured on the host, no probe needed) is saved as one row for each minute it was stopped throughout, holding only that column: ~1,440 rows a day each, a rounding error here. Never in a minute it ran: a rollup has one `n` for all its columns, so disk-only rows would weigh that minute's few memory and CPU readings as a whole minute's.
- **Schema evolution**: metric lists are append-only; a chunk records its column count, and missing columns read as absent (`-1`).
- **Queries**: spans ≤ 6 h come from raw samples, longer from rollups; either way bucketed into min/max/avg bands for the chart.

## Why not a time-series database

The fleet is small and single-user; SQLite is embedded, one file, no daemon, and the chunked layout gets most of what a TSDB's compression would. If 1 Hz × a year of raw ever matters, the chunk format is close to what a Gorilla-style encoder would add, and could be swapped in behind the same table.

## OOM kills are events, not samples

A container OOM-killed in its PID 1 exits, and its cgroup goes with it — often before the probe's 5-second rescan of cgroups sees its `oom_kill`. So kills are kept as rows of their own, `oom_event(vm, key, ts, …)`, read from the guest's kernel journal: once (back to rollup retention) when the collector connects, then whenever `/proc/vmstat`'s `oom_kill` rises. Each row has the container, the killed process, the kernel's constraint (`CONSTRAINT_MEMCG`: a cgroup's own limit; `CONSTRAINT_NONE`: the whole VM) and the limit hit. `key` is `<boot id>:<pid>:<ms>` — a pid dies once per boot, and the time tells a recycled pid apart — so re-reading overlapping windows of the journal never duplicates a kill. Container names and compose labels come from `entity`, which outlives the container. Kept as long as rollups. Without a readable journal, the counters' rises are recorded instead (`source = 'counter'`, with the reason).

## The kernel already remembers some peaks

1 Hz sampling can miss a spike between samples; two kernel counters can't: a container's cgroup `memory.peak` (its high-water mark since start) and `oom_kill` in `memory.events` / `/proc/vmstat`. Both are collected, so right-sizing doesn't depend on the sampling rate.
