// The bounded primitives of the resource doctrine (docs/WORKERS-MEMORY.md §4).
//
// Canonical source: github.com/2389-research/workers-bounded (src/bounded.js), where this
// file is the published package and here it is vendored byte for byte — change it there and
// re-copy (tools/venddiff.sh names every copy that has drifted).
//
// Each one replaces an idiom that makes peak memory a function of lake size:
// `listAll` → `forEachPage`, "materialize both listings, then diff" → `mergeJoinPages`,
// an unbounded `push` loop → `byteBudget`, `object.arrayBuffer()` → `readCapped`,
// `concatFrames` + `new Response` → `streamParts`, "find out by allocating" →
// `preflight`.
//
// Every Worker vendors this file (workers/lib/README.md), so there is one
// implementation to review and one set of tests. Nothing here knows the lake's laws:
// the key layout is the caller's, and the group segment is the only structure assumed.
//
// Cost classes are the doctrine's (§5): O(1), O(page), O(dataset) with a stated cap.
// O(lake) is not offered, because a cron runs forever and the lake grows forever.

// R2 lists keys in UTF-8 lexicographic order (the fact compaction's listReceiptPage
// stands on: `workers/compaction/src/compact.js`, and the reason a saved key is a valid
// position). Both primitives here depend on it — paging for nothing, the join for the
// whole alignment.
const NO_CURSOR = undefined;

// forEachPage walks one R2 prefix page by page and calls visit with each page.
//
// Bound: one page (R2 caps a page at 1000 objects), whatever the size of the tree.
// Cost class: O(page) memory, O(pages) subrequests.
//
// maxPages caps the listing calls one invocation may spend, so a cron walk is bounded
// in subrequests as well as in memory. A stopped walk answers `{ done: false,
// nextCursor, lastKey }`:
//
//   - `nextCursor` continues the SAME listing, and is only valid inside the invocation
//     that started it. R2 continuation tokens are snapshot-bound: this lake takes writes
//     every second, and a token saved by tick N is routinely invalid by tick N+1
//     (compact.js: "continuation token is not valid", 2026-11-20).
//   - `lastKey` is the stable position. A later invocation passes it back as `after`
//     and re-lists the keys before it, paying subrequests instead of a stale token. That
//     re-list is the price listReceiptPage already pays for the same reason.
export async function forEachPage(bucket, { prefix = "", maxPages = Infinity, cursor = NO_CURSOR, after = null } = {}, visit) {
  const position = typeof after === "string" ? after : "";
  let pages = 0;
  let lastKey = typeof after === "string" ? after : null;
  let next = cursor;
  for (;;) {
    const listed = await bucket.list(next === NO_CURSOR ? { prefix } : { prefix, cursor: next });
    pages += 1;
    // A key at or below `after` is behind the resume position; keys are listed in order,
    // so skipping is what positions the walk. No copy is made when there is nothing to
    // skip: the page is the bound, and a second array would be a second page's worth of
    // references.
    const objects = position === "" ? listed.objects || [] : (listed.objects || []).filter((object) => object.key > position);
    for (const object of objects) lastKey = object.key;
    await visit(objects, { page: pages, cursor: next });
    if (!listed.truncated) return { done: true, pages, lastKey };
    if (pages >= maxPages) return { done: false, pages, nextCursor: listed.cursor, lastKey };
    next = listed.cursor;
  }
}

// mergeJoinPages joins two key-ordered R2 listings by key segment, without ever holding
// either listing whole.
//
// The group of a key is its first path segment after its prefix: `blobs/<hex>` and
// `receipts/<hex>/<uploader>.json` both group under `<hex>`, which is the join orphan
// reconciliation and retention need (does any receipt still claim this digest). Because
// R2 lists lexicographically, all members of a group are contiguous on both sides and a
// two-cursor merge walks the union in one pass.
//
// Join is called once per group as `join(groupKey, aObjects, bObjects)`; either side may
// be empty, which is the answer ("no receipt claims this digest", "no blob for this
// receipt"), and both are empty never. A group is emitted only when it is known to be
// COMPLETE on both sides — a side that ran out of page budget cannot say whether the
// group has more members, so the merge stops instead of emitting half a group.
//
// Bound: one page per side, plus the open group's members (≤ one object per digest, and
// ≤ one per uploader sharing a digest) — O(page) at any lake size.
// Cost class: O(page) memory, O(pages) subrequests across both listings.
//
// A stopped merge answers `{ done: false, lastKeys: { a, b } }`: the greatest key already
// emitted on each side. Resume with `after: lastKeys` — a key position, not a cursor,
// for the snapshot reason forEachPage states. A group that was collected but not emitted
// is not in lastKeys, so the resumed pass emits it and nothing is duplicated or dropped.
export async function mergeJoinPages(bucketA, prefixA, bucketB, prefixB, { maxPages = Infinity, after = null, join } = {}) {
  let pages = 0;
  // spendPage is the one place a listing call is paid for, so maxPages counts both
  // sides against the invocation's subrequest budget.
  const spendPage = () => {
    if (pages >= maxPages) return false;
    pages += 1;
    return true;
  };
  const sides = {
    a: pageSide(bucketA, prefixA, after && after.a, spendPage),
    b: pageSide(bucketB, prefixB, after && after.b, spendPage),
  };

  let joined = 0;
  for (;;) {
    const left = await sides.a.advance();
    const right = await sides.b.advance();
    // A side stopped by the budget has more keys we cannot name, so no group can be
    // called complete — not even one the other side exhausted.
    if (sides.a.budgetStopped || sides.b.budgetStopped) break;
    if (!left && !right) return { done: true, pages, joined };

    const groupA = left ? groupSegment(sides.a.held.key, prefixA) : null;
    const groupB = right ? groupSegment(sides.b.held.key, prefixB) : null;
    const groupKey = groupA === null ? groupB : groupB === null ? groupA : groupA < groupB ? groupA : groupB;

    const aObjects = groupA === groupKey ? await sides.a.takeGroup(groupKey, prefixA) : [];
    if (aObjects === null) break;
    const bObjects = groupB === groupKey ? await sides.b.takeGroup(groupKey, prefixB) : [];
    if (bObjects === null) break;

    await join(groupKey, aObjects, bObjects);
    if (aObjects.length > 0) sides.a.committed = aObjects[aObjects.length - 1].key;
    if (bObjects.length > 0) sides.b.committed = bObjects[bObjects.length - 1].key;
    joined += 1;
  }
  return { done: false, pages, joined, lastKeys: { a: sides.a.committed, b: sides.b.committed } };
}

// pageSide is one listing as the merge sees it: a page buffer, a cursor, and a held
// object so the merge can compare the next group without consuming it.
function pageSide(bucket, prefix, after, spendPage) {
  const position = typeof after === "string" ? after : "";
  let cursor = NO_CURSOR;
  let page = [];
  let at = 0;
  let ended = false;
  let stopped = false;
  return {
    held: null,
    // committed is the resume position: the greatest key this side has emitted.
    committed: null,
    get budgetStopped() {
      return stopped;
    },
    // advance fills `held` with the next object past the resume position. False means
    // nothing is left: either the tree ended, or the budget stopped the listing.
    async advance() {
      if (this.held !== null) return true;
      for (;;) {
        if (at >= page.length) {
          if (ended) return false;
          if (!spendPage()) {
            stopped = true;
            return false;
          }
          const listed = await bucket.list(cursor === NO_CURSOR ? { prefix } : { prefix, cursor });
          page = listed.objects || [];
          at = 0;
          if (listed.truncated) cursor = listed.cursor;
          else ended = true;
          continue;
        }
        const object = page[at];
        at += 1;
        if (object.key <= position) continue;
        this.held = object;
        return true;
      }
    },
    // takeGroup consumes this side's members of one group, or answers null when the
    // group's tail is unknown (the listing budget ran out): a half group is a wrong
    // answer, so the merge stops instead.
    async takeGroup(group, sidePrefix) {
      const objects = [];
      for (;;) {
        if (!(await this.advance())) return stopped ? null : objects;
        if (groupSegment(this.held.key, sidePrefix) !== group) return objects;
        objects.push(this.held);
        this.held = null;
      }
    },
  };
}

// groupSegment is a key's join group: its first path segment after its prefix. A key
// that does not carry the prefix (a mixed listing) groups on its own first segment,
// which keeps the comparison total instead of silently matching everything.
function groupSegment(key, prefix) {
  const rest = key.startsWith(prefix) ? key.slice(prefix.length) : key;
  const slash = rest.indexOf("/");
  return slash === -1 ? rest : rest.slice(0, slash);
}

// byteBudget is a running byte count that says when it is past its limit.
//
// Bound: O(1). Cost class: O(1). It counts what the caller adds, so the caller decides
// the currency (doctrine L1): raw bytes for a stream, parsed-object estimate only if it
// multiplies by a measured factor written beside the number.
export function byteBudget(limit) {
  let total = 0;
  return {
    limit,
    get total() {
      return total;
    },
    add(n) {
      total += n;
      return total;
    },
    over() {
      return total > limit;
    },
  };
}

// BodyTooLarge is the refusal of a read that would exceed its cap. `size` is the
// declared size, or null when the object declared none — an object of unknown size
// cannot be proven to fit, so it is refused rather than read blind (L3, L5).
export class BodyTooLarge extends Error {
  constructor(size, limit) {
    super(size === null ? `body size is not declared; cap is ${limit} bytes` : `body is ${size} bytes; cap is ${limit} bytes`);
    this.name = "BodyTooLarge";
    this.size = size;
    this.limit = limit;
  }
}

// readCapped reads one R2 object's bytes, refusing anything over the cap before a byte
// is allocated. R2 reports `size` on every listed and fetched object, so the check runs
// on the metadata, not on the body.
//
// Bound: `limit` bytes. Cost class: O(limit) memory, 1 subrequest.
//
// The limit is checked before the size comparison, not after: `size > undefined` is a NaN
// comparison and therefore false, which would read the body unbounded — the one failure
// this primitive exists to prevent, in the unsafe direction.
export async function readCapped(object, limit) {
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new TypeError(`readCapped needs a positive limit; got ${limit}`);
  }
  const size = typeof object.size === "number" && Number.isFinite(object.size) ? object.size : null;
  if (size === null || size > limit) throw new BodyTooLarge(size, limit);
  // memory-bounded: cap `limit` bytes, refused above it before this line runs
  return new Uint8Array(await object.arrayBuffer());
}

// streamParts is a ReadableStream over parts, pulling one part at a time: the stream asks
// for a part only when its consumer asks for bytes, then enqueues that part's frames one
// by one, so a producer that fetches a body per part (an R2 get, a merged day) never
// holds more than the part it is serving.
//
// The cut rule is compaction's partSink rule, because it is the one already proven on
// this lake: frames are whole (a multi-part line's frames stay together and in order),
// the frame that would push the stream past `maxBytes` is not emitted, and a first frame
// larger than the cap is emitted alone rather than looping. Where partSink closes a part
// and continues, a capped response closes the stream: a caller that needs the rest
// resumes with its own cursor.
//
// `maxBytes` is the WHOLE stream's cap, not one part's: it is not reset per part, because
// the number a memory budget needs is the total this response may weigh. A caller that
// wants per-part pages sets it to what one page may weigh and resumes for the next.
//
// Bound: one part's frames in flight plus one frame at a time; at most `maxBytes`
// enqueued (or one frame larger than it). Cost class: O(part) memory, O(parts) subrequests.
//
// `stream.truncated` is the SERVER's fact, and only the server's: a Response cannot append
// a trailer after the body is cut, so a consumer of the stream cannot be told out of band.
// The caller that must not answer with a silently short body reads the flag when it builds
// the response and carries resumption (a cursor, a last key) in a header or in its own
// answer — never in the body's tail, which is already sent.
export function streamParts(parts, { maxBytes }) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new TypeError(`streamParts needs a positive maxBytes; got ${maxBytes}`);
  }
  const budget = byteBudget(maxBytes);
  const parts_ = asyncIteratorOf(parts);
  let frames = null;
  let cut = false;
  // release returns whatever is mid-flight. A cancelled consumer, or the cut below, would
  // otherwise leave a part's iterator (and the body reader behind it) unclosed: the
  // Workers GC reaps it, but the release guarantee should not rest on the GC.
  const release = async () => {
    const open = [frames, parts_];
    frames = null;
    for (const iterator of open) if (typeof iterator.return === "function") await iterator.return();
  };
  const stream = new ReadableStream({
    // One frame per pull: the consumer's own demand is what asks for the next part, so
    // the producer is never ahead of the socket.
    async pull(controller) {
      for (;;) {
        if (frames === null) {
          const next = await parts_.next();
          if (next.done) {
            controller.close();
            return;
          }
          frames = asyncIteratorOf(next.value);
        }
        const frame = await frames.next();
        if (frame.done) {
          frames = null;
          continue;
        }
        const chunk = frame.value;
        if (budget.total > 0 && budget.total + chunk.length > maxBytes) {
          cut = true;
          controller.close();
          await release();
          return;
        }
        budget.add(chunk.length);
        controller.enqueue(chunk);
        return;
      }
    },
    cancel: release,
  });
  Object.defineProperties(stream, {
    truncated: { get: () => cut, enumerable: true },
  });
  return stream;
}

function asyncIteratorOf(iterable) {
  if (typeof iterable[Symbol.asyncIterator] === "function") return iterable[Symbol.asyncIterator]();
  return (async function* () {
    yield* iterable;
  })();
}

// preflight decides on a declared size before anything is allocated (doctrine L3). The
// only guard an underestimate cannot defeat, because it runs first.
//
// Bound: O(1), no allocation. Cost class: O(1). `budget` is the invocation's working
// budget (docs/WORKERS-MEMORY.md §1), not the platform's 128 MB.
export function preflight(total, budget) {
  if (total <= budget) return { ok: true };
  return { ok: false, reason: `input is ${total} bytes, over the ${budget}-byte budget for one invocation` };
}
