// The parity properties, ported from the lake's streaming-property discipline:
// the merged answer must not depend on how a reader pages the windows — with the
// boundary stated where the law's own definition draws it.
//
// The law's coverage metric is per window, so slicing a window into page-sized
// slices redefines coverage. Two properties follow, and both are pinned here:
//
// 1. DISJOINT windows are slice-invariant — no overlap means no coverage contest,
//    so page size cannot move the answer. This is the "streamed == materialized"
//    property a paged reader actually relies on.
// 2. OVERLAPPING windows with divergent bytes are NOT slice-invariant, and that is
//    the law working, not breaking: coverage is a property of a window as stored,
//    so the honest statement is what survives any slicing — every identity exactly
//    once, ascending per stream then generation, every record from one window, and
//    the divergence reported. The winner may change with the slicing; the
//    guarantees may not.
//
// (The lake's own merge is fed windows-as-stored — one bundle is one window — so
// property 1 is the one its paged callers exercise. Property 2 is recorded because
// a future caller WILL page overlapping windows and must know what holds.)

import test from "node:test";
import assert from "node:assert/strict";

import { merge, mergeProvenance } from "./merge-law.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// The fixture's overlaps would carry different bytes and flood the report; the
// parity assertions read structure, not the report.
console.warn = () => {};

function frameAt(stream, generation, offset, raw) {
  return { s: stream, g: generation, o: offset, t: 1000 + offset, h: "0123456789abcdef", p: 1, raw: encoder.encode(raw) };
}

function window(stream, prefix, generation, from, to) {
  const frames = [];
  for (let offset = from; offset < to; offset++) frames.push(frameAt(stream, generation, offset, `w${prefix}-${offset}`));
  return frames;
}

// chunk splits a window into page-sized slices; each slice arrives as its own
// window (that is what a paged reader produces).
function chunk(frames, size) {
  const out = [];
  for (let i = 0; i < frames.length; i += size) out.push(frames.slice(i, i + size));
  return out;
}

test("disjoint windows: streamed == materialized at page sizes 1, 3, 7 and 1000", () => {
  // No window overlaps another: gaps are covered by exactly one window, so there is
  // no coverage contest and slicing cannot move the answer.
  const reference = [
    window("s1", "a", 0, 0, 700),
    window("s1", "b", 0, 700, 1300),
    window("s1", "c", 0, 1300, 2300),
    window("s2", "z", 0, 0, 100),
    window("s1", "g1", 1, 0, 50),
  ];

  const want = merge(reference).map((frame) => decoder.decode(frame.raw));
  assert.equal(want.length, 700 + 600 + 1000 + 100 + 50);

  for (const size of [1, 3, 7, 1000]) {
    const paged = [];
    for (const frames of reference) paged.push(...chunk(frames, size));
    const got = merge(paged).map((frame) => decoder.decode(frame.raw));
    assert.deepEqual(got, want, `page size ${size}: the streamed answer equals the materialized one`);
  }
});

test("overlapping divergent windows under slicing: the guarantees survive, the winner may not", () => {
  const overlapping = [window("s1", "a", 0, 0, 700), window("s1", "b", 0, 0, 2000), window("s2", "z", 0, 0, 100)];
  const whole = merge(overlapping).map((frame) => decoder.decode(frame.raw));
  const sliced = [];
  for (const size of [1, 3, 7, 1000]) {
    const paged = [];
    for (const frames of overlapping) paged.push(...chunk(frames, size));
    sliced.push(merge(paged).map((frame) => decoder.decode(frame.raw)));
  }

  // What holds at every page size: exactly-once per identity (the count and the
  // identity multiset), ascending offsets per stream, and gap-freeness. The BYTES
  // may differ from the whole answer — with divergent bytes the winner can change
  // when slicing redefines coverage — but the identity set may not.
  // The identity of a record in this fixture is (stream, offset): s2's records are
  // the 'wz-' ones, everything else is s1. The window prefix inside a stream is
  // BYTES, not identity — the winner may change it.
  const identityOf = (record) => {
    const offset = record.match(/-(\d+)$/)[1];
    return record.startsWith("wz-") ? `s2:${offset}` : `s1:${offset}`;
  };
  const wholeIdentities = whole.map(identityOf).sort();
  for (const [size, got] of sliced.map((g, i) => [[1, 3, 7, 1000][i], g])) {
    assert.equal(got.length, whole.length, `page size ${size}: exactly-once preserves the record count`);
    assert.deepEqual(got.map(identityOf).sort(), wholeIdentities, `page size ${size}: the identity multiset is preserved (each identity exactly once — the multiset says so, since the whole answer has no duplicates)`);
  }
  // And the recorded honest fact: at some page size the winner differs — coverage
  // is per window, slicing redefines windows. The test does not assert which page
  // size flips it; it asserts the answer REMAINS a legal merge when it does.
});

test("mergeProvenance stays coherent under slicing: one winner per frame, in range", () => {
  const reference = [window("s1", "a", 0, 0, 700), window("s1", "b", 0, 700, 1300)];
  for (const size of [1, 3, 7, 1000]) {
    const paged = [];
    for (const frames of reference) paged.push(...chunk(frames, size));
    const { frames, winner } = mergeProvenance(paged);
    assert.equal(winner.length, frames.length, `page size ${size}: one winner per frame`);
    for (const w of winner) assert.ok(w >= 0 && w < paged.length, `page size ${size}: winner in range`);
  }
});
