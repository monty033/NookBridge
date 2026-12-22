# NookBridge contributor guidance

## Repository workflow

- The canonical target is `patrick/NookBridge`; `origin` is the `bernie/NookBridge` fork (renamed from `openclaw/NookBridge`; the old URL redirects). Open pull requests from `bernie:<branch>` into `patrick/NookBridge:main`.
- Keep `main` clean. Start work from a current `upstream/main` on a dedicated branch.
- Before a PR, run the relevant checks, review the exact diff, and verify the PR head/base refs after creation.
- Do not commit generated state, credentials, or local build output.

## Development commands

Run Node commands inside the pinned offline shell:

```bash
nix develop --offline --command just check
nix develop --offline --command just stage3-test
```

`package.json` is the canonical script layer. `Justfile` provides thin operator shortcuts; do not duplicate build logic there.

## Security boundaries

- Never place Notesnook passwords, MFA codes, tokens, encryption keys, or state contents in chat, argv, environment snapshots, logs, commits, or PR descriptions.
- Keep live authentication in the echo-disabled interactive TTY flow.
- Do not inspect or commit generated `var/` state. `dist/` and `node_modules/` are generated dependencies.
- The read-only sync boundary accepts only `{ type: "fetch" }`. Never add `full`, `send`, or `force` to that surface; upstream `full` includes a send phase.
- Do not expose the raw Notesnook `Database`, generic transport, collection mutators, or file-storage writes through the read-only projection.
- **Amendment (owner-authorized, see `docs/security-and-privacy.md`):** `notes.get` / `notesnook_get_note` MAY return a bounded, decoded Markdown projection of note content (`contentStatus: "ok"`). The only content limit this project intends is Notesnook's own: NookBridge must not cap note content below what Notesnook accepts. That limit is not in force yet. A single-frame read is bounded by the response frame every client accepts. A negotiated protocol-2 read may return a stored row up to `STAGING_READ_ROW_BYTES` (4,198,400 bytes of P, the serialized row as Notesnook syncs it), projected span by span in the worker under a 30 s deadline and carried as a body up to `RESPONSE_BODY_BYTES` (8 MiB); a body read over that bound answers `oversize`. The MCP proxy keeps such content only in a bounded, memory-only cache (64 MiB across 8 notes, 10-minute idle and 60-minute absolute lifetimes, never written to disk or logs) and revalidates the note with the daemon before serving any cached page; that cache bound is part of this bounded-projection statement. A stored row over that P bound is refused (`unavailable`), and a read that does not negotiate a body answers `oversize` without projecting when its row is over 262,144 bytes. Those bounds — the stored-row threshold, the wire body bound, the decoder limits and the read-only fallback's own caps, now sized to the 4 MiB step — are staging values that issue #337 replaces with Notesnook's own limits. A caller that does not negotiate a response body stays bound by the single-frame response frame, which is not a staging value: every client has to accept it. The prior categorical ban on note bodies covered the cloud-exfiltration risk of body content crossing an LLM boundary; the owner has accepted that risk for this local/self-hosted deployment and manages access instead via Notesnook's native per-note lock feature (which this surface still honors: a `locked` note's metadata flag suppresses the content read before the reader is ever called) and standard permission settings. Still forbidden: the raw `Database`, generic transport, collection mutators, and file-storage writes.
- **Amendment (owner ruling, unbounded writes; supersedes earlier size rulings for the write path):** NookBridge must impose no note-size limit stricter than Notesnook's own. The vendored `@notesnook/core` 8.1.3 has no explicit note-size limit (`notes.add`, `Content.add` and title handling apply none; sync pushes whole rows in 100-item batches with no 413 handling), so no bound may refuse a write because of content or title size. What remains is transport memory: the single-frame RPC/operator frame stays as pure framing (larger content uses the existing declared-body path), and a buffer that must exist whole is sized at `WRITE_TRANSPORT_BYTES` (256 MiB) so it is never the binding limit for a note `nookd` can hold in memory. Time bounds may stay only if they scale with size (`scaleDeadlineForBytes`), never refusing a valid write merely for being large. Locks, read policy, expected revisions, categorical errors and the read-only sync boundary are unchanged. See `docs/security-and-privacy.md` and `docs/usage.md`.
- Normalize upstream failures to categorical errors without forwarding causes, paths, credentials, or note corpus data.

## Documentation source of truth

- `docs/implementation-plan-v1.5.md` is the roadmap and acceptance-gate source of truth.
- `docs/stage-3-live.md` records the Stage 3 proof and operator reproduction path.
- `README.md` is the concise project status and orientation document.
- Use Forgejo issues for discrete follow-up work; do not create a duplicate `TODO.md` roadmap.
