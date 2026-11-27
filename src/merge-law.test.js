// Unit tests for src/merge-law.js, ported from agent-tubes' merge suites — the same
// fixtures, the same expectations, so the extracted law is pinned to the lake
// implementation's behaviour case by case rather than only in prose.
//
// The port's one delta is the identity adapter: every test here exercises the
// default (v1 envelopes) unless it says otherwise, and one test pins that a
// DIFFERENT envelope shape reaches the same law through its own accessors — the
// parametrization is not decoration.

import test from "node:test";
import assert from "node:assert/strict";

import { merge, mergeProvenance } from "./merge-law.js";
import { v1Envelopes } from "./identity.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function frameAt(stream, generation, offset, raw) {
  return { s: stream, g: generation, o: offset, t: 1000 + offset, h: "0123456789abcdef", p: 1, raw: encoder.encode(raw) };
}

// window builds one bundle window: offsets [from, to) of one stream, each record
// reading "<prefix><offset>" so a test can tell which window a merged record came
// from.
function window(stream, prefix, generation, from, to) {
  const frames = [];
  for (let offset = from; offset < to; offset++) frames.push(frameAt(stream, generation, offset, `${prefix}${offset}`));
  return frames;
}

// captureWarnings redirects the console the law reports conflicts to.
function captureWarnings() {
  const lines = [];
  const original = console.warn;
  console.warn = (line) => lines.push(String(line));
  return {
    lines,
    text: () => lines.join("\n"),
    restore: () => {
      console.warn = original;
    },
  };
}

function quiet(fn) {
  const warnings = captureWarnings();
  try {
    return fn();
  } finally {
    warnings.restore();
  }
}

test("longest coverage wins: each offset once, from the wider window", () => {
  const warnings = captureWarnings();
  let got;
  try {
    got = merge([window("s1", "short", 0, 0, 700), window("s1", "long", 0, 0, 2000)]);
  } finally {
    warnings.restore();
  }

  assert.equal(got.length, 2000);
  got.forEach((frame, i) => {
    assert.equal(frame.env.s, "s1");
    assert.equal(frame.env.g, 0);
    assert.equal(frame.env.o, i, "offsets ascend and are gap-free");
    assert.equal(decoder.decode(frame.raw), `long${i}`, "the wider window supplies the overlapping offsets");
  });
  assert.match(warnings.text(), /differs/, "overlapping windows with different bytes are reported");
});

test("a tail window fills the gaps only it covers", () => {
  const got = quiet(() => merge([window("s1", "head", 0, 0, 700), window("s1", "tail", 0, 500, 2000)]));

  assert.equal(got.length, 2000);
  for (const frame of got) {
    const prefix = frame.env.o < 500 ? "head" : "tail";
    assert.equal(decoder.decode(frame.raw), `${prefix}${frame.env.o}`);
  }
});

test("equal coverage keeps the first window seen and reports the divergence", () => {
  const warnings = captureWarnings();
  let got;
  try {
    got = merge([[frameAt("s1", 0, 3, "first")], [frameAt("s1", 0, 3, "second")]]);
  } finally {
    warnings.restore();
  }

  assert.equal(got.length, 1);
  assert.equal(decoder.decode(got[0].raw), "first");
  assert.match(warnings.text(), /differs/);
});

test("per-stream ordering survives an arbitrarily interleaved window", () => {
  const got = quiet(() =>
    merge([
      [
        frameAt("s2", 0, 0, "s2-0"),
        frameAt("s1", 0, 0, "s1-0"),
        frameAt("s2", 0, 1, "s2-1"),
        frameAt("s1", 0, 1, "s1-1"),
      ],
    ]),
  );

  assert.deepEqual(
    got.map((frame) => [frame.env.s, frame.env.o, decoder.decode(frame.raw)]),
    [
      ["s1", 0, "s1-0"],
      ["s1", 1, "s1-1"],
      ["s2", 0, "s2-0"],
      ["s2", 1, "s2-1"],
    ],
  );
});

test("generations are ordered separately, so a truncation's survivors do not collide", () => {
  const got = quiet(() => merge([window("s1", "g1-", 1, 0, 2), window("s1", "g0-", 0, 0, 3)]));

  assert.deepEqual(
    got.map((frame) => [frame.env.g, frame.env.o]),
    [
      [0, 0],
      [0, 1],
      [0, 2],
      [1, 0],
      [1, 1],
    ],
  );
});

test("an oversized record's parts are emitted consecutively, in part order", () => {
  const part = (raw) => ({ s: "s1", g: 0, o: 5, t: 1005, h: "0123456789abcdef", p: 3, raw: encoder.encode(raw) });
  const got = quiet(() => merge([[frameAt("s1", 0, 0, "before"), part("head"), part("middle"), part("tail")]]));

  assert.equal(got.length, 4, "one record + 3 parts of one record");
  assert.equal(decoder.decode(got[0].raw), "before");
  const parts = got.slice(1).map((frame) => [frame.env.o, frame.env.p, decoder.decode(frame.raw)]);
  assert.deepEqual(parts, [
    [5, 3, "head"],
    [5, 3, "middle"],
    [5, 3, "tail"],
  ]);
});

test("an identity carried twice in one window is emitted once, and reported", () => {
  const warnings = captureWarnings();
  let got;
  try {
    got = merge([[frameAt("s1", 0, 7, "first"), frameAt("s1", 0, 7, "second")]]);
  } finally {
    warnings.restore();
  }

  assert.equal(got.length, 1);
  assert.equal(decoder.decode(got[0].raw), "first");
  assert.ok(warnings.lines.length > 0, "a duplicate identity is not silently absorbed");
});

test("equal bytes under diverging envelopes are kept, and the divergence is reported", () => {
  const newer = frameAt("s1", 0, 3, "same");
  newer.t = 9999;
  const warnings = captureWarnings();
  let got;
  try {
    got = merge([[frameAt("s1", 0, 3, "same")], [newer]]);
  } finally {
    warnings.restore();
  }

  assert.equal(got.length, 1);
  assert.equal(decoder.decode(got[0].raw), "same");
  assert.match(warnings.text(), /envelope/);
});

test("nothing to merge is an empty stream, not an error", () => {
  assert.equal(merge(null).length, 0);
  assert.equal(merge([[], []]).length, 0);
});

// The parametrization, proven with a stranger's envelope: a producer whose frames
// carry completely different field names reaches the same law through its own
// accessors. The identity fields and the reporting text both name the adapter's
// values, not the frame's fields.
test("a stranger's envelope shape reaches the same law through its own accessors", () => {
  // A foreign producer: logLines carry { topic, revision, seq, chunks, at, bytes }.
  const foreign = (topic, revision, seq, chunks, bytes) => ({
    topic,
    revision,
    seq,
    chunks,
    at,
    bytes: encoder.encode(bytes),
  });
  const at = 42;
  const topicOptions = {
    identity: {
      stream: (f) => f.topic,
      generation: (f) => f.revision,
      offset: (f) => f.seq,
      parts: (f) => f.chunks,
      time: (f) => f.at,
    },
    raw: (f) => f.bytes,
  };

  const warnings = captureWarnings();
  let got;
  try {
    got = merge(
      [
        [foreign("logs", 0, 0, 1, "head0"), foreign("logs", 0, 1, 1, "head1")],
        [foreign("logs", 0, 0, 1, "wide0"), foreign("logs", 0, 1, 1, "wide1"), foreign("logs", 0, 2, 1, "wide2")],
      ],
      topicOptions,
    );
  } finally {
    warnings.restore();
  }

  assert.equal(got.length, 3);
  assert.deepEqual(
    got.map((frame) => [frame.env.topic, frame.env.seq, decoder.decode(frame.raw)]),
    [
      ["logs", 0, "wide0"],
      ["logs", 1, "wide1"],
      ["logs", 2, "wide2"],
    ],
  );
  assert.match(warnings.text(), /differs/, "the law reports the divergence in the adapter's vocabulary");
});

// mergeFixtures is the shared fixture set, mirroring the Go file's mergeFixtures().
function mergeFixtures() {
  const oversized = () => {
    const part = (raw) => ({ s: "s1", g: 0, o: 5, t: 1005, h: "0123456789abcdef", p: 3, raw: encoder.encode(raw) });
    return [frameAt("s1", 0, 0, "before"), part("head"), part("middle"), part("tail")];
  };
  const newerEnvelope = frameAt("s1", 0, 3, "same");
  newerEnvelope.t = 9999;

  return [
    { name: "longest coverage wins", windows: [window("s1", "short", 0, 0, 700), window("s1", "long", 0, 0, 2000)] },
    { name: "gap fill from overlapping window", windows: [window("s1", "head", 0, 0, 700), window("s1", "tail", 0, 500, 2000)] },
    { name: "conflicting bytes", windows: [[frameAt("s1", 0, 3, "first")], [frameAt("s1", 0, 3, "second")]] },
    {
      name: "interleaved streams",
      windows: [
        [frameAt("s2", 0, 0, "s2-0"), frameAt("s1", 0, 0, "s1-0"), frameAt("s2", 0, 1, "s2-1"), frameAt("s1", 0, 1, "s1-1")],
      ],
    },
    { name: "separate generations", windows: [window("s1", "g1-", 1, 0, 2), window("s1", "g0-", 0, 0, 3)] },
    { name: "oversized record parts", windows: [oversized()] },
    { name: "duplicate identity within window", windows: [[frameAt("s1", 0, 7, "first"), frameAt("s1", 0, 7, "second")]] },
    { name: "envelope divergence", windows: [[frameAt("s1", 0, 3, "same")], [newerEnvelope]] },
    { name: "nil windows", windows: null },
    { name: "empty windows", windows: [[], []] },
  ];
}

test("mergeProvenance returns exactly the frames merge returns, with one winner per frame", () => {
  for (const fixture of mergeFixtures()) {
    const expectedWarnings = captureWarnings();
    let want;
    try {
      want = merge(fixture.windows);
    } finally {
      expectedWarnings.restore();
    }

    const gotWarnings = captureWarnings();
    let got;
    let winners;
    try {
      ({ frames: got, winner: winners } = mergeProvenance(fixture.windows));
    } finally {
      gotWarnings.restore();
    }

    assert.equal(got.length, want.length, fixture.name);
    got.forEach((frame, i) => {
      assert.deepEqual(frame.env, want[i].env, `${fixture.name}: frame ${i} envelope`);
      assert.deepEqual([...frame.raw], [...want[i].raw], `${fixture.name}: frame ${i} raw`);
    });
    assert.equal(winners.length, got.length, `${fixture.name}: one winner index per frame`);
    for (const winner of winners) assert.ok(winner >= 0 && winner < (fixture.windows || []).length, `${fixture.name}: winner in range`);
    assert.equal(gotWarnings.text(), expectedWarnings.text(), `${fixture.name}: the same divergence lines`);
  }
});

test("provenance follows the winner: disjoint windows change winner exactly at the seam", () => {
  const { frames, winner } = quiet(() => mergeProvenance([window("s1", "a", 0, 0, 3), window("s1", "b", 0, 3, 6)]));
  assert.deepEqual(winner, [0, 0, 0, 1, 1, 1]);
  assert.deepEqual(
    frames.map((frame) => decoder.decode(frame.raw)),
    ["a0", "a1", "a2", "b3", "b4", "b5"],
  );
});

test("provenance names the longer window for every overlapping frame", () => {
  const { frames, winner } = quiet(() => mergeProvenance([window("s1", "short", 0, 0, 700), window("s1", "long", 0, 0, 2000)]));
  assert.equal(frames.length, 2000);
  for (const w of winner) assert.equal(w, 1);
});

test("provenance tie-break keeps the first-seen window", () => {
  const { winner } = quiet(() =>
    mergeProvenance([window("s1", "first", 0, 0, 5), window("s1", "second", 0, 0, 5), window("s1", "third", 0, 0, 5)]),
  );
  for (const w of winner) assert.equal(w, 0);
});

test("provenance follows a later window that subsumes the earlier ones", () => {
  const { frames, winner } = quiet(() =>
    mergeProvenance([window("s1", "a", 0, 0, 4), window("s1", "b", 0, 10, 14), window("s1", "whole", 0, 0, 20)]),
  );
  assert.equal(frames.length, 20);
  for (const w of winner) assert.equal(w, 2);
});

test("every part of an oversized record names the window the record came from", () => {
  const part = (raw) => ({ s: "s1", g: 0, o: 5, t: 1005, h: "0123456789abcdef", p: 3, raw: encoder.encode(raw) });
  const { frames, winner } = quiet(() => mergeProvenance([[frameAt("s1", 0, 0, "before")], [part("head"), part("middle"), part("tail")]]));
  assert.equal(frames.length, 4);
  assert.deepEqual(winner, [0, 1, 1, 1]);
});
