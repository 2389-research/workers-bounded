// Unit tests for bounded.js — the primitives the resource doctrine
// (docs/WORKERS-MEMORY.md §4) puts in place of "collect everything". Plain
// `node --test`, no dependencies: each primitive is a function over a bucket-shaped
// object, so the bound under test is the number of pages held, not a workerd behavior.
import test from "node:test";
import assert from "node:assert/strict";

import {
  BodyTooLarge,
  byteBudget,
  forEachPage,
  mergeJoinPages,
  preflight,
  readCapped,
  streamParts,
} from "./bounded.js";

const encoder = new TextEncoder();

// fakeBucket lists key-ordered objects in R2's shape: one page of at most `pageSize`
// objects, a `truncated` flag, and an opaque cursor naming the next offset. `calls`
// records every listing so a test can assert the page count the primitive spent.
function fakeBucket(objects, { pageSize = 1000 } = {}) {
  const calls = [];
  return {
    calls,
    async list(options = {}) {
      const prefix = options.prefix || "";
      const from = options.cursor === undefined ? 0 : Number(options.cursor);
      calls.push({ prefix, cursor: options.cursor });
      const matches = objects.filter((object) => object.key.startsWith(prefix));
      const page = matches.slice(from, from + pageSize);
      const truncated = from + page.length < matches.length;
      return {
        objects: page,
        truncated,
        ...(truncated ? { cursor: String(from + page.length) } : {}),
      };
    },
  };
}

function keys(names) {
  return names.map((key) => ({ key, size: key.length }));
}

// blobs before receipts on the real lake; here the two sides are separate buckets, so
// the only thing that matters is that each side is listed in key order.
function numbered(prefix, count, name) {
  return Array.from({ length: count }, (_, i) => ({ key: `${prefix}${String(i).padStart(4, "0")}${name}`, size: 1 }));
}

test("forEachPage walks every page of a prefix, one page in memory at a time", async () => {
  const bucket = fakeBucket(numbered("workers/k", 2500, ""), { pageSize: 1000 });
  const seen = [];
  const result = await forEachPage(bucket, { prefix: "workers/", maxPages: 10 }, async (objects, state) => {
    seen.push({ size: objects.length, page: state.page });
  });
  assert.deepEqual(seen, [
    { size: 1000, page: 1 },
    { size: 1000, page: 2 },
    { size: 500, page: 3 },
  ]);
  assert.deepEqual(result, { done: true, pages: 3, lastKey: "workers/k2499" });
});

test("forEachPage stops at maxPages and hands back a cursor plus the key it reached", async () => {
  const bucket = fakeBucket(numbered("workers/k", 2500, ""), { pageSize: 1000 });
  const first = await forEachPage(bucket, { prefix: "workers/", maxPages: 2 }, async () => {});
  assert.equal(first.done, false);
  assert.equal(first.pages, 2);
  assert.equal(first.lastKey, "workers/k1999");
  assert.equal(typeof first.nextCursor, "string");

  // Same invocation: the continuation token is what R2 gave us.
  const rest = [];
  const resumed = await forEachPage(bucket, { prefix: "workers/", maxPages: 10, cursor: first.nextCursor }, async (objects) => {
    for (const object of objects) rest.push(object.key);
  });
  assert.equal(resumed.done, true);
  assert.equal(rest.length, 500);
  assert.equal(rest[0], "workers/k2000");

  // Next tick: the cursor was minted against a listing snapshot, so the stable position
  // is the key. Keys are listed lexicographically, which is what makes it a position.
  const byKey = [];
  const after = await forEachPage(bucket, { prefix: "workers/", maxPages: 10, after: first.lastKey }, async (objects) => {
    for (const object of objects) byKey.push(object.key);
  });
  assert.equal(after.done, true);
  assert.deepEqual(byKey, rest);
});

test("forEachPage on an empty prefix visits one empty page and says it is done", async () => {
  const bucket = fakeBucket([]);
  const visits = [];
  const result = await forEachPage(bucket, { prefix: "empty/", maxPages: 3 }, async (objects) => {
    visits.push(objects.length);
  });
  assert.deepEqual(visits, [0]);
  assert.deepEqual(result, { done: true, pages: 1, lastKey: null });
});

test("mergeJoinPages emits one group per shared key segment, matched or one-sided", async () => {
  const blobs = fakeBucket(keys(["blobs/aa", "blobs/bb", "blobs/dd"]), { pageSize: 1000 });
  const receipts = fakeBucket(keys(["receipts/aa/alice.json", "receipts/aa/bob.json", "receipts/cc/alice.json"]), { pageSize: 1000 });

  const groups = [];
  const result = await mergeJoinPages(blobs, "blobs/", receipts, "receipts/", {
    maxPages: 10,
    join: async (groupKey, aObjects, bObjects) => {
      groups.push({ groupKey, a: aObjects.map((object) => object.key), b: bObjects.map((object) => object.key) });
    },
  });

  assert.deepEqual(groups, [
    { groupKey: "aa", a: ["blobs/aa"], b: ["receipts/aa/alice.json", "receipts/aa/bob.json"] },
    { groupKey: "bb", a: ["blobs/bb"], b: [] },
    { groupKey: "cc", a: [], b: ["receipts/cc/alice.json"] },
    { groupKey: "dd", a: ["blobs/dd"], b: [] },
  ]);
  assert.deepEqual(result, { done: true, pages: 2, joined: 4 });
});

test("mergeJoinPages holds one page per side however far a group straddles a boundary", async () => {
  // `aa`'s receipts fill the first page and spill into the second: the group must still
  // be one emission, because a half-group would report a healthy digest as orphaned.
  const receipts = [
    ...Array.from({ length: 3 }, (_, i) => ({ key: `receipts/aa/u${i}.json`, size: 1 })),
    { key: "receipts/aa/spill.json", size: 1 },
    { key: "receipts/bb/u0.json", size: 1 },
  ];
  const blobs = fakeBucket(keys(["blobs/aa", "blobs/bb"]), { pageSize: 2 });
  const listings = fakeBucket(receipts, { pageSize: 3 });

  const groups = [];
  const result = await mergeJoinPages(blobs, "blobs/", listings, "receipts/", {
    maxPages: 10,
    join: async (groupKey, aObjects, bObjects) => {
      groups.push({ groupKey, a: aObjects.length, b: bObjects.map((object) => object.key) });
    },
  });

  assert.deepEqual(groups, [
    { groupKey: "aa", a: 1, b: ["receipts/aa/u0.json", "receipts/aa/u1.json", "receipts/aa/u2.json", "receipts/aa/spill.json"] },
    { groupKey: "bb", a: 1, b: ["receipts/bb/u0.json"] },
  ]);
  assert.equal(result.done, true);
});

test("mergeJoinPages stops at maxPages on a group boundary and never emits a false one-sided group", async () => {
  // Page one holds blobs/aa only. The receipts bucket's first page holds receipts/zz:
  // a merge that read one page per side and stopped would have to report blobs/aa as
  // claimless, which is the wrong answer this primitive exists to prevent.
  const blobs = fakeBucket(keys(["blobs/aa", "blobs/bb"]), { pageSize: 1 });
  const receipts = fakeBucket(keys(["receipts/aa/alice.json", "receipts/zz/alice.json"]), { pageSize: 1 });

  const groups = [];
  const first = await mergeJoinPages(blobs, "blobs/", receipts, "receipts/", {
    maxPages: 2,
    join: async (groupKey, aObjects, bObjects) => {
      groups.push({ groupKey, a: aObjects.length, b: bObjects.length, aKeys: aObjects.map((o) => o.key), bKeys: bObjects.map((o) => o.key) });
    },
  });

  assert.deepEqual(groups, []);
  assert.equal(first.done, false);
  assert.deepEqual(first.lastKeys, { a: null, b: null });

  // Resumed by key: every group is emitted exactly once across the two passes.
  const resumed = await mergeJoinPages(blobs, "blobs/", receipts, "receipts/", {
    maxPages: 10,
    after: first.lastKeys,
    join: async (groupKey, aObjects, bObjects) => {
      groups.push({ groupKey, aKeys: aObjects.map((o) => o.key), bKeys: bObjects.map((o) => o.key) });
    },
  });
  assert.equal(resumed.done, true);
  assert.deepEqual(groups, [
    { groupKey: "aa", aKeys: ["blobs/aa"], bKeys: ["receipts/aa/alice.json"] },
    { groupKey: "bb", aKeys: ["blobs/bb"], bKeys: [] },
    { groupKey: "zz", aKeys: [], bKeys: ["receipts/zz/alice.json"] },
  ]);
});

test("mergeJoinPages resumes at a key position without re-emitting groups", async () => {
  const blobs = fakeBucket(keys(["blobs/aa", "blobs/bb", "blobs/cc"]), { pageSize: 1 });
  const receipts = fakeBucket(keys(["receipts/aa/u0.json", "receipts/bb/u0.json"]), { pageSize: 1 });
  const groups = [];
  const join = async (groupKey) => {
    groups.push(groupKey);
  };

  // Two pages is one page per side: the merge can name the first group but not prove it
  // complete, so it emits nothing and leaves the resume position where it started.
  const first = await mergeJoinPages(blobs, "blobs/", receipts, "receipts/", { maxPages: 2, join });
  assert.equal(first.done, false);
  assert.deepEqual(groups, []);
  assert.deepEqual(first.lastKeys, { a: null, b: null });

  // Four pages: `aa` fits, `bb` does not.
  const middle = await mergeJoinPages(blobs, "blobs/", receipts, "receipts/", { maxPages: 4, join });
  assert.equal(middle.done, false);
  assert.deepEqual(groups, ["aa"]);
  assert.deepEqual(middle.lastKeys, { a: "blobs/aa", b: "receipts/aa/u0.json" });

  const rest = await mergeJoinPages(blobs, "blobs/", receipts, "receipts/", { maxPages: 10, after: middle.lastKeys, join });
  assert.equal(rest.done, true);
  assert.deepEqual(groups, ["aa", "bb", "cc"]);
});

test("byteBudget counts bytes and refuses only past its limit", () => {
  const budget = byteBudget(100);
  assert.equal(budget.total, 0);
  assert.equal(budget.over(), false);
  assert.equal(budget.add(60), 60);
  assert.equal(budget.add(40), 100);
  assert.equal(budget.over(), false);
  assert.equal(budget.add(1), 101);
  assert.equal(budget.over(), true);
  assert.equal(budget.limit, 100);
});

test("readCapped reads an object that declares room under the cap", async () => {
  const bytes = encoder.encode("hello");
  const object = { size: bytes.length, arrayBuffer: async () => bytes.buffer };
  assert.deepEqual(await readCapped(object, 8), bytes);
});

test("readCapped refuses an over-cap object before touching its body", async () => {
  let bodyRead = false;
  const object = {
    size: 9,
    arrayBuffer: async () => {
      bodyRead = true;
      return new ArrayBuffer(9);
    },
  };
  await assert.rejects(readCapped(object, 8), (error) => {
    assert.ok(error instanceof BodyTooLarge);
    assert.equal(error.size, 9);
    assert.equal(error.limit, 8);
    return true;
  });
  assert.equal(bodyRead, false);
});

test("readCapped treats an object of undeclared size as over the cap", async () => {
  let bodyRead = false;
  const object = {
    arrayBuffer: async () => {
      bodyRead = true;
      return new ArrayBuffer(1);
    },
  };
  await assert.rejects(readCapped(object, 8), (error) => {
    assert.ok(error instanceof BodyTooLarge);
    assert.equal(error.size, null);
    return true;
  });
  assert.equal(bodyRead, false);
});

test("readCapped refuses to run without a numeric limit instead of reading blind", async () => {
  // `size > undefined` is NaN and therefore false: a missing limit would read the body
  // unbounded. The refusal must happen before the size check and before any read.
  let bodyRead = false;
  const object = {
    size: 4,
    arrayBuffer: async () => {
      bodyRead = true;
      return new ArrayBuffer(4);
    },
  };
  for (const limit of [undefined, null, NaN, 0, -1, "8"]) {
    await assert.rejects(readCapped(object, limit), TypeError, `limit ${String(limit)}`);
  }
  assert.equal(bodyRead, false);
});

test("streamParts streams every frame of every part in order", async () => {
  const parts = [[encoder.encode("one\n")], [encoder.encode("two\n"), encoder.encode("three\n")], [encoder.encode("four\n")]];
  const frameParts = await readAll(streamParts(parts, { maxBytes: 1024 }));
  assert.equal(frameParts.text, "one\ntwo\nthree\nfour\n");
  assert.equal(frameParts.truncated, false);
});

test("streamParts stops on a frame boundary at its byte budget and closes cleanly", async () => {
  const parts = [[encoder.encode("aaa"), encoder.encode("bbb")], [encoder.encode("ccc"), encoder.encode("ddd")]];
  const stream = streamParts(parts, { maxBytes: 7 });
  const read = await readAll(stream);
  // 6 bytes fit; the frame that would cross 7 starts the over-budget part, so it is not
  // emitted and the stream ends on the boundary before it.
  assert.equal(read.text, "aaabbb");
  assert.equal(read.truncated, true);
});

test("streamParts emits a first frame larger than the budget alone rather than looping", async () => {
  const parts = [[encoder.encode("0123456789"), encoder.encode("x")]];
  const read = await readAll(streamParts(parts, { maxBytes: 4 }));
  assert.equal(read.text, "0123456789");
  assert.equal(read.truncated, true);
});

test("streamParts refuses to exist without a byte cap", () => {
  assert.throws(() => streamParts([], {}), TypeError);
  assert.throws(() => streamParts([], { maxBytes: 0 }), TypeError);
});

test("streamParts with no parts is an empty stream that closes", async () => {
  const read = await readAll(streamParts([], { maxBytes: 1024 }));
  assert.equal(read.text, "");
  assert.equal(read.truncated, false);
});

test("streamParts closes the open part iterators when its consumer cancels mid-part", async () => {
  // The release guarantee has to hold on the cancel path too: a part iterator is a body
  // reader in production, and an abandoned one holds its part until the GC runs.
  const released = [];
  function part(name, chunks) {
    return (async function* () {
      try {
        for (const chunk of chunks) yield chunk;
      } finally {
        released.push(name);
      }
    })();
  }
  async function* parts() {
    try {
      yield part("part one", [encoder.encode("aaa"), encoder.encode("bbb")]);
      yield part("part two", [encoder.encode("ccc")]);
    } finally {
      released.push("parts");
    }
  }

  const reader = streamParts(parts(), { maxBytes: 1024 }).getReader();
  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), "aaa");
  await reader.cancel();

  // In-flight part first, then the listing: the consumer's part is released before the
  // producer that would hand out the next one.
  assert.deepEqual(released, ["part one", "parts"]);
});

test("preflight answers ok at the budget and refuses one byte over, naming both numbers", () => {
  assert.deepEqual(preflight(1000, 1000), { ok: true });
  assert.deepEqual(preflight(0, 0), { ok: true });
  const refused = preflight(1001, 1000);
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /1001/);
  assert.match(refused.reason, /1000/);
});

async function readAll(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const truncated = stream.truncated;
  return { text: new TextDecoder().decode(concat(chunks)), truncated };
}

function concat(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
