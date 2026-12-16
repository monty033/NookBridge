/**
 * Issue #370 real-daemon smoke test (separate from the vitest suite: it
 * needs a built `dist/`, so run `npm run build` first).
 *
 * The production entry point (`node dist/nookd.js --config ...`) cannot be
 * pointed at temp dirs: its config loader requires a root-owned config
 * file and state/socket paths under `/var/lib/nookbridge` and
 * `/run/nookbridge`.  This script therefore starts separate child
 * processes composing the *built* production runtime
 * (`createProductionServiceRuntime`, with the synthetic injected
 * Notesnook core used by the existing `ea-synthetic-daemon` test harness
 * — no live Notesnook account or network) and the *built*
 * `startNookdServer`, against a temp state directory, temp socket and
 * temp credentials, and probes health with the built `dist/health.js`.
 * The child maps any startup failure to exit 78, mirroring
 * `runNookdStartup` in `src/nookd.ts`.
 *
 * Steps: (a) start + health ok; (b) SIGKILL, restart, health ok with the
 * stale lock reclaimed; (c) a second instance against the same state
 * refuses (exit 78) while the first stays healthy; (d) SIGTERM during a
 * deliberately never-settling search exits inside the 10 s shutdown
 * bound (well under systemd's 15 s TimeoutStopSec) leaving no lock;
 * (e) a legacy bare-PID lock with a dead PID starts per policy.
 * Review round 2 adds: (f) an empty lock aged past the 5 s grace starts;
 * (g) gate residue (empty aged holder) beside a stale lock starts; (h) a
 * pre-boot legacy lock naming a live nookd-named process starts.  (h)
 * cannot be staged with the child's own future PID, so it pins the
 * pre-boot rule instead: the lock names a live dummy `nookd.js` process
 * and is written after that process started (holder-start cannot reclaim
 * it), while the child harness sets the lock's test-only btime seam
 * (`NB_SMOKE_BOOT_TIME_MS`, read only by this script's child) to after
 * the lock's mtime — only the pre-boot rule can then reclaim it.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = (name) => join(repoRoot, "dist", name);

for (const required of ["nookd.js", "health.js", "service/nookd-server.js", "config/lock.js"]) {
  if (!existsSync(dist(required))) {
    process.stderr.write(`stale-lock-smoke: missing ${required}; run npm run build first\n`);
    process.exit(2);
  }
}

const { NookdSocketClient } = await import(pathToFileURL(dist("mcp/socket-client.js")).href);

const root = mkdtempSync(join(tmpdir(), "nb-stale-smoke-"));
const stateDir = join(root, "state");
const socketPath = join(root, "daemon.sock");
const credentialsDir = join(root, "creds");
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
mkdirSync(credentialsDir, { recursive: true, mode: 0o700 });
writeFileSync(join(credentialsDir, "nookbridge-db-key"), "stale-lock-smoke-test-key", {
  mode: 0o600,
});
const lockPath = join(stateDir, "nookbridge.lock");

const childSource = `
import process from "node:process";
const [stateDir, socketPath, credentialsDir] = process.argv.slice(2);
const { createProductionServiceRuntime } = await import(${JSON.stringify(pathToFileURL(dist("service/service-runtime.js")).href)});
const { createSystemdCredentialKeyStore } = await import(${JSON.stringify(pathToFileURL(dist("keystore/systemd-credential-keystore.js")).href)});
const { startNookdServer } = await import(${JSON.stringify(pathToFileURL(dist("service/nookd-server.js")).href)});
const { markRealCoreModule } = await import(${JSON.stringify(pathToFileURL(dist("core/notesnook-core-adapter.js")).href)});

const syncHandlers = new Map();
let lastSyncedAt = 0;
const fakeNotes = new Map();
const fakeContent = new Map();
function FakeDatabase() {
  const emptyIds = { ids: async () => [] };
  return {
    setup: () => undefined,
    host: () => undefined,
    init: async () => undefined,
    user: {
      authenticateEmail: async () => undefined,
      authenticateMultiFactorCode: async () => undefined,
      authenticatePassword: async () => undefined,
      _login: async () => undefined,
      getUser: async () => undefined,
      logout: async () => undefined,
    },
    tokenManager: { getToken: async () => undefined, _refreshToken: async () => undefined },
    kv: () => ({
      read: async () => undefined,
      write: async () => undefined,
      delete: async () => undefined,
    }),
    eventManager: {
      subscribe: (name, handler) => {
        const set = syncHandlers.get(name) ?? new Set();
        set.add(handler);
        syncHandlers.set(name, set);
        return { unsubscribe: () => set.delete(handler) };
      },
    },
    syncer: {
      start: async () => {
        lastSyncedAt += 1;
        for (const handler of syncHandlers.get("sync:completed") ?? []) handler();
        return true;
      },
    },
    notebooks: {
      all: emptyIds,
      breadcrumbs: async () => [],
      notebook: async () => undefined,
      exists: async () => false,
      notes: async () => [],
    },
    notes: {
      note: async (id) => {
        const found = fakeNotes.get(id);
        return found === undefined ? undefined : { ...found };
      },
      add: async (item) => {
        const id = "smoke-note";
        fakeNotes.set(id, {
          id,
          title: item.title,
          contentId: "smoke-content",
          pinned: false,
          favorite: false,
          conflicted: false,
          locked: false,
          dateEdited: 1000,
        });
        fakeContent.set(id, {
          id: "smoke-content",
          noteId: id,
          type: "tiptap",
          data: item.content?.data ?? "",
        });
        return id;
      },
      addToNotebook: async () => undefined,
      removeFromNotebook: async () => undefined,
      all: { ids: async () => [...fakeNotes.keys()] },
      collection: {
        update: async (ids, partial) => {
          for (const id of ids) {
            const note = fakeNotes.get(id);
            if (note === undefined) continue;
            if (typeof partial.title === "string") note.title = partial.title;
            note.dateEdited += 1;
          }
        },
      },
    },
    content: {
      add: async (partial) => {
        const id = "smoke-content";
        const noteId = partial.noteId;
        fakeContent.set(noteId, {
          id,
          noteId,
          type: "tiptap",
          data: partial.data ?? "",
        });
        return id;
      },
      findByNoteId: async (noteId) => {
        const found = fakeContent.get(noteId);
        return found === undefined ? undefined : { ...found };
      },
      updateByNoteId: async (partial, ...ids) => {
        for (const noteId of ids) {
          const existing = fakeContent.get(noteId);
          if (existing !== undefined && typeof partial.data === "string") {
            existing.data = partial.data;
          }
        }
      },
    },
    tags: {
      tag: async () => undefined,
      add: async () => "smoke-tag",
    },
    relations: {
      add: async () => undefined,
      unlink: async () => undefined,
      from: () => ({ get: async () => [] }),
      to: () => ({ count: async () => 0, get: async () => [] }),
    },
    lookup: { notes: async () => emptyIds, notebooks: async () => emptyIds },
    lastSynced: async () => lastSyncedAt,
    hasUnsyncedChanges: async () => false,
  };
}

try {
  if (process.env.NB_SMOKE_BOOT_TIME_MS) {
    const { setLockBootTimeMsForTests } = await import(${JSON.stringify(pathToFileURL(dist("config/lock.js")).href)});
    setLockBootTimeMsForTests(Number(process.env.NB_SMOKE_BOOT_TIME_MS));
  }
  const runtime = await createProductionServiceRuntime({
    stateDir,
    keys: createSystemdCredentialKeyStore({ credentialsDirectory: credentialsDir }),
    injectedModule: markRealCoreModule({ Database: FakeDatabase }),
  });
  const baseSearch = runtime.search;
  const serverRuntime = {
    ...runtime,
    search: (query) => {
      if (query === "hang") {
        process.stdout.write("HANG_ENTERED\\n");
        return new Promise(() => undefined);
      }
      return baseSearch(query);
    },
  };
  await startNookdServer({
    socketPath,
    runtime: serverRuntime,
    resolvePeer: async () => ({ uid: process.getuid(), gid: process.getgid(), groups: [] }),
    installSignalHandlers: true,
  });
  process.stdout.write("READY\\n");
} catch (error) {
  process.stderr.write(
    process.env.NB_SMOKE_DEBUG ? String(error?.stack ?? error) + "\\n" : "STARTUP_FAILED\\n",
  );
  process.exit(78);
}
`;
const childPath = join(root, "smoke-daemon.mjs");
writeFileSync(childPath, childSource);

let failures = 0;
function check(label, ok, detail = "") {
  const line = `${ok ? "PASS" : "FAIL"} ${label}${detail ? ` (${detail})` : ""}`;
  process.stdout.write(`${line}\n`);
  if (!ok) failures += 1;
  return ok;
}

function startDaemon(socket, extraEnv = {}) {
  const child = spawn(process.execPath, [childPath, stateDir, socket, credentialsDir], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...extraEnv },
  });
  const captured = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => {
    captured.stdout += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    captured.stderr += String(chunk);
  });
  child.__captured = captured;
  return { child, captured };
}

async function waitFor(predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function waitExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timer = setTimeout(() => resolve(null), timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

function health(socket) {
  const result = spawnSync(process.execPath, [dist("health.js"), "--socket", socket], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 15_000,
  });
  return result.status === 0 && (result.stderr ?? "").includes("nookbridge-health ok");
}

async function waitHealthy(socket, timeoutMs = 30_000) {
  const started = Date.now();
  await waitFor(() => health(socket), timeoutMs, "health ok");
  return Date.now() - started;
}

const live = [];
try {
  // (a) Start and require health ok.
  const first = startDaemon(socketPath);
  live.push(first.child);
  await waitFor(() => first.captured.stdout.includes("READY"), 30_000, "first READY");
  const healthMsA = await waitHealthy(socketPath);
  check("(a) start + health ok", true, `health in ${healthMsA} ms`);
  const firstRecord = JSON.parse(readFileSync(lockPath, "utf8"));
  check(
    "(a) lock record is versioned v2",
    firstRecord.v === 2 &&
      firstRecord.pid === first.child.pid &&
      typeof firstRecord.boot === "string" &&
      typeof firstRecord.start === "string",
  );

  // (b) SIGKILL, then start again: the stale lock must be reclaimed.
  const killStarted = Date.now();
  first.child.kill("SIGKILL");
  await waitExit(first.child, 10_000);
  check(
    "(b) lock left behind by SIGKILL",
    existsSync(lockPath),
    `killed in ${Date.now() - killStarted} ms`,
  );
  // systemd's RuntimeDirectory cleanup removes a stale socket file; the
  // daemon itself never removes socket paths it does not own.
  try {
    unlinkSync(socketPath);
  } catch {
    /* already gone */
  }
  const second = startDaemon(socketPath);
  live.push(second.child);
  const restartStarted = Date.now();
  await waitFor(() => second.captured.stdout.includes("READY"), 30_000, "restart READY");
  const healthMsB = await waitHealthy(socketPath);
  check(
    "(b) restart after SIGKILL healthy, stale lock reclaimed",
    second.captured.stdout.includes("startup.lock.stale_reclaimed"),
    `READY+health in ${Date.now() - restartStarted} ms (health poll ${healthMsB} ms)`,
  );

  // (c) A second instance against the same state refuses (exit 78).
  const rival = startDaemon(join(root, "rival.sock"));
  live.push(rival.child);
  const rivalExit = await waitExit(rival.child, 30_000);
  check(
    "(c) second instance refuses with exit 78",
    rivalExit?.code === 78,
    `code=${rivalExit?.code}`,
  );
  check("(c) first instance stays healthy", health(socketPath));
  const held = JSON.parse(readFileSync(lockPath, "utf8"));
  check("(c) lock still records the first instance", held.pid === second.child.pid);

  // (d) SIGTERM with a deliberately never-settling in-flight search.
  const client = new NookdSocketClient({ socketPath });
  const hanging = client.search({ query: "hang" }).catch(() => undefined);
  await waitFor(() => second.captured.stdout.includes("HANG_ENTERED"), 15_000, "hang entered");
  const termStarted = Date.now();
  second.child.kill("SIGTERM");
  const termExit = await waitExit(second.child, 20_000);
  const termMs = Date.now() - termStarted;
  await hanging;
  check(
    "(d) SIGTERM exits inside the shutdown bound",
    termExit !== null && termMs < 15_000,
    `exit in ${termMs} ms (code=${termExit?.code}, signal=${termExit?.signal})`,
  );
  check("(d) no lock left behind", !existsSync(lockPath));
  check("(d) no socket left behind", !existsSync(socketPath));

  // (e) Legacy bare-PID lock with a dead PID.
  const dead = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" }).pid;
  const legacy = `${dead}\n`;
  writeFileSync(lockPath, legacy, { mode: 0o600 });
  const third = startDaemon(socketPath);
  live.push(third.child);
  const legacyStarted = Date.now();
  await waitFor(() => third.captured.stdout.includes("READY"), 30_000, "legacy READY");
  await waitHealthy(socketPath);
  check(
    "(e) legacy bare-PID lock (dead PID) reclaimed and healthy",
    third.captured.stdout.includes("startup.lock.stale_reclaimed"),
    `${legacy.length} bytes, healthy in ${Date.now() - legacyStarted} ms`,
  );
  const cleanStarted = Date.now();
  third.child.kill("SIGTERM");
  const cleanExit = await waitExit(third.child, 15_000);
  check(
    "(e) clean SIGTERM stop releases the lock",
    cleanExit !== null && !existsSync(lockPath),
    `exit in ${Date.now() - cleanStarted} ms`,
  );

  const ageSeconds = (path, msAgo) => {
    const when = new Date(Date.now() - msAgo);
    utimesSync(path, when, when);
  };
  async function startAndStop(label, daemon, startedMs) {
    live.push(daemon.child);
    await waitFor(() => daemon.captured.stdout.includes("READY"), 30_000, `${label} READY`);
    await waitHealthy(socketPath);
    check(
      label,
      daemon.captured.stdout.includes("startup.lock.stale_reclaimed"),
      `READY+health in ${Date.now() - startedMs} ms`,
    );
    daemon.child.kill("SIGTERM");
    const exit = await waitExit(daemon.child, 15_000);
    check(`${label} — clean stop releases lock`, exit !== null && !existsSync(lockPath));
  }

  // (f) Empty lock aged past the 5 s grace.
  writeFileSync(lockPath, "", { mode: 0o600 });
  ageSeconds(lockPath, 60_000);
  await startAndStop(
    "(f) aged empty lock reclaimed and healthy",
    startDaemon(socketPath),
    Date.now(),
  );

  // (g) Gate residue: empty aged holder beside a stale (other-boot) lock.
  const deadPid = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" }).pid;
  writeFileSync(
    lockPath,
    `${JSON.stringify({ v: 2, pid: deadPid, boot: "previous-boot", start: "1", token: "smoke" })}\n`,
    { mode: 0o600 },
  );
  const gateDir = `${lockPath}.reclaim`;
  mkdirSync(gateDir, { mode: 0o700 });
  const gateHolder = join(gateDir, "holder");
  writeFileSync(gateHolder, "", { mode: 0o600 });
  ageSeconds(gateHolder, 60_000);
  ageSeconds(gateDir, 60_000);
  await startAndStop(
    "(g) aged gate residue + stale lock reclaimed and healthy",
    startDaemon(socketPath),
    Date.now(),
  );

  // (h) Pre-boot legacy lock naming a live nookd-named process.  The lock
  // is written after the dummy started (holder-start cannot reclaim it);
  // the child's btime seam pins the boot time after the lock's mtime, so
  // only the pre-boot rule reclaims it.  See the header for why the seam
  // replaces staging the child's own future PID.
  const dummyDir = join(root, "dummy");
  mkdirSync(dummyDir, { mode: 0o700 });
  const dummyScript = join(dummyDir, "nookd.js");
  writeFileSync(dummyScript, "setTimeout(() => {}, 60000);\n");
  const dummy = spawn(process.execPath, [dummyScript], { stdio: "ignore" });
  live.push(dummy);
  const dummyStartMs = lstatSync(`/proc/${dummy.pid}`).mtimeMs;
  writeFileSync(lockPath, `${dummy.pid}\n`, { mode: 0o600 });
  const lockMtimeMs = dummyStartMs + 500;
  const lockWhen = new Date(lockMtimeMs);
  utimesSync(lockPath, lockWhen, lockWhen);
  await startAndStop(
    "(h) pre-boot legacy lock (live nookd PID, btime seam) reclaimed and healthy",
    startDaemon(socketPath, { NB_SMOKE_BOOT_TIME_MS: String(lockMtimeMs + 60_000) }),
    Date.now(),
  );
  dummy.kill("SIGKILL");
} catch (error) {
  check("smoke harness", false, error instanceof Error ? error.message : "unknown error");
  for (const child of live) {
    if (child.__captured) {
      process.stdout.write(
        `--- child stdout ---\n${child.__captured.stdout}\n--- child stderr ---\n${child.__captured.stderr}\n`,
      );
    }
  }
} finally {
  for (const child of live) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  rmSync(root, { recursive: true, force: true });
}

process.stdout.write(
  failures === 0 ? "stale-lock-smoke: all checks passed\n" : "stale-lock-smoke: FAILURES\n",
);
process.exit(failures === 0 ? 0 : 1);
