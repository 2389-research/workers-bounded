// The exactly-once merge law.
//
// Bundles are overlapping, append-only windows of the same logical streams, so the
// same record arrives in several bundles; the guarantee "each (stream, generation,
// offset) exactly once" lives here, at read time, and never in storage.
// Dedupe-by-content is forbidden: two byte-identical records at different offsets
// are both real data.
//
// A frame is whatever your reader produces: an envelope-shaped object carrying the
// identity triple, plus the raw record bytes with no trailing newline. A window is
// the frames of one stored bundle, in the order the bundle carries them.
//
// The algorithm:
//
//  - identities maps every (stream, generation, offset) to the windows that carry
//    it, and coverage counts the distinct offsets each window covers per stream.
//    Those two numbers are the whole rule.
//  - longest-coverage-wins picks, per identity, the window covering the most of
//    that stream; ties go to the window seen first (the earlier window index).
//  - the output is grouped by stream, then generation, then offset ascending,
//    because a consumer walks streams and the emission order is the cursor's
//    order.
//  - an oversized record's parts are emitted consecutively in part order, and the
//    envelope's parts field says how many frames the record occupies.
//
// Ordering uses JavaScript's string comparison for stream ids. If your stream ids
// are fixed-width hex (agent-tubes') the order equals byte order; if yours are not,
// sort is under your control through `compareStreams` in the options.
//
// Parametrization: `options.identity` names where a frame carries its stream,
// generation, offset, parts and time (see identity.js). Everything else is the law.

import { identityOf, rawOf } from "./identity.js";

// merge returns the merged frames of the given windows.
export function merge(windows, options) {
  return mergeProvenance(windows, options).frames;
}

// mergeProvenance is merge plus the provenance a caller needs to know which window
// supplied each emitted frame: winner[i] is the index in `windows` of the window
// that supplied frames[i]. Every part frame of an oversized record names the same
// window as its record.
//
// Output frames are `{ env, raw }`, where `env` is options.envelope(frame)'s value
// (default: the frame itself — a flat frame IS its envelope) and `raw` is the raw
// record bytes. A caller whose frames wrap the envelope (agent-tubes' `{env, raw}`
// shape) names `envelope: (frame) => frame.env` so the output is the envelope, not
// the wrapper.
export function mergeProvenance(windows, options) {
  const opts = options || {};
  const report = opts.report || ((line) => console.warn(line));
  // Go's Merge(nil) is an empty stream, not a panic; a nil window is no window.
  const windowList = windows === null || windows === undefined ? [] : windows;

  // streams: stream id -> generation -> { identities, coverage }
  //   identities: offset -> window index -> occurrence
  //   coverage:   window index -> distinct identities that window covers
  const streams = new Map();

  for (let w = 0; w < windowList.length; w++) {
    // Counted once per identity per window: a window that carries the same
    // identity twice (a rescan artefact) still covers one offset.
    const counted = new Set();
    for (const frame of windowList[w]) {
      const id = identityOf(frame, opts);
      let generations = streams.get(id.stream);
      if (generations === undefined) {
        generations = new Map();
        streams.set(id.stream, generations);
      }
      let stream = generations.get(id.generation);
      if (stream === undefined) {
        stream = { identities: new Map(), coverage: new Map() };
        generations.set(id.generation, stream);
      }
      let byWindow = stream.identities.get(id.offset);
      if (byWindow === undefined) {
        byWindow = new Map();
        stream.identities.set(id.offset, byWindow);
      }
      const occurrence = byWindow.get(w);
      if (occurrence === undefined) byWindow.set(w, { window: w, frame, identity: id, parts: [rawOf(frame, opts)] });
      else occurrence.parts.push(rawOf(frame, opts));

      // The per-identity Map is the identity's own token in this window, so the
      // set of them is exactly "the offsets this window covers".
      if (!counted.has(byWindow)) {
        counted.add(byWindow);
        stream.coverage.set(w, (stream.coverage.get(w) || 0) + 1);
      }
    }
  }

  const frames = [];
  const winner = [];
  const envelopeOf = opts.envelope || ((frame) => frame);
  for (const streamId of [...streams.keys()].sort(opts.compareStreams)) {
    const generations = streams.get(streamId);
    for (const generation of [...generations.keys()].sort((a, b) => a - b)) {
      const stream = generations.get(generation);
      for (const offset of [...stream.identities.keys()].sort((a, b) => a - b)) {
        const occurrence = winningOccurrence(stream.identities.get(offset), stream.coverage, report);
        for (const raw of clampParts(occurrence, report)) {
          frames.push({ env: envelopeOf(occurrence.frame), raw });
          winner.push(occurrence.window);
        }
      }
    }
  }
  return { frames, winner };
}

// winningOccurrence picks the occurrence to keep: the window covering the most of
// the stream, ties broken by window order (first seen). Every other occurrence of
// the identity is then compared against it, so a divergence is reported instead of
// silently discarded.
function winningOccurrence(byWindow, coverage, report) {
  let best;
  for (const occurrence of byWindow.values()) {
    if (best === undefined) {
      best = occurrence;
      continue;
    }
    const covers = coverage.get(occurrence.window) || 0;
    const bestCovers = coverage.get(best.window) || 0;
    if (covers > bestCovers || (covers === bestCovers && occurrence.window < best.window)) best = occurrence;
  }

  for (const [w, occurrence] of byWindow) {
    if (occurrence === best) continue;
    if (!equalParts(occurrence.parts, best.parts)) {
      // Two windows that carry different bytes at one identity should not happen
      // within a generation, so it is reported loudly and the winner's bytes kept.
      report(
        `merge-law: stream ${best.identity.stream} gen ${best.identity.generation} offset ${best.identity.offset}: window ${w} raw differs from window ${best.window}; keeping window ${best.window}`,
      );
    } else if (!equalFrames(occurrence.frame, best.frame)) {
      // Equal bytes under different envelopes is a producer bug (the same record
      // described two ways), not a storage artefact: keep the bytes, say the rest.
      report(
        `merge-law: stream ${best.identity.stream} gen ${best.identity.generation} offset ${best.identity.offset}: window ${w} envelope differs from window ${best.window}'s; keeping window ${best.window}'s`,
      );
    }
  }
  return best;
}

// clampParts returns the parts of the winning occurrence that belong to its record.
// An envelope whose parts field is >= 1 declares how many frames the record
// occupies; carrying more means the window holds the identity twice (a rescan
// artefact) and carrying fewer means a truncated part group. Neither is silently
// dropped: both are reported, because a hidden one would corrupt the materialized
// record.
function clampParts(occurrence, report) {
  const want = occurrence.identity.parts >= 1 ? occurrence.identity.parts : 1;
  const where = `stream ${occurrence.identity.stream} gen ${occurrence.identity.generation} offset ${occurrence.identity.offset}`;
  if (occurrence.parts.length > want) {
    report(`merge-law: ${where}: window ${occurrence.window} carries ${occurrence.parts.length} frames for a ${want}-part record; keeping the first ${want}`);
    return occurrence.parts.slice(0, want);
  }
  if (occurrence.parts.length < want) {
    report(`merge-law: ${where}: window ${occurrence.window} carries ${occurrence.parts.length} of ${want} parts; exporting what arrived`);
  }
  return occurrence.parts;
}

function equalParts(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].length !== b[i].length) return false;
    for (let j = 0; j < a[i].length; j++) if (a[i][j] !== b[i][j]) return false;
  }
  return true;
}

// equalFrames compares the two frames' envelopes structurally, ignoring nothing:
// every field, compared deeply. (An envelope is a small object — the identity
// triple plus a producer's own fields — so the recursion is bounded by the
// envelope's own size, never by the record count.) The raw bytes are NOT part of
// this comparison; equalParts did that already.
function equalFrames(a, b) {
  return deepEqual(a, b);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null || typeof a !== "object") return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const key of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepEqual(a[key], b[key])) return false;
  }
  return true;
}
