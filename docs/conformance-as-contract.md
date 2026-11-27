# Conformance as contract

How to build a test suite that outlives its implementation — written from a system that
cut over from one implementation (a Go server) to a completely different one (Cloudflare
Workers) with the *same* gate judging both.

## The problem it solves

Tests written inside an implementation prove the implementation against itself. They pass
while the system stops meaning anything: a refactor that changes what a response *is*
still passes the unit tests that were updated in the same commit. The failure mode is
familiar — green suites, drifting product.

A conformance suite is different in exactly one way: **it talks to the system from
outside, over its public surface, and it imports nothing from the implementation.** Its
only shared artifact with the code under test is the wire format's golden vectors — the
frozen statement of what bytes mean. Everything else it discovers by asking the running
system.

That one property is what made the cutover cheap: the old implementation passed the suite;
the new implementation had to pass the same suite; the suite never changed. A port that
silently changes behavior fails cases with names, not vibes.

## The skeleton

Three pieces, each doing one job:

1. **Cases with stable string IDs.** `acl-06`, `read-07`, `wire-15` — an ID is a name for
   a contract, not a line number. Case IDs appear in commit messages, issues, and skip
   reasons; they outlive every refactor. An ID is never reused for a different behavior:
   a changed case gets a new ID, and the old ID's history stays true.
2. **A runner that boots the system and drives it.** The runner starts the deployment
   under test (locally, in CI, or against staging), applies the fixture data, runs every
   case over HTTP, and prints one machine-readable summary line:
   `conformance: 38 passed, 0 failed, 6 skipped`.
3. **A second opinion on skips.** A separate script re-reads the run's output and checks
   the skip set against a **pinned** list — every skip ID must carry a written reason,
   and any skip not in the pin set fails the gate. This exists because a red run is
   tempting to rebrand: a case that starts failing gets "skipped" and the suite goes
   green while the contract quietly died. The pinned set makes that a reviewable diff.

## Case design — the checklist

Each of these was learned by a case that lacked it:

- **Delta-shaped assertions.** Assert the *difference* the behavior makes, not a
  whole-document equal. A whole-body diff fails on an unrelated field's formatting change
  and teaches the team to regenerate expectations — which is how a real regression gets
  blessed. A delta assertion survives cosmetic change and still catches the contract.
- **Identity discovered, not assumed.** The suite asks the system for its shape (a
  listings endpoint, a discovery route) instead of hard-coding IDs a particular
  deployment happened to mint. A port that numbers things differently still passes.
- **Port-failure modes are FATAL to a port.** A case whose failure could be argued away
  ("the new implementation just does it differently") is not a contract, it's a
  preference. If behavior X matters, the case asserting it must fail on multiple
  independent assertions — status code, body shape, and observable side effect — so a
  port cannot pass by matching one and dropping the rest.
- **Fixtures inject their secrets.** Tokens, keys, configuration arrive as runtime
  injection (`--var`, env), never committed config files. A fixture token in a repo is a
  leak with a test attached.
- **Every newly observed input shape gets a fixture within one release.** The first time
  the system sees a new record type in production, a fixture encoding it lands before the
  next release. Otherwise the suite silently only ever tests the shapes the authors
  imagined — and the shape that arrives later is the one that breaks ports.

## The pinned skip set as a reviewed contract

A skip is a decision, so it is written down where review happens:

```
PINNED = {
    "acl-06": "known divergence: quarantined bundles are never materialized for export",
    "read-07": "known divergence: a cursor walks a frozen snapshot, superseded parts are dropped",
}
```

The rules that keep this honest:

- A skip reason states the **divergence**, not the excuse. "known divergence: X" tells a
  reader what the system does NOT do; "flaky in CI" tells them nothing.
- Adding a skip is a review event. The pin-set diff is the whole review.
- A skip that loses its reason (the divergence was fixed) must be removed the same day —
  the check fails on a pinned case that no longer skips, too.
- The check compares *both directions*: skips not pinned (unreviewed red) and pinned
  cases not skipping (stale pin) both fail.

## Anti-lock-in

The suite's value is measured at cutover. To keep it portable:

- It depends on the transport (HTTP), the format (golden vectors), and nothing else.
- No imports from the implementation tree — not types, not helpers, not constants. If a
  test needs a constant from the implementation, that constant is part of the contract
  and belongs in the golden vectors.
- Booting a new implementation for the suite is a runner concern (a config entry), never
  a case change.

The day this rule breaks — a case reaching into implementation internals — the suite
starts measuring the implementation again, and the cutover property is gone. Guard it
like the invariant it is.
