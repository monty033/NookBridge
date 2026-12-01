# Issue #337 — measurement pass (slice 4)

Status: **in progress.** M1 and M2 are recorded below. M3–M6 are not yet run.
Nothing in this document changes a production value; the numbers choose the
values that slice 5 will set.

## How these were produced

The harness builds the tree, then lifts the staging caps **in `dist` only** so a
row at the target size can reach the decoder. `src/` is untouched, so no test and
no committed value moves.

```bash
bash /tmp/m337/prepare.sh          # npm run build, then lift caps in dist
node --max-old-space-size=6144 /tmp/m337/run.mjs     # one shape per M_SHAPES
node --max-old-space-size=6144 /tmp/m337/scale.mjs   # block-count ladder
```

Node `22.23.4`. Target size `11,794,672` bytes of the stored `data` string in
UTF-8 — the less conservative of the two candidates.

The caps that had to be lifted to get any measurement at all are themselves
findings. In the order a single read meets them:

| # | Cap | Where | Fires at |
|---|---|---|---|
| 1 | envelope bytes, `limit * 8` | `note-document-native.ts:355` | ~2.1 MB |
| 2 | walk count `100_000`, depth `80` | `note-document-native.ts:754` | 100k values |
| 3 | whole-document bytes | `note-document-native.ts:336` | the read bound |
| 4 | validator bounds (incl. `DOCUMENT_BLOCK_BYTES`) | `note-document-native.ts:189` | per block |
| 5 | document walk `30_000` nodes, depth `64` | `note-document-native.ts:758` | 30k nodes |
| 6 | read-only fallback's own inline cap | `oversize_inline` | at the limit |

A note at Notesnook's ceiling meets all six. Every one of them is below
Notesnook's limit, and each is a separate refusal in the current build.

## M1. Main-thread baseline at today's bound (262,144)

Not yet recorded separately; the M2 table below carries the main-thread figure
for the same shapes at the target size, which is the harder case.

## M2. Worker at 11,794,672

Measured with all six caps lifted. "main" is `projectStoredContent` on the main
thread in the same process; "worker" is a real `worker_threads` worker running
the same function with no `resourceLimits`.

| Shape | data | main | worker | worker heap | outcome |
|---|---|---|---|---|---|
| one huge code block | 11.79 MB | 1,046 ms | 880 ms | 41 MiB | `unavailable` (`oversize_inline`) |
| deep nesting (40 levels) | 11.79 MB | 279 ms | 281 ms | 25 MiB | `unavailable` (`document_too_complex`) |
| many tiny blocks | 11.79 MB | > 300 s (did not finish) | — | — | — |
| escape-dense text | 11.79 MB | > 300 s (did not finish) | — | — | — |
| tables | 11.79 MB | > 420 s (did not finish) | — | — | — |
| opaque-heavy | 11.79 MB | > 600 s (did not finish) | — | — | — |

**The shape decides everything.** One 11.79 MB code block projects in under a
second. The same bytes as hundreds of thousands of small blocks does not finish.

### Block-count ladder (fixed shape, growing size)

| data | blocks | main-thread time | outcome |
|---|---|---|---|
| 32 KiB | 2,480 | 215 ms | `strict` |
| 64 KiB | 5,211 | 250 ms | `serializer_fallback` |
| 128 KiB | 10,620 | 483 ms | `unavailable` |
| 256 KiB | 20,703 | 905 ms | `unavailable` |
| 512 KiB | 40,868 | 1,892 ms | `unavailable` |
| 1 MiB | 81,198 | 3,667 ms | `unavailable` |
| 2 MiB | 157,439 | 13,985 ms | `unavailable` |

Cost is close to linear in block count up to about half a megabyte and turns
clearly superlinear after it: doubling from 1 MiB to 2 MiB costs 3.8×. Extending
the ladder to 11.79 MB — roughly 850,000 blocks — is not a matter of waiting a
little longer.

This is the finding that blocks slice 5 as currently scoped: **a note at
Notesnook's byte ceiling made of many small blocks cannot be projected inside a
10-second request budget, on the main thread or in the worker.** Moving it off
the main thread protects the event loop; it does not make the work finish.

## What this means for the flip

- Raising the byte bound alone is not enough: for the block-heavy shapes, the
  time to project, not the size, is the binding constraint.
- The 30,000-node cap and the 64-level depth cap are structural refusals that a
  large real note can exceed, so they cannot simply stay.
- Two shapes that hurt are the ones a person actually produces by pasting a long
  document into the editor, which is exactly the case #337 exists to stop
  refusing.

## Still to run

- M3 transfer cost, M4 residual main-thread cost, M5 RSS peak (one large read,
  32 concurrent, background small reads), M6 small-read p99 while one job runs.
- Whether the superlinear term is the parser or the Markdown serializer. Until
  that is known, the fix could be anywhere from a different serializer to
  chunking a document across jobs.
