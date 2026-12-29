# Changelog

All notable user-visible changes are recorded here. The project is pre-alpha;
release entries describe the supported boundary at the time of the release.

## Unreleased

### Changed

- Unbounded writes (owner ruling; supersedes the earlier write-size rulings).
  NookBridge imposes no note-size limit stricter than Notesnook's own, and the
  vendored `@notesnook/core` 8.1.3 has none, so every write-side bound that
  refused content or a title for its size is gone: the 27,000-byte MCP content
  cap (schemas, zod shapes and the appendable-Markdown gate), the 262,144-byte
  write admission and stored-row gate, the P admission and pending-budget
  refusals on the write path, the 1 MiB codec guard as a refusal, the 32,768-byte
  append fragment cap and the 256-byte title rules. What remains is transport
  memory, all at `WRITE_TRANSPORT_BYTES` (256 MiB): the MCP stdio buffer, the
  declared request body, the produced row, the operation record and the editor
  input. Content above one RPC frame still uses the protocol-2 body path, and
  time bounds now scale with the byte count (`scaleDeadlineForBytes`) instead of
  refusing a large write. Behaviour at the Notesnook sync server is unchanged:
  a row too large to push stays local, and the push batch budget still governs
  what a sync may upload.

### Performance

- Large writes no longer pay for work whose answer cannot matter. The update
  path projects the stored row to Markdown only when the caller's text could
  actually be that projection (an exact first-block pre-test), so a 1 MiB
  update takes 0.51 s through nook-mcp, an 8 MiB update 9.1 s and a 32 MiB
  update 39.3 s (one process, real core).
  The per-block Markdown round-trip probe the native decoder runs for every
  block is skipped for plain paragraph and heading text, which the grammar
  represents by construction (1 MiB decode 1.6 s -> 0.4 s). A headerless echo
  whose final newline was trimmed is retained instead of refused: a trailing
  newline is not a content difference and the refusal was size-shaped. The
  Markdown parser's inline 200,000-node walk caps now read the write
  transport, so a multi-megabyte versioned document is no longer refused as
  `oversize_document`. The socket body is copied with a typed-array
  constructor instead of `Uint8Array.from`, which iterated every byte and
  could exhaust the heap.
- The measured main-thread block is still the whole write: a 1 MiB update
  blocks 0.51 s, an 8 MiB update 9.1 s and a 32 MiB update 39.3 s, with
  0.45 s / 8.9 s / 38.6 s of event-loop lag. Moving the remaining proportional
  work off the main thread is still open.

### Added

- Sync-size warning for writes. A successful create, append or update whose
  produced Notesnook sync row exceeds the open-source sync server's item
  ceiling (`NOTESNOOK_ROW_BYTES`, 12,533,744 UTF-8 bytes of the serialized row
  P) is still saved and returns the additive optional `syncWarning:
"may_exceed_sync_limit"`. The limit applies to the note as stored (HTML with
  block IDs), not its text: the stored row is larger than the Markdown
  written. For ordinary paragraph prose the warning starts near 8 MiB of
  Markdown; for very short or numerous blocks it starts much earlier (about
  1.1 MiB for one-character paragraphs). The MCP tools also return
  `syncWarningMessage` explaining that the note was saved locally but may not
  sync and may hold up other changes waiting to sync, and that splitting it
  would avoid the warning; `nookctl` prints the same caveat on create and
  edit. The ceiling comes from the open-source sync server and is unverified
  for the hosted service. Results at or below the ceiling omit the warning and
  are unchanged. Recovery remains warning-only: the write succeeds and nothing
  is refused, truncated or delayed for size.
- Unbounded note reads (owner ruling, superseding the earlier #337 size
  steps). NookBridge imposes no note-size limit stricter than Notesnook's
  own, and Notesnook has no explicit note-size limit, so the stored-row P
  gate and every read-side byte/count cap that could refuse an accepted note
  are gone. A note the structured decoder cannot take is routed to a new
  streaming read-only fallback: linear, iterative (no recursion, no document
  tree), and bounded by nesting depth plus output, so it returns the whole
  note where the tree renderer ran out of memory. Transport and body buffers
  are 256 MiB (`STORED_CONTENT_READ_BYTES`, `RESPONSE_BODY_BYTES`,
  `MCP_STDIO_MAX_BUFFER_BYTES` and the MCP note cache);
  read deadlines, span job budgets and the negotiated request timeout scale
  with the row instead of refusing it; the projection worker's heap is 2 GiB.
  The single-frame response bound (65,536 bytes) stays for callers that do not
  negotiate a body: that is framing, not a content limit. The operator surface
  (`nookctl`) stays single-frame at 64 KiB until it grows a body path. Guards that used to
  refuse a span (single table/div over 2 MiB, lists over 150,000 items) now
  route to the fallback, and a fingerprinted dead span routes there too instead
  of answering `unavailable`. Locks, read policy, the metadata-only path, the
  raw by-id reader and the read-only sync boundary are unchanged.
- The second #337 read-bound step: a negotiated read may now return a stored
  row up to `STAGING_READ_ROW_BYTES` (4,198,400 bytes of P, the serialized row
  as Notesnook syncs it), projected span by span in the worker under the same
  30 s deadline; the wire body bound is 8 MiB of Markdown. The snapshot gate
  now judges P rather than `data` bytes, so an escape-dense row under 4 MiB of
  HTML can answer `unavailable`; a plain row of exactly 4 MiB still reads.
  Rows over the bound answer `unavailable`, as before; a read that does not
  negotiate still answers `oversize` over 256 KiB without projecting. Reads of
  a note that names its content row go through the pure by-id content reader,
  so core's first-read block-id rewrite (issue #366) is no longer triggered on
  the read path (lock classification, metadata, listing, diagnostics and body
  reads alike), and write pre-reads read the raw row first too: an over-bound
  id-less row is refused in milliseconds without the rewrite or its persist.
  A span that killed the worker is remembered by a SHA-256 fingerprint (held
  in daemon memory only, bounded and expiring), so a repeat of the same span
  answers `unavailable` immediately without posting a job or counting another
  death; a changed note gets a fresh attempt. Plain `<div>` and table-bearing
  spans over 2 MiB, and list spans over 150,000 items, are refused before
  posting by deterministic bounds. A tiny-type row
  already over the read threshold is refused without core's conversion. The
  decoder, parser and fallback caps are raised to fit the
  4 MiB step (decode and per-block/inline caps 8 MiB, structural counts
  2,097,152, parser tokens 8,000,000, fallback tokens 4,000,000); they remain
  staging values issue #337 replaces with Notesnook's own limits. At 4 MiB,
  dense tiny-paragraph notes still exceed the 30 s read deadline and a giant
  single block can still exhaust the worker heap; both answer `unavailable`
  categorically, never a partial note.
- Paged MCP reads (step S1m). `notesnook_get_note` keeps its historical
  whole-note answer for Markdown at or below 65,536 bytes. Above that it returns
  an outline (first 256 headings, with the total and a truncation flag) plus one
  page of at most 32,768 bytes: pass `page` for a global page, `section` for an
  outline entry's first page, and return `integrityToken` to prove which
  revision you are reading. Pages are cut at Markdown block boundaries, never
  inside a fence that fits, and concatenate back to the exact note. The proxy
  caches projected notes in memory only (64 MiB / 8 entries, 10-minute idle and
  60-minute absolute lifetimes) and re-checks the note's metadata before every
  cached page, so a lock, a policy denial or a deletion stops the very next
  page call instead of serving stale plaintext: the check is one metadata-only
  daemon read that never projects or decodes content, so it costs milliseconds
  at any note size and cannot rewrite a legacy row. A note that needs the
  negotiated large read answers `status: "preparing"` with a handle: call again
  with that handle until it is ready; do not treat preparing as a result. The
  proxy's stdio read buffer is now the registry's 32 MiB bound instead of the
  SDK's 10 MiB default.
- The batch-jam guard (step S1j): bridge writes are now admitted on the
  serialized row size (P) as well as the data size, and the pending-sync
  queue carries each row's P so a write that would leave too many large
  rows queued for one push batch is refused until the next sync. At
  today's bounds neither check can refuse a write admission already
  accepts, so no outcome changes yet.
- The P measure foundation for the Notesnook size ceiling (step S0, measurement
  only): a registry constant for the largest serialized content row the current
  server accepts, and a pure helper that measures a row exactly as core's sync
  collector serializes it. (Step S1j below now gates writes on it.)
- At most one large row is held under the main-thread slot at a time. A read whose
  stored row is over the main-thread budget takes a process-wide slot and holds it
  until its answer is built: from just before its projection if it got the slot
  straight away, from just before its second snapshot if it had to park first. The
  gate bounds the rows held under the slot, which is one; it does not bound the rows
  in flight, because every read fetches and measures its row before it can take the
  slot and reads run in parallel. What keeps a row out of the wait is the read's own
  drop before it parks.
- A read that has to wait drops its row before parking, waits against that request's
  own deadline, and takes a second snapshot once the slot arrives — which re-checks
  the revision and the lock — instead of queueing with the row in memory. A slot that
  arrives after the request was abandoned is released without re-reading. A read that
  takes it straight away keeps the row it already has and does not re-read, and one
  whose row shrank under the wait gives the slot back before its projection runs.
- The census keeps its own row while it waits, because it has no snapshot to retake.
  Callers that did not negotiate a body still never see `busy`. The lock and refusal
  decisions run before the gate, so a locked note never waits for a permit and is
  never reported as a failed read.
- Two routing numbers instead of one: `WORKER_ROUTING_CHARS` (32,768) decides when
  a row is worth handing to the worker, `MAIN_THREAD_ROW_CHARS` (262,144) decides
  when a row projected here must hold the slot. The second is inert until the read
  bound moves: every snapshot reader refuses a row over `STORED_CONTENT_READ_BYTES`
  (262,144 bytes), and this budget counts UTF-16 code units, which never exceed
  the UTF-8 bytes of the same text.
- The edit census classifies each visible note through the same route, so a corpus
  census no longer decodes every large note on the main thread. It keeps its own
  policy, and a note whose row it could not project is reported `unavailable`
  rather than decoded inline with no permit. It routes on `WORKER_ROUTING_CHARS`
  and gates on `MAIN_THREAD_ROW_CHARS`, the same two numbers a read uses.
- The decoder's readable-text retry is now per top-level block. When a note
  validates only after readable `text` is dropped, only the blocks whose own byte
  cap the text reached are decoded again without it; every other block keeps the
  text it minted, and opaque-token ordinals do not move, so the read decode and
  the write decode still agree. A validation that still fails a document-wide
  bound falls back to the previous whole-document retry until C6 removes those
  bounds. For a note whose retry outcome changes, an edit preimage minted by the
  previous decoder fails closed (`context_references_mismatch`) until the note is
  re-read. The census that backed owner decision 6 saw no affected note in 190
  (compared 187, equal 182, different 0, `retried` 0), so this changes no note
  observed so far; it is the shape C4d needs.
- The edit census also compares the chunked decode against the whole one, as
  counts only: `equal`, `different` (with its `wholeRefused` subset),
  `failedAfterScan` (with its `refusedBoth` subset), `retried` (accepted only
  after a `mintText` retry, per block or whole document), `scanRefused`,
  `notCompared` and the span budget. The early-exit gate is
  `failedAfterScan - refusedBoth`. `nookctl notes edit-census` prints the new
  `chunked-*` lines and takes `--span-tokens` (1 to 30000, default 128). A note
  the large-row route could not project is not compared, so the census never
  decodes a timed-out row inline. The section is required on the wire with no
  negotiation; `nookctl` and the daemon ship together, and a skew fails the
  command closed as `invalid_response` rather than print an unaccounted number.
- A projection worker for note reads. Decoding a stored document and serializing
  it to Markdown now run off the daemon's main thread, one job at a time. A read
  whose stored document is large is projected there from its first attempt, so
  the main thread is not held while a large note is decoded only to be retried;
  small reads stay on the main thread, where they cost less than the handover.
  A worker that times out, runs out of memory or crashes does not stop the daemon:
  the worker is replaced, and the death is recorded with a closed reason —
  `timeout`, `heap` or `crash` — and nothing else. A read that offered to take its
  Markdown as a body answers `unavailable` in that case, the same categorical
  answer it already used for unreadable content; a read that made no offer falls
  back to projecting inline, so callers that do not negotiate see byte-identical
  results. Three deaths inside a minute make the worker path unavailable for
  thirty seconds; reads that do not use it are unaffected. The daemon now refuses
  to start if the worker entry is missing from the build, rather than failing one
  read at a time. The worker runs at today's staging bounds; issue #337 replaces
  them with Notesnook's own limits.
- Protocol-2 response bodies for note reads. A daemon that advertises protocol 2
  can return note Markdown as a declared body when the caller offers to accept
  one, so a read that answered `oversize` only because the Markdown did not fit
  one frame can now return the whole note, when the body slot is free and the
  Markdown fits the accepted bound.
  A read still goes out as a single frame first and is retried with `accept` only
  when it does not fit, so reads that fit one frame never reach the body slot;
  large reads and large writes share that one slot, and a second one is refused
  `busy`. Callers that do not negotiate see byte-identical results. The content
  ceiling this project wants is Notesnook's own; today's content bounds — the
  stored-row read threshold, the wire body bound, the decoder limits and the
  read-only fallback's own caps — are staging values that come from decoding,
  projection and encoding running on the daemon's main thread, and issue #337
  replaces them with Notesnook's own limits.
- Optional `operatorAccess` service-configuration block. It maps groups or users
  to the capability families `discover`, `read`, `write`, `conflict` and
  `admin`, is deny-by-default and has no deny entries, and is evaluated by the
  operator authorizer before any handle, lock or notebook read. `admin` stays
  with `nookbridge-operators`. Without the block, the base group keeps every
  family and its gid is resolved at startup, so an account whose effective gid
  is that group is admitted where it was previously refused everything; a failed
  lookup falls back to name matching, which is the old behaviour exactly. An
  invalid block refuses startup with a closed code that never repeats the
  offending value, including a principal that does not resolve, is privileged or
  cannot reach the operator socket. Each decision records one audit line with the
  matching entry index and the family only.
- A negotiated large read (one that offered to take its Markdown as a declared
  body, over the worker routing bound) is now projected span by span in the
  projection worker under a whole-read deadline, instead of as one whole-document
  job. The strict-versus-fallback verdict is made only after the last span; a
  strict refusal still answers through the previous whole-job path, unchanged. A
  negotiated read that misses on the chunked path answers `unavailable`, as a
  whole-job miss already did. Reads that did not negotiate are byte-identical,
  including the inline fallback after a worker miss. The deadline is a staging
  constant (30 s, planned for the owner's 1 MiB first step) clamped to the time
  left before the request deadline, and the read ceiling does not move in this
  slice: the routing bound stays below today's read bound, so the chunked path is
  exercised within the staging caps.
- The first #337 read-bound step: a negotiated read (one that offered to
  take its Markdown as a declared body) may now return a stored row up to
  1 MiB (1,048,576 bytes), projected span by span in the worker under the
  30 s chunked deadline. The daemon gives such a read a 42 s request
  timeout and the MCP proxy waits 44 s in total for it (extended when the
  accept exchange is made); every other request keeps 10 s / 12 s, and
  the Hermes client timeout is unchanged. A read that did not negotiate
  answers `oversize` without projecting when its row is over 256 KiB —
  the signal the proxy retries on — and a row over 1 MiB keeps today's
  `unavailable`. After a worker miss, only rows at or under the 32,768
  routing bound fall back to decoding inline; larger reads answer
  `unavailable` instead. The decoder, parser and read-only fallback
  caps are raised to fit the 1 MiB step (including nesting depth
  16 → 64, so deeper notes now read strict rather than through the
  fallback); they remain staging values issue #337 replaces with
  Notesnook's own limits. At that step the write path refused a content update
  against a stored row over 256 KiB before any decode, exactly as before the
  bound moved
  (`unsupported_content`, or `too_large` for a versioned body), so a
  note readable at 1 MiB cannot be edited back today. The edit
  census likewise skips its inline chunked comparison over 256 KiB.
  The operator view and edit preimage keep the 256 KiB bound. Known
  limit: a note that is one single top-level block of ~1 MiB (for
  example one blockquote around thousands of paragraphs) folds as one
  span under the worker's 8 s per-job budget and can answer
  `unavailable` where a multi-block note of the same size succeeds.

### Fixed

- Sync no longer reports success when the sync server rejects a batch. A
  `PushItems` result other than `1` now fails the send instead of logging and
  marking the batch's local rows synced; the rows stay unsynced and the pending
  markers are kept, so a later explicit sync retries them. Batches the server
  accepted earlier in the same sync stay synced and are not sent again (issue
  #382). The vendored `@notesnook/core` 8.1.3 is patched through
  `patch-package`, applied and verified by `npm run build` before `tsc` (the
  `postinstall` hook enforces the same check when dev dependencies are present
  and does nothing when they are absent); every build route therefore fails
  closed if the patch is missing or does not apply.
  This is defensive: the open-source server's `Commit()` returns `true` or
  throws, so its `PushItems` `0` answer is not known to be reachable today.
- A paged MCP read no longer fails after its per-page check. The daemon's
  metadata-only `notes.get` answers `contentStatus: "metadata"` with no content
  fields, and the MCP client's note decoder rejected that answer as an invalid
  response, so every `notesnook_get_note` page of a note over 64 KiB answered
  `service_unavailable` once the revalidation ran. The decoder now admits
  `metadata` only in the no-content shape the daemon's own validator allows
  (no Markdown, no content reason), and only the per-page revalidation path may
  consume it: a content read that receives one fails closed instead of treating
  it as a note.
- A stale single-instance lock left by an unclean stop (SIGKILL, OOM kill,
  power loss, or a host restart) no longer blocks every later nookd start:
  the lock now records the holder's PID, kernel boot ID and process start
  time (issue #370). Acquisition refuses only a lock from the current boot
  whose exact holder process is still alive; any other record — another
  boot, a dead holder, a reused PID, or a legacy bare-PID lock whose PID is
  dead or now belongs to a non-nookd process — is reclaimed atomically
  under a reclaim gate so racing starters produce exactly one winner, and
  the reclaim is logged categorically as `startup.lock.stale_reclaimed`
  with no paths or PIDs. Malformed lock records still fail closed. The
  SIGTERM shutdown drain is likewise bounded (10 s, below systemd's 15 s
  TimeoutStopSec) so a normal stop always releases the lock and socket.
- Bridge-written notes now carry Notesnook block ids (`data-block-id`) in core's
  sequential scheme on every forward write path (create, update, append, and
  the native/versioned emit behind operator edits), so reading a
  bridge-written note no longer makes core's `preProcess` rewrite and persist
  the row on the main thread (issue #366). Write admission now measures the
  id-carrying stored form — the form that is actually pushed — so the
  effective capacity of the unchanged 262,144-byte bound shrinks by the id
  overhead (about 19% on flat prose, and more on documents made of many tiny
  blocks). Rows already stored without ids (legacy bridge rows and other
  clients' id-less rows) are still rewritten once by core on first read; that
  residual cost is unchanged. Blocks preserved verbatim from an existing note
  keep their original bytes; only freshly rendered blocks gain ids.
- The systemd installer created `/var/lib/nookbridge` mode 0750 while the unit it
  installs declares `StateDirectoryMode=0700`, so a fresh install's state
  directory changed mode at the first service start. The installer now writes
  the unit's mode. Provisioning and sync run as the service user, recovery has
  to run as that user or as root, and every state file inside is already mode
  0600, so the private group's group bits had no user.
- An operator request refused after the caller is admitted is now attributable
  in the daemon log. The reply code alone could not distinguish "the daemon
  never built that capability" from "it built it and the call failed" — both
  answer `service_unavailable` — so an unwired runtime, a categorized runtime
  refusal, an uncaught throw, a failing authorization step and a reply that
  cannot be serialized each record their method, the reply code (or `no_reply`
  when nothing was sent), why the refusal happened and a fixed class for the
  error. The record holds no message, parameters, handle, title, path or
  request identifier.
- The operator socket no longer swallows an authorization failure or an
  unreadable reply: both closed the connection leaving no trace, and are now
  recorded like any other refusal.
- Requests the socket drops before dispatch are now recorded too. A frame that
  does not parse, one whose declared length is unusable, one that overflows the
  frame limit, a method this socket does not carry, and a peer that cannot be
  identified each closed the connection with no reply and no trace; from a
  client that reports a dead connection as `service_unavailable`, that was
  indistinguishable from a daemon that had stopped answering. Each now records
  `no_reply` with the fixed method `(unattributed)`, because the method and
  parameters in such a frame are the caller's own text. These records are
  written before any policy decision, and the length checks before the caller
  is identified. Five
  cases stay unrecorded because nothing was refused: the idle and lifetime
  timeouts, a client that leaves before or part-way through its frame, one that
  finishes its frame and leaves before it is identified, and the drops made at
  the connection cap or when idle sockets are closed at shutdown.
- Recovery reinitialize leaves state the service user can open. Fresh required
  members take the state root's owner and mode `0600`; before, they were
  root-owned inside a service-owned root, and the daemon could not start on
  them (issue #288).
- The `auth` commands (live-login, status and logout) read the production key from
  the systemd credential slot when `CREDENTIALS_DIRECTORY` is set, and refuse to
  open a state root owned by another user, so running them as root against the
  service-owned production directory cannot leave the daemon unusable state.
  Without a caller-supplied key the runtime does not create a development key at
  or below the production state directory, subdirectories included. Conflict,
  sync and write commands keep their call shape; on production state they now
  refuse at runtime construction instead of minting that development key
  (issue #288).
- The operator path diagnostic no longer describes a locked note's body.
  `notes.path_diagnostic` reports content type and structure markers worked out
  from the body, and it trusted the content record's own `locked` flag. A Vault
  lock is a `vault -> note` relation, so a locked note — and a note whose lock
  cannot be decided — is now refused instead of described, and the report shows
  those values as unavailable.
- A Vault link now locks a note even when the note has a readable content row.
  Core stores the lock as a `vault → note` relation, so a content record that
  reads `locked: false`, or carries no marker, was taken as proof the note was
  unlocked. Metadata reads, discovery, `notes.get` and every write now consult
  that link for any note whose content marker is not itself `locked: true`. A
  linked note is hidden from discovery, `notes.get` answers
  `contentStatus: "locked"`, and every mutation refuses with `vault_locked`; a
  probe that cannot answer stays undecidable, so discovery withholds the note
  and `notes.get` refuses to serve the body at all.
- `notes.delete` now works on a note that has a title and no body. Core reads
  rows with `select *`, so a note created without a body carries
  `contentId: null`; the write projection rejected that as a malformed
  identifier before the revision, lock and conflict guards ran, so a note that
  `notes.get` served and `notes.search` listed could not be trashed. Metadata-only
  edits (title, pin, favorite, notebook, tags) on such a note now work for the
  same reason; content edits and appends still refuse. Before an absent body is
  read as unlocked the write seam queries the note's incoming relations: a Vault
  link, or an incoming-link query that cannot be answered, refuses with
  `vault_locked`, and a note that names a content row this database has not
  received refuses with `sync_required` instead of acting on a body it cannot see.
- `notes.update` no longer fails with `sync_failed` when the patch carries
  `listKind` alongside `content`. The adapter treats `listKind` as codec intent,
  not a note attribute: it steers content encoding but is excluded from
  `appliedFields`, which reports only persisted fields. A `listKind`-only update
  is rejected by the adapter as `invalid_input` before mutation; the RPC handler
  rejects that request shape as `invalid_request` before invoking the adapter.
- `notes.update` now accepts multi-line Markdown in `patch.content`. Four
  layers (the MCP tool validator, the socket client, the RPC parser, and the RPC
  handler) rejected tab, newline, and carriage return in update content, so any
  multi-line update failed with a bare `invalid_request`. They now match
  `notes.create` and `notes.append`: tab, LF, and CR are allowed, every other
  control character is still rejected, and the title and identifier checks are
  unchanged.
- The trailing-checklist merge in `notes.append` now matches stored lists that
  carry Notesnook's `data-block-id` attributes. Notesnook adds those to every
  list and paragraph when content is read, so the previous bare-tag matcher
  never merged into a real stored list and started a second list instead. Only
  that one attribute is accepted; other attributes, nested lists, and trailing
  blocks still skip the merge.
- Content inputs for `notes.create`, `notes.append`, and `notes.update` now
  accept up to 4096 UTF-8 bytes (previously 512). The RPC boundary gains a
  dedicated `maxContentBytes` limit; query, path, title, and identifier caps
  are unchanged.
- The keep-both conflict resolver re-reads the bridge-local copy before
  overwriting the original, before clearing the conflict flag, and before
  reporting `resolved`. A copy that changes in that window is reported as the
  new closed outcome `copy_changed` instead of `resolved`, with nothing deleted
  (issue #305). The flag stays set for the first two re-checks; the third runs
  after the flag is cleared, so a change there returns `copy_changed` with the
  flag already cleared. Any non-resolved outcome after the original's content write
  marks the original pending for upload approval (issues #305, #317).
- `notes.append` now merges a checklist fragment into the document's trailing
  list when it is the same kind (`simple-checklist` or `task-list`) instead of
  starting a second list. Nested, mixed, or non-trailing lists keep the
  previous append behavior.
- Edits to existing notes (`notes.append`, and `notes.update` when content
  changes) now mark the note's content row as unsynced in the same statement
  as the body write. Previously the pinned `Content.updateByNoteId` left
  `synced` untouched, so sync pushed the note row but never the edited body
  and other clients kept the old content.

## [0.1.3] - 2026-09-26

Release focused on reliable production operator workflows and clearer command
entrypoints.

### Summary

- Fixed provisioning and sync state-lock collisions by suspending `nookd`
  automatically around transient operator commands.
- Added the `notesbridge provision` and `notesbridge sync` umbrella commands,
  while retaining the legacy standalone wrappers for compatibility.
- Added runtime contract coverage for daemon restoration, failure handling,
  inactive-service behavior, and umbrella command dispatch.

### Fixed

- Prevented provisioning from failing before the interactive credential flow
  when `nookd` already owns the shared encrypted state.
- Preserved the daemon's prior active state on operator failure and sync.

## [0.1.2] - 2026-09-22

Release focused on safer, more reproducible releases and portable Linux
artifacts.

### Summary

- Added guarded release commands and gates for synchronized versions, exact source
  commits, annotated tags, complete asset sets, and artifact verification.
- Hardened the Linux artifact workflow for a reproducible self-hosted build
  environment and portable release artifacts.
- Added a freestanding operator credential helper so portable artifacts do not
  depend on the build host's filesystem.
- Hardened canonical repository validation and secure release publishing.

### Added

- `scripts/release.sh` (`just release`, `just release-promote`,
  `just release-status`) executes the candidate and promotion gates with the
  version, tag, preflight, and asset guards stated in the release policy.

### Fixed

- Match the hash-prefixed Nix store basename used by `glibc.static`.
- Emit actionable diagnostics when static glibc or `libc.a` is unavailable.
- Add regression coverage so the release workflow cannot silently revert to the
  non-matching store glob.
- Build the operator peer-credential helper freestanding so portable artifacts
  cannot embed host `/nix/store` paths.
- Authenticate the release command's canonical remote by host, repository path,
  explicit hosting account, and the instance's canonical SSH port, for its fetch
  URL and for every configured push URL; push to the validated URLs rather than to
  a remote name so a configuration change after validation cannot redirect a
  release.
- Derive the Forgejo and GitHub endpoints from that remote identity, refuse API
  responses served through a redirect, and refuse fixture overrides unless test
  mode is set and the remote is a filesystem path.
- Refuse a remote tag lookup error as an error rather than as an absent tag, and
  report a push whose outcome is unknown as uncertain instead of as
  "nothing was published".
- Exit non-zero when the release run succeeds but the candidate release cannot
  be verified, instead of reporting an unverified release as success.
- Forward the `Justfile` release recipes' arguments as positional parameters
  instead of interpolating them into the command text, so an argument cannot run
  a command before the release command validates it.
- Compare each release tooling module URL with `pathToFileURL(process.argv[1])`
  so a checkout path containing a space cannot reduce the preflight gate to a
  silent success, and refuse a preflight query that returns no data.
- Check every configured push destination, and consult `insteadOf` and
  `pushInsteadOf` rules directly, because `git remote get-url --push` does not
  expand `pushInsteadOf`; accept a rule only when its replacement still names the
  canonical repository.
- Keep the local tag when a failed push cannot be shown to have published
  nothing, and tell the operator to confirm the remote instead of asserting that
  nothing was published.
- Report `release_ready=false` when a mirror release or a promotion tag already
  exists for the version, and re-verify installer bytes after the prerelease flag
  is flipped.
- Refuse a canonical remote that carries HTTPS userinfo, so a credential cannot
  reach `git` as a command argument.
- Verify a successful tag push against the host's own record of the ref, read
  through the API, because a `pushInsteadOf` rule can redirect a push even when it
  is given an explicit URL and the rule can be added after the last pre-push check.
- Validate the release version as SemVer rather than as a filename-safe token, and
  refuse build metadata (`+`), which cannot survive asset naming and query-string
  handling unchanged; refuse an asset name outside `[A-Za-z0-9._-]` rather than
  encoding it, so no name can change the request it appears in.
- Bind the published artifact to the release version and not only to the commit: the
  verifier refuses an archive whose manifest version or file name disagrees with the
  version the release is named for.
- Recreate a partial candidate on a re-run rather than refusing to touch it, because a
  tag cannot be moved and an interrupted upload would otherwise be unrecoverable.
- Neutralise `BASH_ENV` and `ENV` in the token-bearing steps and assert they are
  empty, because a non-interactive shell sources them at startup: a value written to
  `GITHUB_ENV` by a tagged step would otherwise have that shell read the token before
  its first line ran.
- Require exactly the expected release assets, before and after the promotion flip,
  and re-verify the artifact and its checksum file after the flip as well.
- Derive the canonical API endpoints as an API root plus one repository path, so the
  post-push verification cannot build a doubled `/repos/<owner>/<name>/repos/...`
  URL that 404s and blocks every release.
- Check a rewrite rule by the URL it actually produces — applied until the URL stops
  changing — rather than by its replacement base, so a base that appends its suffix
  into a noncanonical destination is refused.
- Reject a numeric prerelease identifier with a leading zero (`1.2.3-01`) and a
  version longer than the 64 characters the artifact builder accepts, and verify the
  `package.json` and `package-lock.json` version surfaces in the publishing workflow
  so a tag pushed by hand cannot publish a mismatched artifact.
- Hold no secret in any step that executes code from the released revision: the
  preflight gate no longer carries a read token at all (the runs API is readable
  anonymously, and a refused read is an error rather than an empty result), every job
  clears Forgejo's automatic token under both of the names it is exported as
  (`FORGEJO_TOKEN` and `GITHUB_TOKEN`, either of which carries repository write
  access) and fails the job if the runner re-injects one, and the promotion job is
  split so the candidate verification and the post-flip re-verification run with no
  publishing token while the step that does hold it runs the runner's own `curl` — as
  resolved from an explicit `PATH` and validated against trusted prefixes — over a
  line-oriented data file, without sourcing cross-step shell. Bearer tokens reach
  `curl` through a mode-600 configuration file and every call runs with `-q`, so
  neither a command line nor a default configuration file carries it. The token steps
  read the release they act on from the API by tag instead of trusting a file written
  by an earlier step. A host runner gives the released revision and the token step the
  same user, so this limits accidental exposure, not a process that stays behind
  deliberately.
- Sanitise every message the command prints: remote-derived URLs are redacted and
  terminal control characters are stripped, so a rewrite target carrying credentials
  or an operator's rejected argument cannot leak or inject output.
- Verify the pinned Node runtime on every run and re-extract it from the verified
  archive each time, so a persistent runner or a preceding source-controlled step
  cannot substitute the runtime that later gets packaged.
- Apply the version policy from one shared script, which the operator command
  delegates to, so a version the command accepts cannot be one the workflow rejects
  after the tag is already published.
- Keep the publishing token out of any step that can be influenced by the released
  revision. The candidate is prepared, the release is written, and the result is
  re-read in three separate steps: only the middle one holds the token, it resolves
  its tools from an explicit PATH whose directories cover a conventional Linux runner
  and a NixOS one rather than hardcoding a path, and it refuses a `curl` or `awk`
  resolved from outside those prefixes. A workflow test asserts that both
  token-bearing steps — the one that publishes and the one that promotes — carry that
  PATH, name no repository script, and look up the release they act on by tag rather
  than reading its id from an earlier step's file.
- Check every shell variable a workflow step references against what that step
  defines, receives through `env`, or is given by the runner. A step runs in a fresh
  shell, so a variable renamed in one place and read in another is an unbound-variable
  failure under `set -u`; this class has twice broken a release path that the
  behavioural tests did not execute.
- Refuse an API response whose schema does not carry the fields the decision depends
  on: a release payload without `draft`, or a tag ref without a ref and commit sha, is
  unreadable rather than absent. Reporting "no release exists" for an answer that
  could not be parsed tells an operator their published tag is missing.
- Include local tags in the readiness report: a working copy holding `v<version>` or
  `promote-v<version>` is not ready to release, even though nothing is published yet.
- Configure the preflight lookup with no secret. Only the publish token is needed;
  the preflight reads the public Actions API anonymously and fails closed on a
  refused read, naming the requirement when a host refuses an anonymous read instead
  of reporting a missing preflight.
- Neutralise the inherited environment of the token-bearing steps beyond
  `BASH_ENV`: `curl` reads a default configuration file even when given `--config`, the
  loader searches `LD_LIBRARY_PATH` and honours `LD_PRELOAD` and `LD_AUDIT`, and a
  planted trust anchor would let a request be rewritten rather than stopped. Every one
  of those variables, plus the proxy variables and both names of the automatic token,
  is cleared and re-asserted in the step body, and every `curl` invocation in the
  workflow runs with `-q`.
- Clear the OpenSSL environment in the token-bearing steps as well: `OPENSSL_CONF`,
  `OPENSSL_MODULES`, and `OPENSSL_ENGINES` let a step running released code nominate a
  configuration and provider modules that the TLS stack loads before the request, which
  clearing the certificate sources does not prevent.
- Validate the release payload before anything authenticated happens. The publishing
  retry path deletes a release before it recreates it, so a tampered or missing payload
  used to take the immutable tag's candidate with it and leave nothing to retry from.
- Start each checkout from an empty workspace. A runner reuses its workspace, so a
  previous failed run could leave a repository, build output, or release context files
  that the next run tripped over, and `git init` fails outright on an existing `.git`.
- Name every command the build invokes in the prerequisite check, including `getconf`,
  `strings`, `grep`, `sort`, and `tail`, so a runner missing one fails with a diagnosis
  instead of halfway through artifact assembly, and read the source anonymously: the
  checkout no longer carries a token-bearing branch that no job can reach.
- Recheck the commit a release names inside the step that acts on it. The publishing
  step is given the runner's commit directly and compares both the release payload and
  the live release against it before deleting or creating anything, and the promotion
  step compares the release it is about to publish against the commit the token-free
  verification read from the canonical host's own ref. A release retargeted between
  verification and the authenticated write is refused instead of being repaired
  afterwards.
- Escape remote-derived values before printing them as `key=value` fields, so a
  forged newline in a run URL or an asset name cannot satisfy a status or asset
  check, and redact credentials and raw remote diagnostics from error output.
- Require the promotion workflow to verify the complete published asset set
  before it clears the prerelease flag, to match the promotion ref against the
  canonical release tag's commit, to run its verification tooling from that
  tagged revision, to compare the published installers byte-for-byte with the
  tagged sources, and to re-check the asset set after the flip.
- Refuse a remote whose fetch or push destination is changed by a Git URL
  rewrite rule (`insteadOf`/`pushInsteadOf`), and refuse a `.git` path segment
  or an SSH principal other than the hosting account.
- Never send a read token while test mode is on, so a fixture run that inherits
  credentials cannot disclose them to an overridden endpoint.
- Redact query strings and fragments, not only userinfo, and strip control
  characters from commit subjects and other repository-derived text.
- Require a reported candidate to still be a prerelease pointing at the commit
  that was built, and treat an exhausted run-page budget as a failed lookup
  rather than as a missing run.
- Require the promotion ref to name the canonical tag's commit, validate the
  promotion ref's version syntax before it reaches an API path, and re-check the
  release's target commit after the flag flip.

## [0.1.1] - 2026-09-22

Patch release correcting the portable Linux artifact build and Forgejo runner
integration.

### Fixed

- Added the static glibc toolchain required to build the operator
  peer-credential helper on the NixOS Forgejo runner.
- Removed the unsafe dynamically linked fallback that could embed `/nix/store`
  paths in portable artifacts.
- Added an ELF portability check rejecting helpers with a dynamic interpreter.
- Preserved artifact provenance, checksum, and source-commit verification.

## [0.1.0] - 2026-09-22

First intentional pre-1.0 release line. This release is usable for the
recorded Linux deployment path, but the public contracts and broader production
support boundary remain subject to change.

### Added

- Narrow Unix-socket `nookd` service boundary and stdio MCP proxy.
- Credential-separated Notesnook authentication and encrypted local state.
- Bounded fetch-only read sync and read-only MCP tools.
- Approval-gated operator note browsing, search, get, create, edit, and undo.
- Fail-closed authorization, notebook-scoped policy evaluation, operation
  ownership, and categorical error handling.
- Linux artifact build, verification, systemd installation, health checks, and
  transactional release activation.
- Regression coverage and live acceptance for the notebook-membership fallback
  used by operator authorization.

### Known limitations

- The project remains pre-alpha and the API/configuration contracts may change.
- The broader production-MVP release gates are not all closed.
- Delete is intentionally not part of the bounded operator notes surface.
- Sync and mutation support remain narrowly scoped; do not infer general account
  or cross-device support from the validated scenarios.

[0.1.3]: https://git.montycasa.net/patrick/NookBridge/releases/tag/v0.1.3
[0.1.2]: https://git.montycasa.net/patrick/NookBridge/releases/tag/v0.1.2
[0.1.1]: https://git.montycasa.net/patrick/NookBridge/releases/tag/v0.1.1
[0.1.0]: https://git.montycasa.net/patrick/NookBridge/releases/tag/v0.1.0
