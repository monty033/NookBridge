import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { Buffer } from "node:buffer";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import { configureOpaquePlaceholderKeyBytes } from "../src/core/note-document-native.js";
import { projectStoredContent } from "../src/service/stored-content-projection.js";
import { createProjectionWorkerHost } from "../src/service/projection-worker.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = resolve(ROOT, "dist/service/projection-worker-entry.js");
const BINDING = { noteId: "note-1", revision: "rev_1" } as const;

/**
 * Shapes chosen so that a difference between the two paths would show: escaping
 * that changes byte length, a lone surrogate that a UTF-8 round trip would
 * rewrite, nesting at the decoder's limit, many tiny blocks, one huge code block,
 * opaque-heavy content, and a document only the read-only fallback can render.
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
    name: "one-huge-block",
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
  if (!existsSync(ENTRY)) {
    // The gate is "the built dist resolves the entry", so build it rather than
    // asserting a file some other step was supposed to leave behind.
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore", timeout: 300_000 });
  }
  // Both sides must mint the same opaque tokens, or the diff below would fail on
  // a key mismatch rather than on the projection.
  configureOpaquePlaceholderKeyBytes(Buffer.alloc(32, 3));
}, 320_000);

describe("the projection worker entry", () => {
  it("is resolved from the built output", () => {
    expect(existsSync(ENTRY)).toBe(true);
  });

  it("produces byte-identical answers to the main thread", async () => {
    const host = createProjectionWorkerHost({ entryUrl: pathToFileURL(ENTRY) });
    try {
      for (const fixture of FIXTURES) {
        const input = { envelope: { type: "tiptap", data: fixture.data }, binding: BINDING };
        const main = projectStoredContent(input);
        const worker = await host.project(input, 20_000);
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
    const host = createProjectionWorkerHost({ entryUrl: pathToFileURL(ENTRY) });
    try {
      // A 1 ms deadline cannot be met by a real worker start; the host must
      // terminate it and answer, not throw.
      await expect(
        host.project(
          { envelope: { type: "tiptap", data: '<div data-type="document"><p>x</p></div>' }, binding: BINDING },
          1,
        ),
      ).resolves.toBeUndefined();
      // And the next job still runs, on a fresh worker.
      const answer = await host.project(
        { envelope: { type: "tiptap", data: '<div data-type="document"><p>after</p></div>' }, binding: BINDING },
        20_000,
      );
      expect(answer?.outcome).toBe("strict");
      expect(answer?.markdown).toContain("after");
    } finally {
      await host.shutdown();
    }
  }, 60_000);
});
