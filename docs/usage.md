# Usage

## Task-list titles

A native rich task list may carry an optional title of at most 256 UTF-8 bytes. The versioned Markdown representation uses `:::nookbridge list task-list title="NookBridge Tasks"`. Omit `title=` to remove the title. Empty titles normalize to absent. Titles on simple checklists and unsupported/nested native title shapes remain opaque rather than being reinterpreted. Legacy unversioned edits are refused when stored content contains task-list title metadata, because the legacy writer cannot preserve it. The v1 document format is bound to the native source context/revision and does not promise forward compatibility with unknown versions.

**Source provenance caveat:** the `title`/`data-title` representation comes from `packages/editor/src/extensions/task-list/task-list.ts` in Notesnook editor commit `53c2a3500c05ba193dfb90791d6c7a1f82eac82c`. The runtime dependency remains `@notesnook/core` 8.1.3; that package version does not establish the editor version used by a live client. Matching-client visual acceptance remains a separate gate.

## Note links (`nn://`)

Credential-free `nn://...` note links are supported in the versioned/document
Markdown surface: they parse and serialize there, are handled by native
decode/encode, and are preserved by the read-only projection. To write one
through the write surface, use the versioned note-document Markdown format
(`<!-- nookbridge:format=note-document-v1 -->` header / versioned path).

Still refused:

- the legacy flat-markdown link syntax `[text](...)` on the legacy write path
  (the legacy codec cannot encode links and would flatten them);
- images (`![]()`, `![[...]]`);
- credentialed `nn://` links; and
- other schemes (`javascript:`, `data:`, `file:`, `tel:`, fragments, relative
  links) as modeled links.

`nn://` is not accepted as a fetched `src`.

Before this change, an `nn://` link caused native decode `url_inert` and the
fallback projection dropped the href (kept text only). It is now modelled and
round-trips.

Unverified: Notesnook client rendering of `nn://` as a clickable internal link
in every surface, and the exact id form beyond the opaque credential-free
`nn://...` shape.

## MCP client connection

The approved local MCP client launches the thin proxy over stdio and supplies
the deployment's Unix socket explicitly:

```text
nook-mcp --socket /run/nookbridge/nookbridge.sock
```

The socket must be an absolute path. The proxy has no implicit socket default,
does not read NookBridge state, and owns no Notesnook credentials. MCP protocol
messages use stdout; diagnostics use stderr.

The service policy, owned by the deployment administrator, controls which
bounded operations are available. The MCP proxy registers a closed set of
read, write, single-note delete, and explicitly requested synchronization
tools; an unavailable tool must be denied by the service policy rather than
silently widened. The [MCP tool reference](reference/mcp-tools.md) describes
the currently compiled surface and its safety constraints.

## Note write size

There is no NookBridge note-size limit below Notesnook's own, and Notesnook
has none: create, append and update accept any content or title the transport
can carry. The transport ceiling is `WRITE_TRANSPORT_BYTES` (256 MiB): the
MCP stdio buffer, the declared request body, the produced row and the
operator undo record are each sized to it, so it is never the binding limit
for a note `nookd` can hold in memory. Content above the single-frame inline
threshold (27,000 UTF-8 bytes for create, append and update bodies,
`RPC_CONTENT_BYTES`) travels through the existing protocol-2 body path
automatically, up to `REQUEST_BODY_BYTES` (256 MiB); the 27,000-byte value is
framing, not a content cap. Deadlines scale with the byte count
(`scaleDeadlineForBytes`, with separate transfer and processing rate floors),
so a large write gets more time rather than a refusal. The stored-row gate, the
P admission and the pending push budget no longer refuse a write for size; a
row too large for the Notesnook sync server stays local and simply cannot be
pushed, exactly as a large note behaves in Notesnook itself.

When a successful create, append or update produces a stored sync row larger
than the open-source Notesnook sync server's per-item ceiling (12,533,744
UTF-8 bytes of the serialized row P), the result also carries the optional
additive field `syncWarning: "may_exceed_sync_limit"`. The limit applies to
the note as stored (HTML with block IDs), not its text: P is the serialized
stored row, so the stored row is larger than the Markdown you wrote. For
ordinary paragraph prose the warning starts near 8 MiB of Markdown; for very
short or numerous blocks it starts much earlier (about 1.1 MiB for
one-character paragraphs). The note is still saved locally, but it may not
sync and may hold up other changes waiting to sync; splitting it into smaller
notes would avoid the warning. The ceiling comes from the open-source sync
server and is unverified for the hosted service. Results at or below the
ceiling omit the field, so ordinary results are unchanged.

## Note read size

`notesnook_get_note` returns Markdown for every stored note. NookBridge imposes
no note-size limit stricter than Notesnook's own, and Notesnook has no explicit
note-size limit, so there is no row-size gate: a note is read structured where
the decoder can handle it, and through the streaming read-only fallback
(linear, iterative, bounded by nesting depth plus output) where it cannot.
Edits to such a note are no longer refused for its size: MCP tool content, the
write contract and the stored-row gate carry no note-size rule below the
transport ceiling (256 MiB, see "Note write size"). Rows the bridge writes
carry Notesnook block ids; a row stored without ids by another writer is read
through the pure by-id content reader when the note names its content row, so
core's first-read rewrite (issue #366) is not triggered on the read path.

What bounds an answer is framing. A read that does not offer to accept a body
is bounded by the single response frame (65,536 bytes less the envelope and
the note's charged metadata); over it the answer is `oversize` and the proxy
retries with `accept`. A protocol-2 body read carries up to
`RESPONSE_BODY_BYTES` (256 MiB, the transport buffer), and the time budgets
scale with the row instead of refusing it. The operator surface (`nookctl`) is
still single-frame: an operator read or write is one 64 KiB frame, so a note's
Markdown over that bound cannot be returned by `nookctl notes get` or the
operator view until the operator socket grows a body path (a follow-up).

A span that killed the worker is remembered by a one-way fingerprint (daemon
memory only, bounded and expiring): repeating it is routed to the fallback at
once, without a worker job or another death, while a changed note gets a fresh
attempt. When the strict chunked projection refuses or misses, one whole-job
fallback runs under the remaining request budget; while it runs it occupies
the single worker, so other reads wait behind it in FIFO order. A read that no
worker can serve is projected on the daemon's main thread in slices, yielding
between them, so the event loop stays responsive.

### Paging

Markdown at or below 65,536 bytes is returned whole, exactly as before. Above
it, `notesnook_get_note` returns:

```json
{
  "kind": "note",
  "note": { "id": "...", "title": "...", "revision": "..." },
  "contentStatus": "ok",
  "markdownBytes": 123456,
  "integrityToken": "0123456789abcdef0123456789abcdef",
  "outline": {
    "entries": [{ "index": 0, "level": 1, "title": "...", "byteOffset": 0, "page": 0 }],
    "totalHeadings": 42,
    "truncated": false
  },
  "page": { "index": 0, "pageCount": 4, "bytes": 32000, "markdown": "..." }
}
```

- `page: <n>` addresses a global page; an out-of-range page is
  `invalid_request`, never clamped.
- `section: <n>` addresses the first page of outline entry `n`. Only the first
  256 headings are addressable this way; later headings are reached by `page`.
- `integrityToken` is optional. Pass the token from your fetch: a token that
  does not match the cached revision answers `{ "status": "stale" }`. Omitting
  it is allowed and returns the cached entry's token.
- Pages are cut at Markdown block boundaries and packed to 32,768 UTF-8 bytes.
  A single oversize block is split by lines and then by UTF-8-safe character
  slices. The pages always concatenate back to the exact Markdown.

The proxy caches the projected note in process memory only: at most 256 MiB of
Markdown across 8 notes, with a 10-minute idle lifetime and a 60-minute
absolute lifetime. It never writes note bodies to disk or logs. Before serving
any cached page it re-checks the note with the daemon; a note that was locked,
moved under a read-denied policy, or deleted answers that categorical result
and the cache entry is dropped. A revision change drops the entry and starts a
fresh fetch.

When a note needs the negotiated large read, the first answer is:

```json
{ "kind": "note", "status": "preparing", "handle": "...", "phase": "running", "pollAfterMs": 2000 }
```

Call the tool again with `{ "handle": "..." }` until it is ready. Do not treat
`preparing` as a result. A handle answers `{ "kind": "note", "status":
"expired" }` when it is unknown, too old, or the proxy restarted: call again
with the note selector. An aborted poll does not cancel the background fetch.
The proxy runs at most two fetches at once; further requests queue behind them.

Until the daemon's own ceiling-scale read wall is shortened, a fetch near the
top of the current bound can exhaust the daemon's 42 s negotiated read race and
answer `service_unavailable`: the paging mechanics are unchanged, and the wall
arrives with the daemon's ceiling step.

## Operator CLI

`nookctl` is an administrative CLI, not an MCP replacement. A production
deployment may install it as a wrapper around the built CLI. In a source
checkout, invoke the same entry point as `node dist/cli.js` after building.
Its help lists the available command families:

```text
nookctl help                 # deployed wrapper
node dist/cli.js help       # source checkout
```

Some command trees are deliberately gated, are intended only for development
or acceptance work, or require explicit approval flags. In particular:

- Do not use CLI authentication commands in place of production provisioning.
- Do not pass note bodies through argv or environment variables; bounded CLI
  operations that accept content use standard input and explicit approvals.
- Do not enable a command solely because it is present in `nookctl help`.

For settings, use `nookctl settings show` and `nookctl settings validate` for
inspection. In Nix-managed deployments, settings edits are intentionally
unavailable from the CLI; change the root-owned deployment configuration.

The [operator CLI reference](reference/cli.md) distinguishes safe inspection
commands from actions that require an explicit approval or an interactive TTY.
