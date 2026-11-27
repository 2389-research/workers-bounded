# The freshness-marker contract

How derived views tell the truth about how far behind they are — written from a system
that got it wrong in a measurable way first.

## The setting

The pattern: raw truth accumulates in append-only storage; derived views (compacted
segments, rolled-up summaries, search indexes) are built from it asynchronously. A
consumer reading a derived view needs one question answered: **is this view current for
the window I'm asking about?** Not "is the system healthy" — is *this window's* derived
state caught up to *this window's* raw truth.

## The contract

A **freshness marker** is a claim a writer of derived state stamps alongside its output:

- A marker names the highest input position the writer has incorporated
  (`merged_seq = 4217`, `last_drained = <timestamp>`).
- **A reader takes MIN over the markers that exist.** The weakest claim governs: one
  lagging partition makes the whole window lagging, however current its neighbors are.
- **A missing marker claims nothing.** A view with no marker is not "fresh by default" —
  it is *unknown*, and unknown is treated as stale. The absence of a claim is not a
  claim of currency.

And the companion rule that gives the marker its meaning:

> **The authoritative gap detector is the read path's refusal, not the marker.** When a
> consumer asks for a window whose derived state cannot yet answer honestly, the read
> path answers a "stale" error (an HTTP 425-class answer naming what's pending). The
> marker is advisory — a fast pre-check, a display value, a health signal. The refusal
> is the contract.

Why both: a marker is written by the writer and can be wrong in the writer's direction
(optimistic); a refusal is computed by the reader against the actual data and can only be
wrong if the *check* is wrong. Separating them means a marker bug degrades convenience
while a check bug gets caught by the data.

## The measured failure this prevents

A real system shipped a freshness check that was **range-precise** (did a receipt whose
min/max span touch this day exist?) against a merge that was **day-precise** (does a
record actually fall in this day?). A receipt spanning 220 days made *every* day it
touched look pending forever — the marker said current, the check said stale, and the
export lane answered "stale" for windows whose data was fully merged, with a published
manifest of zero segments behind it.

Three lessons, each now a rule:

1. **The check must be as precise as the writer's contribution rule.** If the writer
   contributes by record timestamp, the check counts by record timestamp. A precision
   mismatch between check and writer manufactures false gaps — permanent ones, because
   republishing produces the same answer.
2. **The refusal's honesty is what surfaces the bug.** Because the read path computed its
   answer from the actual pending set (and named it: `pending_receipts: 1`), the
   divergence was *diagnosable* — one number, one digest, one root cause. A marker-only
   design would have shown "healthy" and lied.
3. **A missing or stale marker never blocks a truthful answer.** The marker is advisory
   in both directions: it cannot make a stale window look fresh, and it cannot make a
   fresh window refuse. When in doubt, the reader recomputes from the data.

## Rules for implementers

- Writers stamp markers **after** the derived state is durable, never before — a marker
  that outruns its data is a lie with a timestamp.
- Markers are **per partition/window**, never global: one global marker is the MIN that
  never moves.
- A reader comparing markers to a requested window must use the same grain the writer
  used to contribute (day for day, record for record).
- Deleting and rebuilding derived state must delete the markers with it. A rebuilt view
  that inherits old markers inherits old lies.
- Markers are derived state too — droppable, rebuildable, never the truth.
