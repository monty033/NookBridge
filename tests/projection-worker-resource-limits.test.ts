/**
 * #337 — the projection worker's own V8 heap limits.
 *
 * Three things this file pins:
 *   1. a worker OOM (`ERR_WORKER_OUT_OF_MEMORY`) is classified `heap`, the
 *      parent survives, and the next job starts a fresh worker;
 *   2. the production limits do not break the worst row the read path accepts
 *      today, for a whole-row project or a chunked read;
 *   3. `startNookd` actually passes the registry values to the host.
 *
 * The production-limits cases run through the real built worker entry; the
 * OOM classification itself is driven by a scripted worker so it does not
 * depend on V8's heap layout.
 */

import { Buffer } from "node:buffer";
import { setImmediate } from "node:timers";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { LoadServiceConfigResult, ServiceConfig } from "../src/config/service-config.js";
import {
  PROJECTION_WORKER_OLD_GENERATION_MB,
  PROJECTION_WORKER_STACK_MB,
  PROJECTION_WORKER_YOUNG_GENERATION_MB,
} from "../src/core/size-limits.js";
import type { SecureKeyStore } from "../src/keystore/keystore.js";
import { startNookd, type NookdStartupFactories, type NookdStartupRuntime } from "../src/nookd.js";
import type {
  ProjectionWorkerAuditEvent,
  ProjectionWorkerHost,
  ProjectionWorkerHostOptions,
} from "../src/service/projection-worker.js";
import type * as ProjectionWorkerModule from "../src/service/projection-worker.js";
import type { NookdServerHandle, StartNookdServerOptions } from "../src/service/nookd-server.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// A private build, like the chunked worker test: this file must not race the
// entry test's build, and it must run the code under test rather than a stale
// `dist`.
const OUT = resolve(ROOT, "node_modules/.cache/nb-worker-limits-test-dist");
const ENTRY = resolve(OUT, "service/projection-worker-entry.js");

const BINDING = { noteId: "note-limits", revision: "rev_limits" } as const;
const LIMITS = Object.freeze({
  maxOldGenerationSizeMb: PROJECTION_WORKER_OLD_GENERATION_MB,
  maxYoungGenerationSizeMb: PROJECTION_WORKER_YOUNG_GENERATION_MB,
  stackSizeMb: PROJECTION_WORKER_STACK_MB,
});

const OPEN = '<div data-type="document">';
const CLOSE = "</div>";

/**
 * A dense row big enough to be a genuine OOM in a deliberately tiny worker
 * heap: 16,000 paragraphs of ~62 bytes plus small filler paragraphs (each
 * under the 8 KiB inline cap) to reach ~4 MB of retained document. It stays
 * under the structured routing bound, so it takes the decoder the test is
 * about.
 */
function denseRow(): string {
  const body = `<p>${"x".repeat(55)}</p>`.repeat(16_000);
  let pad = 4_000_000 - OPEN.length - body.length - CLOSE.length;
  let fill = "";
  while (pad >= 1_007) {
    fill += `<p>${"x".repeat(1_000)}</p>`;
    pad -= 1_007;
  }
  if (pad >= 7) fill += `<p>${"x".repeat(pad - 7)}</p>`;
  return OPEN + body + fill + CLOSE;
}

const smallInput = {
  envelope: { type: "tiptap" as const, data: `${OPEN}<p>small</p>${CLOSE}` },
  binding: BINDING,
};
const denseInput = {
  envelope: { type: "tiptap" as const, data: denseRow() },
  binding: BINDING,
};
/**
 * Allocation-dense on purpose for the OOM cases: hundreds of thousands of
 * tiny blocks, which the decoder turns into a tree of objects far larger than
 * the deliberately tiny worker heap.
 */
const oomInput = {
  envelope: {
    type: "tiptap" as const,
    data: `${OPEN}${"<p>x</p>".repeat(400_000)}${CLOSE}`,
  },
  binding: BINDING,
};

let built: typeof ProjectionWorkerModule;

beforeAll(async () => {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  execFileSync(
    process.execPath,
    [
      resolve(ROOT, "node_modules/typescript/bin/tsc"),
      "-p",
      "tsconfig.build.json",
      "--outDir",
      OUT,
    ],
    { cwd: ROOT, stdio: "ignore", timeout: 300_000 },
  );
  if (!existsSync(ENTRY)) throw new Error("the build did not emit the worker entry");
  built = (await import(
    pathToFileURL(resolve(OUT, "service/projection-worker.js")).href
  )) as typeof ProjectionWorkerModule;
}, 320_000);

afterAll(() => {
  rmSync(OUT, { recursive: true, force: true });
});

describe("the projection worker's heap limits", () => {
  /**
   * A worker that dies of a real-looking V8 OOM for the first `deaths` jobs
   * and answers every later one with a strict projection. The classification
   * under test is the host's (`ERR_WORKER_OUT_OF_MEMORY` -> `heap`), and a
   * scripted worker is what makes it deterministic: a genuine OOM depends on
   * V8's heap layout, which is exactly what the production-limits case below
   * covers instead.
   */
  function dyingWorker(deaths: number) {
    let remaining = deaths;
    const ANSWER = {
      outcome: "strict" as const,
      markdown: "ok",
      markdownBytes: 2,
      carriesBody: false,
      preservedBlocks: 0,
      preservedTaskLists: 0,
    };
    const createWorker = () => {
      const onMessage: Array<(message: unknown) => void> = [];
      const onError: Array<(error: unknown) => void> = [];
      const onExit: Array<(code: number) => void> = [];
      return {
        postMessage(message: { id?: number }) {
          if (remaining > 0) {
            remaining -= 1;
            setImmediate(() => {
              for (const listener of onError) listener({ code: "ERR_WORKER_OUT_OF_MEMORY" });
              for (const listener of onExit) listener(1);
            });
            return;
          }
          setImmediate(() => {
            for (const listener of onMessage) {
              listener({ id: message.id, ok: true, projection: ANSWER });
            }
          });
        },
        onMessage(listener: (message: unknown) => void) {
          onMessage.push(listener);
        },
        onError(listener: (error: unknown) => void) {
          onError.push(listener);
        },
        onExit(listener: (code: number) => void) {
          onExit.push(listener);
        },
        terminate() {},
      };
    };
    return { createWorker };
  }

  it("classifies a worker OOM as one heap death and keeps the parent serving", async () => {
    const audits: unknown[] = [];
    const { createWorker } = dyingWorker(1);
    const host = built.createProjectionWorkerHost({
      keyBytes: Uint8Array.from(Buffer.alloc(32, 7)),
      createWorker,
      jobTimeoutMs: 60_000,
      audit: (event) => audits.push(event),
    });
    try {
      await expect(host.project(oomInput)).resolves.toBeUndefined();
      expect(audits).toEqual([{ event: "projection.worker.exit", reason: "heap" }]);

      // A fresh worker on the same host answers the next job: one death did not
      // poison the host.
      const next = await host.project(smallInput);
      expect(next?.outcome).toBe("strict");
      expect(next?.markdown).toContain("ok");
    } finally {
      await host.shutdown();
    }
  }, 60_000);

  it("opens the breaker after three heap deaths and recovers after its cooldown", async () => {
    // Injected clock: the three deaths and the open window land at one instant,
    // so the test is deterministic and does not wait 30 s.
    let clock = 1_000;
    const audits: ProjectionWorkerAuditEvent[] = [];
    const { createWorker } = dyingWorker(3);
    const host = built.createProjectionWorkerHost({
      keyBytes: Uint8Array.from(Buffer.alloc(32, 7)),
      createWorker,
      jobTimeoutMs: 60_000,
      now: () => clock,
      maxDeaths: 3,
      deathWindowMs: 60_000,
      cooldownMs: 30_000,
      audit: (event) => audits.push(event),
    });
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await expect(host.project(oomInput)).resolves.toBeUndefined();
      }
      expect(audits.map((event) => event.reason)).toEqual(["heap", "heap", "heap"]);

      // The breaker is open. A job that would otherwise succeed resolves
      // `undefined` without being posted: no fourth worker starts and no fourth
      // death is recorded. A breaker that failed to open would answer `strict`.
      await expect(host.project(smallInput)).resolves.toBeUndefined();
      expect(audits).toHaveLength(3);

      // Past the cooldown the same job succeeds on a fresh worker.
      clock += 30_001;
      const recovered = await host.project(smallInput);
      expect(recovered?.outcome).toBe("strict");
      expect(audits).toHaveLength(3);
    } finally {
      await host.shutdown();
    }
  }, 60_000);

  it("decodes and chunks today's worst accepted row under the production limits", async () => {
    const host = built.createProjectionWorkerHost({
      keyBytes: Uint8Array.from(Buffer.alloc(32, 7)),
      resourceLimits: LIMITS,
      jobTimeoutMs: 60_000,
    });
    try {
      const whole = await host.project(denseInput);
      // The decode succeeded. The answer is `oversize` because its Markdown
      // exceeds the single-frame read bound, not because the worker died: a
      // failed decode would be `unavailable` or carry a refusal reason.
      expect(whole).toBeDefined();
      expect(whole?.outcome).toBe("oversize");
      expect(whole?.reason).toBeUndefined();

      const chunked = await host.projectChunked(denseInput, { spanTokens: 4_096 });
      expect(chunked.ok).toBe(true);
      if (chunked.ok) {
        expect(chunked.pieces.length).toBeGreaterThan(1);
        expect(chunked.pieces.every((piece) => piece.markdown !== undefined)).toBe(true);
      }
    } finally {
      await host.shutdown();
    }
  }, 120_000);
});

// --- nookd wiring ---------------------------------------------------------

const CONFIG_PATH = "/etc/nookbridge/service.json";
const CREDENTIALS_DIRECTORY = "/run/credentials/nookbridge.service";
const NOTE_ID = "note-limits-probe";
const NOTEBOOK_ID = "root";
const SETTINGS_TEXT = JSON.stringify({
  version: 1,
  defaults: { read: true, edit: true, create: false, delete: false },
  overrides: [],
});
const BASE_CONFIG = {
  stateDir: "/var/lib/nookbridge",
  socketPath: "/run/nookbridge/nookbridge.sock",
  socketGroup: "nookbridge-clients",
  backend: "systemd-credential",
  credentialName: "nookbridge-db-key",
  settingsBackend: "nix",
  readPolicy: Object.freeze(["notes.search", "notes.get"] as const),
} as const;
const CONFIG = Object.freeze({ ...BASE_CONFIG }) as ServiceConfig;

const productionKeys: SecureKeyStore = Object.freeze({
  backend: "systemd-credential",
  productionSafe: true,
  getDatabaseKey: () => "opaque-test-key",
});

function runtimeFor(): NookdStartupRuntime {
  const metadata = vi.fn(async () => ({
    id: NOTE_ID,
    title: "Probe",
    revision: "rev-1",
    notebookId: NOTEBOOK_ID,
  }));
  return Object.freeze({
    search: vi.fn(async () => []),
    cleanup: vi.fn(async () => undefined),
    listNotebooksForSettings: vi.fn(async () => [{ id: NOTEBOOK_ID, title: "Root" }]),
    resolveNotebookPath: vi.fn(async () => "Root"),
    noteMetadata: metadata,
    readOnly: Object.freeze({
      listNotes: vi.fn(async () => [{ id: NOTE_ID, title: "Probe" }]),
      listNotebooks: vi.fn(async () => [{ id: NOTEBOOK_ID }]),
      search: vi.fn(async () => []),
      noteMetadata: metadata,
      readNoteLockState: vi.fn(async () => "unlocked" as const),
      findNoteIdsByNotebook: vi.fn(async () => [NOTE_ID]),
      hasNoteInNotebook: vi.fn(async () => true),
      readOperatorNoteContent: vi.fn(async () => "{}"),
    }) as never,
  });
}

function factoriesFor(): NookdStartupFactories {
  return {
    loadConfig: vi.fn((_: string): LoadServiceConfigResult => ({ ok: true, config: CONFIG })),
    createKeyStore: vi.fn(() => productionKeys),
    createRuntime: vi.fn(async () => runtimeFor()),
    readSettingsFile: vi.fn(() => SETTINGS_TEXT),
    createPrincipalDirectory: () => ({
      lookupUser: async () => undefined,
      lookupGroup: async () => undefined,
    }),
    assertProjectionWorkerEntry: () => undefined,
    startServer: vi.fn(
      async (_options: StartNookdServerOptions): Promise<NookdServerHandle> => ({
        socketPath: CONFIG.socketPath,
        shutdown: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      }),
    ),
  };
}

describe("nookd passes the registry heap limits to the worker host", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("hands the production host the three registry values", async () => {
    vi.stubEnv("CREDENTIALS_DIRECTORY", CREDENTIALS_DIRECTORY);
    let seen: ProjectionWorkerHostOptions | undefined;
    const factories: NookdStartupFactories = {
      ...factoriesFor(),
      createProjectionWorkerHost: (options): ProjectionWorkerHost => {
        seen = options;
        return {
          project: async () => undefined,
          projectChunked: async () => {
            throw new Error("not used by this test");
          },
          shutdown: async () => undefined,
        };
      },
    };
    const handle = await startNookd({ configPath: CONFIG_PATH, factories });
    try {
      expect(seen?.resourceLimits).toEqual({
        maxOldGenerationSizeMb: PROJECTION_WORKER_OLD_GENERATION_MB,
        maxYoungGenerationSizeMb: PROJECTION_WORKER_YOUNG_GENERATION_MB,
        stackSizeMb: PROJECTION_WORKER_STACK_MB,
      });
    } finally {
      await handle.shutdown();
      vi.unstubAllEnvs();
    }
  });
});
