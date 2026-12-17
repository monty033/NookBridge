/**
 * NookBridge Stage 1 — single-instance locking.
 *
 * Gate 1.4 requires that a second DB-owning process against the same
 * state be **rejected** or **blocked predictably**.  The lock file is
 * the rejection mechanism: an exclusive create (mode `wx`) with
 * permissions 0o600.  An in-process cache tracks the same lock so the
 * same process can hold the lock while building two storage handles
 * against the same state (used by the doctor diagnostic, which opens
 * the DB to verify it can be decrypted).
 *
 * Holder identity (issue #370): every writer records a small versioned
 * JSON line, `{"v":2,"pid":N,"boot":"<boot_id>","start":"<ticks>","token":"<hex>"}`:
 * the PID, the kernel boot ID (`/proc/sys/kernel/random/boot_id`), and
 * the holder's process start time (field 22 of `/proc/<pid>/stat`).
 * A `token` distinguishes two acquisitions so ownership can be proved
 * after a rename/re-read; it is never logged.
 *
 * Acquisition refuses ONLY when the existing record is from the current
 * boot AND that exact process (same PID, same start time, not a zombie)
 * is alive.  Otherwise the record is stale and is reclaimed under a
 * reclaim gate (below), so exactly one of any number of racing starters
 * wins.  A successful reclaim emits one categorical
 * `startup.lock.stale_reclaimed` log line with no paths and no PIDs.
 *
 * Identity-less records (review round 2, #370): no lock artefact without
 * a verifiable live holder may block startup forever.  One temporal rule
 * covers every identity-less artefact — a legacy bare-PID lock, an empty
 * lock, a corrupt or oversized regular-file lock, and a reclaim-gate
 * directory with an absent or empty holder:
 *
 *   - Predating the boot: file mtime before the kernel boot time
 *     (`btime` in `/proc/stat`) → stale, any format.  The artefact was
 *     necessarily left by a previous boot (e.g. a legacy lock naming the
 *     PID this starter was deterministically assigned at reboot).
 *   - Predating the putative holder: for a legacy record naming a live
 *     PID (ours included), file mtime before that process's start by
 *     more than `HOLDER_START_TOLERANCE_MS` (2 s) → stale: a record
 *     cannot predate its holder, so we did not write it (own PID) or the
 *     named process did not write it (another live process, e.g. a live
 *     nookd-named process after a reboot).  Holder start is **derived**:
 *     `btime_ms + field22_ticks × 1000 / USER_HZ`, with `USER_HZ = 100`
 *     hard-coded — Linux's fixed userspace ABI value (`sysconf(
 *     _SC_CLK_TCK)` / `getconf CLK_TCK` reports 100 here; Node cannot
 *     call sysconf).  The `/proc/<pid>` directory mtime must NOT be
 *     used: on this kernel it is the inode-instantiation (first-lookup)
 *     time, not the process start (review round 3 probe: a lock written
 *     at start+0.3 s precedes a dir first looked up at +2.0 s, which
 *     would falsely reclaim a live holder — the dangerous direction).
 *     The derived value is always ≤ the true start (btime is floored to
 *     whole seconds, measured −0.98 s; tick conversion truncates), and
 *     the 2 s tolerance (1 s btime floor + filesystem mtime granularity)
 *     makes every residual error refuse-leaning.  See the error-direction
 *     table below.
 *   - Grace age: an empty, corrupt/oversized regular-file, or
 *     absent/empty-gate-holder artefact older than
 *     `IDENTITYLESS_LOCK_GRACE_MS` (5 s) → stale.  A genuinely in-flight
 *     acquirer cannot be endangered by this: the create→write window in
 *     `finishAcquisition` is sub-millisecond with no await in between,
 *     and even a process paused inside that window fails its own
 *     re-read verification (inode+record at the path) closed after its
 *     empty file is reclaimed — it can never become a second holder.
 *     Fresh identity-less artefacts (current boot, within grace, and
 *     not predating any named holder) keep refusing.
 *
 * Error direction per rule (review round 3): false-reclaim (stale when a
 * live holder exists) must be impossible from clock/granularity effects;
 * every rule below errs toward refuse, except where noted:
 *
 *   | Rule | Inputs | Error direction |
 *   |---|---|---|
 *   | v2 exact (boot+PID+start) | kernel IDs, no clocks | exact; no temporal error |
 *   | Predates boot (mtime < btime) | btime is a floor; a file written in the boot's first second has mtime ≥ btime | refuse-leaning; false-stale only on a wall-clock step-back across boot (accepted theoretical residue) |
 *   | Predates holder (derived start − 2 s tolerance) | derived ≤ true start (btime floor ≤1 s, tick truncation); tolerance covers floor + fs mtime granularity | refuse-only: predation is declared only past the tolerance, so granularity can only delay a reclaim, never cause one |
 *   | Grace age (empty/corrupt/gate > 5 s) | regular on-disk mtimes | false-stale vs a paused acquirer is safe: finish-verification fails it closed (single holder preserved) |
 *   | Gate absent-holder (dir mtime + grace) | regular directory mtime | as grace row |
 *   | Legacy dead/zombie, cmdline nookd check | /proc liveness/argv, no clocks | no clock error direction |
 *
 * Fresh identity-less artefacts always refuse; only oversized/corrupt
 * *regular* files and the classes above can become stale by time.
 *
 * Legacy specifics, within that rule:
 *
 *   - A legacy bare PID (`"<pid>\n"`, the pre-v2 format) with a live
 *     holder named by a same-boot, post-holder-start file is reclaimed
 *     only when the PID belongs to a process that is not a nookd —
 *     detected by reading `/proc/<pid>/cmdline` and checking only whether
 *     some argument's basename is `nookd`/`nookd.js`; the argv itself is
 *     never logged, stored, or forwarded.  A live PID that cannot be
 *     classified this way and a live nookd are refused.  The pre-v2
 *     two-line form (`"<pid>\n<start>\n"`) is treated the same way, except
 *     that an exact PID+start-time match is refused without the cmdline
 *     check and a start-time mismatch is reclaimed as PID reuse.
 *   - A corrupt or oversized **regular** file is a torn write from a
 *     dead holder once it is pre-boot or past grace (reclaimed above);
 *     while fresh it fails closed with a categorical
 *     `startup.lock.format_invalid` line.  Symlinks and non-regular
 *     files always fail closed with that log: no crash of this code can
 *     produce one (writers only ever create regular files), so one is a
 *     deliberate local tamper signal in a 0700 service directory and
 *     stays operator territory.  No paths or PIDs are logged either way.
 *   - Without `/proc` (non-Linux, or the boot ID / our own start time
 *     cannot be read) no reclaim is attempted at all: behaviour is the
 *     pre-#370 fail-closed `wx` refusal, plus a categorical
 *     `startup.lock.proc_unavailable` line.  Production is Linux.
 *
 * Race safety: the fast path is the atomic `wx` create.  Reclaim is
 * serialised by a gate directory `<lock>.reclaim` created with `mkdir`
 * (atomic, fail-if-exists) whose name is fixed, so at most one reclaimer
 * holds it at a time; fast-path acquirers never take the gate.  Holding
 * the gate, the reclaimer re-reads the lock, renames the exact stale
 * inode aside to a unique sibling name, verifies inode+bytes still match
 * the record it classified, discards that isolated file, and then wins
 * or loses on its own `wx` create.  A foreign replacement caught by the
 * verification is linked back to the lock path and never unlinked.  A
 * contender that cannot take the gate (a live holder, or a fresh
 * identity-less gate) refuses; a pre-boot or past-grace identity-less
 * gate is stale under the same temporal rule and is reclaimed by
 * renaming the whole gate directory aside, verifying directory
 * identity plus holder absent/empty state, discarding it, and retrying
 * `mkdir`.  A paused live reclaimer whose gate was taken loses safely
 * at its rename/`wx`/finish verifications, exactly like a paused `wx`
 * acquirer above.
 *
 * Release is unchanged in spirit: the file is renamed aside and removed
 * only when its inode and record still match (see
 * `releaseOwnedLockFile`), so release removes only our own lock.
 */

import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  linkSync,
  lstatSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

import { normaliseStateDir } from "./state-dir.js";
import { createLogger } from "../logging/logger.js";

/** Backing field for in-process lock holders. */
type HeldLock = { fd: number; path: string; ino: number; record: string };

const HELD: Map<string, HeldLock> = new Map();

/** Bounded lock/gate reads: a holder record is a few hundred bytes. */
const MAX_LOCK_RECORD_BYTES = 8_192;

/**
 * Grace for identity-less artefacts (empty/corrupt regular lock files
 * and absent/empty gate holders): fresh artefacts refuse (a genuine
 * acquirer is inside its sub-millisecond create→write window), older
 * ones are stale.  5 s is orders of magnitude beyond that window even
 * under load or scheduling delay, far below any operator-relevant
 * outage, and the finish-verification makes even a >5 s paused
 * acquirer fail closed rather than double-hold (see module header).
 */
const IDENTITYLESS_LOCK_GRACE_MS = 5_000;

/**
 * Linux USER_HZ: clock ticks per second for `/proc/<pid>/stat` field 22.
 * Fixed at 100 by the userspace ABI on all mainstream Linux architectures
 * (`sysconf(_SC_CLK_TCK)`; `getconf CLK_TCK` reports 100 on this host).
 * Node cannot call sysconf, so the ABI constant is hard-coded here.
 */
const USER_HZ = 100;

/**
 * Predation tolerance for the holder-start rule: a lock counts as
 * predating its putative holder only when its mtime is more than this
 * far before the derived holder start.  2 s covers the derived start's
 * full error budget — `btime` is floored to whole seconds (derived start
 * up to ~1 s early, measured −0.98 s) plus filesystem mtime granularity
 * — so every residual error refuses rather than reclaims (see the
 * error-direction table in the module header).
 */
const HOLDER_START_TOLERANCE_MS = 2_000;

const lockLogger = createLogger({ bindings: { component: "lock" } });

export function lockPath(stateDir: string): string {
  return join(normaliseStateDir(stateDir), "nookbridge.lock");
}

/**
 * Node has no atomic conditional unlink. Rename first isolates the current
 * directory entry, then inode/record verification decides whether it is ours.
 * We never unlink a file we have not first isolated and identified.
 */
function releaseOwnedLockFile(
  path: string,
  expectedIno: number,
  expectedRecord: string | undefined,
): "released" | "gone" | "foreign" {
  // Token generation runs before any rename.  A failure leaves the file at
  // `path`, so it is reported as foreign, not gone.
  let detached: string;
  try {
    detached = `${path}.release-${randomBytes(8).toString("hex")}`;
  } catch {
    return "foreign";
  }
  try {
    renameSync(path, detached);
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT" ? "gone" : "foreign";
  }
  try {
    const stat = lstatSync(detached);
    const matches =
      stat.isFile() &&
      !stat.isSymbolicLink() &&
      stat.ino === expectedIno &&
      (expectedRecord === undefined || readFileSync(detached, "utf8") === expectedRecord);
    if (matches) {
      unlinkSync(detached);
      return "released";
    }
    try {
      linkSync(detached, path);
      unlinkSync(detached);
    } catch {
      /* keep detached */
    }
    return "foreign";
  } catch {
    try {
      linkSync(detached, path);
      unlinkSync(detached);
    } catch {
      /* keep detached */
    }
    return "foreign";
  }
}

/**
 * Facts a held inspect lock needs to prove ownership at release.  The holder
 * record and inode are captured by {@link acquireInspectLock}; the caller never
 * supplies either, so it cannot release a file this acquisition did not create.
 */
export interface InspectLockHandle {
  /** The holder record written for this lock, in the shared format. */
  readonly record: string;
  /** True when the full holder record was written; false on a short/failed write. */
  readonly recordWritten: boolean;
  /**
   * Release the lock file only while it is still this handle's: the same inode,
   * and, when a full holder record was written, the same record.  Closes the
   * file descriptor.  Returns `"released"`, `"gone"` (no file at the path), or
   * `"foreign"` (a replacement this handle does not own, left in place).
   * One-shot: only the first call acts.  Any later call returns `"foreign"` and
   * touches nothing, so a stale handle cannot release a newer inspect lock.
   */
  release(): "released" | "gone" | "foreign";
}

/** Outcome of {@link acquireInspectLock}. */
export type InspectLockAcquire =
  | Readonly<{ kind: "acquired"; handle: InspectLockHandle }>
  | Readonly<{ kind: "locked" }>
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "indeterminate" }>;

/**
 * Acquire the single-instance lock for the read-only inspect path and return a
 * handle that owns its inode and holder record.
 *
 * This is deliberately separate from {@link tryAcquireLock}: inspect must not
 * enter the in-process `HELD` cache (a diagnostic may legitimately hold the
 * lock while inspect runs), and it must refuse — never reclaim — any existing
 * lock file, live or stale.  The exclusive `wx` create is the atomic gate; an
 * `EEXIST` is a held lock, `ENOENT` a missing state directory, and any other
 * create failure is indeterminate.
 *
 * The holder record is REQUIRED: a short or failed write still yields a handle
 * (`recordWritten === false`) so the caller can release the file it created,
 * but it must not proceed with the record unproven.
 */
export function acquireInspectLock(stateDir: string): InspectLockAcquire {
  const path = lockPath(stateDir);
  // Atomic, exclusive create; an existing file — live or stale — refuses.
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "EEXIST") return { kind: "locked" };
    // A nonexistent state directory has nothing to inspect.
    if (code === "ENOENT") return { kind: "missing" };
    // Any other failure to create the lock is unsafe to proceed past.
    return { kind: "indeterminate" };
  }

  // The inode is the proof of ownership at release.  Without it no release can
  // be proved, so the file is left for an operator and the fd is closed.
  let ino: number;
  try {
    ino = fstatSync(fd).ino;
  } catch {
    try {
      closeSync(fd);
    } catch {
      /* already closed */
    }
    return { kind: "indeterminate" };
  }

  // Holder record: the same one format the acquire path uses.  A short write is
  // a failed write, not a recorded one.
  const record = holderRecord();
  const recordBuf = Buffer.from(record, "utf8");
  let written: number;
  try {
    written = writeSync(fd, recordBuf, 0, recordBuf.length, 0);
  } catch {
    written = -1;
  }
  const recordWritten = written === recordBuf.length;

  // One-shot: the first release attempt is the only one that acts.  A retained
  // handle called again after a later acquisition must not re-run the rename
  // against that newer lock, so later calls touch nothing and report "foreign".
  let spent = false;
  const handle: InspectLockHandle = {
    record,
    recordWritten,
    release: (): "released" | "gone" | "foreign" => {
      if (spent) return "foreign";
      spent = true;
      try {
        return releaseOwnedLockFile(path, ino, recordWritten ? record : undefined);
      } finally {
        try {
          closeSync(fd);
        } catch {
          /* already closed */
        }
      }
    },
  };
  return { kind: "acquired", handle };
}

/**
 * Field 22 (`starttime`) of `/proc/<pid>/stat`, in clock ticks since boot,
 * plus field 3 (`state`).  The `comm` field can contain spaces and
 * parentheses, so parse from the last `)`; the fields after it begin at
 * index 0 for field 3, so field 22 is index 19.
 */
function readStartTimeTicks(pid: number): string | null {
  return readProcStat(pid)?.starttime ?? null;
}

function readProcStat(pid: number): { state: string; starttime: string } | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closing = stat.lastIndexOf(")");
    if (closing === -1) return null;
    const fields = stat.slice(closing + 2).split(" ");
    const state = fields[0];
    const starttime = fields[19];
    if (state === undefined || starttime === undefined || !/^\d+$/.test(starttime)) return null;
    return { state, starttime };
  } catch {
    return null;
  }
}

/** The kernel boot ID, or `null` when `/proc` cannot supply it. */
function readBootId(): string | null {
  try {
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return boot.length > 0 && !/\s/.test(boot) ? boot : null;
  } catch {
    return null;
  }
}

/**
 * The holder record for `pid`: one versioned JSON line carrying the PID,
 * the current kernel boot ID, that process's start time (or `null` where
 * `/proc` cannot supply it), and a random per-acquisition token.  Every
 * writer of the lock file uses this one format.
 */
export function holderRecord(pid: number = process.pid): string {
  let token = "";
  try {
    token = randomBytes(8).toString("hex");
  } catch {
    token = "";
  }
  return `${JSON.stringify({ v: 2, pid, boot: readBootId(), start: readStartTimeTicks(pid), token })}\n`;
}

type ProcInfo = Readonly<{
  bootId: string;
  ownStarttime: string;
  /** Kernel boot time in ms (`btime`), or `null` when unreadable. */
  bootTimeMs: number | null;
  /** Our own derived process start in ms (btime + own starttime), or `null`. */
  ownStartMs: number | null;
  nowMs: number;
}>;

/** Kernel boot time in ms from `/proc/stat` `btime`, or `null`. */
function readBootTimeMs(): number | null {
  try {
    const match = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"));
    if (match === null) return null;
    const seconds = Number(match[1]);
    return Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * Derived process start in ms: `bootTimeMs + ticks × 1000 / USER_HZ`.
 * `btime` is floored to whole seconds and tick counts truncate, so the
 * result is always ≤ the true start (by <1 s + <10 ms) — the safe
 * direction once `HOLDER_START_TOLERANCE_MS` is applied on top.  The
 * `/proc/<pid>` directory mtime must never be used for this: it is the
 * first-lookup (inode-instantiation) time, which can be arbitrarily
 * later than the process start and would falsely reclaim its lock.
 * Returns `null` when no boot time is available (rule then skipped,
 * which errs toward refuse).
 */
function derivedStartMs(starttimeTicks: string, bootTimeMs: number | null): number | null {
  if (bootTimeMs === null) return null;
  const ticks = Number(starttimeTicks);
  if (!Number.isSafeInteger(ticks) || ticks < 0) return null;
  return bootTimeMs + (ticks * 1000) / USER_HZ;
}

/** Whether `mtimeMs` predates a holder start beyond the tolerance. */
function predatesHolder(mtimeMs: number, derivedStartMs: number | null): boolean {
  return derivedStartMs !== null && mtimeMs < derivedStartMs - HOLDER_START_TOLERANCE_MS;
}

/**
 * Test-only seam: override the boot time the temporal rule compares
 * against, so tests can stage a pre-boot artefact on a host whose real
 * boot was long ago.  Production never sets this.
 */
let bootTimeMsOverride: number | null = null;
export function setLockBootTimeMsForTests(value: number | null): void {
  bootTimeMsOverride = value;
}

/** Current-boot facts reclaim decisions need; `null` off Linux / without `/proc`. */
function currentProcInfo(): ProcInfo | null {
  const bootId = readBootId();
  if (bootId === null) return null;
  const ownStarttime = readStartTimeTicks(process.pid);
  if (ownStarttime === null) return null;
  const bootTimeMs = bootTimeMsOverride ?? readBootTimeMs();
  return {
    bootId,
    ownStarttime,
    bootTimeMs,
    ownStartMs: derivedStartMs(ownStarttime, bootTimeMs),
    nowMs: Date.now(),
  };
}

function predatesBoot(mtimeMs: number, proc: ProcInfo): boolean {
  return proc.bootTimeMs !== null && mtimeMs < proc.bootTimeMs;
}

function olderThanGrace(mtimeMs: number, proc: ProcInfo): boolean {
  return proc.nowMs - mtimeMs > IDENTITYLESS_LOCK_GRACE_MS;
}

/** The unified temporal rule for identity-less artefacts (module header). */
function identitylessStaleByTime(mtimeMs: number, proc: ProcInfo): boolean {
  return predatesBoot(mtimeMs, proc) || olderThanGrace(mtimeMs, proc);
}

type ParsedRecord =
  | Readonly<{ kind: "empty" }>
  | Readonly<{ kind: "v2"; pid: number; boot: string; start: string }>
  | Readonly<{ kind: "legacy"; pid: number; start: string | null }>
  | Readonly<{ kind: "corrupt" }>;

function parseHolderRecord(content: string): ParsedRecord {
  if (content.trim().length === 0) return { kind: "empty" };
  const trimmed = content.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const pid = parsed["pid"];
      const boot = parsed["boot"];
      const start = parsed["start"];
      if (
        parsed["v"] === 2 &&
        typeof pid === "number" &&
        Number.isSafeInteger(pid) &&
        pid > 0 &&
        typeof boot === "string" &&
        boot.length > 0 &&
        typeof start === "string" &&
        /^\d+$/.test(start)
      ) {
        return { kind: "v2", pid, boot, start };
      }
    } catch {
      /* fall through to corrupt */
    }
    return { kind: "corrupt" };
  }
  const lines = content.split("\n").filter((line) => line.length > 0);
  if (lines.length === 1 && /^\d+$/.test(lines[0] as string)) {
    return { kind: "legacy", pid: Number(lines[0]), start: null };
  }
  if (lines.length === 2 && /^\d+$/.test(lines[0] as string) && /^\d+$/.test(lines[1] as string)) {
    return { kind: "legacy", pid: Number(lines[0]), start: lines[1] as string };
  }
  return { kind: "corrupt" };
}

type LockClass =
  | Readonly<{ kind: "live" }>
  | Readonly<{ kind: "stale" }>
  | Readonly<{ kind: "indeterminate"; corrupt: boolean }>;

function isNookdProcess(pid: number): boolean | null {
  // Boolean only: the argv bytes are read here and never logged, stored, or
  // forwarded, so no argument (which may include paths or secrets) can leak.
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`);
    if (raw.length === 0 || raw.length > MAX_LOCK_RECORD_BYTES) return null;
    const args = raw
      .toString("utf8")
      .split("\0")
      .filter((arg) => arg.length > 0)
      .map((arg) => arg.slice(arg.lastIndexOf("/") + 1));
    if (args.length === 0) return null;
    return args.some((base) => base === "nookd.js" || base === "nookd");
  } catch {
    return null;
  }
}

type ProcLookup =
  | Readonly<{ kind: "found"; state: string; starttime: string }>
  | Readonly<{ kind: "dead" }>
  | Readonly<{ kind: "unknown" }>;

function lookupProcStat(pid: number): ProcLookup {
  const stat = readProcStat(pid);
  if (stat !== null) return { kind: "found", state: stat.state, starttime: stat.starttime };
  try {
    readFileSync(`/proc/${pid}/stat`, "utf8");
    return { kind: "unknown" };
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT" ? { kind: "dead" } : { kind: "unknown" };
  }
}

/**
 * Decide whether an existing record describes a live holder.  Refusal is
 * the exception, not the default: only a current-boot record whose exact
 * process is alive (or an indistinguishable fresh/unknown record)
 * refuses.  Identity-less records (empty, corrupt, legacy) additionally
 * follow the temporal rule in the module header via `mtimeMs`.
 */
function classifyHolder(content: string, proc: ProcInfo, mtimeMs: number): LockClass {
  const parsed = parseHolderRecord(content);
  if (parsed.kind === "empty") {
    // Fresh empty = in-flight acquirer (sub-millisecond window).  A
    // pre-boot or past-grace empty file has no live acquirer; reclaiming
    // it is safe because a genuinely paused acquirer fails its own
    // finish-verification closed (see module header).
    return identitylessStaleByTime(mtimeMs, proc) ? { kind: "stale" } : { kind: "live" };
  }
  if (parsed.kind === "corrupt") {
    return identitylessStaleByTime(mtimeMs, proc)
      ? { kind: "stale" }
      : { kind: "indeterminate", corrupt: true };
  }

  if (parsed.kind === "v2") {
    // The v2 path stays exact: boot ID + PID + start time, no temporal rule.
    if (parsed.boot !== proc.bootId) return { kind: "stale" };
    const lookup = lookupProcStat(parsed.pid);
    if (lookup.kind === "dead") return { kind: "stale" };
    if (lookup.kind === "unknown") return { kind: "indeterminate", corrupt: false };
    if (lookup.state === "Z") return { kind: "stale" };
    return lookup.starttime === parsed.start ? { kind: "live" } : { kind: "stale" };
  }

  // Legacy formats: identity-less, so the temporal rule applies first.
  if (predatesBoot(mtimeMs, proc)) return { kind: "stale" };
  if (parsed.pid === process.pid) {
    // A record naming us cannot predate our own start — that file is a
    // previous holder's (deterministic PID reuse across boots is the
    // production case).  Written after we started, it is a genuine
    // double-acquire (the HELD map normally catches this earlier).
    if (predatesHolder(mtimeMs, proc.ownStartMs)) return { kind: "stale" };
    return { kind: "live" };
  }
  const lookup = lookupProcStat(parsed.pid);
  if (lookup.kind === "dead") return { kind: "stale" };
  if (lookup.kind === "unknown") return { kind: "indeterminate", corrupt: false };
  if (lookup.state === "Z") return { kind: "stale" };
  // A record cannot predate the live process it names, whatever the
  // process is: written before it started (past tolerance), it is not
  // its lock.  Derived start comes from field 22 + btime; when no boot
  // time is available the rule is skipped and the checks below refuse.
  if (predatesHolder(mtimeMs, derivedStartMs(lookup.starttime, proc.bootTimeMs))) {
    return { kind: "stale" };
  }
  if (parsed.start !== null) {
    return lookup.starttime === parsed.start ? { kind: "live" } : { kind: "stale" };
  }
  const nookd = isNookdProcess(parsed.pid);
  if (nookd === true) return { kind: "live" };
  if (nookd === false) return { kind: "stale" };
  return { kind: "indeterminate", corrupt: false };
}

type LockFileSnapshot =
  | Readonly<{ kind: "absent" }>
  | Readonly<{
      kind: "present";
      ino: number;
      dev: number;
      mtimeMs: number;
      size: number;
      /** File content, or `null` for an oversized regular file (not read). */
      content: string | null;
    }>
  | Readonly<{ kind: "indeterminate"; corrupt: boolean }>;

function readLockFile(path: string): LockFileSnapshot {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return { kind: "absent" };
    return { kind: "indeterminate", corrupt: false };
  }
  // Symlinks and non-regular files are a tamper signal (see module
  // header): always indeterminate-corrupt, never reclaimed by time.
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return { kind: "indeterminate", corrupt: true };
  }
  if (stat.size > MAX_LOCK_RECORD_BYTES) {
    return {
      kind: "present",
      ino: stat.ino,
      dev: stat.dev,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      content: null,
    };
  }
  try {
    return {
      kind: "present",
      ino: stat.ino,
      dev: stat.dev,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      content: readFileSync(path, "utf8"),
    };
  } catch {
    return { kind: "indeterminate", corrupt: false };
  }
}

/**
 * Classify a present snapshot's content, applying the temporal rule to
 * oversized regular files (`content === null`) exactly as to corrupt
 * ones: pre-boot or past-grace → stale, fresh → indeterminate-corrupt.
 */
function classifySnapshot(
  snapshot: Extract<LockFileSnapshot, { kind: "present" }>,
  proc: ProcInfo,
): LockClass {
  if (snapshot.content === null) {
    return identitylessStaleByTime(snapshot.mtimeMs, proc)
      ? { kind: "stale" }
      : { kind: "indeterminate", corrupt: true };
  }
  return classifyHolder(snapshot.content, proc, snapshot.mtimeMs);
}

function uniqueSibling(path: string, tag: string): string {
  return `${path}.${tag}-${randomBytes(8).toString("hex")}`;
}

function gateDirFor(lockCanonical: string): string {
  return `${lockCanonical}.reclaim`;
}

type GateSnapshot = Readonly<{
  ino: number;
  dev: number;
  mtimeMs: number;
  holder: LockFileSnapshot;
}>;

function snapshotGateDir(gateDir: string, holderPath: string): GateSnapshot | null {
  try {
    const stat = lstatSync(gateDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    return {
      ino: stat.ino,
      dev: stat.dev,
      mtimeMs: stat.mtimeMs,
      holder: readLockFile(holderPath),
    };
  } catch {
    return null;
  }
}

function gateSnapshotsMatch(a: GateSnapshot, b: GateSnapshot): boolean {
  if (a.ino !== b.ino || a.dev !== b.dev) return false;
  if (a.holder.kind !== b.holder.kind) return false;
  if (a.holder.kind === "absent") return true;
  if (a.holder.kind === "present" && b.holder.kind === "present") {
    return (
      a.holder.ino === b.holder.ino &&
      a.holder.dev === b.holder.dev &&
      a.holder.mtimeMs === b.holder.mtimeMs &&
      a.holder.size === b.holder.size &&
      a.holder.content === b.holder.content
    );
  }
  return false;
}

/**
 * Whether an existing gate is stale residue that may be discarded.
 * A gate with a present holder file classifies exactly like a lock
 * record (v2 exact, or the identity-less temporal rule).  A gate whose
 * holder is absent — a reclaimer killed between `mkdir` and writing
 * its identity — is an empty identity-less artefact timed by the gate
 * directory's own mtime.  A non-regular holder refuses (tamper signal,
 * as for lock files).
 */
function gateIsStale(gate: GateSnapshot, proc: ProcInfo): boolean {
  if (gate.holder.kind === "present") {
    return classifySnapshot(gate.holder, proc).kind === "stale";
  }
  if (gate.holder.kind === "absent") {
    // No holder file: an empty identity-less artefact timed by the
    // gate directory's own mtime (when the killed reclaimer made it).
    return classifyHolder("", proc, gate.mtimeMs).kind === "stale";
  }
  return false;
}

/**
 * Take the reclaim gate: a fixed-name directory created with `mkdir`.
 * While held, no other reclaimer may detach the stale lock.  A stale
 * gate (its recorded holder is dead/from another boot/reused, or it is
 * identity-less residue past the temporal rule) is reclaimed by
 * renaming the directory aside, verifying directory identity plus
 * holder state, and removing only that verified directory.
 */
function acquireReclaimGate(lockCanonical: string, record: string, proc: ProcInfo): boolean {
  const gateDir = gateDirFor(lockCanonical);
  const holderPath = join(gateDir, "holder");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      mkdirSync(gateDir, 0o700);
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") return false;
      // A gate already exists.  Classify it before touching it.
      const snapshot = snapshotGateDir(gateDir, holderPath);
      if (snapshot === null || !gateIsStale(snapshot, proc)) return false;
      let detached: string;
      try {
        detached = uniqueSibling(gateDir, "stale");
        renameSync(gateDir, detached);
      } catch (renameError) {
        if ((renameError as { code?: string }).code === "ENOENT") continue;
        return false;
      }
      const verified = snapshotGateDir(detached, join(detached, "holder"));
      if (verified === null || !gateSnapshotsMatch(verified, snapshot)) {
        // We detached someone else's gate; put it back if the name is free.
        try {
          lstatSync(gateDir);
        } catch {
          try {
            renameSync(detached, gateDir);
          } catch {
            /* keep detached for an operator */
          }
        }
        return false;
      }
      try {
        if (verified.holder.kind === "present") {
          unlinkSync(join(detached, "holder"));
        }
        rmdirSync(detached);
      } catch {
        return false;
      }
      continue;
    }
    // We created the gate directory; record our identity inside it.  The
    // fixed name is the atomic claim, so contenders that observe the
    // directory before this write see an indistinguishable gate and refuse.
    let fd: number;
    try {
      fd = openSync(holderPath, "wx", 0o600);
    } catch {
      releaseReclaimGate(lockCanonical);
      return false;
    }
    try {
      const buf = Buffer.from(record, "utf8");
      const written = writeSync(fd, buf, 0, buf.length, 0);
      if (written !== buf.length) throw new Error("short gate write");
    } catch {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
      releaseReclaimGate(lockCanonical);
      return false;
    }
    try {
      closeSync(fd);
    } catch {
      /* already closed */
    }
    return true;
  }
  return false;
}

function releaseReclaimGate(lockCanonical: string): void {
  const gateDir = gateDirFor(lockCanonical);
  try {
    unlinkSync(join(gateDir, "holder"));
  } catch {
    /* absent or already released */
  }
  try {
    rmdirSync(gateDir);
  } catch {
    /* a foreign gate is never removed here */
  }
}

/**
 * Finish an acquisition whose `wx` create already succeeded: prove the
 * inode, write the record, and re-read the path to confirm the file at
 * the lock path is still the one this process created.
 */
function finishAcquisition(
  canonical: string,
  fd: number,
  ino: number,
  record: string,
): HeldLock | null {
  const buf = Buffer.from(record, "utf8");
  let written: number;
  try {
    written = writeSync(fd, buf, 0, buf.length, 0);
  } catch {
    written = -1;
  }
  if (written !== buf.length) {
    // Removal is best-effort.  Its outcome is not consumed: if the file
    // remains, acquisition still fails closed.  (A fresh empty remnant
    // is refused as in-flight by the next starter; one past the grace
    // is reclaimed by it — see the module header.)
    try {
      releaseOwnedLockFile(canonical, ino, undefined);
    } catch {
      /* best-effort */
    }
    try {
      closeSync(fd);
    } catch {
      /* already closed */
    }
    return null;
  }
  // Ownership verify: the file at the path must still be the inode we
  // created carrying our record.  This is what makes reclaiming a
  // past-grace empty file safe against a genuinely paused acquirer: it
  // resumes, writes to its detached inode, reads back a different
  // inode/record here, and fails closed instead of double-holding.
  const check = readLockFile(canonical);
  if (check.kind !== "present" || check.ino !== ino || check.content !== record) {
    try {
      releaseOwnedLockFile(canonical, ino, record);
    } catch {
      /* best-effort */
    }
    try {
      closeSync(fd);
    } catch {
      /* already closed */
    }
    return null;
  }
  return { fd, path: canonical, ino, record };
}

/**
 * Reclaim the exact stale snapshot `expected`, or return `null`.  Runs
 * entirely under the reclaim gate, so no other reclaimer can detach the
 * lock concurrently; the embedded `wx` create still arbitrates against
 * fast-path starters that created a fresh lock after the stale detach.
 */
function reclaimStaleLock(
  canonical: string,
  expected: Readonly<{
    ino: number;
    dev: number;
    mtimeMs: number;
    size: number;
    content: string | null;
  }>,
  record: string,
  proc: ProcInfo,
): HeldLock | null {
  if (!acquireReclaimGate(canonical, record, proc)) return null;
  try {
    const fresh = readLockFile(canonical);
    if (fresh.kind === "present") {
      if (
        fresh.ino !== expected.ino ||
        fresh.dev !== expected.dev ||
        fresh.mtimeMs !== expected.mtimeMs ||
        fresh.size !== expected.size ||
        fresh.content !== expected.content
      ) {
        return null;
      }
      if (classifySnapshot(fresh, proc).kind !== "stale") return null;
      let detached: string;
      try {
        detached = uniqueSibling(canonical, "stale");
        renameSync(canonical, detached);
      } catch (error) {
        if ((error as { code?: string }).code !== "ENOENT") return null;
        detached = "";
      }
      if (detached.length > 0) {
        const isolated = readLockFile(detached);
        const matches =
          isolated.kind === "present" &&
          isolated.ino === expected.ino &&
          isolated.dev === expected.dev &&
          isolated.mtimeMs === expected.mtimeMs &&
          isolated.size === expected.size &&
          isolated.content === expected.content;
        if (!matches) {
          // A foreign (live) replacement was detached: link it back and
          // never unlink it.  If the path is no longer free, the detached
          // file stays for an operator; we still refuse.
          try {
            linkSync(detached, canonical);
            unlinkSync(detached);
          } catch {
            /* keep detached */
          }
          return null;
        }
        try {
          unlinkSync(detached);
        } catch {
          return null;
        }
      }
    } else if (fresh.kind === "indeterminate") {
      return null;
    }
    // The stale file is isolated and discarded (or already gone).  The
    // `wx` create is the final arbiter: exactly one starter wins it.
    let fd: number;
    try {
      fd = openSync(canonical, "wx", 0o600);
    } catch {
      return null;
    }
    let ino: number;
    try {
      ino = fstatSync(fd).ino;
    } catch {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
      return null;
    }
    const held = finishAcquisition(canonical, fd, ino, record);
    if (held !== null) {
      lockLogger.info("startup.lock.stale_reclaimed", {});
    }
    return held;
  } finally {
    releaseReclaimGate(canonical);
  }
}

/**
 * Try to acquire the single-instance lock for `stateDir`.  Returns a
 * release function on success or `null` when a live holder (or another
 * call in this process) already holds it, or when an existing lock
 * cannot be proved stale.
 *
 *   1. In-process double-acquire is caught by the HELD map.
 *   2. Cross-process acquire is caught by `wx` (write, fail if exists).
 *   3. A pre-existing record from this boot whose exact holder process
 *      is alive refuses; any other pre-existing record is stale and is
 *      reclaimed under the reclaim gate (see the module header).
 */
export function tryAcquireLock(stateDir: string): (() => void) | null {
  const path = lockPath(stateDir);
  // Resolve+normalise so HELD keys are canonical.
  const canonical = resolve(path);
  if (HELD.has(canonical)) {
    return null;
  }
  const record = holderRecord();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let fd: number;
    try {
      fd = openSync(canonical, "wx", 0o600);
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") return null;
      const proc = currentProcInfo();
      if (proc === null) {
        lockLogger.warn("startup.lock.proc_unavailable", {});
        return null;
      }
      const existing = readLockFile(canonical);
      if (existing.kind === "absent") continue;
      if (existing.kind === "indeterminate") {
        if (existing.corrupt) lockLogger.warn("startup.lock.format_invalid", {});
        return null;
      }
      const classification = classifySnapshot(existing, proc);
      if (classification.kind === "live") return null;
      if (classification.kind === "indeterminate") {
        if (classification.corrupt) lockLogger.warn("startup.lock.format_invalid", {});
        return null;
      }
      const held = reclaimStaleLock(
        canonical,
        {
          ino: existing.ino,
          dev: existing.dev,
          mtimeMs: existing.mtimeMs,
          size: existing.size,
          content: existing.content,
        },
        record,
        proc,
      );
      if (held === null) return null;
      HELD.set(canonical, held);
      return () => releaseAcquisition(canonical, held);
    }
    // The inode is the proof of ownership at release.  Without it this process
    // cannot tell its file from a replacement, so acquisition is refused.  The
    // file is left in place and is NOT unlinked by path: a path unlink could
    // delete another holder's lock.
    let ino: number;
    try {
      ino = fstatSync(fd).ino;
    } catch {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
      return null;
    }
    const held = finishAcquisition(canonical, fd, ino, record);
    if (held === null) return null;
    HELD.set(canonical, held);
    // The release closure is bound to this acquisition's entry, not to the
    // directory. After a release and a later re-acquire, an old closure finds a
    // different entry in HELD and does nothing, so it cannot release a newer lock.
    return () => releaseAcquisition(canonical, held);
  }
  return null;
}

/** Return whether the current process currently holds the lock. */
export function isLocked(stateDir: string): boolean {
  const canonical = resolve(lockPath(stateDir));
  return HELD.has(canonical);
}

/**
 * Return whether a lock file currently exists on disk for `stateDir`.
 *
 * This is the non-mutating equivalent of {@link tryAcquireLock} and
 * is intended for read-only inspection paths (e.g. the Stage 9
 * recovery readiness probe) that need to detect an active holder
 * without acquiring the lock themselves.  Callers MUST treat a
 * positive result as authoritative for "another process is currently
 * using this state directory" and refuse mutation accordingly.
 *
 * Every existing lock file counts, regardless of holder age or liveness.
 * This function never removes anything; errors fail closed.
 */
export function lockFileExists(stateDir: string): boolean {
  const canonical = resolve(lockPath(stateDir));
  try {
    lstatSync(canonical);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== "ENOENT";
  }
}

export function releaseLock(stateDir: string): boolean {
  const canonical = resolve(lockPath(stateDir));
  const held = HELD.get(canonical);
  if (!held) {
    return false;
  }
  return releaseAcquisition(canonical, held);
}

/**
 * Release one specific acquisition. Does nothing unless `held` is still the
 * entry in HELD for `canonical`, so a stale release capability cannot free a
 * lock acquired later.
 */
function releaseAcquisition(canonical: string, held: HeldLock): boolean {
  if (HELD.get(canonical) !== held) {
    return false;
  }
  releaseOwnedLockFile(canonical, held.ino, held.record);
  try {
    closeSync(held.fd);
  } catch {
    /* already closed */
  }
  HELD.delete(canonical);
  return true;
}
