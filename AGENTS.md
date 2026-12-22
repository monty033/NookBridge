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
- **Amendment (owner-authorized, see `docs/security-and-privacy.md`):** `notes.get` / `notesnook_get_note` MAY return a decoded Markdown projection of note content (`contentStatus: "ok"`), and the write surface MAY carry a note of any size. NookBridge imposes no note-size limit stricter than Notesnook's own, and Notesnook has no explicit note-size limit: every stored note reads through the daemon's RPC surface (structured where the decoder can handle it, through the streaming read-only fallback where it cannot), and no bound may refuse a write because of content or title size. What remains is transport memory and framing: the single-frame RPC response (65,536 bytes) stays for a read that does not negotiate a body and for the operator surface (`nookctl` is still single-frame, 64 KiB, until the operator socket grows a body path); a negotiated protocol-2 read may carry a body up to `RESPONSE_BODY_BYTES` (256 MiB), and a write buffer that must exist whole is sized at `WRITE_TRANSPORT_BYTES` (256 MiB). Time bounds may stay only if they scale with size, never refusing a valid operation merely for being large. The MCP proxy keeps content only in a bounded, memory-only cache (256 MiB across 8 notes, 10-minute idle and 60-minute absolute lifetimes, never written to disk or logs) and revalidates the note with the daemon before serving any cached page. The prior categorical ban on note bodies covered the cloud-exfiltration risk of body content crossing an LLM boundary; the owner has accepted that risk for this local/self-hosted deployment and manages access instead via Notesnook's native per-note lock feature (which this surface still honors: a `locked` note's metadata flag suppresses the content read before the reader is ever called) and standard permission settings. Still forbidden: the raw `Database`, generic transport, collection mutators, and file-storage writes.
- Normalize upstream failures to categorical errors without forwarding causes, paths, credentials, or note corpus data.

## Documentation source of truth

- `docs/implementation-plan-v1.5.md` is the roadmap and acceptance-gate source of truth.
- `docs/stage-3-live.md` records the Stage 3 proof and operator reproduction path.
- `README.md` is the concise project status and orientation document.
- Use Forgejo issues for discrete follow-up work; do not create a duplicate `TODO.md` roadmap.
