// Unit tests for bin/check-memory-hazards.sh — no real Workers tree, no network.
//
// The scan's verdict is what allows a project's hazard register to be cleared and the gate
// flipped to `--enforce`, so every rule that was once blind is pinned here with the shape
// that was missed:
//
// - the mapset rule and the natural whole-lake line, `const claims = new Map();` inside
//   `diffLake` — the enclosing function's name has to survive the allocation line itself;
// - the d1 bound that has to be in the SQL text, not in a variable that happens to be named
//   `limit`;
// - the whole-object `JSON.stringify`, which no rule saw at all.
//
// Each test builds a throwaway tree with a copy of the script's target under it and passes
// that tree's `workers` directory as the argument: the scan takes the directory from its
// caller, so the same script runs over any project's layout.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../bin/check-memory-hazards.sh", import.meta.url));

// macOS's /bin/bash is 3.2, where `set -u` treats an empty "$@" as an unbound variable.
// The no-target test uses it when it exists, because that is the shell the failure was in.
const BASH = existsSync("/bin/bash") ? "/bin/bash" : "bash";

// scan runs the script over a fixture tree whose sources are `files`, one entry per file in
// `<root>/workers/fixture/src/`. `target` says whether the workers directory is passed.
async function scan(files, { args = ["--report"], target = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "check-memory-hazards-"));
  try {
    const workers = path.join(root, "workers");
    const src = path.join(workers, "fixture", "src");
    await mkdir(src, { recursive: true });
    for (const [name, body] of Object.entries(files)) {
      await writeFile(path.join(src, name), body);
    }
    const result = spawnSync(BASH, [SCRIPT, ...args, ...(target ? [workers] : [])], { encoding: "utf8" });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// hits is the line numbers of one rule's `:<line>: unmarked <rule>:` lines.
function hits(result, rule) {
  const pattern = new RegExp(`:(\\d+): unmarked ${rule}:`);
  return result.stdout
    .split("\n")
    .map((line) => pattern.exec(line))
    .filter((match) => match !== null)
    .map((match) => Number(match[1]))
    .sort((a, b) => a - b);
}

test("mapset sees an allocation on the line that names it", async () => {
  // The shape the audit found four times: the sweep's whole-lake structure declared as
  // `const claims = new Map();`. The rule asks what FUNCTION the line is in, so the line's
  // own variable name must not answer for it.
  const result = await scan({
    "orphans.js": [
      "export function diffLake({ blobs, receipts }) {",
      "  const claims = new Map(); // hex -> [{key, uploader}]",
      "  const blobByHex = new Map();",
      "  return { blobs, receipts, claims, blobByHex };",
      "}",
      "",
    ].join("\n"),
  });
  assert.deepEqual(hits(result, "mapset"), [2, 3], result.stdout);
});

test("mapset follows the enclosing function past a sibling allocation", async () => {
  // The second allocation in one sweep is the one a one-line memory of `fn` loses: after
  // `const seen = new Set();` the enclosing function is still retentionPlan.
  const result = await scan({
    "retention.js": [
      "export function retentionPlan({ blobs, receipts }) {",
      "  const seen = new Set();",
      "  for (const receipt of receipts) seen.add(receipt.key);",
      "  const survivingClaims = new Map(); // hex -> count",
      "  return { blobs, seen, survivingClaims };",
      "}",
      "",
    ].join("\n"),
  });
  assert.deepEqual(hits(result, "mapset"), [2, 4], result.stdout);
});

test("mapset judges an allocation line by its enclosing function", async () => {
  // A body line that starts at column 0 (a switch body, a continuation) matches the
  // declaration pattern itself, so the allocation line WOULD answer for its own function if
  // the hit check ran after the update. It runs before: `scanWholeLake` decides.
  const result = await scan({
    "orphans.js": [
      "export async function scanWholeLake(bucket) {",
      "switch (mode) {",
      "case 1:",
      "const seen = new Set();",
      "return seen;",
      "}",
      "}",
      "",
    ].join("\n"),
  });
  assert.deepEqual(hits(result, "mapset"), [4], result.stdout);
});

test("mapset ignores a function that is not a sweep", async () => {
  // A Map in a request handler is a bounded structure over the request's own payload; the
  // rule is a proxy for "sweep", and a check that flags every Map is a check people skip.
  const result = await scan({
    "index.js": [
      "export function buildResponse(rows) {",
      "  const byHex = new Map();",
      "  return byHex;",
      "}",
      "",
    ].join("\n"),
  });
  assert.deepEqual(hits(result, "mapset"), [], result.stdout);
});

test("d1.all needs the bound in the SQL, not a variable called limit", async () => {
  // `bind(limit).all()` with no LIMIT in the statement is an unbounded read whatever the
  // variable is called; `LIMIT ?1` in the SQL is the bound, and it passes without a marker.
  const result = await scan({
    "state.js": [
      "async function page(db, limit) {",
      '  const bounded = await db.prepare("SELECT * FROM alert_log ORDER BY fired_at_ms DESC LIMIT ?1").bind(limit).all();',
      '  const unbounded = await db.prepare("SELECT * FROM alert_log").bind(limit).all();',
      "  return [bounded, unbounded];",
      "}",
      "",
    ].join("\n"),
  });
  assert.deepEqual(hits(result, "d1.all"), [3], result.stdout);
});

test("stringify names the structures the line cannot weigh", async () => {
  // The whole-bundle stringify: a single value is weighed elsewhere and passes; a container
  // holding a call, a spread, or a container that opens here and closes lines later does not.
  const result = await scan({
    "notify.js": [
      "export function notify(uploader, framed) {",
      "  const body = JSON.stringify({ uploader, frames: notificationFrames(framed) });",
      "  const spread = JSON.stringify({ uploader, ...framed });",
      "  const envelope = JSON.stringify({",
      "    uploader,",
      "  });",
      "  const diag = JSON.stringify({ keys: framed.length });",
      "  const digest = JSON.stringify(uploader);",
      "  return { body, spread, envelope, diag, digest };",
      "}",
      "",
    ].join("\n"),
  });
  assert.deepEqual(hits(result, "stringify"), [2, 3, 4], result.stdout);
});

test("a marker passes every rule", async () => {
  const result = await scan({
    "notify.js": [
      "export function notify(uploader, framed, obj) {",
      "  const body = JSON.stringify({ uploader, frames: framed }); // memory-bounded: MAX_NOTIFY_BYTES, checked above",
      "  const bytes = await obj.arrayBuffer(); // memory-bounded: cap 8 MiB, checked at upload",
      "  const claims = new Map(); // memory-bounded: one entry per receipt in the page",
      "  return { body, bytes, claims };",
      "}",
      "",
    ].join("\n"),
  });
  assert.match(result.stdout.split("\n")[0], /^check-memory-hazards: 0 unmarked/, result.stdout);
});

test("an enforced run fails on an unmarked site", async () => {
  const result = await scan(
    { "index.js": "export async function read(obj) {\n  return await obj.arrayBuffer();\n}\n" },
    { args: [] },
  );
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.deepEqual(hits(result, "arrayBuffer"), [2], result.stdout);
  assert.match(result.stderr, /name the cap on the line/);
});

test("a run with no target refuses instead of reporting a clean scan of nothing", async () => {
  // The one way a wrong depth reads as "no hazards": nothing is scanned, so the verdict
  // would be "0 files, every hazard site carries a bound". A missing target is an error.
  const result = await scan({}, { target: false });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /no workers directory given/, result.stderr);
});

test("a layout with no sources is an error, not a clean report", async () => {
  // `<workers-dir>/*/src/*.js` one level deep is the whole scan. A project laid out deeper
  // is scanned by nothing, and the report would say so in the reassuring direction.
  const root = await mkdtemp(path.join(tmpdir(), "check-memory-hazards-"));
  try {
    const nested = path.join(root, "workers", "outer", "inner", "src");
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(nested, "a.js"), "export async function read(obj) {\n  return await obj.arrayBuffer();\n}\n");
    const result = spawnSync(BASH, [SCRIPT, "--report", path.join(root, "workers")], { encoding: "utf8" });
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /no sources matched/, result.stderr);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
