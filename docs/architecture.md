# Architecture

NookBridge keeps the MCP-facing process separate from the authenticated
Notesnook client:

```text
MCP client → nook-mcp → Unix socket → nookd → @notesnook/core → Notesnook
```

- `nook-mcp` is a stateless stdio proxy. It has no Notesnook credentials,
  encryption keys, or state-directory access.
- `nookd` is the trusted daemon. It enforces policy, owns encrypted local state,
  performs approved synchronization, and exposes only a narrow local RPC
  surface.
- The Unix socket is permission-controlled and is the only normal interface
  between the MCP client and the daemon.
- The deployment injects the database key as a systemd credential; the key does
  not belong in the code repository, Nix store, or MCP configuration.

## Projection worker

Decoding a stored document and serializing it to Markdown are the two parts of a
note read that spend the event loop, and they need nothing but their arguments.
They run in one long-lived `worker_threads` worker, created on first use, one job
at a time. Concurrency is one because the work is the daemon's heaviest and the
point is to keep the main thread free, not to add throughput; the surface that
feeds it is bounded by the service's own request budget, so a second worker would
compete for the same CPU and the same file descriptors without answering more
reads.

Two numbers answer two different questions, and they are deliberately separate:

- `WORKER_ROUTING_CHARS` (32,768) decides whether a row is worth handing to the
  worker. Below it the copy costs more than the projection.
- `MAIN_THREAD_ROW_CHARS` (262,144) decides whether a row that must be projected
  on the main thread is large enough to be worth serialising.

A read goes to the worker from its first attempt when the stored document is over
`WORKER_ROUTING_CHARS`, or when it offered to take its Markdown as a declared body
(which is what the retry after `oversize` does). A row at or under the routing
threshold stays on the main thread: the handover would cost more than the work.

The budget is unreachable in the shipped daemon: every snapshot reader refuses a
row over `STORED_CONTENT_READ_BYTES` (262,144 UTF-8 bytes), and this budget counts
UTF-16 code units, which are never more than the UTF-8 bytes of the same text. A
row large enough to need the slot is refused before it gets here. The gate is
therefore exercised only by tests and by a host that injects a smaller budget
until #337 raises that refusal.

A row over that budget also takes the process-wide large row slot. The gate bounds
the rows held *under the permit*, which is one. It does not bound the rows in
flight: every read fetches and measures its row before it can take the permit,
reads run in parallel under the shared read lock, and nothing here limits how many
are being fetched. What keeps a row out of the wait is the read's own drop before
it parks. The census is the documented exception — it has no snapshot to retake, so
it keeps its row for as long as it waits, alongside the permit holder's.

A read that finds the slot held cannot answer `busy`: that answer belongs to the
wire body protocol, and a caller that made no offer never entered it. It drops the
row it fetched, waits for the slot under the request budget it already has, and
takes the permit when it arrives. Only then does it re-take the snapshot, which
re-checks the revision and the lock; a row that shrank while it waited is projected
from the row it re-took, and the permit is given back before that projection runs,
because a row under the budget must not keep the next read waiting. If the request
budget runs out first, the read answers `unavailable`, which is true: this daemon
could not produce the body in time.

Whether a read waits is decided by the row it fetched. A read that takes the
permit straight away keeps that row and does not re-read. A read that has to wait
drops its row before parking and waits; the permit it is later given covers its
second snapshot, which re-checks the revision and the lock before the projection
runs. So the permit is never held across the wait, and the row it drops is gone
before that wait begins. If the row shrank by then, the permit goes back before the
projection runs.

The slot bounds that wait; it does not bound the projection that follows it, so a
granted read can still run past its request — its worker has its own deadline, and
the server's timeout drops the response either way.

The main thread keeps everything that is a decision: the lock check, the content
refusal, the response preflight and the write path. The worker receives the
*derived* placeholder key (32 bytes, its own buffer) in `workerData`, never the
database key.

A worker that times out, runs out of memory or crashes does not take the daemon
with it. A read that offered a body — the retry of a read that did not fit one
frame — answers `unavailable`, the same categorical answer an unreadable note
already got. A read that made no offer falls back to projecting inline, so a
caller that did not negotiate never sees a different answer because the daemon
grew a worker. The death is recorded with a closed reason (`timeout`, `heap`,
`crash`), never with a message or a row, and the worker is replaced. After three
deaths inside a minute the worker path answers `unavailable` for thirty seconds
while reads that do not use it are unaffected.

Worker deaths are recorded by the host itself as a closed
`{ event: "projection.worker.exit", reason }` record, which `nookd` logs. They are
deliberately not service-audit records: that vocabulary is shaped around an RPC
method, an outcome and peer credentials, and a worker death has none of the three.
The host's own record is closed for the same reason the audit vocabulary is —
there is nowhere in it to put a message, a path or a note.

One job runs at a time and each job's deadline starts when it is dispatched, so a
job that waits behind earlier ones keeps its whole budget. The queue is bounded by
the service's own connection and operation caps rather than by this host.

The bounds the worker runs at are still staging values; issue #337 replaces them
with Notesnook's own limits.

The full design, including package/deployment targets and non-goals, is in the
[implementation plan](implementation-plan-v1.5.md#3-proposed-architecture).
