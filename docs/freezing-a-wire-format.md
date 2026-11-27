# Freezing a wire format

The practice of making a data format a contract instead of a decision — written from a
format that has been frozen, versioned, and ported across three implementations (Go,
Rust, JavaScript) without a breaking change.

## What "frozen" buys

A wire format is frozen when every implementation that speaks it produces and consumes
**the same bytes for the same meaning**, and when changing the meaning requires a version
bump rather than a deploy. What that buys, concretely:

- **Ports are mechanical.** A new implementation checks itself against golden vectors,
  not against another team's reading of a spec.
- **Durability survives rewrites.** Bytes written years ago decode identically after
  every rewrite of every component around them.
- **Exactly-once guarantees become possible.** Deduplication and ordering live on
  identities *in the format*; a format that drifts per component breaks them silently —
  the worst failure class, because the data keeps flowing and the meaning stops.

## The rules

1. **A version field exists from day one.** `v: 1` in the first byte range of every
   record, even though there is no v2. The field costs nothing now and is the only thing
   that makes a future change *representable*.
2. **Field order in the encoded form is fixed.** Encoders emit fields in one declared
   order; decoders accept any order on read (be liberal) but the canonical re-encode is
   byte-identical to the original. A re-emitted record that isn't byte-identical to what
   arrived will eventually corrupt a downstream digest or join.
3. **Decode is conservative where it matters, liberal where it doesn't.** A field of the
   wrong type is corruption and fails loudly; an *absent* field takes its zero value.
   Never convert a wrong type to a zero silently — that turns corruption into plausible
   data.
4. **Golden vectors are the shared statement of the law.** A directory of encoded
   examples — valid records, every edge shape, malformed ones with the expected error —
   checked by every implementation's test suite. The vectors, not the prose, are the
   spec; prose explains the vectors.
5. **Compression is transport-only.** Store and digest the uncompressed canonical bytes;
   compress on the wire, decompress on arrival. A format whose stored form depends on
   the compressor's mood cannot be content-addressed, and content-addressing is what
   makes idempotent ingestion possible.
6. **Error classes are part of the format's contract.** Which failures a sender must
   retry forever (transient: network, 408/429/5xx), which need long backoff
   (configuration: 401/403/404), and which are permanent and must dead-letter (malformed:
   400/413/415/422). A sender that infinite-retries a permanent failure converts one bad
   record into an outage.
7. **Limits are declared with the format, not discovered beside it.** A maximum record
   size, a maximum batch size, a maximum parts-per-record. Undeclared limits get
   discovered as producer-specific truncation bugs.

## The case study, abstracted

A real v1: each record is an envelope (seven fields: version, stream id, generation,
offset, timestamp, hash, part count) serialized as JSON, then a tab, then the raw record
bytes, then a newline. Oversized records split into consecutive parts, the envelope's
part count declaring how many frames the record occupies. Bundle digests are computed
over the uncompressed framed bytes. A protocol-version header rides the transport.

Properties this shape deliberately has:

- **Framing is unambiguous** — raw bytes never contain the delimiter, so splitting and
  joining are lossless without escaping.
- **Identity is in the record** — `(stream, generation, offset)` travels with the bytes,
  so any consumer can dedupe and order without external state.
- **Parts are self-describing** — a receiver knows how many frames to expect before
  seeing them, so truncation is detectable at the record level.
- **The digest is over canonical bytes** — idempotent re-upload, byte-exact verification,
  and the digest never depends on compression.

## When you must break it

You don't bump the version and hope. A format change is: a new version value, a
documented mapping from old to new, golden vectors for BOTH versions during the
transition, and readers that accept both until the fleet has rotated. The version field
from rule 1 is what makes this a plan instead of a rewrite.
