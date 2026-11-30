import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { Buffer } from "node:buffer";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import {
  configureOpaquePlaceholderKeyBytes,
  opaquePlaceholderKeyBytes,
} from "../src/core/note-document-native.js";
import { projectStoredContent } from "../src/service/stored-content-projection.js";
import { createProjectionWorkerHost } from "../src/service/projection-worker.js";
import type * as ProjectionWorkerModule from "../src/service/projection-worker.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = resolve(ROOT, "dist/service/projection-worker-entry.js");
const BINDING = { noteId: "note-1", revision: "rev_1" } as const;

/**
 * Shapes chosen so that a difference between the two paths would show: escaping
 * that changes byte length, a lone surrogate that a UTF-8 round trip would
 * rewrite, many tiny blocks, one paragraph far larger than the strict Markdown
 * bound (so it falls back), opaque-heavy content whose tokens depend on the
 * placeholder key, and a document only the read-only fallback can render.
 */
const FIXTURES: { name: string; data: string }[] = [
  { name: "simple", data: '<div data-type="document"><p>hello</p></div>' },
  {
    name: "escape-dense",
    data: '<div data-type="document"><p>quotes "and" backslashes \\ and &lt;tags&gt;</p></div>',
  },
  { name: "lone-surrogate", data: '<div data-type="document"><p>a\uD800b</p></div>' },
  {
    name: "many-tiny-blocks",
    data: `<div data-type="document">${"<p>x</p>".repeat(200)}</div>`,
  },
  {
    name: "over-the-strict-bound",
    data: `<div data-type="document"><p>${"y".repeat(60_000)}</p></div>`,
  },
  {
    name: "opaque-heavy",
    data: `<div data-type="document">${'<p><span data-type="opaque">o</span></p>'.repeat(50)}</div>`,
  },
  {
    name: "fallback-only",
    data: '<div data-type="document"><video src="x"></video><p>after</p></div>',
  },
];

beforeAll(() => {
  // Always build. The gate is "the built dist resolves the entry", and a stale
  // dist would let a broken build pass by answering from the previous one.
  execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore", timeout: 300_000 });
  if (!existsSync(ENTRY)) throw new Error("the build did not emit the worker entry");
  // Both sides must mint the same opaque tokens, or the diff below would fail on
  // a key mismatch rather than on the projection.
  configureOpaquePlaceholderKeyBytes(Buffer.alloc(32, 3));
}, 320_000);

describe("the projection worker entry", () => {
  it("builds the file the default entry URL names", () => {
    expect(existsSync(ENTRY)).toBe(true);
  });

  it("produces byte-identical answers to the main thread, through the default entry", async () => {
    // Imported from the build, and with no entryUrl: this is the resolution the
    // daemon actually uses. A build that stopped emitting the entry, or that
    // put it somewhere the default path does not find, fails here rather than
    // passing silently.
    const built = (await import(
      pathToFileURL(resolve(ROOT, "dist/service/projection-worker.js")).href
    )) as typeof ProjectionWorkerModule;
    const host = built.createProjectionWorkerHost({
      jobTimeoutMs: 30_000,
      keyBytes: opaquePlaceholderKeyBytes(),
    });
    try {
      for (const fixture of FIXTURES) {
        const input = { envelope: { type: "tiptap", data: fixture.data }, binding: BINDING };
        const main = projectStoredContent(input);
        const worker = await host.project(input);
        expect(worker, `${fixture.name}: the worker answered`).toEqual(main);
        // Byte equality, not just deep equality: the markdown string is the
        // product, and a surrogate rewrite would keep the object shape.
        expect(worker?.markdown, `${fixture.name}: markdown bytes`).toBe(main.markdown);
      }
    } finally {
      await host.shutdown();
    }
  }, 60_000);

  it("keeps the daemon alive when a job outlives its deadline", async () => {
    // A deadline this short cannot be met by a real worker start, which is the
    // point: the host must terminate it and answer rather than throw.
    const starved = createProjectionWorkerHost({
      entryUrl: pathToFileURL(ENTRY),
      jobTimeoutMs: 1,
    });
    const healthy = createProjectionWorkerHost({ entryUrl: pathToFileURL(ENTRY) });
    try {
      await expect(
        starved.project({
          envelope: { type: "tiptap", data: '<div data-type="document"><p>x</p></div>' },
          binding: BINDING,
        }),
      ).resolves.toBeUndefined();
      // A killed job does not poison the host: the next job runs on a fresh
      // worker and answers normally.
      const answer = await healthy.project({
        envelope: { type: "tiptap", data: '<div data-type="document"><p>after</p></div>' },
        binding: BINDING,
      });
      expect(answer?.outcome).toBe("strict");
      expect(answer?.markdown).toContain("after");
    } finally {
      await starved.shutdown();
      await healthy.shutdown();
    }
  }, 60_000);
});
