# @2389-research/workers-bounded

Bounded-memory primitives for Cloudflare Workers, plus the grep that finds the call sites
that are not bounded.

Peak memory in a Worker is a function of the idiom, not of the data. `listAll` collects a
prefix. `arrayBuffer()` reads a whole object. `concatFrames` builds a whole response. Each is
the natural way to write the code, each makes peak memory a function of data size, and each
is invisible at maker scale. Then a cron job that worked for a week dies forever.

This package is the replacement idiom — and the reason to reach for it is a specific death:

> A compaction Worker publishing one 34-source partition died at `outcome: exceededMemory`.
> The isolate holds 128 MB shared by every concurrent request, so an oversized partition
> killed the invocation, and the invocation was the whole publish run — 786 other partitions
> never got their turn. Nothing about the partition was wrong except its size.

A resource death kills the invocation, not the item. That is the blast radius these
primitives remove: no path here holds more than one page, one capped body, or one part, so
an input that is too large is refused or deferred with an answer instead of taking the run
down with it.

## Install

```bash
npm install @2389-research/workers-bounded
```

No dependencies. `ReadableStream`, `Uint8Array` and async iterators are all it uses, so it
runs unchanged in workerd, Node 20+ and any bundler.

## The primitives

`src/bounded.js` — each function's comment states its bound and its cost class
(O(1), O(page), O(dataset) with a stated cap; O(lake) is not offered, because a cron runs
forever and the lake grows forever).

| primitive | replaces | bound |
|---|---|---|
| `forEachPage(bucket, opts, visit)` | `listAll` | one page in memory; `maxPages` caps subrequests too |
| `mergeJoinPages(bucketA, prefixA, bucketB, prefixB, { maxPages, after, join })` | "materialize both listings, then diff" | one page per side, at any data size |
| `byteBudget(limit)` | an unbounded `push` loop | a running byte count that refuses past its limit |
| `readCapped(object, limit)` | `object.arrayBuffer()` | refuses an over-cap object before a byte is read |
| `streamParts(parts, { maxBytes })` | `concatFrames` + `new Response` | one part in memory at a time; `maxBytes` caps the whole stream |
| `preflight(total, budget)` | discovering the size by allocating | `{ ok: true }` or `{ ok: false, reason }`, no allocation |

What each one is for, in the order you will want them:

- **`forEachPage`** walks one R2 prefix page by page. It returns `{ done: true }` or
  `{ done: false, nextCursor, lastKey }`: `nextCursor` continues the same listing and is
  only valid inside the invocation that started it (R2 continuation tokens are
  snapshot-bound, and a token saved by tick N is routinely invalid by tick N+1), while
  `lastKey` is the stable resume position a later invocation passes back as `after`.
- **`mergeJoinPages`** joins two key-ordered R2 listings by key segment without holding
  either one whole — the shape "does any receipt still claim this blob" and "is this
  retention candidate expired" both need. A group is emitted only when it is known to be
  complete on both sides, so a page budget that runs out stops the merge rather than
  reporting a healthy digest as orphaned. Resume with `after: lastKeys`.
- **`readCapped`** reads one object's bytes, refusing anything over the cap on the
  metadata before the body is touched. An object that declares no size is refused, not read
  blind — and a missing limit is a `TypeError` rather than a `size > undefined` comparison
  that silently reads unbounded.
- **`streamParts`** turns a producer of parts into a `ReadableStream`, pulling one part
  only when the consumer asks for bytes. Frames are whole and in order (a multi-part line
  stays together), the frame that would cross `maxBytes` is not emitted, and the stream
  answers `truncated: true` — the server's fact, for the caller that must carry resumption
  in a header rather than in a body already sent.
- **`byteBudget`** is the running count that says when it is over, and **`preflight`** is
  the decision before the allocation — the only guard an underestimate cannot defeat,
  because it runs first.
- **`mergeJoinPages` is the one that removes a whole class.** Anything that reconciles two
  listings (orphans, retention, coverage) is O(page) memory instead of the whole data set
  held four times over.

## The static check

The primitives are the vocabulary; the grep is what finds the code that has not adopted it.

```bash
npx @2389-research/workers-bounded ./workers          # --enforce: exit 1 on an unmarked site
npx @2389-research/workers-bounded ./workers --report # print the sites and the count, exit 0
```

It scans `<workers-dir>/*/src/*.js` (tests excluded — a fake bucket may hold everything) for
`.arrayBuffer()`, `.text()`, `.json()`, `listAll`, a D1 `.all()` whose own line carries no
quoted `LIMIT`, a `JSON.stringify(` of a container or a spread rather than one value, and
`new Map(`/`new Set(` inside a function named *list*, *walk*, *scan*, *reconcile*,
*retention* or *diff*. A hit passes only when the line names its cap:

```js
const body = await obj.arrayBuffer(); // memory-bounded: cap 8 MiB, checked at upload
```

The marker is not decoration: it forces the number to be named where the allocation happens,
which is where a reviewer can check it. A comment in a README about a bound that is not in
the code has already been wrong once.

Two refusals are deliberate. A scan with no target directory exits 2, and so does a scan
whose glob matches no files: a layout the scan does not reach is the one way a blind scan
reads as a clean one.

## Why this is here and not on npm already

As of 2026-11-26, `npm view` answers 404 for `mergeJoinPages`, `readCapped`, `streamParts`,
`forEachPage` and `byteBudget` — no package by any of those names exists — and `npm search`
finds no package providing these behaviours (`preflight` is taken by an unrelated package).
The pieces exist in scattered form: `ReadableStream` plumbing, R2 pagination helpers,
storage-cap checks. What is new here is the set, with a stated memory bound on every
function, the server/client split R2's continuation tokens force, and the join that never
materializes a listing. If a better-maintained package appears, use it; the doctrine in
[`docs/WORKERS-MEMORY.md`](docs/WORKERS-MEMORY.md) is what matters, and it is
implementation-agnostic.

## Using it in a Worker

```js
import { forEachPage, readCapped, streamParts } from "@2389-research/workers-bounded";

export default {
  async fetch(request, env) {
    // One page in memory, however big the prefix is.
    await forEachPage(env.LAKE, { prefix: "blobs/", maxPages: 40 }, async (objects) => {
      for (const object of objects) await enqueue(object.key);
    });
    // Refused on the metadata, before the body is read.
    const manifest = JSON.parse(new TextDecoder().decode(await readCapped(obj, 8 * 1024 * 1024)));
    ...
  },
};
```

The bucket is any object with `list({ prefix, cursor })` and `get` shaped like R2's
(`{ objects, truncated, cursor }`, and objects carrying `key` and `size`), which is what the
test suite's fake buckets are — so the bounds under test are the ones your code gets, not a
workerd behaviour.

## The doctrine

[`docs/WORKERS-MEMORY.md`](docs/WORKERS-MEMORY.md) is the full argument: the platform's
per-invocation limits and the derived budgets (a 32 MB working set, not 128 MB), the five
laws (currency, headroom, decide-before-load, bounded window, degrade-never-crash), the cost
classes, how to prove a bound (concurrency-recording fakes, growth probes, the static scan),
the review checklist, and the audit of nineteen real sites that produced all of it. Read it
before the API.

## Tests

```bash
npm test   # node --test, no dependencies, no network
```

Nineteen tests over the primitives (page walks and a two-cursor join over fake buckets, the
over-cap refusal that never touches a body, the part stream's cut rule) and ten over the
hazard scan (every rule, the marker, and both refusals).

## License

MIT. Extracted from agent-tubes, where these primitives and the doctrine behind them were
written against a real lake.
