# Issue #337 — measurement pass (slice 4)

Status: **in progress.** M2 is recorded below and has changed the shape of the
flip. M1 and M3–M6 are not yet run. Nothing here changes a production value.

## How these were produced

The harness builds the tree, then lifts the staging caps **in `dist` only** so a
row at the target size can reach the decoder. `src/` is untouched, so no test and
no committed value moves.

```bash
bash /tmp/m337/prepare.sh                              # npm run build + lift caps in dist
node --max-old-space-size=8192 /tmp/m337/attrib.mjs    # parse vs serialize, block-dense
node --max-old-space-size=8192 /tmp/m337/oneblock.mjs  # parse vs serialize, one block
```

Node `22.23.4`. Target `11,794,672` bytes of the stored `data` string in UTF-8 —
the less conservative of the two candidates.

### The caps that sit below Notesnook's ceiling

Every one of these refuses a note that Notesnook itself accepts. They are listed
in the order a single read meets them, with the value in the current build:

| # | Cap | Value | Where |
|---|---|---|---|
| 1 | envelope bytes, `limit * 8` | ~2.1 MB | `note-document-native.ts:355` |
| 2 | decoder walk count / depth | 100,000 / 80 | `note-document-native.ts:754` |
| 3 | whole-document bytes | the read bound | `note-document-native.ts:336` |
| 4 | per-block / inline bytes | 65,536 / **8,192** | `size-limits.ts:391,393` |
| 5 | document blocks / depth / list items | **4,096 / 16 / 2,048** | `note-document.ts:292-298` |
| 6 | serializer walk / markdown bytes | 200,000 / 4 MiB | `note-document-markdown.ts` |
| 7 | decoder document walk | 30,000 nodes / 64 | `note-document-native.ts:758` |

Cap 4's 8 KiB inline bound refuses a single paragraph holding one long pasted
line. Cap 5's 4,096 blocks refuses a note of a few hundred pages even when every
block is tiny. Neither of those is a Notesnook limit.

## M1. Main-thread baseline at today's bound (262,144)

The deployed bound, measured on the main thread with the caps lifted. These are
the shapes a caller can already send today:

| shape | blocks | main-thread stall | worker | worker heap | outcome |
|---|---|---|---|---|---|
| many tiny blocks | 32,252 | **1,732 ms** | 1,686 ms | 114 MiB | `strict` |
| deep nesting, 40 levels | 10,240 | **6,218 ms** | 6,135 ms | 43 MiB | `strict` |

Two things follow. At the bound the service already permits, one read can block
the event loop for 1.7 s, and a deeply nested one for 6.2 s — which is the
justification for the worker regardless of what the ceiling becomes. And the
`monitorEventLoopDelay` figures recorded earlier in this pass (p99 ≈ 0) were
meaningless: a single synchronous call starves the loop, so the histogram
samples nothing. The call's own duration is the stall, and that is what this
table records.

## M2. Cost at the target size

Produced with the caps lifted, so these are the cost of the work rather than the
cost of refusing it.

| Shape | data | parse | serialize | total | markdown |
|---|---|---|---|---|---|
| one document block | 11.79 MB | 1,263 ms | 830 ms | **2.1 s** | 11.2 MiB |
| block-dense, 1 MiB | 1.05 MB | 3,246 ms | 1,975 ms | 5.2 s | 628 KiB |
| block-dense, 2 MiB | 2.10 MB | 6,019 ms | 3,636 ms | 9.7 s | 1.28 MiB |
| deep nesting, 40 levels | 11.79 MB | dominated | cheap | **~265 s** | — |

**Cost tracks node count, not bytes.** One 11.79 MB block costs 2.1 s; 81,000
small blocks in a 1 MiB note cost 5.2 s. Both stages scale linearly in block
count — doubling 1 MiB to 2 MiB exactly doubles both timings — at roughly
**62 µs per block** for parse and serialize together. Extrapolated to an
11.79 MB note of ~850,000 small blocks: about **53 seconds** of CPU. Linear, not
exponential, so it is a budget problem rather than an impossible one — but it is
five times a 10-second request.

Earlier in this pass I wrote that the block-dense shapes "did not finish". That
was wrong: those runs were being refused at validation and I was timing the
refusal path. With the caps lifted the work completes and scales linearly. The
correction is recorded here rather than quietly replaced.

### Depth ladder

Measured **before** the byte-accounting fix described in C1b; the "before" column
there is the same probe re-measured after it. Same generator at 40 levels of nesting, flat vs nested, parse and serialize split:

| data | depth 8 parse | depth 40 parse | depth 40 serialize |
|---|---|---|---|
| 32 KiB | 158 ms | 669 ms | 44 ms |
| 64 KiB | 293 ms | 1,416 ms | 82 ms |
| 128 KiB | 537 ms | 2,788 ms | 163 ms |
| 256 KiB | 1,021 ms | 5,760 ms | 343 ms |

Depth 40 costs about 22.5 ms/KiB against 4 ms/KiB at depth 8 — a 5× multiplier
on parse, and serialize stays cheap. Linear in size at fixed depth. At 11.79 MB
that extrapolates to roughly 265 s, which is why the full-size nested run did not
finish inside a 400-second cap.

Run-to-run variance on this machine is wide enough to matter: the same 256 KiB
depth-40 probe measured 5,760 ms here and 8,954 ms in the C1b session. C1b
re-measures the whole ladder — before, after, and with the check bypassed — in a
single session, and those ratios are the ones to quote.

### Memory

`heapUsed` while building the row and parsing it, one process, forced GC before
each measurement:

| shape | data | row | parsed document | total |
|---|---|---|---|---|
| flat | 256 KiB | 1 MiB | 40 MiB | **42 MiB** |
| flat | 512 KiB | 3 MiB | 89 MiB | **92 MiB** |
| depth 40 | 256 KiB | 8 MiB | 14 MiB | 22 MiB |
| depth 40 | 512 KiB | 10 MiB | 36 MiB | 46 MiB |

Memory also tracks node count: about **2 KB per block**, independent of the bytes
those blocks hold. At ~850,000 blocks that is roughly **1.7 GB for a single
read**, against a 4 GiB `MemoryMax` for the whole daemon.

## What this means for the flip

- The byte bound is not the binding constraint for block-heavy notes; **the node
  count is**. Raising `STORED_CONTENT_READ_BYTES` alone lifts caps 1–3 and leaves
  4–7 refusing the same notes.
- Caps 4 and 5 are what a real pasted document meets first, and both are far
  below anything Notesnook imposes.
- A note is only projectable inside a request budget when it is text-dense. A
  block-dense note at the byte ceiling needs a different execution strategy —
  chunking across jobs, an incremental serializer, or a resumable projection —
  none of which slice 5 currently contains.

**Memory is the second finding.** One flat 11.79 MB note needs about 41 MiB of
worker heap; the same bytes nested 40 deep needs 869 MiB. At 869 MiB a single
read is a large fraction of the daemon's 4 GiB `MemoryMax`, so the slot count and
the unit bound have to be sized together, and a `resourceLimits` cap that fits
the flat case will kill the nested one.

## C1. Where the time actually goes

Slice C1 asked whether the depth cost is inherent. It is not.

A CPU profile of the depth-40 parse at 256 KiB:

| share | function | file |
|---|---|---|
| 49.3% | `stableStringify` | `note-document.ts` |
| 21.6% | `visit` | `note-document-markdown.ts` |
| 4.1% | garbage collector | — |

`stableStringify` is the per-block byte check: `serialiseAndCapBlockBytes`
serializes the block and takes its length, and for a container — blockquote,
list, task list — that serialization covers the **whole subtree**. A node at
depth *d* is therefore serialized once for every ancestor, so a depth-40 note
re-serializes the same nodes about forty times. That is the shape of the
superlinear term.

Controlled experiment, per-block check made a no-op in `dist` only:

| depth | with the check | without | saved |
|---|---|---|---|
| 1 | 623 ms | 623 ms | 0% |
| 4 | 821 ms | 635 ms | 23% |
| 16 | 1,921 ms | 1,152 ms | 40% |
| 40 | 5,896 ms | 2,378 ms | **60%** |

So depth-40 loses 60% of its parse time to redundant canonical serialization.
Flat notes are barely affected, which is why the block ladder looked linear:
there the redundancy is one serialization per block.

Fixing it means computing each subtree's serialized size once, bottom-up, and
reusing it for the ancestor's bound instead of re-stringifying. That does not
by itself make a block-dense note at the ceiling fit a request — the flat cost
is real work — but it removes the depth cliff and takes the nested case from
unusable to merely slow.

## C0. The span-join rule

The whole design rests on one property: projecting ordered spans of whole
top-level blocks and joining them must reproduce the single-pass body exactly.
It holds, with a precise rule.

Each span serialized on its own emits the document header and ends with its own
trailing newline. Dropping the header and trimming each span's trailing
newlines, then joining the spans with no invented separator, reproduces the
whole-note body byte for byte. A naive blank-line join adds a newline per
boundary and is wrong.

Verified over 240 mixed top-level blocks — paragraphs, headings, lists,
blockquotes, fenced code, empty paragraphs — at five span sizes, with a
mutation check that restores the naive join and fails the test.

## C1b. Removing the redundant serialization

The per-block byte check now measures each object once. `serialiseAndCapBlockBytes`
used to build the block's canonical string and take its length, which for a
container meant re-building the whole subtree — once per ancestor. The length
is now composed bottom-up from the children's lengths plus fixed punctuation,
and cached per object identity for the duration of one validation, so the
result is byte-identical to the old string length while the total work is one
pass over the tree.

One session, one harness, one 256 KiB input, caps lifted in `dist` only, parse
only. `before` is the pre-change serialiser restored in `dist`; `check skipped`
is the same build with the byte check bypassed entirely, so it is the floor the
parse cannot go below:

| depth | nodes | before | after | check skipped | check cost, before | check cost, after |
|---|---|---|---|---|---|---|
| 1 | 14,335 | 987 ms | 862 ms | 733 ms | 254 ms | 129 ms |
| 2 | 12,688 | 1,086 ms | 690 ms | 629 ms | 457 ms | 61 ms |
| 4 | 11,621 | 997 ms | 846 ms | 734 ms | 263 ms | 112 ms |
| 8 | 10,999 | 1,308 ms | 1,151 ms | 929 ms | 379 ms | 222 ms |
| 16 | 10,660 | 2,457 ms | 1,621 ms | 1,444 ms | 1,013 ms | 177 ms |
| 32 | 10,495 | 6,499 ms | 2,656 ms | 2,404 ms | 4,095 ms | 252 ms |
| 40 | 10,456 | 8,954 ms | 3,432 ms | 2,820 ms | 6,134 ms | 612 ms |

Read the last two columns, not the totals. The check used to consume about 6.1 s
of a depth-40 parse; it now consumes about 0.6 s — roughly an order of magnitude
less. These are single runs, not medians: the same probe has varied by 50% between
sessions on this machine, and the after-column bounces between 61 and 612 ms
across the ladder. The direction is solid; the exact percentages are not.

What it did not remove is the depth curve itself. With the check bypassed
entirely — the floor row — the parse still rises from 733 ms at depth 1 to
2,820 ms at depth 40 over *fewer* nodes. Most of the remaining depth cost is
therefore outside the byte check, and it is not addressed by this change. The
chunked design is what handles it.

Flat, block-dense notes move less, because a leaf was already measured once per
block. Same session, parse and Markdown:

| size | parse before | parse after | serialize before | serialize after |
|---|---|---|---|---|
| 512 KiB | 2,390 ms | 1,743 ms | 1,469 ms | 844 ms |
| 1 MiB | 3,360 ms | 2,880 ms | 1,990 ms | 1,693 ms |
| 2 MiB | 6,756 ms | 5,603 ms | 4,173 ms | 3,365 ms |

Correctness is pinned by `tests/note-document-canonical-bytes.test.ts`. It
re-implements the replaced serialiser as the reference — including the same
Proxy-aware plain-record test — and checks both directions at a boundary placed
exactly on the cap and exactly one byte over it. The boundary is exercised with
multibyte text, emoji, a lone surrogate, a number field, a task list whose
booleans are asymmetric, an aliased node measured three times, and a nested
container whose length comes from an already-measured child.

That coverage is load-bearing rather than decorative: an implementation that
counts characters instead of UTF-8 bytes fails it, one that caches `total - 1`
fails it, one that swaps the widths of `true` and `false` fails it, and one that
drops a key's bytes fails it. The in-tree decoders never produce `NaN`, an
`undefined` array entry or a null-prototype object, but the validator accepts
unknown keys on most block types, so such values can reach the accounting and are
covered by a probe that carries them.

Consequence for the design: a flat note at the ceiling still costs about 2.8 ms
per KiB to parse and 1.65 ms per KiB to render as Markdown. At 11.79 MB — 11,518
KiB — that is roughly 32 s of parse and 19 s of Markdown against a 10 s request
budget. The chunked path is still required, and it still needs its own deadline.

## Still to run

- M1 (main-thread baseline at 262,144), M3 (transfer cost), M4 (residual
  main-thread cost), M5 (RSS peak), M6 (small-read p99 under load).
- Whether the ~62 µs per block can be reduced enough to fit a block-dense note at
  the ceiling inside a request budget, or whether it needs the chunking design.
