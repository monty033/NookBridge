# Chunked projection — design for issue #337 after M2

Status: **proposal.** Nothing here changes a production value. Intended home:
`docs/engineering/chunked-projection-design.md` (the planner session was
read-only, so it was returned rather than committed).

Slices in this document are named **C0…C7** so they do not collide with #337's
slices 0–5.

## Context

The owner has kept the promise: any note Notesnook accepts must be readable. M2
shows that cost and working set scale with node count, not bytes. So one pass
over a block-dense note at the ceiling cannot run in a 10 s request
(`service-abuse-bounds.ts:53`) or a bounded worker heap. This design says how to
project such a note in bounded pieces. It keeps the protocol, the gate's
reasoning and the codecs, and adds as little as possible.

## Findings from the tree that shape the design

1. **The Markdown is already a top-level join.** `emit` is
   `HEADER + "\n" + renderBlocks(blocks) + "\n"`, and `renderBlocks` joins the
   per-block renderings with `"\n\n"` (`note-document-markdown.ts:470,697-701`).
   Ordered-list numbering, blockquote prefixes and callout fences all live
   inside one top-level block. So the projection of a note is a concatenation of
   per-top-level-block outputs, *if* the round trip agrees (see 4).
2. **Four pieces of decoder state cross block boundaries:**
   - the opaque token ordinal (`payloads.size`, `note-document-native.ts:1377-1380`);
   - the opaque readable-text budget (`textBudget`, `:1577`);
   - the worst-deferred-fault slot, which is a *module global* (`deferred`/`scanning`, `:267-295`);
   - the whole-document `mintText` retry (`:1584-1595`).

   Everything else is block-local. Any split has to carry the first three
   explicitly and resolve the fourth.
3. **Every block is serialized at least four times.** The decoder serializes
   and round-trips each block alone (`preserveIfMarkdownUnrepresentable`,
   `:1326,1354`). Then the note serializer emits, decodes, emits again and
   compares `semantics` on the whole document (`note-document-markdown.ts:835-837`).
   The read path also builds write-only context per block: `BlockRecord`, the
   `fingerprint` JSON, a sha256 digest, and `references`.
   The ~62 µs and ~2 KB per block are probably mostly this, but that has not
   been measured.
4. **The depth multiplier looks algorithmic.** `containsUnsupportedMarkup` walks
   the whole subtree at every nesting level (`:1352,1407`), and so does the
   per-block representability round trip. That is O(depth × nodes). A bottom-up
   `unsupported` flag set when the tag closes would remove the first; the second
   needs a decision (C1).
5. **Three caps are missing from the brief's list of seven:**
   - opaque readable text, 8 KiB per region and 16 KiB per note. It is clamped
     with an ellipsis (`readableOpaqueText`, `:1263`).
   - the read-only fallback's own 30,000 tokens, depth 64 and byte bound
     (`note-html-readonly-markdown.ts:4-6`). These also fail a preserved region's
     text silently (`:1270-1277`).
   - the time bound. The client waits `requestTimeoutMs + 2 s`
     (`socket-client.ts:87`).
6. **A worker miss falls back inline for a caller that did not negotiate a body**
   (`rpc-handler.ts:2470-2476`). At the new ceiling that inline path is a
   minute-long main-thread stall.

## 1. The unit of work

**Choice:** split the row into ordered spans of whole top-level blocks. Project
them as a sequential fold with explicit carried state, one span per job on the
existing worker. Accumulate the results on the main thread, and declare the body
once the last span is done.

- **The scan** finds top-level block boundaries and node counts without building
  nodes. It is `parseHtml`'s own tokenizer with a counting sink instead of a
  tree sink: one tokenizer, two sinks, so the boundaries cannot drift. It
  applies every tokenizer-level `fail`/`defer` rule, so a note that cannot be
  strictly parsed is known before any decode. The scan is resumable over byte
  ranges, with the open-tag stack as its state, so no scan job is unbounded
  either.
- **A span** is a run of consecutive top-level blocks whose scanned node count
  stays within a unit budget `N`, chosen so that one span costs a fixed time
  slice (target 100–250 ms; the value comes from C1). A single top-level block
  over `N` is a span on its own. That is the residual case (§5).
- **The fold state** is a small clone-safe record:
  - the opaque ordinal;
  - the text budget remaining;
  - the worst deferred fault;
  - the preserved-block and preserved-task-list counts;
  - the Markdown bytes so far;
  - whether every chunk so far can travel as a body.

  The decoder takes this record in and hands it back. The module-global
  `deferred` becomes per-call state, so two reads' spans can interleave in the
  worker without corrupting each other.
- **The whole-document decode is defined as the fold.** Both
  `decodeNoteDocumentNative` and the read path call the same step function: the
  write and preimage paths fold over all spans in one call, and the read path
  folds one span per job. That is what keeps minted tokens valid in a later
  decode. There is one implementation, so the two cannot disagree.
- **Interleaving costs nothing extra.** A read enqueues span k+1 only after span
  k returns, so any job that arrived in between runs first. The host's FIFO
  queue (`projection-worker.ts:307-357`) therefore already round-robins. A small
  read waits behind at most one span. No scheduler is needed.

**Why the alternatives lose:**

- **A streaming parser that emits Markdown as it walks.** The decisions that
  matter are non-local:
  - one fault anywhere sends the whole note to the fallback;
  - the worst fault decides the class;
  - a container becomes opaque if any descendant is unsupported;
  - the body length has to be declared before the first byte.

  A streaming emitter would have to buffer until those are known, which is the
  fold with finer granularity and a rewrite of two security-reviewed codecs.
  The fold reuses them unchanged, per span.
- **A resumable projection with a checkpoint the next request continues from.**
  Its only advantage is fitting a 10 s request. It costs:
  - plaintext partial output held across requests;
  - re-authorization and lock checks on every continuation;
  - a revision that can change mid-read;
  - eviction of abandoned state;
  - a client-visible `pending` or continuation state, which is a second
    protocol.

  The time problem is better solved by giving a negotiated read a longer
  deadline (§2). The protocol-2 client that negotiates is ours.
- **Making per-block work cheaper and staying single-pass.** This is necessary
  (C1), but it does not bound memory, which grows with blocks however fast each
  block is.

## 2. Assembly under the existing protocol

**No new frame.** The body is assembled from chunk results:

- Each span job returns its Markdown as a `Uint8Array`, transferred rather than
  cloned. The main thread keeps an ordered list of buffers and drops each string
  as it arrives.
- Each chunk is a run of whole blocks, and the chunks are joined with `"\n\n"`.
  The main thread writes the header, the blocks and the trailing `"\n"`.
- `canCarryMarkdownAsBody` is evaluated per chunk and combined with AND. A
  chunk boundary falls between blocks, so a surrogate pair cannot straddle it.
- After the last span, the main thread knows the total byte length and the
  outcome. It runs `fitsResponsePreflight` on the whole, as today, and then
  writes the header with the declared length. The buffers follow in order (a
  `writev`); there is no concatenation.

The projection is still complete before any header is written, and is still
withheld rather than truncated.

**A client that negotiates a body** sees the same header and declared body it
sees today. Two things change:

- The bound is higher. `RESPONSE_BODY_BYTES` becomes Notesnook's ceiling times
  the measured worst-case Markdown/data inflation (C1).
- It may wait longer. A negotiated read gets its own deadline. The daemon sets
  it from the scanned node count, capped at `T_max` (worst case at the ceiling,
  plus a margin). The client's IO timeout for an `accept` read is raised to
  match.

  That is a client-side setting, not a protocol change: nothing new is on the
  wire, and a client that keeps its old timeout simply gives up earlier.

**A client that negotiates nothing** still gets a single frame of at most 64 KiB.

- Small notes are unchanged.
- A large note answers `oversize`. That is now the true answer instead of the
  stored-row threshold's categorical one, which is #337's intended change.
- An opaque-heavy row whose Markdown fits now answers `ok`.

**Early exit for those reads**, to make the large case cheap: stop once the
strict Markdown so far exceeds the frame bound. This is exact only if no strict
failure can be found after the scan, because a late failure would switch the
note to the fallback, whose Markdown might fit.

- C2 must establish this: on the corpus and in fuzzing, zero notes pass the scan
  and then fail strictly. Every residual reason it finds becomes a scan-time
  check.
- If C2 cannot establish it, these reads run the full fold. That costs time, not
  correctness. The negotiated retry then pays the fold a second time.

**Body slot and request deadline:** a negotiated read holds the body slot for its
whole duration. Large writes are refused `busy` for that long (minutes at worst).
This is an existing property with a longer window, and it is stated here rather
than discovered later.

## 3. Invariants

**What replaces "one row under the permit".** Admission becomes two classes,
each with one permit, using primitives that already exist:

- **Negotiated reads are admitted by the body slot.** It is already process-wide
  and refuses a second reader `busy` immediately. A negotiated read does not
  also take the large-row gate. If it did, every non-negotiated first attempt
  would park behind a minute-long read and answer `unavailable` instead of
  `oversize`, and the client would never retry with a body.
- **Non-negotiated large reads keep `LargeRowGate`** unchanged: one permit,
  parking without the row, the second snapshot after a wait, release when the
  row shrinks. With early exit they hold it briefly.

The main-thread bound is therefore **two rows plus one body**. Each is a fixed
multiple of Notesnook's ceiling:

- a row is at most 2 bytes per UTF-16 unit;
- the body is at most the inflation factor times the ceiling.

That comes to tens of MB at the target, independent of block count.

**What stops N concurrent large reads each holding a working set.** Working sets
exist only inside the worker, and the worker runs one span at a time for the
whole process. So there is at most one span's working set (at most `N` nodes,
about 2 KB per node before C1) however many reads are in progress. Set
`resourceLimits.maxOldGenerationSizeMb` from `N`, not from the note.

Rows fetched before a read parks are still unbounded by the gate
(`large-row-gate.ts:10-15`). At the ceiling that is connections × row. M5 must
measure it against `MemoryMax`; it is not new.

**Other invariants:**

- **Policy before the slot.** Unchanged. The lock flag and the snapshot refusal
  are decided from metadata before any span job exists. A locked note never
  reaches the scanner.
- **Snapshot, authorization and lock re-checks.** Every span comes from the one
  snapshot's row, which is an immutable in-memory copy, so the reported revision
  is the body's revision, as today. **Recommendation:** add one metadata-only
  re-check before writing the header (revision, lock and authorization basis,
  via the `noteMetadata` port). A mismatch refuses exactly as a changed second
  snapshot does today. It is cheap, and it closes the window that a minute-long
  read opens: a note locked mid-read is answered `locked`.
- **Round-trip fidelity.** The per-block round trip already runs on every block.
  The whole-document round trip becomes a per-span round trip. C0 proves the two
  equivalent (no cross-block parse interaction under the `"\n\n"` join). If C0
  finds an interaction, the join rule is fixed in the codec before anything
  ships.
- **No content in logs, audit or errors.** The worker's audit vocabulary stays
  closed (`timeout | heap | crash`). Span offsets, node counts and span counts
  are derived from the content: they are kept off audit records and error
  envelopes, and appear only in process-local metrics with no note binding.
- **Worker miss.** For a negotiated read, a miss on any span makes the read
  `unavailable`, as today. For a non-negotiated read, an inline fallback is
  allowed only when the scanned node count fits an inline stall budget, set from
  M1. Above it, the answer is `unavailable`. That is an **owner decision**: it
  breaks today's "no new failure for non-negotiators" rule
  (`rpc-handler.ts:2471-2476`). The alternative is a stall of up to a minute
  when the worker dies on a ceiling-size note.

## 4. Where the caps go

The staging caps split into four groups:

- **Gone: caps 1 and 3** (envelope bytes `limit*8`; whole-document bytes).
  Replaced by the stored-row read threshold set to Notesnook's ceiling, checked
  once at the snapshot. Drop the `JSON.stringify` copy in `bounded`.
- **Gone on the read profile: caps 4–7.**
  - Cap 4, per block 65,536 and inline 8,192.
  - Cap 5's blocks 4,096 and list items 2,048.
  - Cap 6, serializer walk 200k and Markdown 4 MiB.
  - Cap 7's 30,000-node decoder walk.

  The codec takes a *profile*. Reads pass the unbounded profile; writes keep
  theirs. A read must not inherit write caps, and a write must not inherit a
  read's (matching the existing `RESPONSE_BODY_BYTES`/`REQUEST_BODY_BYTES`
  split). The unit node budget `N` replaces caps 5–7 as a scheduling quantity,
  never a refusal: a note over it is split, not refused.
- **Stays, with a new justification: cap 2's walk.** The envelope walk's 100k
  values / depth 80 is a shape guard on a two-field JS record. No Notesnook
  note gets near it, so it is not a content cap.
- **Needs a different justification: depth** (cap 5's 16, cap 7's 64, the
  fallback's 64). The parse uses an explicit stack, but decode, render and the
  Markdown parser recurse. Re-justify depth as stack safety, measured against
  the worker's `stackSizeMb`. A subtree deeper than that is preserved as an
  opaque region, not refused. Fix the O(depth × nodes) walk first (finding 4).
  **Owner:** what depth Notesnook itself produces or accepts.
- **Needs an owner decision: opaque readable text** (8 KiB per region, 16 KiB
  per note). It truncates the readable view of preserved regions, and it is
  part of the `references` tuple, so changing it changes every preimage. For the
  promise, per-region text should be the region's full rendering, with no total
  (the body carries it), and the fallback renderer that produces it needs the
  same span treatment. The change must apply to every decode at once, and edit
  preimages minted before it fail closed as stale.
- **Spans of its own: the read-only fallback** (30k tokens, 64 deep, its byte
  bound). The fallback renders the whole note. It gets its own scanner, because
  its tokenizer is more lenient and the strict scanner's boundaries cannot be
  trusted on a note that failed strict parsing. It gets the same join proof
  (C4).
- **The `mintText` retry: per block** (owner decision 6, accepted 2026-12-07;
  implemented in C4d-1). A note whose readable text pushes one container over
  its own byte cap keeps the text of every other block: only the top-level
  blocks that fail their own bounds are re-folded without text, at the opaque
  ordinals they already had, so no other block's tokens move. While C6's
  document-wide bounds still exist, a still-failing validation falls back to the
  whole-document retry, which is expected to become unreachable when those
  bounds go and must be revisited then. For a note whose retry outcome changes,
  an edit preimage minted by the old decoder fails closed
  (`context_references_mismatch`) until the note is re-read; the census found no
  such note. The C2 census set the size of the
  change: 190 notes at span budget 128, compared 187, equal 182, different 0,
  failed-after-scan 5 (refused-both 5), `retried` 0, scan-refused 3. About zero
  was right; the rule is still pinned by fixtures for the notes it will serve.
- **`RESPONSE_BODY_BYTES` / `LARGE_BODY_SLOT_BYTES`** are derived from the
  ceiling times the measured inflation, not from the stored-row threshold.

## 5. The ceiling on honesty

**The promise.** Any note whose stored row is within Notesnook's ceiling is
readable in full through a negotiated body read, within `T_max`. Memory is
bounded throughout:

- **Main thread:** two rows plus one body, a fixed multiple of the ceiling.
- **Worker:** one span.

There is no content cap below Notesnook's. The memory bound holds because what
grew with blocks (the working set) is per span, and what grows with bytes (the
row and the output) is bounded by the one limit the project intends, at a fixed
concurrency.

**What the bridge still refuses, and why:**

| Refusal | Answer | Justification |
|---|---|---|
| row above Notesnook's ceiling | `oversize` | not a note Notesnook accepts; the one intended content limit |
| a second concurrent negotiated read or large write | `busy` | existing body slot |
| locked, unauthorized, or a revision that moved | as today | policy |
| span death or timeout, breaker open | `unavailable` | supervision, never a content verdict |
| a read that exceeds `T_max` | `unavailable` | only if `T_max` is below the measured worst case — which would break the promise; C1's gate exists to prevent it |
| **until C7:** one top-level block whose node count exceeds what one span's heap can hold | `unavailable` | the one documented exception (see below) |

**The single-block exception.** A single giant list, table, callout, blockquote
or deep nest is one top-level block. Splitting between top-level blocks cannot
bound it.

C7 closes this by descending into containers:

- every container's Markdown composes from its children's Markdown (a line
  prefix, fences, an item numbering offset, or table rows as JSON array
  elements);
- the typed-versus-opaque decision for the container is made by a verdict-only
  first pass over its child spans, which costs 2× time but bounded memory.

C7 is last and gated on evidence because it is the most complex piece and only
single-container notes need it.

**Readable is not editable.** Preserved regions stay references. Whether their
readable text is complete is the opaque-text decision in §4.

## 6. Slices

Each slice has a gate that can fail. A failure stops the sequence for an owner
decision.

**C0 — prove the join (test-only, no `src` change).**
- **Serializer half:** for every fixture and random top-level partition, check
  that `serialize(doc)` equals `HEADER + "\n" + join(body(serialize(span)), "\n\n") + "\n"`,
  and that the round-trip verdicts agree.
- **Decoder half:** check that `decode(whole).blocks` equals the concatenation
  of the decodes of container-wrapped spans, modulo exactly the four carried
  items in finding 2.
- **Gate:** byte identity on all fixtures plus N random partitions per fuzzed
  document. Any difference not explained by the four carried items invalidates
  top-level spans. The fallback design is then one unit per note with a larger
  worker heap, which breaks the 1.7 GB constraint and goes back to the owner.

**C1 — measure the real per-node cost (`dist`-only harness, like M2).**
- Profile parse, decode, per-block round trip, context building, whole
  round trip and emit separately.
- Prototype a read profile that skips the write-only context and the duplicate
  whole-document round trip. Fix the O(depth²) walk.
- Record µs and bytes per node, worst-case Markdown/data inflation, and the
  ceiling worst-case total. These give `N`, `T_max` and `resourceLimits`.
- **Gate:** the owner accepts `T_max`, and the Hermes/MCP tool timeout is at or
  above it. If not, stop.

**C2 — the decoder as a fold.**
- One step function with explicit state; `deferred` stops being a module
  global; the per-block `mintText` retry; the codec profile parameter. Writes
  call the fold over all spans, so their behaviour is unchanged.
- The census gains an in-process comparison of the whole projection against the
  folded one. It returns counts only, and ships more buckets than the three
  this slice originally named: `equal`, `different` (with `wholeRefused` as its
  subset where the whole side refused), and `failed-after-scan` (with
  `refusedBoth` as its matching-reason subset), plus `retried` (accepted only
  after any `mintText` retry, per block or whole document), `scanRefused`,
  `notCompared` and the span budget. `scanRefused` and `notCompared` exist so
  the section partitions `total`; `refusedBoth` exists so the C2 early-exit gate
  is readable as `failed-after-scan - refusedBoth`. The operator surface is
  `nookctl notes edit-census [--span-tokens <1..30000>]`, default 128 tokens.
- **Gate:** every existing suite stays green, including the edit and preimage
  round trips. Live census by the operator: `different = 0` and
  `failed-after-scan - refusedBoth = 0`. A non-zero result blocks early exit
  (§2).

**C3 — the scanner.**
- The counting sink on the shared tokenizer, resumable over byte ranges,
  producing span boundaries and node counts.
- **Gate:** scanner boundaries and fault reasons match `parseHtml`'s on the
  corpus and in fuzzing. Scan memory is O(spans), measured.

**C4 — chunked projection in the worker.**
- Scan jobs, then span jobs, through the existing host. Results come back as
  transferred buffers. The strict and fallback outcomes are decided after the
  last span. The fallback is spanned by its own scanner.
- **Gate:** chunked equals whole on the corpus. M6, small-read p99 while a
  ceiling-size read runs, stays within baseline plus one span time. The
  locked/snapshot/authorization tests and the no-content-in-audit tests stay
  unchanged and green.

**C5 — protocol plumbing.**
- The body is written from the buffers. The negotiated-read deadline and the
  client IO timeout for `accept` reads. The body slot as the negotiated read's
  permit. The final metadata re-check. Early exit for non-negotiated reads,
  only if C2 allowed it. The inline-fallback stall budget, per the owner's
  decision.
- **Gate:** protocol-1 and non-`accept` protocol-2 frames are byte-identical to
  the whole-pass answer on the corpus. A block-dense note at the ceiling is
  readable end to end within `T_max`. M5 RSS under the worst concurrent mix
  stays under `MemoryMax`.

**C6 — the flip.**
- `STORED_CONTENT_READ_BYTES` goes to Notesnook's ceiling; the derived body
  bounds and `resourceLimits` are set; staging values are removed from the
  registry. `AGENTS.md` and §3.3 of the plan are updated.
- **Gate:** the M-series rerun on the flipped build. The host pin moves only
  after this passes.

**C7 — container descent (conditional).**
- **Gate to start:** the census distribution of the largest top-level block's
  node count, plus a synthetic single list and a single table at the ceiling.
  If they fit one span's heap, descent is not built, and the exception is
  recorded with its measured bound.
- **Gate to ship:** a ceiling-size single container is readable within `T_max`
  and the span heap.

## Needs measurement or an owner decision

1. **Notesnook's actual ceiling.** 11,794,672 is "the less conservative of two
   candidates". Pin the real value and its source.
2. **The Hermes/MCP tool-call timeout,** and whether a negotiated read may take
   `T_max` (C1).
3. **Inline fallback** for non-negotiated reads above the stall budget:
   `unavailable` versus a stall (§3).
4. **Opaque readable text:** full or clamped, and accepting that preimages
   go stale (§4).
5. **Depth:** what Notesnook produces, and whether "preserve beyond stack-safe
   depth" counts as readable (§4).
6. **Whether a per-block `mintText` retry is acceptable** — **accepted
   2026-12-07 (decision 6).** C2's census, 190 notes at span budget 128:
   compared 187, equal 182, different 0, failed-after-scan 5 (refused-both 5),
   `retried` 0, scan-refused 3. Per-block retry is implemented in C4d-1.
7. **Measurements still open:**
   - M3, transfer cost;
   - M5, RSS including rows in flight;
   - M6, p99;
   - Markdown/data inflation;
   - whether the depth-40 shape at the target is many nested blocks or one
     (which decides whether it is a C7 case).
8. **The final metadata re-check** before the header (§3): recommended, but it
   is a semantic tightening.

## Verification (per slice)

```bash
nix develop --offline --command just check
nix develop --offline --command just stage3-test
```

Measurements follow the M2 harness: caps lifted in `dist` only, `src` untouched
until the slice that changes it. Census runs are operator-run and return counts
only; no corpus content leaves the daemon.
