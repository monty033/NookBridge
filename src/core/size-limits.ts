/**
 * Every named bound the bridge enforces, in one place — including the absolute
 * deadline for receiving a declared raw body.
 *
 * What this file is: the named definition site for the bounds the bridge
 * enforces on note content and on the wire, and the place a note-size change
 * has to start. What it is not: a complete inventory of every number compared
 * against a byte length in `src/`. Inline limits inside one function — a title
 * length check, a per-field ceiling — still exist and are not all listed here;
 * they are named below when they matter for note size.
 *
 * Most entries are independent conservative numbers, not consequences of one
 * another. `ADMISSION_ROW_BYTES` and `STORED_CONTENT_READ_BYTES` are both
 * written as plain numbers even though they are equal today: they are two
 * rules — what may be created, and what must still open — and the read side is
 * meant to be able to move first. Entries that do derive from one of them say
 * which: `PROJECTION_MARKDOWN_BYTES` is `RPC_RESPONSE_BYTES` permanently,
 * because a read without `accept` is bounded by the frame it has to fit;
 * `REQUEST_BODY_BYTES` follows admission and `RESPONSE_BODY_BYTES` is the read
 * transport bound, so each direction's wire sizing tracks its own rule.
 * `COMPOSITION_RELAY_BYTES` is the larger of the inbound cap and
 * admission, because a composed result's byte count is the caller's text for a
 * Markdown write but the produced row for a native one; `LARGE_BODY_SLOT_BYTES`
 * is the larger of the two wire directions, because the shared slot holds one
 * operation of either kind. One entry, `BODY_RECEIVE_TIMEOUT_MS`, is a deadline
 * rather than a byte cap, and lives here because it bounds the same exchange.
 *
 * Rules for this file:
 *
 *   - A *named* byte cap is defined here and imported; it is not written as a
 *     literal or derived from another table anywhere else in `src/`. The
 *     registry test enforces that for module constants and for the published
 *     limit tables by parsing the tree; it does not claim to catch every inline
 *     comparison, which is why the first paragraph says so.
 *   - Sizes stated in prose live here only. A module that repeats the number
 *     in a comment has two homes for it and will drift.
 *   - Each entry says what it actually bounds and where. A comment that
 *     describes a guarantee the code does not provide is worse than no
 *     comment, because the next reader will trust it.
 *
 * Count-based caps (blocks per document, inlines per block, search hits) are
 * not here. They are structural, not byte budgets, and they do not move with
 * the note-size work.
 */

/**
 * Largest buffer the write transport will hold for one note, in bytes.
 *
 * Owner ruling (the unbounded-write amendment): NookBridge imposes no
 * note-size limit stricter than Notesnook's own. The vendored
 * `@notesnook/core` 8.1.3 has no explicit note-size limit (`notes.add`,
 * `Content.add` and the title handling apply none; sync pushes whole rows in
 * 100-item batches with no 413 handling), so no content- or title-size bound
 * may refuse a write. What remains is the memory a process needs to move a
 * note at all: a buffer that must exist whole is sized so it is never the
 * binding limit for a note `nookd` can hold in memory.
 *
 * 256 MiB is the size chosen for this ruling: a whole request body, its
 * decoded string and one produced row all live at once, and a service that
 * holds a note must have room for several such buffers. It is a transport
 * ceiling, not a content rule: exceeding it is a memory refusal, never a
 * judgement about how large a note may be.
 */
export const WRITE_TRANSPORT_BYTES = 268_435_456;

// ---------------------------------------------------------------------------
// Transport frames and RPC request fields.
// ---------------------------------------------------------------------------

/**
 * Largest operator-socket frame, including its four-byte length prefix.
 *
 * This bounds one contiguous allocation the daemon reads off a connection, so
 * it is a memory bound, not a content bound. It is the inbound request cap
 * only: the operator response is still serialized as one RPC frame bounded by
 * {@link RPC_RESPONSE_BYTES}, because the operator surface has no negotiated
 * body path yet. The value stays where it was; raising it would widen the
 * inbound allocation without making one operator read return more.
 */
export const OPERATOR_FRAME_BYTES = 65_536;

/**
 * Largest `notes.*` / `notesnook_*` RPC frame, including its four-byte prefix.
 *
 * Enforced as the total frame size on read and as the declared payload on
 * write, which makes the effective payload four bytes tighter than the
 * operator socket's. Equal to `OPERATOR_FRAME_BYTES` today; kept separate
 * because the two surfaces may move independently.
 */
export const RPC_FRAME_BYTES = 65_536;

/**
 * Largest response the daemon will build for one request, and therefore the
 * frame every client of it has to accept — the MCP client bounds its own
 * response frame from this value.
 *
 * This is the single-frame read budget: it bounds the JSON a caller can pull
 * out in one reply frame. A note's projection is bounded through
 * `PROJECTION_MARKDOWN_BYTES`, which is this value. A read that carries
 * `accept` may send Markdown it can carry as a declared body under
 * `min(accept.bodyBytes, RESPONSE_BODY_BYTES)` instead, with only its header in
 * this frame; Markdown a body cannot carry is still bounded and answered by
 * this frame, exactly as the read without `accept` is.
 */
export const RPC_RESPONSE_BYTES = 65_536;

/**
 * Largest Markdown projection produced for a note read without `accept` — the
 * projection a single-frame reply carries inline.
 *
 * Derived, and equal to `RPC_RESPONSE_BYTES` by definition: a read that carries
 * no `accept` is bounded by the frame it has to fit. It is not a value that
 * could drift from the frame, and a body-framed read does not raise it — that
 * read is bounded by `min(accept.bodyBytes, RESPONSE_BODY_BYTES)` instead. This
 * value still applies to Markdown a declared body cannot carry: a lone
 * surrogate, or a disallowed control character. Both go back to the bound the
 * same read without `accept` would get, answered inline or refused by the
 * serializer exactly as that read is.
 */
export const PROJECTION_MARKDOWN_BYTES = RPC_RESPONSE_BYTES;

/**
 * Content cap for a request that travels as one inline frame.
 *
 * This is a framing number, not a note-size limit. It must stay well below
 * `RPC_FRAME_BYTES`, and content above it is not refused by the bridge: it
 * travels through the protocol-2 declared-body path, whose bound is
 * `REQUEST_BODY_BYTES`. It remains the daemon's inline grammar so a frame
 * cannot carry a body field larger than the frame it has to fit.
 *
 * The arithmetic that makes this number safe: text content is the worst case
 * because JSON escaping of newlines, quotes and backslashes doubles it, so a
 * full body of this size costs at most twice this value on the wire. The rest
 * of the envelope — id, revision, title and notebook id plus sixteen tags — is
 * bounded at a little over 5 KiB by the schema. Together that has to fit one
 * frame: `2 x RPC_CONTENT_BYTES + envelope <= RPC_FRAME_BYTES`, which the
 * registry test asserts, so raising this value without raising the frame fails
 * a test rather than producing notes that can never be written.
 *
 * Owner ruling (the unbounded-write amendment): NookBridge imposes no
 * note-size limit stricter than Notesnook's own, and Notesnook has none. The
 * MCP write schemas and validators therefore do not apply this value to note
 * content; only the daemon's single-frame grammar does, and a larger write
 * takes the body path.
 */
export const RPC_CONTENT_BYTES = 27_000;

/**
 * Largest search query the RPC surface accepts.
 *
 * Also applied as a generic byte cap to `path`, `notebookPath` and diagnostic
 * path values, so this one entry serves two purposes and cannot move for one
 * without the other. Splitting them is a wire change, not a rename.
 */
export const RPC_QUERY_BYTES = 512;

/**
 * Largest note title on the RPC surface, in bytes.
 *
 * Pure framing: a title travels inside the frame that carries it, so the only
 * bound it can have is that frame. Notesnook has no title cap, and a title over
 * the old 256-byte value made a writable note unreadable or invisible to list
 * and search, which the owner's ruling forbids. The request frame bounds a
 * selector; the response frame (or a body read's header frame) bounds a
 * returned title.
 *
 * Also the bound the MCP layer applies to the same title, on both the server
 * and the client — the client has to accept what the daemon may send. It is
 * not the bound on a title inside a note's own body: that is
 * `DOCUMENT_TASK_TITLE_BYTES`.
 */
export const RPC_TITLE_BYTES = RPC_FRAME_BYTES;

/**
 * Largest title on a task-list block inside a note body, in bytes.
 *
 * A body field, not a note title: the owner ruling puts it at the write
 * transport ceiling so it never refuses content Notesnook would accept.
 */
export const DOCUMENT_TASK_TITLE_BYTES = WRITE_TRANSPORT_BYTES;

/**
 * Largest id or handle on the RPC surface, in bytes.
 *
 * Not the revision bound: a revision token is shape-checked on this surface,
 * and where a length is applied it is `RPC_REVISION_BYTES`.
 */
export const RPC_IDENTIFIER_BYTES = 256;

/** Largest revision token the RPC surface length-checks, in bytes. */
export const RPC_REVISION_BYTES = 64;

/**
 * Largest MCP stdio message the bounded JSON-RPC decoder accepts.
 *
 * Scoped honestly: the decoder it bounds is the diagnostics and test path. The
 * production MCP transport is the SDK's `StdioServerTransport`, whose read
 * buffer is configured from {@link MCP_STDIO_MAX_BUFFER_BYTES} by `nook-mcp`.
 *
 * One entry bounds both a buffer holding N newline-delimited messages and a
 * single message within it, because the decoder applies it to each. It bounds
 * the diagnostics/test decoder only; the production stdio transport is
 * bounded by `MCP_STDIO_MAX_BUFFER_BYTES`. Left at its base value so the
 * read-bound branch owns any change to it.
 */
export const MCP_MESSAGE_BYTES = 65_536;

/**
 * Read-buffer bound for the proxy's stdio transport (OD9).
 *
 * The SDK's `StdioServerTransport` defaults to 10 MiB and, on overflow, emits an
 * error and closes the session rather than refusing one call. The proxy is a
 * local stdio process, so the allocation is bounded by this named cap, and
 * raising it above the largest request the write surface can assemble keeps a
 * legal call from killing the session. It does not bound the MCP client's own
 * buffer, which is outside this repository.
 *
 * The owner ruling puts this at the write transport ceiling: it must never be
 * the binding limit for a note the daemon can hold.
 */
export const MCP_STDIO_MAX_BUFFER_BYTES = 268_435_456;

/**
 * Markdown size at or below which `notesnook_get_note` keeps its historical
 * whole-note answer (OD6).
 *
 * Above it the answer is paged. This is a result-shape threshold, not a read
 * bound: the daemon's read bound is {@link STORED_CONTENT_READ_BYTES}.
 */
export const MCP_PAGING_THRESHOLD_BYTES = 65_536;

/**
 * Largest Markdown payload one page carries, in UTF-8 bytes (OD6).
 *
 * Pages are cut at Markdown block boundaries and packed greedily under this
 * bound; a single block larger than it is split by lines and then by UTF-8-safe
 * character slices.
 */
export const MCP_PAGE_BYTES = 32_768;

/**
 * Largest number of outline entries one paged answer returns (OD6).
 *
 * Headings past it stay reachable by global page number; the answer carries the
 * total and a truncation flag.
 */
export const MCP_OUTLINE_MAX_ENTRIES = 256;

/**
 * Total Markdown bytes the proxy's in-memory note cache may hold.
 *
 * OD7 bound: the 256 MiB transport bound plus 8 MiB, so one maximum-size body
 * and its outline and page indexes fit together (both indexes are charged
 * inside the same budget), across at most 8 notes.
 */
export const MCP_CACHE_TOTAL_BYTES = 276_824_064;

/** Largest number of notes the proxy's in-memory cache may hold (OD7). */
export const MCP_CACHE_MAX_ENTRIES = 8;

/** Idle lifetime of one cache entry, refreshed on access, in milliseconds (OD7). */
export const MCP_CACHE_IDLE_TTL_MS = 600_000;

/** Absolute lifetime of one cache entry from fetch, regardless of access (OD7). */
export const MCP_CACHE_ABSOLUTE_TTL_MS = 3_600_000;

/**
 * Byte charged per stored page-index entry in the MCP note cache.
 *
 * Accounting, not a cap: a page span holds two offsets, and the charge keeps the
 * index inside the cache's byte budget rather than pretending it is free.
 */
export const MCP_PAGE_INDEX_ENTRY_CHARGE_BYTES = 16;

/**
 * Byte charged per stored outline entry in the MCP note cache.
 *
 * Accounting, not a cap: the entry's numbers plus its slice of heading title,
 * charged inside the same 64 MiB budget as the Markdown.
 */
export const MCP_OUTLINE_ENTRY_CHARGE_BYTES = 48;

/** Server-suggested interval between `preparing` polls, in milliseconds (N10). */
export const MCP_PREPARING_POLL_AFTER_MS = 2_000;

/** Largest number of background note fetches the proxy runs at once. */
export const MCP_PREPARING_MAX_CONCURRENT_FETCHES = 2;

/**
 * Largest number of distinct-selector fetches that may wait behind the running
 * ones. A new selector beyond this answers categorically instead of growing
 * the queue without bound.
 */
export const MCP_PREPARING_MAX_QUEUED_FETCHES = 16;

/**
 * Largest search query the MCP layer will forward.
 *
 * Mirrors `RPC_QUERY_BYTES` so the MCP layer cannot accept a query the daemon
 * would reject; kept separate because the two are enforced in different
 * processes.
 */
export const MCP_QUERY_BYTES = 512;

// ---------------------------------------------------------------------------
// Stored content and documents.
// ---------------------------------------------------------------------------

/**
 * Largest stored content the write contract accepts from a caller.
 *
 * The owner ruling removed the note-size rule this entry used to be: it is
 * the transport ceiling (`WRITE_TRANSPORT_BYTES`), not a limit on how large a
 * note may be. The contract still refuses an empty body and content it cannot
 * represent, but not one for being large.
 */
export const STORED_CONTENT_BYTES = WRITE_TRANSPORT_BYTES;

/**
 * Largest stored content the read transport is sized for, in bytes.
 *
 * A transport and body buffer, not a content rule: the owner's ruling is that
 * NookBridge imposes no note-size limit stricter than Notesnook's own, and
 * Notesnook has no explicit note-size limit. The value bounds the buffers that
 * must exist to carry a note (the MCP stdio read buffer, the single body slot,
 * the socket client's response accumulation), so a note above it is a transport
 * question, not a refusal this number is allowed to make.
 *
 * The single-frame response (`RPC_RESPONSE_BYTES`) is still the bound for a
 * caller that does not negotiate a body: that is framing, not a content limit.
 * A caller that negotiates one may receive up to `RESPONSE_BODY_BYTES`.
 */
export const STORED_CONTENT_READ_BYTES = 268_435_456;

/**
 * Largest produced row the write path will hold, in bytes.
 *
 * Owner ruling (the unbounded-write amendment): the admission rule that used
 * to refuse a produced row against this value is removed. A produced row must
 * exist whole in memory (an append rewrites the whole row), so this remains as
 * the write transport's memory ceiling, equal to `WRITE_TRANSPORT_BYTES`; it
 * is not a limit on how large a note may be, and nothing refuses a write
 * against it. `REQUEST_BODY_BYTES` is sized from it.
 */
export const ADMISSION_ROW_BYTES = WRITE_TRANSPORT_BYTES;

/**
 * Largest serialized Notesnook content row the current server accepts, in
 * UTF-8 bytes of the sync collector's `JSON.stringify(row)` form (P).
 *
 * Derivation: the collector deletes `synced`, tombstones a `localOnly` row,
 * and otherwise stringifies the row, encrypts the result with one-shot
 * xchacha20poly1305 (+16-byte tag) and base64url-encodes it without padding.
 * The current server's `SyncItemValidator.MaxCipherBytes` (notesnook-sync-server
 * `279adb40`) rejects a cipher longer than 16 MiB − 64 KiB = 16,711,680
 * characters, so base64url(P + 16) ≤ 16,711,680, whose largest solution is
 * P = 12,533,744 (P + 16 = 12,533,760 bytes encodes to exactly 16,711,680
 * characters; one byte more needs 16,711,682). The old server's 15 MiB
 * plaintext check and the Mongo 16 MiB document limit are both looser, so
 * this one number is safe against either server generation.
 *
 * A write is never refused for exceeding it: the adapter measures the
 * produced row's P and, when P is larger, adds the optional categorical
 * `syncWarning: "may_exceed_sync_limit"` to the successful result. The guard
 * and admission entries below are published registry/compatibility values;
 * no production path uses them as an active write or accounting input.
 */
export const NOTESNOOK_ROW_BYTES = 12_533_744;

/**
 * Guard subtracted from {@link NOTESNOOK_ROW_BYTES} for the historical
 * admission value retained below.
 *
 * The cipher-length check itself is deterministic in P and needs no margin;
 * this guard covers field-set drift only — plugin-shaped boolean forms,
 * optional-field presence in an admission replica, a future core column,
 * timestamp digit width. It does not cover codec growth between the
 * measured form and the stored form (admission measures the stored form)
 * or a reconstruction error the replica makes by construction (see the
 * adapter's admission replica). Published compatibility value only; no
 * production caller reads it and writes no longer refuse against it.
 */
export const NOTESNOOK_ROW_GUARD_BYTES = 4_096;

/**
 * Historical P admission value: the server ceiling minus
 * {@link NOTESNOOK_ROW_GUARD_BYTES}.
 *
 * Published compatibility/registry entry only; no production path reads it
 * (coordinator accounting uses each marker's recorded P with
 * `LEGACY_SYNC_ROW_CHARGE_BYTES` for legacy markers). The sync warning
 * compares P with {@link NOTESNOOK_ROW_BYTES} exactly.
 */
export const NOTESNOOK_ROW_ADMISSION_BYTES = NOTESNOOK_ROW_BYTES - NOTESNOOK_ROW_GUARD_BYTES;

/**
 * Largest total pending P, summed per note at its latest P, used by the
 * coordinator's batch-jam guard layer 2 (no production write path calls
 * that check today; retained for tests and compatibility).
 *
 * Derivation from the push message limit. Core collects unsynced rows 100
 * per `PushItems` message per collection, and the server caps one message
 * at 100 MiB = 104,857,600 bytes. Seven near-ceiling rows jam a batch
 * (7 × 16,710,219 cipher chars ≈ 117 MB at the admission bound), so the
 * pending total — not just the single row — must be bounded. Reserve
 * 10 MiB of the message for envelope overhead and rows this bridge did not
 * write, leaving a 90 MiB cipher budget (94,371,840 chars). A cipher is
 * base64url(P + 16), about 4/3 × P, so the P budget is 90 MiB × 3/4 =
 * 67.5 MiB, rounded down to 64 MiB (67,108,864) for per-row base64
 * rounding and tag bytes. At that budget the worst pending cipher sum is
 * about (4/3) × (67,108,864 + 64×16) ≈ 89.5M chars — inside both the
 * 90 MiB cipher budget and the 100 MiB message limit. At the historical
 * admission bound five rows fit (5 × 12,529,648 = 62,648,240 ≤ budget; a
 * sixth exceeds it); at 4 MiB rows exactly sixteen fit (16 × 4,194,304 =
 * budget).
 */
export const SYNC_ROW_PENDING_BUDGET_BYTES = 67_108_864;

/**
 * Fixed charge for a pending marker with no recorded P (legacy markers,
 * intents, placeholders, deletes): the coordinator's conservative stand-in
 * until the row's true P is recorded or the marker drains.
 *
 * Deliberately its own number, not derived from `ADMISSION_ROW_BYTES`:
 * that bound rises in later ceiling steps, and a legacy charge rising with
 * it would misreport old markers. This value was the admission bound when
 * pre-budget markers were produced and stays fixed as that bound moves.
 */
export const LEGACY_SYNC_ROW_CHARGE_BYTES = 262_144;

/**
 * Largest `contentBytes` the write composition will relay back to a caller.
 *
 * A result's byte count is not one quantity. For a Markdown create or update it
 * is the caller's text, bounded by the inbound `STORED_CONTENT_BYTES`; a native
 * update reports the row the path produced, bounded by `ADMISSION_ROW_BYTES`; an
 * append reports the fragment size, bounded by `FRAGMENT_BYTES`, which is far
 * below either.
 * The relay guard has to cover both, so it is the larger of the two rather than
 * either rule alone — otherwise a Markdown write whose text shrinks on encoding
 * could commit and then be reported as a failure, inviting a retry that
 * duplicates the note. It lives here, not in the composition, because every
 * byte cap in the bridge is declared in this registry and the composition is not
 * allowed a second definition site.
 */
export const COMPOSITION_RELAY_BYTES = Math.max(STORED_CONTENT_BYTES, ADMISSION_ROW_BYTES);

/**
 * Largest declared raw body a caller may send with a request.
 *
 * The write transport ceiling: a note body up to `WRITE_TRANSPORT_BYTES` is
 * carried by the protocol-2 body path, and a declaration above it is refused
 * before any buffer is allocated. Not a note-size rule (see
 * `WRITE_TRANSPORT_BYTES`); a body over it is refused, never truncated.
 *
 * This is the inbound direction only. The reply direction has its own entry
 * below so a reader can be widened without widening what a writer may send.
 */
export const REQUEST_BODY_BYTES = WRITE_TRANSPORT_BYTES;

/**
 * Largest declared raw body the daemon may send back for one read.
 *
 * A transport and body buffer, not a content rule: it is the size of the one
 * shared assembly buffer and of the MCP client's response accumulation, and it
 * is the same 256 MiB as {@link STORED_CONTENT_READ_BYTES} because a buffer
 * that can receive a note must be able to send the same note back. For a note
 * read that carries `accept`, Markdown the body path can carry is bounded by
 * `min(accept.bodyBytes, RESPONSE_BODY_BYTES)` and then travels as a declared
 * response body of at most this many bytes. Markdown a body cannot carry, and
 * every read without `accept`, is bounded by {@link PROJECTION_MARKDOWN_BYTES}.
 */
export const RESPONSE_BODY_BYTES = 268_435_456;

/**
 * Largest raw body the one shared body slot will hold at a time.
 *
 * The slot is process-wide and holds one operation of either direction, so its
 * ceiling is whichever direction can carry more. Declared here rather than
 * computed in the budget, because a cap defined at the point of use is a second
 * definition site and the registry scanner does not see an inline comparison.
 */
export const LARGE_BODY_SLOT_BYTES = Math.max(REQUEST_BODY_BYTES, RESPONSE_BODY_BYTES);

/**
 * Stored row size above which a read's projection is handed to the worker.
 *
 * This entry routes; it never refuses, so it is not a content limit. It answers
 * one question — is this row worth the handover? — and is the value slice 2
 * measured: below it the copy to the worker costs more than the projection.
 *
 * Counted in UTF-16 code units of the stored `data` field, hence `_CHARS`: a row
 * of this many code units can be about three times as many UTF-8 bytes.
 */
export const WORKER_ROUTING_CHARS = 32_768;

/**
 * Stored `data` bytes up to which the structured decoder is attempted.
 *
 * Routing, never refusal: above it the projection goes straight to the
 * streaming fallback, which returns the whole note in linear time and bounded
 * memory. 4 MiB is the largest size the structured path was measured at; the
 * owner's ruling removed the refusal that used to sit at that size, and this
 * keeps the measured envelope rather than pretending an unmeasured one.
 */
export const STRUCTURED_PROJECTION_BYTES = 4_194_304;

/**
 * Stored `data` bytes up to which the tree-building fallback is attempted.
 *
 * Routing, never refusal: the tree renderer is richer but holds one object per
 * element, so above this the streaming renderer is used instead. Both return
 * the note; only the detail of the Markdown differs.
 */
export const TREE_FALLBACK_BYTES = 8_388_608;

/**
 * Scanner-token budget for one span job of a chunked negotiated read.
 *
 * A scheduling quantity, never a refusal: a top-level block over the budget is a
 * span of its own, so the budget bounds ordinary spans' working sets without
 * bounding what a note may contain. At 128 tokens a span is roughly 13–40
 * ordinary blocks (the edit census's default budget, which now reads this same
 * entry instead of restating the number).
 *
 * The chunked route sits at {@link WORKER_ROUTING_CHARS} (32,768 code units),
 * so every row above it exercises the chunked path whatever its size.
 */
export const CHUNKED_SPAN_TOKENS = 128;

/**
 * Base wall-clock budget for one negotiated chunked read, in milliseconds,
 * before the per-size allowance.
 *
 * The effective deadline scales with the row: a read of `bytes` stored bytes
 * gets `chunkedReadDeadlineMs(bytes)` = this base plus
 * {@link READ_DEADLINE_PER_MIB_MS} per MiB, because decode cost is roughly
 * linear in the note. Callers still clamp the value they pass to the time left
 * before the daemon's request timeout.
 */
export const CHUNKED_READ_DEADLINE_MS = 30_000;

/**
 * Milliseconds added to a read time budget per MiB of stored content.
 *
 * The measured structured-decode cost of the worst shape (many tiny blocks) is
 * about 10 s/MiB; a budget that did not scale would make every note above a
 * few MiB answer `unavailable` for being big, which the owner's ruling
 * forbids. The streaming fallback is far faster than this; the allowance exists
 * so the structured path gets a fair chance at any size.
 */
export const READ_DEADLINE_PER_MIB_MS = 20_000;

/**
 * The size-scaled whole-read budget for a row of `bytes` stored bytes.
 *
 * A non-finite or non-positive size is the base budget: a caller that does not
 * know the size gets no allowance rather than an unbounded one.
 */
export function chunkedReadDeadlineMs(bytes: number): number {
  const mib = Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes / 1_048_576) : 0;
  return CHUNKED_READ_DEADLINE_MS + mib * READ_DEADLINE_PER_MIB_MS;
}

/** Base budget for one whole-job projection, in milliseconds. */
export const PROJECTION_JOB_BASE_MS = 8_000;

/**
 * The size-scaled budget for one whole-job projection of `bytes` stored bytes.
 * Same linear cost model as {@link chunkedReadDeadlineMs}; the base covers a
 * small row's fixed work.
 */
export function projectionJobTimeoutMs(bytes: number): number {
  const mib = Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes / 1_048_576) : 0;
  return PROJECTION_JOB_BASE_MS + mib * READ_DEADLINE_PER_MIB_MS;
}

/**
 * Base request timeout for a negotiated `notes.get` (one that carried
 * `accept`), in milliseconds.
 *
 * The server applies `negotiatedReadTimeoutMs(bodyBytes)` only to a
 * `notes.get` that offered to accept a body, as
 * `max(configured requestTimeoutMs, that value)`: a configured bound below it
 * does not bound a negotiated read, and a larger configured bound is never
 * overridden down. Every other request keeps
 * `SERVICE_ABUSE_BOUNDS.requestTimeoutMs` exactly. It needs no abuse-bounds
 * schema field: the server derives it where the accept offer is already known,
 * before the request race is armed.
 */
export const NEGOTIATED_READ_REQUEST_TIMEOUT_MS = 42_000;

/**
 * The request timeout a negotiated read gets for a body of `bodyBytes`:
 * the size-scaled chunked budget plus the same allowance again for the
 * whole-job fallback a strict refusal may run, on top of the base.
 */
export function negotiatedReadTimeoutMs(bodyBytes: number): number {
  return (
    NEGOTIATED_READ_REQUEST_TIMEOUT_MS +
    2 * (chunkedReadDeadlineMs(bodyBytes) - CHUNKED_READ_DEADLINE_MS)
  );
}

/**
 * Whole-request deadline the proxy's socket client uses for a read whose body
 * may reach `bodyBytes`, in milliseconds.
 *
 * A negotiated `notes.get` may legitimately run for
 * `negotiatedReadTimeoutMs(bodyBytes)` daemon-side, so a shorter client
 * deadline would abandon reads the daemon is still answering. Two seconds of
 * margin keep the client from racing the daemon's own reply.
 */
export function mcpSocketIoTimeoutMs(bodyBytes: number): number {
  return negotiatedReadTimeoutMs(bodyBytes) + 2_000;
}

/** The socket deadline for an ordinary call; a note read extends its own. */
export const MCP_SOCKET_IO_TIMEOUT_MS = NEGOTIATED_READ_REQUEST_TIMEOUT_MS + 2_000;

/**
 * Lifetime of one preparing handle, in milliseconds, anchored at fetch start
 * (enqueue time for a queued fetch).
 *
 * It covers the longest internal fetch envelope plus the life of the cache entry
 * a ready handle serves from: once that entry is evicted or expires, the handle
 * answers `expired`.
 */
export const MCP_PREPARING_HANDLE_TTL_MS =
  mcpSocketIoTimeoutMs(RESPONSE_BODY_BYTES) + MCP_CACHE_ABSOLUTE_TTL_MS;

/**
 * Stored-row size above which an operator write holds its observed preimage
 * under the large-row path, in bytes.
 *
 * No longer a read bound: the read path projects every row and lets the
 * single-frame response bound decide what fits, because refusing a note by
 * its size was the owner's ruling's target. The remaining use is the write
 * path's preimage check, which is not this change's surface.
 */
export const NON_NEGOTIATED_ROW_BYTES = 262_144;

/**
 * V8 old-generation heap cap for the one projection worker, in MiB.
 *
 * The worker is a second V8 isolate inside a service capped by a cgroup
 * (`MemoryMax=4G`). Node's default old space per isolate is ~4 GiB — measured
 * at 4,144 MiB of `heap_size_limit` — which already exceeds that cgroup, so
 * without this cap a runaway decode grows until the kernel OOM-kills the whole
 * daemon instead of the worker dying alone as a `heap` worker death (which the
 * host already classifies and the breaker already counts).
 *
 * Sized from the transport bound, not from a note ceiling. A 256 MiB note
 * travels to the worker as a structured-cloned string (up to 256 MiB for
 * ASCII, 512 MiB for UTF-16), and the streaming fallback's Markdown output is
 * of the same order again; the structured path's tree can be several times
 * the input. 2 GiB covers a maximum-size note through the streaming path with
 * room for the structured path's worse constant, and stays under the
 * daemon's 4 GiB cgroup together with the main thread's own copy.
 */
export const PROJECTION_WORKER_OLD_GENERATION_MB = 2_048;

/** V8 young-generation heap cap for the one projection worker, in MiB. */
export const PROJECTION_WORKER_YOUNG_GENERATION_MB = 64;

/**
 * Stack cap for the one projection worker, in MiB.
 *
 * The decoder, renderer and Markdown parser recurse, so this is the stack
 * safety bound the design reasons about. Default worker stacks are 4 MiB;
 * 8 MiB covers the deepest shapes the read path admits with room to spare.
 */
export const PROJECTION_WORKER_STACK_MB = 8;

/**
 * Stored row size above which one read at a time may hold its row on the main
 * thread.
 *
 * A different question from {@link WORKER_ROUTING_CHARS}, and deliberately a
 * separate number: routing asks whether to hand a row over, this asks whether a
 * row that must be projected here is large enough to be worth serialising. A row
 * over this budget takes the process-wide large row slot; a row at or under it
 * takes no permit, because it is the size the main thread is proven to project
 * and a permit would cost more than it bounds. Being under this budget says
 * nothing about routing: such a row is still a worker job if it is over
 * `WORKER_ROUTING_CHARS`.
 *
 * Counted in UTF-16 code units of the stored `data` field. It matched
 * `STORED_CONTENT_READ_BYTES` at the 1 MiB step by coincidence of the same
 * fixture set, not by construction: the read bound has now moved to 4 MiB
 * while this budget stays where the main thread is known to cope.
 *
 * Active since the 1 MiB first step: a negotiated row over 262,144 code
 * units is held under the large-row slot while it is projected in the
 * worker, so at most one such row is held on this thread at a time.
 */
export const MAIN_THREAD_ROW_CHARS = 262_144;

/**
 * Absolute deadline for receiving a declared raw body, in milliseconds.
 *
 * This is not an idle-between-chunks timeout: a peer cannot extend a body
 * exchange indefinitely by continuing to send small chunks.
 *
 * The daemon exposes this as the default `bodyReceiveTimeoutMs` service abuse
 * bound and enforces it from body admission until all declared bytes arrive.
 * The same deadline bounds sending a declared response body: from the header
 * write until the last body byte has been handed to the socket.
 *
 * This is the base of a size-scaled deadline ({@link scaleDeadlineForBytes}),
 * not the whole of one: owner ruling, a time bound must never refuse a valid
 * write merely for being large, so the effective deadline grows with the
 * declared byte count.
 */
export const BODY_RECEIVE_TIMEOUT_MS = 30_000;

/**
 * Transfer rate floor used to scale a deadline with the bytes an exchange
 * carries, in bytes per millisecond (1 MiB/s).
 *
 * The owner ruling allows time bounds but requires them to scale with size.
 * The floor is deliberately slow: it is the rate below which a local
 * Unix-socket exchange would itself be broken, so a deadline of
 * `base + bytes / floor` cannot refuse a transfer that is merely large. It
 * bounds only a peer that has stopped making progress at that rate.
 */
export const SIZE_SCALED_DEADLINE_BYTES_PER_MS = 1_024;

/**
 * Processing rate floor for a deadline that covers document work rather than
 * transfer, in bytes per millisecond (256 B/ms).
 *
 * Decoding, projecting and re-encoding a stored row is much slower per byte
 * than moving it over a Unix socket. Measured through the real daemon and
 * real core: a 1 MiB update blocks ~9 s (paragraphs) or ~4 s (tiny blocks),
 * an 8 MiB update ~34-37 s, and a 32 MiB update ~145 s. That is about
 * 220 B/ms at 32 MiB, so this floor (128 B/ms) leaves roughly 2x headroom:
 * the deadline cannot be what refuses a write that would finish.
 */
export const SIZE_SCALED_PROCESSING_BYTES_PER_MS = 128;

/**
 * Scale a deadline by the number of bytes one exchange carries.
 *
 * `base` is the configured bound; the result is `base` plus the time the bytes
 * may take at `bytesPerMs` (the transfer floor by default). Monotonic in
 * `bytes` and never below `base`, so a larger note never gets a shorter
 * deadline than a smaller one.
 */
export function scaleDeadlineForBytes(
  baseMs: number,
  bytes: number,
  bytesPerMs: number = SIZE_SCALED_DEADLINE_BYTES_PER_MS,
): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return baseMs;
  if (!Number.isFinite(bytesPerMs) || bytesPerMs <= 0) return baseMs;
  return baseMs + Math.ceil(bytes / bytesPerMs);
}

/**
 * Largest native (`tiptap`) document envelope the bridge will decode.
 *
 * Bounds the stored envelope walk, the binding beside it, and the whole-document
 * check after decoding. The serializer has its own entry: reading a document
 * that is already written and producing a new one are different decisions.
 *
 * It is the read path's default and equals the transport bound: it measures
 * the JSON envelope while the transport measures the stored body, and the
 * envelope is never smaller than the body it carries, so it cannot bind
 * before the transport does. A write path that has to decode the stored row
 * it is replacing passes its own transport-sized bound explicitly to
 * `decodeNoteDocumentNative`, so a large note can be updated without widening
 * what a read attempt may walk.
 */
export const NATIVE_DECODE_BYTES = 268_435_456;

/**
 * Largest native document the serializer will emit.
 *
 * Separate from the decode bound on purpose: the read side may be widened to
 * open a document already written, while what the serializer is willing to
 * produce is a write-side decision. The owner ruling removed the note-size
 * rule; this is the write transport ceiling, the memory the produced envelope
 * has to exist in, not a limit on how large a document may be. An envelope
 * rendered from a transport-sized document can be larger than its input, so
 * this is checked as a memory bound and a refusal here is a resource failure,
 * never a note-size judgement.
 */
export const NATIVE_EMIT_BYTES = WRITE_TRANSPORT_BYTES;

/**
 * Largest payload a single conflict resolution may carry.
 *
 * The payload holds identifiers, digests and titles only — the note body is
 * reduced to a digest before it is recorded — so this cap scales with titles
 * and ids, not with note size, and a large note does not bind it.
 */
export const CONFLICT_RESOLVE_PAYLOAD_BYTES = 65_536;

/**
 * Allocation guard for the Markdown write codec's emitted payload.
 *
 * This is not a note-size rule and never refuses a write for being large: the
 * codec's input is already bounded by the write transport, and HTML escaping
 * expands one input byte by at most six (`&` → `&amp;` is five, a control
 * byte would be six and is refused before encoding). At six times the
 * transport ceiling the guard cannot bind for any input the transport can
 * deliver, so it only stops a runaway encode of a value that never came from
 * the wire.
 */
export const MARKDOWN_CODEC_STORED_BYTES = 6 * WRITE_TRANSPORT_BYTES;

/**
 * Largest stored title the write composition will relay, in bytes.
 *
 * The owner ruling removed the 256-character title rule; a title is carried in
 * the request frame, so the frame is its only real bound. This is the write
 * transport ceiling and never refuses a title the frame could carry.
 */
export const STORED_TITLE_BYTES = WRITE_TRANSPORT_BYTES;

/**
 * Largest fragment a single `notes.append` may carry.
 *
 * The transport ceiling, not a note-size rule: an append fragment is a body
 * field and travels through the same declared-body path as any other write.
 */
export const FRAGMENT_BYTES = WRITE_TRANSPORT_BYTES;

/**
 * Largest single block in a decoded document.
 *
 * A per-block bound. The whole-document byte budget is not this value and not
 * `NATIVE_DECODE_BYTES`: the validator's whole-document check multiplies the
 * block count by this cap, so raising this one raises that product too.
 *
 * Shared by the read and write validators (one NoteDocument code path), and
 * kept at its measured value: a block over it is not refused, it is re-folded
 * as a preserved block (the per-block retry), so the note still reads. Raising
 * it to the transport bound would make the retry unreachable and the bound
 * unmeasurable. The write-side rule is the transport ceiling below.
 */
export const DOCUMENT_BLOCK_BYTES = 8_388_608;

/**
 * Largest single inline run in a decoded document.
 *
 * Kept beside {@link DOCUMENT_BLOCK_BYTES}: an inline run over it is carried
 * as preserved content, never refused.
 */
export const DOCUMENT_INLINE_BYTES = 8_388_608;

/** Largest opaque-block sentinel the decoder will carry. */
export const DOCUMENT_OPAQUE_SENTINEL_BYTES = 128;

/**
 * Largest derived readable text a single preserved block may carry.
 *
 * A decoder budget for synthesized text, not a note-size limit: past it the
 * region keeps its reference and carries no text, and the note still reads.
 * It never refuses a note.
 */
export const DOCUMENT_OPAQUE_TEXT_BYTES = 8_192;

/**
 * Total derived readable text a decoded document may carry across blocks.
 *
 * Decoder-only: the validator does not enforce it, because a document read
 * from a client legitimately carries text the decoder minted under this
 * budget. The per-block cap above is the one the schema checks. Past it the
 * remaining regions keep their reference and simply carry no text; the note
 * still reads.
 */
export const DOCUMENT_OPAQUE_TEXT_TOTAL_BYTES = 16_384;

/** Largest URL on a structured reference node (image, attachment, embed). */
export const DOCUMENT_REFERENCE_URL_BYTES = 2_048;

/** Largest label on a structured reference node. */
export const DOCUMENT_REFERENCE_LABEL_BYTES = 256;

/**
 * Largest stored HTML the read-only Markdown projection will tokenise.
 *
 * Its input is any stored HTML the read path may meet, not only the HTML the
 * strict decoder rejected: the discovery and write-runner paths project
 * stored content directly, and only the read path reaches it as a fallback.
 *
 * The transport bound: the fallback is the path that must render every note,
 * so its input bound must not be tighter than what the wire can carry.
 */
export const PROJECTION_HTML_BYTES = 268_435_456;

// ---------------------------------------------------------------------------
// Operator CLI and journals.
// ---------------------------------------------------------------------------

/**
 * Maximum Markdown body `nookctl notes get` will emit.
 *
 * The operator response is one RPC frame, so this cannot usefully exceed the
 * single-frame response bound; it is kept at its historical value until the
 * operator socket grows a body path.
 */
export const NOTES_GET_MARKDOWN_BYTES = 262_144;

/**
 * Maximum search query text the operator CLI will read before refusing.
 *
 * Not the query contract: `parseNotesSearchQuery` refuses anything over
 * `RPC_QUERY_BYTES`, because a query the daemon rejects takes the connection
 * down with it. This bound only decides how much the reader consumes first.
 */
export const NOTES_QUERY_BYTES = 4 * 1024 * 1024;

/**
 * Largest Markdown a single note document may be parsed from.
 *
 * The write transport ceiling: the versioned-document parser is a write path,
 * and the owner ruling removed its note-size rule.
 */
export const DOCUMENT_MARKDOWN_BYTES = WRITE_TRANSPORT_BYTES;

/** Largest Markdown the operator editor will accept for one edit. */
export const EDITOR_MARKDOWN_BYTES = WRITE_TRANSPORT_BYTES;

/** Largest search query text the operator read runtime will read. */
export const NOTES_READ_QUERY_BYTES = 4 * 1024 * 1024;

/** Largest content a single operator undo preimage may carry. */
export const NOTES_UNDO_CONTENT_BYTES = WRITE_TRANSPORT_BYTES;

/**
 * Largest single record in the daemon operation store.
 *
 * The store holds small JSON metadata and a trusted-editor content snapshot
 * for an in-flight create or edit; it does not hold a stored-form preimage.
 * The owner ruling removed the note-size rule, so this is the write transport
 * ceiling rather than a second, smaller content cap.
 */
export const UNDO_RECORD_BYTES = WRITE_TRANSPORT_BYTES;

/**
 * Default total the daemon operation store retains across all records.
 *
 * A default, not an enforced ceiling: the store validates that a caller's
 * value is positive but does not bound it from above. Only `UNDO_RECORD_BYTES`
 * has a hard ceiling in the validation path, and this stays above it so one
 * transport-sized record always fits.
 */
export const UNDO_TOTAL_BYTES = 2 * WRITE_TRANSPORT_BYTES;

/**
 * Frozen view of the registry, for tests and for callers that need to assert
 * on the whole set at once.
 */
export const SIZE_LIMITS = Object.freeze({
  WRITE_TRANSPORT_BYTES,
  OPERATOR_FRAME_BYTES,
  RPC_FRAME_BYTES,
  RPC_RESPONSE_BYTES,
  PROJECTION_MARKDOWN_BYTES,
  RPC_CONTENT_BYTES,
  RPC_QUERY_BYTES,
  RPC_TITLE_BYTES,
  DOCUMENT_TASK_TITLE_BYTES,
  RPC_IDENTIFIER_BYTES,
  RPC_REVISION_BYTES,
  MCP_MESSAGE_BYTES,
  MCP_QUERY_BYTES,
  MCP_STDIO_MAX_BUFFER_BYTES,
  MCP_SOCKET_IO_TIMEOUT_MS,
  MCP_PAGING_THRESHOLD_BYTES,
  MCP_PAGE_BYTES,
  MCP_OUTLINE_MAX_ENTRIES,
  MCP_CACHE_TOTAL_BYTES,
  MCP_CACHE_MAX_ENTRIES,
  MCP_CACHE_IDLE_TTL_MS,
  MCP_CACHE_ABSOLUTE_TTL_MS,
  MCP_PAGE_INDEX_ENTRY_CHARGE_BYTES,
  MCP_OUTLINE_ENTRY_CHARGE_BYTES,
  MCP_PREPARING_POLL_AFTER_MS,
  MCP_PREPARING_MAX_CONCURRENT_FETCHES,
  MCP_PREPARING_MAX_QUEUED_FETCHES,
  MCP_PREPARING_HANDLE_TTL_MS,
  STORED_CONTENT_BYTES,
  STORED_CONTENT_READ_BYTES,
  ADMISSION_ROW_BYTES,
  NOTESNOOK_ROW_BYTES,
  NOTESNOOK_ROW_GUARD_BYTES,
  NOTESNOOK_ROW_ADMISSION_BYTES,
  SYNC_ROW_PENDING_BUDGET_BYTES,
  LEGACY_SYNC_ROW_CHARGE_BYTES,
  COMPOSITION_RELAY_BYTES,
  LARGE_BODY_SLOT_BYTES,
  MAIN_THREAD_ROW_CHARS,
  WORKER_ROUTING_CHARS,
  STRUCTURED_PROJECTION_BYTES,
  TREE_FALLBACK_BYTES,
  CHUNKED_SPAN_TOKENS,
  CHUNKED_READ_DEADLINE_MS,
  NEGOTIATED_READ_REQUEST_TIMEOUT_MS,
  NON_NEGOTIATED_ROW_BYTES,
  PROJECTION_WORKER_OLD_GENERATION_MB,
  PROJECTION_WORKER_YOUNG_GENERATION_MB,
  PROJECTION_WORKER_STACK_MB,
  REQUEST_BODY_BYTES,
  RESPONSE_BODY_BYTES,
  BODY_RECEIVE_TIMEOUT_MS,
  NATIVE_DECODE_BYTES,
  NATIVE_EMIT_BYTES,
  STORED_TITLE_BYTES,
  FRAGMENT_BYTES,
  MARKDOWN_CODEC_STORED_BYTES,
  CONFLICT_RESOLVE_PAYLOAD_BYTES,
  DOCUMENT_BLOCK_BYTES,
  DOCUMENT_INLINE_BYTES,
  DOCUMENT_OPAQUE_SENTINEL_BYTES,
  DOCUMENT_OPAQUE_TEXT_BYTES,
  DOCUMENT_OPAQUE_TEXT_TOTAL_BYTES,
  DOCUMENT_REFERENCE_URL_BYTES,
  DOCUMENT_REFERENCE_LABEL_BYTES,
  PROJECTION_HTML_BYTES,
  NOTES_GET_MARKDOWN_BYTES,
  NOTES_QUERY_BYTES,
  DOCUMENT_MARKDOWN_BYTES,
  EDITOR_MARKDOWN_BYTES,
  NOTES_READ_QUERY_BYTES,
  NOTES_UNDO_CONTENT_BYTES,
  UNDO_RECORD_BYTES,
  UNDO_TOTAL_BYTES,
} as const);
