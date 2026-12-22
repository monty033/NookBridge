/**
 * The streaming fallback's retained memory is a small multiple of its output.
 *
 * Runs the real renderer in a child process with --expose-gc, because the heap
 * number only means something after a collection and the suite itself does not
 * run with that flag. The child is built from a private tsc output, so it runs
 * the code under test rather than a stale dist.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = resolve(ROOT, "node_modules/.cache/nb-stream-memory-dist");
const MODULE = resolve(OUT, "core/note-html-streaming-markdown.js");

describe("streaming fallback memory", () => {
  beforeAll(() => {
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
    if (!existsSync(MODULE)) throw new Error("the build did not emit the streaming module");
  }, 320_000);

  afterAll(() => {
    rmSync(OUT, { recursive: true, force: true });
  });

  /** Retained heap and output bytes of one projection, measured in a child. */
  function measure(htmlExpression: string): { heapUsed: number; outputBytes: number } {
    const script = `
      import { noteHtmlStreamingMarkdown } from ${JSON.stringify(`file://${MODULE}`)};
      const html = ${htmlExpression};
      const markdown = noteHtmlStreamingMarkdown(html);
      const outputBytes = Buffer.byteLength(markdown, "utf8");
      globalThis.gc();
      const heapUsed = process.memoryUsage().heapUsed;
      process.stdout.write(JSON.stringify({ heapUsed, outputBytes }));
    `;
    const output = execFileSync(
      process.execPath,
      ["--expose-gc", "--max-old-space-size=2048", "--input-type=module", "-e", script],
      { encoding: "utf8", timeout: 300_000 },
    );
    return JSON.parse(output) as { heapUsed: number; outputBytes: number };
  }

  it("retains at most about twice the output at 16 MiB of escaped text", () => {
    const { heapUsed, outputBytes } = measure(
      `"<div data-type=\\"document\\"><p>" + "*_[]\\\\\`~|".repeat(Math.floor((16 * 1024 * 1024) / 8)) + "</p></div>"`,
    );
    expect(outputBytes).toBeGreaterThan(16 * 1024 * 1024);
    // The input, the retained output and the renderer's buffer: bounded by the
    // output, never by a rope per escaped character.
    expect(heapUsed).toBeLessThanOrEqual(2.0 * outputBytes + 16 * 1024 * 1024);
  }, 600_000);

  it("retains at most about twice the output for one 16 MiB code block", () => {
    const { heapUsed, outputBytes } = measure(
      `"<div data-type=\\"document\\"><pre>" + "x".repeat(16 * 1024 * 1024) + "</pre></div>"`,
    );
    expect(outputBytes).toBeGreaterThan(16 * 1024 * 1024);
    expect(heapUsed).toBeLessThanOrEqual(2.0 * outputBytes + 16 * 1024 * 1024);
  }, 600_000);
});
