# Workers resource architecture

How every Worker in a project stays inside the platform's limits by construction, not by
luck. This is the ruling behind the primitives in `src/bounded.js`: the library is the part
a machine can check, and this is the part that has to be understood.

It exists because a memory budget that was designed to prevent a death did not prevent it.
A compaction Worker died at `outcome: exceededMemory` publishing one 34-source partition,
and the death killed the whole publish run, so 786 other partitions never got their turn. A
full audit then found the same shape in four more places, including two on cron jobs that
walk the entire lake. Those numbers come from agent-tubes, the lake this doctrine was
extracted from; §9 keeps that audit, because the shapes are not specific to one lake.

## 1. The resource model

Every invocation of every Worker shares one set of hard limits. Design against these numbers
and no others.

| resource | limit | notes |
|---|---|---|
| **memory** | **128 MB per isolate** | Shared by every concurrent request in that isolate. Not per request. |
| **CPU** | 30 s per invocation (paid default); 5 min max via `limits.cpu_ms` | CPU, not wall clock. Waiting on R2/D1 is free. |
| **subrequests** | 1,000 per invocation (paid) | Every R2 get/list/put and every D1 query counts. |
| **D1 statements** | bounded per batch and per invocation | `batch()` caps statements; chunk by statements, not by rows. |
| response body | no platform limit | Stream it; the CDN caches it. |

### Derived per-invocation budgets

The isolate is shared, so one invocation may spend only a fraction of it. These are the
numbers a Worker may budget for itself:

| budget | value | why |
|---|---|---|
| working set | **32 MB** | 128 ÷ 2 (a second concurrent request) minus the runtime and the transient input. |
| subrequests | **800** | Leaves 200 in reserve for retries and the closing write. |
| CPU | **20 s** | A run that outlives its tick overlaps the next one. |
| D1 statements | **500** | Two `batch()` calls of 250, leaving room for a retry. |

A path that cannot fit these must stream (§4), split (§5), or defer (§6). It may not
"probably fit."

### The two facts that drive everything

1. **The cap is per isolate, shared across requests.** Two concurrent requests holding 70 MB
   each kill the isolate together. A 60 MB path is not safe.
2. **A resource death kills the invocation, not the item.** Cloudflare answers 1102 and every
   side effect in flight is lost. In compaction that meant one oversized partition starved
   the whole rotation. A crash is a blast radius, not a local failure.

## 2. The root cause we are removing

The audit did not find five unrelated bugs. It found one idiom used everywhere:

> **Collect everything, then act.**

`listAll` gathers every key of a prefix into an array. `arrayBuffer()` reads a whole object.
`concatFrames` builds a whole response. `JSON.stringify` serializes a whole bundle. Each is
the natural way to write the code, and each makes peak memory a function of data size.

At maker scale the idiom is invisible. At lake scale it is fatal, and it fails the same way
every time: a cron job that worked for a week, then dies forever.

The replacement idiom is the whole architecture:

> **Walk in bounded windows, decide before you load, and degrade at the bound.**

## 3. The five laws

### L1 — Currency
A budget is stated in the currency the code allocates. Raw bytes are not heap. If a path
parses, its budget must count parsed objects, or multiply raw bytes by a measured overhead
factor written beside the constant.

Compaction's `mergeBudgetBytes` counted raw body bytes while the heap held parsed frame
objects and buffer-pinning views. At roughly 5× overhead, 24 MB of budget was 120 MB of heap
inside a 128 MB isolate. The budget was honest and still wrong.

A constant whose comment says "bounds output size" does not bound memory. Name both numbers.

### L2 — Headroom for the isolate
Budget 32 MB, not 128 MB. The isolate serves concurrent requests, and the transient input of
the current operation is not free.

### L3 — Decide before you load
Compute the input size before allocating. Receipts declare their bytes; a manifest declares
its segments; a request declares `Content-Length`. Sum first, then split or defer, spending
zero heap on the answer.

This is the only guard an underestimate cannot defeat, because it runs before the
allocation.

### L4 — Bounded window
Never hold more than N inputs at once. Stream the rest. N is a stated constant with a comment
that says why it is safe today and what breaks first when it is not.

### L5 — Degrade, never crash
A path that cannot finish this invocation defers or refuses with a clear answer: a
`deferred` list, a `truncated` flag, a 413, a 503 with a code. Never an exceeded limit.

## 4. The primitive set — `src/bounded.js`

The idiomatic replacement for "collect everything". No dependencies, nothing to configure:

```js
import { forEachPage, mergeJoinPages, byteBudget, readCapped, streamParts, preflight } from "@2389-research/workers-bounded";
```

The bucket is any object with `list`/`get` shaped like R2's, so the file knows no lake's law:
the key layout is the caller's, and the group segment is the only structure it assumes. A
Worker whose bundler resolves only inside its own directory vendors `src/bounded.js`
verbatim — byte for byte, no header — so the copy can be compared rather than reviewed
twice, and `npm test` here is the suite that covers both.

| primitive | replaces | bound |
|---|---|---|
| `forEachPage(bucket, opts, visit)` | `listAll` | one page in memory; `maxPages` cap |
| `mergeJoinPages(bucketA, prefixA, bucketB, prefixB, { maxPages, after, join })` | "materialize both listings, then diff" | one page per side; O(page) memory, any lake size |
| `byteBudget(limit)` | an unbounded `push` loop | a running byte count that refuses past the limit |
| `readCapped(object, limit)` | `object.arrayBuffer()` | refuses over the cap before allocating |
| `streamParts(parts, { maxBytes })` | `concatFrames` + `new Response` | one part in memory at a time; `maxBytes` caps the whole stream, not one part |
| `preflight(total, budget)` | discovering the size by allocating | `{ ok: true }` or `{ ok: false, reason }`; no allocation. Splitting and deferring are the caller's answers, since only the caller knows what can be cut |

`mergeJoinPages` is the one that removes a whole class. Orphan reconciliation and retention
both need a join between two R2 listings. The key law makes both listings key-ordered, so a
two-cursor merge answers healthy/orphaned/expired in O(page) memory, where the current code
materializes the entire lake four times over.

`streamParts`'s `truncated` flag is the server's fact, and only the server's: a response
cannot append a trailer after its body is cut, so a caller that must not answer with a
silently short body reads the flag when it builds the response and carries resumption (a
cursor, a last key) in a header or in its own answer.

## 5. Cost classes

Every job declares its cost class in its README. A cron job may be O(1) or O(page) or
O(dataset). It may **not** be O(lake), because a cron runs forever and the lake grows forever.

| class | meaning | allowed on |
|---|---|---|
| O(1) | independent of data size | any path |
| O(page) | one bounded window at a time | any path, including cron |
| O(dataset) | proportional to the dataset the caller asked for, with a stated cap | request paths, with a cap |
| O(lake) | proportional to the whole lake | **nowhere** |

## 6. Guards at every door

Each entry point caps its input before buffering anything:

- **HTTP body**: reject on `Content-Length` over the cap, and reject a missing
  `Content-Length` for endpoints that need one. A body read blind is unbounded.
- **Queue message**: cap the batch size, and process messages one at a time.
- **Cron**: cap the work per tick and carry a resume cursor. Work left over stays for the
  next tick.
- **Notify / fan-out**: cap the serialized body in **bytes**, not only in frames. Frame count
  says nothing about size when one line can be 8 MiB.

## 7. How we prove it

### 7.1 Concurrency-recording fakes
Wrap the data source in a fake that records how many inputs are open at once, and assert the
peak. "At most 4 sources open" is the executable form of L4. Required for every merge,
export, and sweep path.

### 7.2 Growth probes
For each budgeted path: feed the largest input the cap allows, and one byte over. Under the
cap it completes; over the cap it defers or refuses with no throw.

### 7.3 A static check in CI
`npx @2389-research/workers-bounded <workers-dir>` scans `<workers-dir>/*/src/*.js` (tests
excluded: a fake bucket may hold everything) for the unbounded primitives — `.arrayBuffer()`,
`.text()`, `.json()`, `listAll`, a D1 `.all()` whose own line carries no quoted `LIMIT`, a
`JSON.stringify(` of a container or a spread rather than one value, and `new Map(`/`new
Set(` inside a function named *list*, *walk*, *scan*, *reconcile*, *retention* or *diff*. A
hit passes only when the line carries a bound marker:

```js
const body = await obj.arrayBuffer(); // memory-bounded: cap 8 MiB, checked at upload
```

The marker is not decoration. It forces the number to be named where the allocation happens,
which is where a reviewer can check it.

The scan has two modes, and a project's hazard register decides which one its gate uses:

- `--enforce` — every unmarked hit is printed and the exit status is 1. This is the
  scan's default and the destination.
- `--report` — the same hits, plus a count, exit 0. A project whose register (§9) is not yet
  cleared runs this, because a check that is red from the day it lands is a check people
  learn to walk past. The day the register is cleared, the gate flips to `--enforce` and
  every new site is red without touching the scan.

The target directory is an argument, not a path derived from the script's own location: it
is a published tool and has no repo of its own to sit beside. A scan that matches no files
exits 2 instead of reporting zero hazards, because a layout the glob does not reach is the
one way a blind scan reads as a clean one.

What it cannot see, so no one reads a clean report as a proof: a bound that is real but
unnamed; an accumulator hand-rolled past every token the scan has (`listKeys`, the audit's
ingest store, is the `for (;;) { keys.push(...) }` idiom verbatim — no `listAll`, no
`.all()`, no Map or Set, so nothing matches); a `forEachPage` called without `maxPages`,
which defaults to `Infinity` and so is an O(lake) cron walk no rule can see; and a
`JSON.stringify` of a value named by one identifier (`JSON.stringify(manifest)`), which the
rule reads as one value and cannot weigh. The growth probes (§7.2) and the
concurrency-recording fakes (§7.1) are what cover those.

### 7.4 Production tripwires
1. **Page on `outcome: exceededMemory`.** Any occurrence means a guard failed.
2. **Log the input-size histogram each tick.** A partition approaching its budget is a trend
   before it is an incident.
3. **Alert on a deferral streak.** A job that defers repeatedly is the leading indicator.

## 8. Review checklist

- [ ] What is the largest input this path can receive, and where is that stated?
- [ ] Does the budget count the currency the code allocates (L1)?
- [ ] What is peak heap at that input, times the allowed concurrency (L2)?
- [ ] Is there a pre-flight size check before any allocation (L3)?
- [ ] How many inputs are open at once, and is that capped (L4)?
- [ ] What happens at the cap: defer, refuse, or crash (L5)?
- [ ] Is the job's cost class O(lake)? If so, it does not ship.

## 9. Appendix — the audit that produced this doctrine

The nineteen sites agent-tubes' `memscan` found, kept as the case study: the pattern repeats
across every kind of Worker, and the fix column is what the primitives above were built from.
The paths and commit suffixes are that repo's. Severity P0 dies in production today, P1 dies
at a stated growth point, P2 needs hostile input, P3 is theoretical.

| # | sev | where | hazard | fix |
|---|---|---|---|---|
| 1 | **P0** ✅ | `read/src/export.js:583-687` | export page materialized twice; frame-count bound only (50k frames ≈ 276 MB) | streamed page + byte budget (mem-read, 0433818) |
| 2 | **P0** ✅ | `read/src/export.js:601-633` | filtered export scans every part: ~4,300 R2 gets, past subrequests and CPU | subrequest ledger (mem-read, 7b20217) |
| 3 | **P0** ✅ | `maintenance/src/keys.js:48-60` | `listAll` accumulates the whole tree | `forEachPage` (mem-maint, 6d0d2d2) |
| 4 | **P0** ✅ | `maintenance/src/orphans.js:41-109` | four whole-lake structures at once | `mergeJoinPages` (mem-maint, 6d0d2d2) |
| 5 | **P0** ✅ | `maintenance/src/retention.js:75-129` | whole-lake Set + Map, built even when retention is off | `mergeJoinPages` + early exit (mem-maint, 6d0d2d2) |
| 6 | P1 ✅ | `read/src/export.js:410-437` | every manifest for the window held at once | walkWindow one-manifest pass (mem-read, 0433818) |
| 7 | P1 ✅ | `read/src/materialized.js:190-210` | `flatMap(partsOf)` before the first read | lazy walk (mem-read, 0433818) |
| 8 | P1 ✅ | `ingest/src/notify.js:83-104` | whole bundle `JSON.stringify`, 6× escape inflation ≈ 110 MB | renderNotification byte budget (memingest, a8310ef) |
| 9 | P1 ✅ | `tail/src/room.js:139-147` | no socket cap: N × 1 MiB platform buffer | `MAX_CONSUMERS=16` (memtail, 1747422) |
| 10 | P1 ✅ | `tail/src/room.js:361-369` | unbounded notify queue holds whole bodies | depth cap 4 + 429 (memtail, 1747422) |
| 11 | P1 ✅ | `maintenance/src/orphans.js:148-183` | apply loops exhaust subrequests, never drain | DELETE_BUDGET 200 + deferred (mem-maint, 6d0d2d2) |
| 12 | P2 ✅ | `ingest/src/ingest.js:167-176` | body buffered before a checkable cap | 411 door + declared cap (memingest, a8310ef) |
| 13 | P2 ✅ | `ingest/src/wire.js:30-46` | frame count unbounded (18 B floor → 466k frames) | MAX_FRAMES 50,000 (memingest, a8310ef) |
| 14 | P2 ✅ | `index/src/query.js:94` | full-table aggregation per stats request | required since/until window (memingest, 07f8dea) |
| 15 | P2 ✅ | `index/src/rebuild.js:30` | `limit=1000` → ~1,023 subrequests | maxRebuildPage 500, metered test (memingest, 07f8dea) |
| 16 | P2 | `compaction/src/index.js:67-76` | `/segments` day range unbounded → whole-tree manifest walk | range cap (MAX_SPAN_DAYS) |
| 17 | P2 ✅ | `compaction/src/checkpoint.js:243,322,216` | D1 `.all()` no LIMIT (receipts per day, partitions per range, purge re-derive) | LIMITs + deferral/refusal (memingest, 925c553) |
| 18 | P3 ✅ | `compaction/src/compact.js:881`, `ingest/src/store.js:135`, `segments.js:155` | dead unbounded helpers (listReceiptKeys, listReceipts, encodeParts accumulator) | deleted; encodeParts marked test-only (memingest, a8310ef) |
| 19 | P2 ✅ | `tail/src/index.js:299` | notify body parsed whole; caps' product 5000×64 KiB ≈ 320 MB | byte gate + bounded read (memtail, 0834aa9) |

Findings 12-15 are P2: they need hostile or unusual input, but each is a one-constant fix, so
they ship with the wave that touches their file. Findings 16-19 join the same wave; 18 is a
delete, not a fix.

## 10. What is deliberately not fixed

- **A single stream whose own window set exceeds the merge budget** defers with backoff
  forever. It costs one slot per streak and the run continues. The finer merge unit (hour sub-partitions, or a folded merge carrying coverage)
  is its own task, because it changes the merge law or the partition key.
- **Splitting a partition by source list** is unsound and must not be attempted: bundle
  windows overlap by design (invariant 5), so both halves would emit the same identity and
  the export would concatenate both.
