/**
 * Issue #370 — a crashed daemon leaves `nookbridge.lock` behind.  Before
 * the fix every later start was refused against that file forever (the
 * exit-78 loop); now acquisition refuses only a lock from the current
 * boot whose exact holder process (PID + start time) is alive, and
 * reclaims any other record atomically under the reclaim gate.
 *
 * These tests pin the recovery contract and the documented legacy /
 * corrupt policies in `src/config/lock.ts`.
 */

import type { Buffer } from "node:buffer";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers";
import process from "node:process";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  holderRecord,
  lockFileExists,
  lockPath,
  releaseLock,
  tryAcquireLock,
} from "../src/config/lock.js";

function bootId(): string {
  return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
}

function startTimeOf(pid: number): string {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const closing = stat.lastIndexOf(")");
  const fields = stat.slice(closing + 2).split(" ");
  return fields[19] as string;
}

/** A v2 holder record for `pid`, with selected identity fields replaced. */
function v2Record(pid: number, overrides: Record<string, unknown> = {}): string {
  const parsed = JSON.parse(holderRecord(pid)) as Record<string, unknown>;
  return `${JSON.stringify({ ...parsed, ...overrides })}\n`;
}

describe("Stage 1 — single-instance lock: stale recovery (#370)", () => {
  const dirs: string[] = [];
  const children: ChildProcess[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const child of children.splice(0)) {
      child.kill("SIGKILL");
    }
    for (const dir of dirs.splice(0)) {
      releaseLock(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function freshDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "nb-stale-lock-"));
    dirs.push(dir);
    return dir;
  }

  /** A pid that refers to no live process: spawn one, then wait for it. */
  function deadPid(): number {
    const child = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
    if (typeof child.pid !== "number") {
      throw new Error("could not obtain a pid for the stale-lock fixture");
    }
    return child.pid;
  }

  function liveProcess(): ChildProcess {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      stdio: "ignore",
    });
    children.push(child);
    return child;
  }

  /** A live process whose argv names itself `nookd.js`, like the daemon. */
  function liveNookdProcess(dir: string): ChildProcess {
    const script = join(dir, "nookd.js");
    writeFileSync(script, "setTimeout(() => {}, 60000);\n");
    const child = spawn(process.execPath, [script], { stdio: "ignore" });
    children.push(child);
    return child;
  }

  /** Wait until a spawned child's cmdline is the exec'd one (not mid-fork). */
  async function waitForCmdline(pid: number, needle: string): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        if (readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(needle)) return;
      } catch {
        /* not exec'd yet */
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("child cmdline did not settle");
  }

  function captureLockLogs(): string[] {
    const lines: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      const text = String(chunk);
      if (text.includes("startup.lock.")) lines.push(text);
      return true;
    });
    return lines;
  }

  it("refuses a live holder: same boot, same PID and start time", () => {
    const dir = freshDir();
    const holder = liveProcess();
    const path = lockPath(dir);
    const record = v2Record(holder.pid as number);
    writeFileSync(path, record);

    expect(tryAcquireLock(dir)).toBeNull();
    expect(readFileSync(path, "utf8")).toBe(record);
  });

  it("reclaims a lock from another boot ID", () => {
    const dir = freshDir();
    const holder = liveProcess();
    const path = lockPath(dir);
    writeFileSync(
      path,
      v2Record(holder.pid as number, { boot: "00000000-0000-0000-0000-000000000000" }),
    );

    const release = tryAcquireLock(dir);
    expect(release).not.toBeNull();
    const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    expect(record["pid"]).toBe(process.pid);
    expect(record["boot"]).toBe(bootId());
    expect(record["start"]).toBe(startTimeOf(process.pid));
    release?.();
    expect(existsSync(path)).toBe(false);
  });

  it("reclaims the same PID with a different start time (PID reuse)", () => {
    const dir = freshDir();
    const holder = liveProcess();
    const path = lockPath(dir);
    writeFileSync(path, v2Record(holder.pid as number, { start: "999999999" }));

    const release = tryAcquireLock(dir);
    expect(release).not.toBeNull();
    release?.();
  });

  it("reclaims a lock whose holder PID is dead", () => {
    const dir = freshDir();
    const path = lockPath(dir);
    writeFileSync(path, v2Record(deadPid(), { start: "12345" }));

    const release = tryAcquireLock(dir);
    expect(release).not.toBeNull();
    release?.();
  });

  it("reclaims a legacy bare-PID lock whose PID is dead, and logs categorically", () => {
    const dir = freshDir();
    const path = lockPath(dir);
    const dead = deadPid();
    writeFileSync(path, `${dead}\n`);
    const lines = captureLockLogs();

    const release = tryAcquireLock(dir);

    expect(release).not.toBeNull();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("startup.lock.stale_reclaimed");
    expect(lines[0]).not.toContain(String(dead));
    expect(lines[0]).not.toContain(dir);
    release?.();
  });

  it("reclaims a legacy bare-PID lock whose PID now belongs to a non-nookd process", async () => {
    const dir = freshDir();
    const holder = liveProcess();
    await waitForCmdline(holder.pid as number, "-e");
    writeFileSync(lockPath(dir), `${holder.pid}\n`);

    const release = tryAcquireLock(dir);
    expect(release).not.toBeNull();
    release?.();
  });

  it("refuses a legacy bare-PID lock whose PID belongs to a live nookd", async () => {
    const dir = freshDir();
    const holder = liveNookdProcess(dir);
    await waitForCmdline(holder.pid as number, "nookd.js");
    const path = lockPath(dir);
    writeFileSync(path, `${holder.pid}\n`);

    expect(tryAcquireLock(dir)).toBeNull();
    expect(readFileSync(path, "utf8")).toBe(`${holder.pid}\n`);
  });

  it("refuses a legacy lock recorded with this process's PID", () => {
    const dir = freshDir();
    const path = lockPath(dir);
    writeFileSync(path, `${process.pid}\n`);

    expect(tryAcquireLock(dir)).toBeNull();
    expect(readFileSync(path, "utf8")).toBe(`${process.pid}\n`);
  });

  it("refuses an exact legacy two-line lock and reclaims a start-time mismatch", () => {
    const dir = freshDir();
    const holder = liveProcess();
    const path = lockPath(dir);

    writeFileSync(path, `${holder.pid}\n${startTimeOf(holder.pid as number)}\n`);
    expect(tryAcquireLock(dir)).toBeNull();

    writeFileSync(path, `${holder.pid}\n999999999\n`);
    const release = tryAcquireLock(dir);
    expect(release).not.toBeNull();
    release?.();
  });

  it("refuses a corrupt lock fail-closed, with a distinct categorical log", () => {
    const dir = freshDir();
    const path = lockPath(dir);
    writeFileSync(path, "this is not a holder record\n");
    const lines = captureLockLogs();

    expect(tryAcquireLock(dir)).toBeNull();
    expect(readFileSync(path, "utf8")).toBe("this is not a holder record\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("startup.lock.format_invalid");
    expect(lines[0]).not.toContain(dir);
  });

  it("refuses a freshly created empty lock file (holder has not written yet)", () => {
    const dir = freshDir();
    const path = lockPath(dir);
    writeFileSync(path, "");

    expect(tryAcquireLock(dir)).toBeNull();
    expect(readFileSync(path, "utf8")).toBe("");
  });

  it("refuses a second in-process acquire while held, and is acquirable after release", () => {
    const dir = freshDir();
    const first = tryAcquireLock(dir);
    expect(first).not.toBeNull();
    expect(tryAcquireLock(dir)).toBeNull();

    first?.();
    expect(existsSync(lockPath(dir))).toBe(false);

    const again = tryAcquireLock(dir);
    expect(again).not.toBeNull();
    again?.();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("reports any existing lock file as present without removing it", () => {
    const dir = freshDir();
    const path = lockPath(dir);

    writeFileSync(path, `${deadPid()}\n`);
    expect(lockFileExists(dir)).toBe(true);
    expect(existsSync(path)).toBe(true);
  });

  it("races N concurrent acquirers in separate processes to exactly one winner", async () => {
    const dir = freshDir();
    const barrier = mkdtempSync(join(tmpdir(), "nb-stale-race-"));
    dirs.push(barrier);
    writeFileSync(lockPath(dir), v2Record(deadPid(), { start: "12345" }));

    const childSource = `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { tryAcquireLock } from ${JSON.stringify(join(process.cwd(), "src", "config", "lock.ts"))};

async function waitFor(file, capMs) {
  const deadline = Date.now() + capMs;
  while (Date.now() < deadline) {
    if (existsSync(file)) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

const [index, stateDir, barrierDir] = process.argv.slice(-3);
const resultFile = join(barrierDir, "result-" + index + ".txt");
// Announce readiness only after imports are done, then tight-poll the go
// file so every child enters tryAcquireLock within the same millisecond
// window — a sleeping poll would serialize the racers and hide races.
writeFileSync(join(barrierDir, "ready-" + index + ".txt"), "ready");
const goDeadline = Date.now() + 30000;
while (!existsSync(join(barrierDir, "go"))) {
  if (Date.now() > goDeadline) {
    writeFileSync(resultFile, "timeout " + process.pid);
    process.exit(1);
  }
}
const release = tryAcquireLock(stateDir);
if (release) {
  writeFileSync(resultFile, "won " + process.pid);
  const released = await waitFor(join(barrierDir, "release"), 30000);
  release();
  process.exit(released ? 0 : 1);
}
writeFileSync(resultFile, "lost " + process.pid);
process.exit(0);
`;
    const childPath = join(barrier, "child.ts");
    writeFileSync(childPath, childSource);

    const viteNode = join(process.cwd(), "node_modules", ".bin", "vite-node");
    const count = 8;
    const kids: ChildProcess[] = Array.from({ length: count }, (_, index) =>
      spawn(viteNode, [childPath, String(index), dir, barrier], {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    children.push(...kids);
    const diagnostic: string[] = [];
    kids.forEach((kid, index) => {
      diagnostic[index] = "";
      kid.stdout?.on("data", (chunk: Buffer) => {
        diagnostic[index] += String(chunk);
      });
      kid.stderr?.on("data", (chunk: Buffer) => {
        diagnostic[index] += String(chunk);
      });
    });

    const readyPaths = Array.from({ length: count }, (_, index) =>
      join(barrier, `ready-${index}.txt`),
    );
    const readyDeadline = Date.now() + 30_000;
    while (Date.now() < readyDeadline && !readyPaths.every((p) => existsSync(p))) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(
      readyPaths.every((p) => existsSync(p)),
      diagnostic.join("\n"),
    ).toBe(true);
    writeFileSync(join(barrier, "go"), "");
    const resultPaths = Array.from({ length: count }, (_, index) =>
      join(barrier, `result-${index}.txt`),
    );
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !resultPaths.every((p) => existsSync(p))) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const results = resultPaths.map((p) => (existsSync(p) ? readFileSync(p, "utf8").trim() : ""));
    const wins = results.filter((r) => r.startsWith("won "));
    const losses = results.filter((r) => r.startsWith("lost "));
    const diag = diagnostic.join("\n---\n");
    expect(wins.length, diag).toBe(1);
    expect(losses.length, diag).toBe(count - 1);

    // The surviving lock record belongs to the winning process.
    const record = JSON.parse(readFileSync(lockPath(dir), "utf8")) as Record<string, unknown>;
    expect(record["pid"]).toBe(Number((wins[0] as string).split(/\s+/)[1]));

    writeFileSync(join(barrier, "release"), "");
    const codes = await Promise.all(
      kids.map(
        (kid) =>
          new Promise<number | null>((resolve) => {
            if (kid.exitCode !== null || kid.signalCode !== null) return resolve(kid.exitCode);
            kid.on("exit", (code) => resolve(code));
          }),
      ),
    );
    for (const code of codes) expect(code, diag).toBe(0);
    expect(existsSync(lockPath(dir))).toBe(false);
  }, 60_000);
});
