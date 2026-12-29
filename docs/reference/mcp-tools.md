# MCP tool reference

`nook-mcp` is a stdio proxy for the local `nookd` Unix socket. It has no
Notesnook credentials, database key, or state-directory access. The compiled
tool set is closed: it contains no generic RPC dispatcher, filesystem access,
authentication, Vault unlock, prompts, or resources.

Availability is determined by the root-owned daemon policy. A listed tool is
not automatically authorized for every deployed client.

| Tool | Purpose | Important constraints |
| --- | --- | --- |
| `notesnook_search_notes` | Search local note titles. | Non-empty query; optional `limit` 1–64 bounds the returned hits in the daemon's order. Returns title-only hits. |
| `notesnook_status` | Report bounded sync status. | No input; no credentials, paths, or note content. |
| `notesnook_list_notebooks` | List local notebooks. | No input; returns bounded identifiers, titles, and selected metadata. |
| `notesnook_get_note` | Retrieve bounded note metadata, plus a bounded decoded Markdown content view when available. | Requires exactly one target form: an opaque note identifier (`id`); an exact `path` (`"Notebook/Sub/Title"`, or a bare title for a note in no notebook); or `notebookPath` + `noteTitle`. Path forms resolve through the same exact-path resolver as `notesnook_delete_note`, are authorized against the path's notebook before any read, and map ambiguous or malformed paths to `invalid_request`. When settings overrides are configured, the resolved note's actual notebook is authorized as well; a note in no notebook is evaluated under the reserved `<root>` notebook context (see below), for both `id` and path reads. A note is treated as outside every notebook only when that is positively confirmed (the relations lookup is available, the notebook list was not truncated, and every notebook probe answered no); if confirmation is unavailable the note stays `not_found`. Response includes `contentStatus`: `"ok"` (content attached as `markdown`/`markdownBytes`), `"locked"` (note is Vault-locked; metadata returned, content withheld, reader never invoked), `"oversize"` (content exceeds the applicable framing bound — the response budget, or the accepted body bound when the caller negotiated a protocol-2 body read; defined precisely under [Privacy boundary for agents](../security-and-privacy.md#privacy-boundary-for-agents); withheld), or `"unavailable"` (no content reader; the note's lock state could not be decided; or content could not be decoded). Attachments remain excluded. Markdown at or below 65,536 bytes is returned whole, as before. Above it the answer is paged: an outline (at most 256 entries, plus the total and a truncation flag) and one page of at most 32,768 bytes. `page` addresses a global page, `section` an outline entry's first page, and an optional `integrityToken` from an earlier answer binds the call to that revision (a mismatch answers `status: "stale"`). A note that needs the negotiated large read answers `status: "preparing"` with a `handle`: poll with `{ handle }` until ready; do not treat preparing as a result. An unknown, expired or restarted handle answers `status: "expired"`. |
| `notesnook_create_note` | Create one bounded note. | Requires title and content; optional notebook identifier. Authorization required. A saved row over the sync item ceiling still succeeds and adds `syncWarning: "may_exceed_sync_limit"` plus `syncWarningMessage`. |
| `notesnook_append_note` | Append bounded Markdown. | Requires note identifier and expected revision. Authorization required. A composed row over the sync item ceiling still succeeds and adds the same optional warning fields. |
| `notesnook_update_note` | Update selected note fields. | Requires note identifier, expected revision, and a non-empty closed patch. Authorization required. A rewritten row over the sync item ceiling still succeeds and adds the same optional warning fields. |
| `notesnook_delete_note` | Move one exact-path note to trash. | Destructive, policy-controlled operation. It is not included in `readWriteNoDelete`. |
| `notesnook_sync` | Request outbound synchronization. | Explicit, policy-controlled operation; no caller-selected sync mode. Refused with `unapproved_pending` while operator- or unknown-origin changes are pending, and a malformed pending batch also produces `unapproved_pending`. Any operator-role client on the daemon's operator socket may approve those markers; MCP has no approval method, and only the CLI requires a terminal. Do not retry; local changes are committed and safe; tell the user. |

The Markdown returned by `notesnook_get_note` is a bounded, read-only projection and may be approximate: decoration is dropped and attachments may be represented by placeholders. It is not an edit preimage.

## Bounds and failures

Inputs have fixed shape and framing limits. Create, append, and update content
up to 27,000 UTF-8 bytes (`RPC_CONTENT_BYTES`) travels in one inline frame;
there is no NookBridge content cap below the transport ceiling, and larger
content travels through the protocol-2 declared-body path up to
`REQUEST_BODY_BYTES` (256 MiB). The proxy validates before opening a socket
request, and the service validates again at its policy boundary. It returns
categorical errors rather than raw socket failures, upstream messages, paths,
credentials, revisions, or note content.

A successful `notesnook_create_note`, `notesnook_append_note` or
`notesnook_update_note` whose produced Notesnook sync row may exceed the
open-source sync server's item size limit still succeeds and additionally
returns `syncWarning: "may_exceed_sync_limit"` and `syncWarningMessage`. The
limit applies to the note as stored (HTML with block IDs), not its text: the
serialized stored row is larger than the Markdown written. For ordinary
paragraph prose the warning starts near 8 MiB of Markdown; for very short or
numerous blocks it starts much earlier (about 1.1 MiB for one-character
paragraphs). The note was saved locally but may not sync and may hold up
other changes waiting to sync, and splitting it into smaller notes would avoid
the warning. The limit comes from the open-source sync server and is
unverified for the hosted service. Both fields are additive and optional;
results below the limit omit them.

Unavailable `notesnook_get_note` results may additionally include
`contentReason: "reader_unavailable"` (no content reader capability) or
`"read_failed"` (the read failed). This field is optional for compatibility:
clients must continue accepting the earlier reason-omitting `unavailable`
shape. It appears only with `contentStatus: "unavailable"`; locked and
oversize results contain neither content nor a reason.

Tool errors are returned as a JSON text block with a closed `code` and fixed,
redacted `message`. The update tool may also return a bounded `reason`, but only
when `code` is `invalid_request`: `invalid_input`, `empty_patch`,
`invalid_patch`, `non_actionable_patch`, or `request_rejected`. Input/patch
reasons describe checks completed locally before dispatch; `request_rejected`
means the downstream client or service rejected an update request without a
more specific public reason. The socket client can refuse local serialization
before dispatch, so this reason does not by itself prove that the service saw
the request. A thrown socket-client call maps to `service_unavailable`. Other write
tools do not expose this update-only reason field. The shared RPC error
envelope is unchanged; readers must tolerate historical error results without
`reason` and should not infer a new wire-level error field from the MCP result.

For the operator CLI, categorical reason display is currently specific to
`nookctl notes browse`: it displays only the allowlisted
`service_unavailable`, `sync_failed`, or `invalid_response` reason, falling
back to `service_unavailable` for unknown values. This does not change other
`nookctl notes` command formatting.

`local_sync_marker_failed` means the local write committed but its sync intent
was not persisted ("Local change committed; sync intent not persisted"). The
change exists locally, so do not retry the write: a retried
`notesnook_create_note` would create a duplicate note. The same code is used at
every layer (RPC, audit outcome, socket client, MCP).

`unapproved_pending` means the sync was refused while operator- or
unknown-origin changes were pending, or because the pending batch was malformed.
The fixed message is "Unapproved pending changes". Do not retry; the local
changes are committed and safe; tell the user.

`notesnook_sync` reports `sync_failed` when the sync server does not accept a
batch (`PushItems` returns anything other than `1`). The local rows stay
unsynced and the pending markers are kept, so `notesnook_status` still reports
unsynced changes and a later explicit sync retries them. Batches the server
accepted earlier in the same sync stay synced and are not sent again, so a
retry sends only the remaining rows and does not duplicate the accepted ones.

Approval is bounded by the highest blocking sequence shown to the operator.
Writes made after that listing remain unapproved and continue to block sync.

The approval method's empty-parameter form is a read-only preview that returns
blocking counts and the highest sequence without changing markers or saving state.

The create outcomes are distinct. `local_sync_marker_failed` means a
marker failure **after** a committed write (do not retry the create).
`sync_failed` on a create means the write-ahead marker failed **before** any
write: nothing was committed, so a retry is safe.

Write operations use optimistic revision checks. A stale revision, conflict,
locked Vault, unavailable service, or failed synchronization is an outcome to
handle explicitly; the proxy does not automatically resolve conflicts or retry
an unsafe operation.

The historical Stage 6 read-only contract is recorded in
[the MCP proxy record](../engineering/stages/stage-6-mcp-proxy.md). This reference describes the
current compiled tool definitions; keep both records accurate as the interface
changes.

## Settings: the reserved `<root>` notebook context

`<root>` is simply the name of the notebook context that holds notes in no notebook. Treat it like any other notebook in permission rules: put it in an override's `notebooks` list, and apply the same read, edit, delete, and create permissions, defaults fallback, and specificity/precedence rules used for any notebook name. In particular, an explicit `<root>` rule beats `*`, just as an explicit notebook-name rule does. For read, edit, and delete, `*` matches confirmed root notes just as it matches notes in any notebook.

The differences are limited to these details:

- `<root>` is a reserved name, so it never matches a real notebook titled `<root>`.
- `*` does not match a create request that specifies no notebook.
- A note is treated as root only when its absence from every notebook is confirmed; otherwise it remains `not_found`.
- The loader accepts only exact `<root>` in `notebooks` lists. It rejects look-alikes such as `<ROOT>` and `<root>/x`, and rejects `<root>` in `notes` lists.
- A Vault-locked root note still returns `contentStatus: "locked"` with no content.
- Previously, evaluator rules always refused root notes. As a result, existing `*` allow rules now also reach confirmed root notes.
