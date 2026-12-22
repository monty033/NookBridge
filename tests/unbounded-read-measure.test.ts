/**
 * Reproducible read-path measurements (skipped by default).
 *
 * Run with:
 *   NOOKBRIDGE_MEASURE=1 npx vitest run tests/unbounded-read-measure.test.ts
 *
 * Optional: NOOKBRIDGE_MEASURE_SIZES="4,16,64,128" (MiB, default "4,16"),
 * NOOKBRIDGE_MEASURE_SHAPES="flat,tiny,..." (default all nine).
 *
 * Each cell projects one synthetic note through `projectStoredContent` with
 * the negotiated body bound and prints wall time, outcome, Markdown bytes and
 * the process peak RSS. One process runs the whole matrix, so the RSS is a
 * high-water mark across cells, not a per-cell peak; run one cell per process
 * (`NOOKBRIDGE_MEASURE_SIZES=128 NOOKBRIDGE_MEASURE_SHAPES=paragraph`) for an
 * isolated number. The generator is the one the branch's measurements used.
 */

import { performance } from "node:perf_hooks";
import process from "node:process";

import { describe, expect, it } from "vitest";

import { RESPONSE_BODY_BYTES } from "../src/core/size-limits.js";
import { projectStoredContent } from "../src/service/stored-content-projection.js";

const enabled = process.env.NOOKBRIDGE_MEASURE === "1";

const SHAPES = [
  "flat",
  "tiny",
  "deep16",
  "table",
  "div",
  "blockquote",
  "callout",
  "list",
  "paragraph",
  "escape",
] as const;
type Shape = (typeof SHAPES)[number];

/** One synthetic stored note of `targetBytes`, wrapped as a document. */
export function shapeHtml(shape: Shape, targetBytes: number): string {
  const wrap = (body: string): string => `<div data-type="document">${body}</div>`;
  const counted = (unit: string, open = "", close = ""): string => {
    const room = Math.max(unit.length, targetBytes - open.length - close.length);
    return wrap(open + unit.repeat(Math.floor(room / unit.length)) + close);
  };
  switch (shape) {
    case "flat":
      return counted("<p>word</p>");
    case "tiny":
      return counted("<p>x</p>");
    case "deep16":
      return counted(`${"<div>".repeat(16)}<p>word</p>${"</div>".repeat(16)}`);
    case "table":
      return counted("<tr><td>cell</td></tr>", "<table>", "</table>");
    case "div":
      return counted("<p>word</p>", "<div>", "</div>");
    case "blockquote":
      return counted("<p>word</p>", "<blockquote>", "</blockquote>");
    case "callout":
      return counted("<p>word</p>", '<div data-type="callout" data-variant="info">', "</div>");
    case "list":
      return counted("<li><p>x</p></li>", "<ul>", "</ul>");
    case "paragraph":
      return wrap(`<p>${"word ".repeat(Math.floor(targetBytes / 5))}</p>`);
    case "escape":
      // Every character needs a Markdown escape.
      return wrap(`<p>${"*_[]\\`~|".repeat(Math.floor(targetBytes / 8))}</p>`);
  }
}

function sizes(): number[] {
  const raw = process.env.NOOKBRIDGE_MEASURE_SIZES ?? "4,16";
  return raw
    .split(",")
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isFinite(value) && value > 0);
}

function shapes(): Shape[] {
  const raw = process.env.NOOKBRIDGE_MEASURE_SHAPES;
  if (raw === undefined) return [...SHAPES];
  const wanted = new Set(raw.split(",").map((value) => value.trim()));
  return SHAPES.filter((shape) => wanted.has(shape));
}

describe.skipIf(!enabled)("unbounded read measurements", () => {
  it("projects every shape at every size and prints one line per cell", () => {
    const rows: string[] = [];
    for (const sizeMiB of sizes()) {
      for (const shape of shapes()) {
        const data = shapeHtml(shape, sizeMiB * 1_048_576);
        const started = performance.now();
        const projection = projectStoredContent({
          envelope: { type: "tiptap", data },
          binding: { noteId: "measure", revision: `rev_${"0".repeat(32)}` },
          bodyMarkdownBytes: RESPONSE_BODY_BYTES,
        });
        const wallMs = Math.round(performance.now() - started);
        // Retained heap after a collection when --expose-gc is available.
        if (typeof globalThis.gc === "function") globalThis.gc();
        const heapUsedMiB = Math.round(process.memoryUsage().heapUsed / 1_048_576);
        rows.push(
          JSON.stringify({
            sizeMiB,
            shape,
            wallMs,
            outcome: projection.outcome,
            markdownBytes: projection.markdownBytes ?? 0,
            peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
            heapUsedMiB,
          }),
        );
      }
    }
    for (const row of rows) process.stdout.write(`${row}\n`);
    expect(rows.length).toBeGreaterThan(0);
  }, 3_600_000);
});
