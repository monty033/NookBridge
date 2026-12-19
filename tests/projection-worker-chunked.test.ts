/**
 * C4d-3b — the chunked-read worker protocol.
 *
 * A chunked read is a scan job followed by one span job per span. Through the
 * real built worker it must equal the in-process by-span decode; each span job
 * must carry only the container tag and its own bytes; the Markdown piece must
 * be transferred, not cloned. The project job is untouched and must keep
 * working beside the new jobs on the same host.
 */

import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { setImmediate, setTimeout } from "node:timers";
import { fileURLToPath, pathToFileURL, type URL } from "node:url";
import { TextDecoder, TextEncoder } from "node:util";
import { MessageChannel, Worker } from "node:worker_threads";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  configureOpaquePlaceholderKeyBytes,
  createNativeFoldRecord,
  decodeNoteDocumentNativeBySpan,
  mergeNativeSpanFaults,
  NoteDocumentNativeError,
  scanNoteDocumentNativeBySpan,
  startNativeSpanScan,
  type NativeFoldRecord,
  type NativeSpanScanResult,
} from "../src/core/note-document-native.js";
import type { NoteDocumentErrorCode } from "../src/core/note-document.js";
import type * as Markdown from "../src/core/note-document-markdown.js";
import { NOTE_DOCUMENT_MARKDOWN_HEADER as HEADER } from "../src/core/note-document-markdown.js";
import { serializeNoteDocumentMarkdown } from "../src/core/note-document-markdown.js";
import {
  CHUNKED_MAX_LIST_ITEMS,
  CHUNKED_SINGLE_DIV_SPAN_BYTES,
  CHUNKED_SINGLE_TABLE_SPAN_BYTES,
} from "../src/core/size-limits.js";
import { projectStoredContent } from "../src/service/stored-content-projection.js";
import type { ProjectionWorkerLike, RealWorkerOptions } from "../src/service/projection-worker.js";
import { runScanJob, runSpanJob } from "../src/service/projection-worker-jobs.js";
import type * as ProjectionWorkerModule from "../src/service/projection-worker.js";

/** The serializer refusal this file injects; only the refusal test sets it. */
const injected = vi.hoisted(() => ({ refuse: false }));

// Delegate by default, so the in-process oracle and the fold are untouched;
// when the flag is raised, the strict serializer refuses every span.
vi.mock("../src/core/note-document-markdown.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Markdown>();
  const { NoteDocumentError } = await import("../src/core/note-document.js");
  return {
    ...actual,
    serializeNoteDocumentMarkdown: (
      document: Parameters<typeof actual.serializeNoteDocumentMarkdown>[0],
    ) => {
      if (injected.refuse) throw new NoteDocumentError("malformed_link", "markdown_emission");
      return actual.serializeNoteDocumentMarkdown(document);
    },
  };
});

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// A private build, so this file never races the entry test's `dist` build and
// mutations in `src` are always what the worker runs. Ignored by git.
const OUT = resolve(ROOT, "node_modules/.cache/nb-c4d3b-test-dist");
const ENTRY = resolve(OUT, "service/projection-worker-entry.js");
const KEY = Buffer.alloc(32, 11);
const BINDING = { noteId: "note-c4d3b", revision: "rev_c4d3b" } as const;

configureOpaquePlaceholderKeyBytes(KEY);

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

const wrapText = (body: string): string => `<div data-type="document">${body}</div>`;
const envelope = (data: string): unknown => ({ type: "tiptap" as const, data });
const input = (data: string) => ({ envelope: envelope(data), binding: BINDING });
const budgets: readonly number[] = [1, 2, 3, 7, Number.POSITIVE_INFINITY];

const body = [
  "<h1>Title</h1>",
  "<p>First paragraph with a <strong>mark</strong>.</p>",
  "<ul><li><p>one</p></li><li><p>two</p></li></ul>",
  "<blockquote><p>quoted</p></blockquote>",
  "<pre><code>const a = 1;</code></pre>",
  "<hr>",
  "<p>Tail paragraph.</p>",
].join("");

const tallPreserved = () => `<h4><span style="color:red">${"note ".repeat(800)}</span></h4>`;
const oversizedCallout = () =>
  `<div data-type="callout" data-variant="info">${`<p>${"word ".repeat(1400)}</p>`.repeat(9)}${tallPreserved().repeat(3)}</div>`;
const retrySource = () =>
  `<p>before</p>${tallPreserved()}<p>between</p>${oversizedCallout()}<p>after</p>${tallPreserved()}`;

/**
 * Shapes chosen in the existing worker test: escaping, a refused lone
 * surrogate, many tiny blocks, a span whose strict Markdown is refused, opaque
 * content, the read-only-only shape, the retry fixture and the two container
 * forms. Each is compared at every budget.
 */
const fixtures: readonly { readonly name: string; readonly data: string }[] = [
  { name: "mixed-document", data: wrapText(body) },
  { name: "leading-gap", data: wrapText(`\n ${body}`) },
  { name: "bare-body", data: body },
  { name: "bare-paragraphs", data: "<p>a</p><p>b</p><p>c</p>" },
  {
    name: "escape-dense",
    data: wrapText('<p>quotes "and" backslashes \\ and &lt;tags&gt;</p>'),
  },
  { name: "lone-surrogate", data: wrapText("<p>a\uD800b</p>") },
  { name: "many-tiny-blocks", data: wrapText("<p>x</p>".repeat(200)) },
  {
    name: "over-the-strict-bound",
    data: wrapText(`<p>${"y".repeat(60_000)}</p>`),
  },
  {
    name: "opaque-heavy",
    data: wrapText('<p><span data-type="opaque">o</span></p>'.repeat(50)),
  },
  { name: "fallback-only", data: wrapText('<video src="x"></video><p>after</p>') },
  {
    name: "opaque-list",
    data: wrapText('<ul class="checklist simple-checklist"><li><p>x</p></li></ul><p>after</p>'),
  },
  { name: "opaque-pair", data: wrapText("<hr><hr>") },
  {
    name: "tolerated-container",
    data: '<div class="note" data-type="document"><p>a</p><p>b</p></div>',
  },
  { name: "retry", data: retrySource() },
  // The host-specific edges: no body, a body that is only whitespace, a body
  // that trims to text but has no element, an empty container, and a container
  // whose only fault is tolerated and which has no spans at all.
  { name: "empty", data: "" },
  { name: "whitespace", data: "   " },
  { name: "entity-only", data: "&nbsp;" },
  { name: "empty-container", data: '<div data-type="document"></div>' },
  { name: "tolerated-empty-container", data: '<div data-type="document" foo="1"></div>' },
];

const joinPieces = (pieces: readonly string[]): string =>
  pieces.map((piece) => `${piece.replace(/\n+$/, "")}\n`).join("");

const scanOf = (data: string, tokens: number): NativeSpanScanResult => {
  const scan = startNativeSpanScan(data, tokens);
  while (!scan.step(1));
  return scan.take();
};

/** The one-span job the by-span transport rule describes. */
function spanJobInput(
  data: string,
  scan: NativeSpanScanResult,
  index: number,
  fold: NativeFoldRecord,
) {
  const span = scan.spans[index]!;
  const open =
    scan.container === undefined ? "" : data.slice(scan.container.start, scan.container.openEnd);
  const bytes = data.slice(span.start, span.end);
  const container = scan.container === undefined ? undefined : { start: 0, openEnd: open.length };
  return {
    body: open + bytes,
    binding: BINDING,
    container,
    span: { ...span, start: open.length, end: open.length + bytes.length },
    fold,
  };
}

const tick = (): Promise<void> => new Promise((resolveTick) => setImmediate(resolveTick));

const reasonOf = (run: () => unknown): string | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    return error instanceof NoteDocumentNativeError ? error.reason : "unexpected";
  }
};

/**
 * A real worker behind a recorder. The host still owns the thread, the timeout
 * and the queue; the test only sees what was posted and what came back, so the
 * scan reply's own fault and the transfer are observable without a fake.
 */
function recordingWorker() {
  const posted: { kind?: string; id: number; input: Record<string, unknown> }[] = [];
  const received: unknown[] = [];
  const createWorker = (
    entryUrl: URL,
    keyBytes: Uint8Array,
    options: RealWorkerOptions,
  ): ProjectionWorkerLike => {
    const real = new Worker(entryUrl, {
      workerData: Object.freeze({ placeholderKeyBytes: keyBytes }),
      ...(options.resourceLimits === undefined ? {} : { resourceLimits: options.resourceLimits }),
    });
    return {
      postMessage: (message) => {
        posted.push(message as { kind?: string; id: number; input: Record<string, unknown> });
        real.postMessage(message);
      },
      onMessage: (listener) => {
        real.on("message", (message: unknown) => {
          received.push(message);
          listener(message);
        });
      },
      onError: (listener) => void real.on("error", listener),
      onExit: (listener) => void real.on("exit", listener),
      terminate: () => void real.terminate(),
    };
  };
  return { posted, received, createWorker };
}

describe("chunked projection through the real worker", () => {
  it("equals the in-process by-span decode at every budget", async () => {
    const host = built.createProjectionWorkerHost({ keyBytes: KEY, jobTimeoutMs: 60_000 });
    try {
      for (const fixture of fixtures) {
        for (const spanTokens of budgets) {
          const label = `${fixture.name} @${spanTokens}`;
          let reference:
            | { readonly run: ReturnType<typeof decodeNoteDocumentNativeBySpan> }
            | { readonly reason: string };
          try {
            reference = {
              run: decodeNoteDocumentNativeBySpan(envelope(fixture.data), BINDING, { spanTokens }),
            };
          } catch (error) {
            reference = {
              reason: error instanceof NoteDocumentNativeError ? error.reason : "unexpected",
            };
          }
          const outcome = await host.projectChunked(input(fixture.data), { spanTokens });
          if (!("run" in reference)) {
            expect(outcome, `${label}: refusal`).toEqual({ ok: false, reason: reference.reason });
            continue;
          }
          expect(outcome.ok, `${label}: accepted`).toBe(true);
          if (!outcome.ok) continue;
          const run = reference.run;
          expect(outcome.pieces.length, `${label}: span count`).toBe(run.pieces.length);
          for (let index = 0; index < run.pieces.length; index += 1) {
            const piece = outcome.pieces[index]!;
            if (run.pieces[index] === undefined) {
              expect(piece.markdown, `${label}: span ${index} has no Markdown`).toBeUndefined();
              continue;
            }
            expect(piece.markdown, `${label}: span ${index} bytes`).toBeDefined();
            expect(new TextDecoder().decode(piece.markdown), `${label}: span ${index}`).toBe(
              run.pieces[index],
            );
          }
          if (run.pieces.every((piece) => piece !== undefined)) {
            const joined = joinPieces(
              outcome.pieces.map((piece) => new TextDecoder().decode(piece.markdown)),
            );
            expect(joined, `${label}: C0 join`).toBe(
              serializeNoteDocumentMarkdown(run.document).slice(HEADER.length),
            );
          }
          expect(outcome.record, `${label}: carried record`).toEqual(run.record);
        }
      }
    } finally {
      await host.shutdown();
    }
  }, 180_000);

  it("sends the body once to the scan and only tag+span bytes to a span job", async () => {
    const { posted, createWorker } = recordingWorker();
    const canary = "CANARY-c4d3b-9f3a";
    const data = wrapText(`<p>first</p><p>second</p><p>${canary}</p><p>fourth</p>`);
    const host = built.createProjectionWorkerHost({
      keyBytes: KEY,
      jobTimeoutMs: 60_000,
      createWorker,
    });
    try {
      const outcome = await host.projectChunked(input(data), { spanTokens: 1 });
      expect(outcome.ok).toBe(true);
      const scans = posted.filter((message) => message.kind === "scan");
      const spans = posted.filter((message) => message.kind === "span");
      expect(scans, "one scan job carries the body").toHaveLength(1);
      expect((scans[0]!.input.envelope as { data: string }).data).toContain(canary);
      expect(spans.length, "one span job per span").toBeGreaterThan(1);
      for (const job of spans) {
        const jobBody = job.input.body as string;
        // Never the whole body.
        expect(jobBody.length, "span job body is smaller than the row").toBeLessThan(data.length);
        expect(jobBody.startsWith('<div data-type="document">')).toBe(true);
        // The span's own bytes are all it gets.
        const encoded = Buffer.byteLength(JSON.stringify(job), "utf8");
        expect(encoded).toBeLessThan(Buffer.byteLength(data, "utf8") + 1_024);
      }
      // The canary is outside every span but the one that owns it.
      expect(spans.filter((job) => (job.input.body as string).includes(canary))).toHaveLength(1);
      expect(spans[0]!.input.body as string).not.toContain(canary);
    } finally {
      await host.shutdown();
    }
  }, 60_000);

  it("runs a project job and a chunked read on the same host without corrupting either", async () => {
    const host = built.createProjectionWorkerHost({ keyBytes: KEY, jobTimeoutMs: 60_000 });
    const projectInput = {
      envelope: envelope('<div data-type="document"><p>project</p></div>'),
      binding: { noteId: "note-project", revision: "rev_project" },
    };
    const chunkedInput = input(wrapText(body));
    try {
      const [projected, chunked] = await Promise.all([
        host.project(projectInput),
        host.projectChunked(chunkedInput, { spanTokens: 3 }),
      ]);
      expect(projected).toEqual(projectStoredContent(projectInput));
      const reference = decodeNoteDocumentNativeBySpan(chunkedInput.envelope, BINDING, {
        spanTokens: 3,
      });
      expect(chunked.ok).toBe(true);
      if (!chunked.ok) return;
      expect(chunked.record).toEqual(reference.record);
      expect(
        joinPieces(chunked.pieces.map((piece) => new TextDecoder().decode(piece.markdown))),
      ).toBe(serializeNoteDocumentMarkdown(reference.document).slice(HEADER.length));
    } finally {
      await host.shutdown();
    }
  }, 60_000);

  it("refuses with the scan-first, by-index fault", async () => {
    const data = wrapText('<p dir="x">a</p><p data-x="1" foo="2">b</p>');
    // Same-severity faults: the lowest span index wins even out of arrival order.
    const outOfOrder = new Map<number, "attr_unrecognised" | "dir_unrecognised">();
    outOfOrder.set(2, "attr_unrecognised");
    outOfOrder.set(0, "dir_unrecognised");
    outOfOrder.set(1, "attr_unrecognised");
    expect(mergeNativeSpanFaults(undefined, outOfOrder)).toBe("dir_unrecognised");
    expect(mergeNativeSpanFaults("crlf_line_ending", outOfOrder)).toBe("crlf_line_ending");

    const host = built.createProjectionWorkerHost({ keyBytes: KEY, jobTimeoutMs: 60_000 });
    try {
      const outcome = await host.projectChunked(input(data), { spanTokens: 1 });
      expect(outcome).toEqual({ ok: false, reason: "dir_unrecognised" });
    } finally {
      await host.shutdown();
    }
  }, 60_000);

  it("rejects an invalid step budget before any job is posted", async () => {
    const { posted, createWorker } = recordingWorker();
    const audits: unknown[] = [];
    const host = built.createProjectionWorkerHost({
      keyBytes: KEY,
      createWorker,
      audit: (event) => audits.push(event),
    });
    try {
      for (const stepTokens of [0, -1, 1.5, Number.NaN]) {
        await expect(
          host.projectChunked(input(wrapText(body)), { stepTokens }),
        ).rejects.toBeInstanceOf(RangeError);
      }
      // A caller error is not a job and not a death.
      expect(posted).toEqual([]);
      expect(audits).toEqual([]);
    } finally {
      await host.shutdown();
    }
  });

  it("accepts an unbounded step exactly as the scan does", async () => {
    // `Infinity` is the scan's "one step" sentinel, so the host must not turn
    // it into a caller error; omitted means the same thing.
    const data = wrapText(body);
    const reference = decodeNoteDocumentNativeBySpan(envelope(data), BINDING, {
      spanTokens: 3,
      stepTokens: Number.POSITIVE_INFINITY,
    });
    const host = built.createProjectionWorkerHost({ keyBytes: KEY, jobTimeoutMs: 60_000 });
    try {
      for (const stepTokens of [Number.POSITIVE_INFINITY, undefined]) {
        const outcome = await host.projectChunked(input(data), {
          spanTokens: 3,
          ...(stepTokens === undefined ? {} : { stepTokens }),
        });
        expect(outcome.ok, `stepTokens ${String(stepTokens)}`).toBe(true);
        if (!outcome.ok) continue;
        expect(outcome.record, `stepTokens ${String(stepTokens)}: record`).toEqual(
          reference.record,
        );
        expect(
          joinPieces(outcome.pieces.map((piece) => new TextDecoder().decode(piece.markdown))),
          `stepTokens ${String(stepTokens)}: C0 join`,
        ).toBe(serializeNoteDocumentMarkdown(reference.document).slice(HEADER.length));
      }
    } finally {
      await host.shutdown();
    }
  });
});

describe("the giant-span guard boundaries", () => {
  const WRAP_OPEN = '<div data-type="document">';
  const WRAP_CLOSE = "</div>";
  const tags: Record<string, readonly [string, string]> = {
    div: ["<div>", "</div>"],
    table: ["<table>", "</table>"],
  };
  const bounds: Record<string, () => number> = {
    div: () => CHUNKED_SINGLE_DIV_SPAN_BYTES,
    table: () => CHUNKED_SINGLE_TABLE_SPAN_BYTES,
  };
  /**
   * A note whose one top-level block is exactly `spanBytes` long. The span is
   * the block between the wrapper tags, so its length is exact by construction.
   */
  const containerOfSpan = (kind: string, spanBytes: number): string => {
    const [open, close] = tags[kind]!;
    const innerLen = spanBytes - open.length - close.length;
    if (kind === "table") {
      const row = "<tr><td>x</td></tr>";
      let rows = Math.floor(innerLen / row.length);
      let rem = innerLen - rows * row.length;
      let inner = row.repeat(rows);
      if (rem > 0) {
        if (rem < 18) {
          rows -= 1;
          rem += row.length;
          inner = row.repeat(rows);
        }
        // `<tr><td>` + text + `</td></tr>` is 18 bytes plus the text.
        inner += `<tr><td>${"y".repeat(rem - 18)}</td></tr>`;
      }
      return WRAP_OPEN + open + inner + close + WRAP_CLOSE;
    }
    const unit = "<p>x</p>";
    let units = Math.floor(innerLen / unit.length);
    let rem = innerLen - units * unit.length;
    if (rem > 0 && rem < 7) {
      units -= 1;
      rem += unit.length;
    }
    const inner = unit.repeat(units) + (rem > 0 ? `<p>${"y".repeat(rem - 7)}</p>` : "");
    return WRAP_OPEN + open + inner + close + WRAP_CLOSE;
  };

  for (const kind of ["div", "table"] as const) {
    it(`${kind}: reads at the bound and refuses one byte over without posting`, async () => {
      const bound = bounds[kind]!();
      const { posted, createWorker } = recordingWorker();
      const host = built.createProjectionWorkerHost({
        keyBytes: KEY,
        jobTimeoutMs: 60_000,
        createWorker,
      });
      try {
        const at = await host.projectChunked(input(containerOfSpan(kind, bound)), {
          spanTokens: 128,
        });
        expect(at.ok, `${kind} at the bound`).toBe(true);
        expect(posted.filter((message) => message.kind === "span")).toHaveLength(1);

        await expect(
          host.projectChunked(input(containerOfSpan(kind, bound + 1)), { spanTokens: 128 }),
        ).rejects.toThrow(/projection worker unavailable/);
        // The refused span was never posted.
        expect(posted.filter((message) => message.kind === "span")).toHaveLength(1);
      } finally {
        await host.shutdown();
      }
    }, 120_000);
  }

  it("list: reads at the item bound and refuses one item over without posting", async () => {
    const listOf = (items: number): string =>
      `${WRAP_OPEN}<ul>${"<li><p>x</p></li>".repeat(items)}</ul>${WRAP_CLOSE}`;
    const { posted, createWorker } = recordingWorker();
    const host = built.createProjectionWorkerHost({
      keyBytes: KEY,
      jobTimeoutMs: 60_000,
      createWorker,
    });
    try {
      const at = await host.projectChunked(input(listOf(CHUNKED_MAX_LIST_ITEMS)), {
        spanTokens: 128,
      });
      expect(at.ok, "list at the item bound").toBe(true);
      expect(posted.filter((message) => message.kind === "span")).toHaveLength(1);

      await expect(
        host.projectChunked(input(listOf(CHUNKED_MAX_LIST_ITEMS + 1)), { spanTokens: 128 }),
      ).rejects.toThrow(/projection worker unavailable/);
      // A repeat is refused the same way and never opens the breaker.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await expect(
          host.projectChunked(input(listOf(CHUNKED_MAX_LIST_ITEMS + 1)), { spanTokens: 128 }),
        ).rejects.toThrow(/projection worker unavailable/);
      }
      expect(posted.filter((message) => message.kind === "span")).toHaveLength(1);
      const small = await host.projectChunked(input("<p>small</p>"), { spanTokens: 128 });
      expect(small.ok).toBe(true);
      expect(posted.filter((message) => message.kind === "span")).toHaveLength(2);
    } finally {
      await host.shutdown();
    }
  }, 120_000);
  it("counts list items the way the decoder accepts them", async () => {
    // Uppercase tag names and whitespace after `<li` are accepted by the HTML
    // parser, so the guard counts them too. A form feed is HTML whitespace but
    // the decoder refuses it as a control character before any span, so there
    // the guard's tolerance is defensive and the read refuses at the scan.
    const listOf = (items: number, item: string): string =>
      `${WRAP_OPEN}<ul>${item.repeat(items)}</ul>${WRAP_CLOSE}`;
    const spellings: ReadonlyArray<readonly [string, string, "guard" | "scan"]> = [
      ["uppercase", "<LI><p>x</p></LI>", "guard"],
      ["space", "<li ><p>x</p></li>", "guard"],
      ["tab", "<li\t><p>x</p></li>", "guard"],
      ["form feed", "<li\f><p>x</p></li>", "scan"],
    ];
    const { posted, createWorker } = recordingWorker();
    const host = built.createProjectionWorkerHost({
      keyBytes: KEY,
      jobTimeoutMs: 60_000,
      createWorker,
    });
    try {
      for (const [label, item, route] of spellings) {
        const before = posted.filter((message) => message.kind === "span").length;
        if (route === "guard") {
          await expect(
            host.projectChunked(input(listOf(CHUNKED_MAX_LIST_ITEMS + 1, item)), {
              spanTokens: 128,
            }),
            label,
          ).rejects.toThrow(/projection worker unavailable/);
        } else {
          const outcome = await host.projectChunked(
            input(listOf(CHUNKED_MAX_LIST_ITEMS + 1, item)),
            { spanTokens: 128 },
          );
          expect(outcome.ok, label).toBe(false);
        }
        expect(posted.filter((message) => message.kind === "span").length, label).toBe(before);
      }
    } finally {
      await host.shutdown();
    }
  }, 120_000);
});

describe("dead-span fingerprints in the chunked host", () => {
  // A giant blockquote times out at the production 8 s span budget at 2 MiB
  // and heap-dies at 4 MiB; it has no byte guard, so it is the shape
  // fingerprinting exists for.
  const giantBlockquote = `<div data-type="document"><blockquote>${"<p>x</p>".repeat(
    Math.ceil(2_000_000 / "<p>x</p>".length),
  )}</blockquote></div>`;
  const giantBlockquote4 = `<div data-type="document"><blockquote>${"<p>x</p>".repeat(
    Math.ceil(4_000_000 / "<p>x</p>".length),
  )}</blockquote></div>`;
  const limits = {
    maxOldGenerationSizeMb: 256,
    maxYoungGenerationSizeMb: 32,
    stackSizeMb: 8,
  };

  it("a span that killed the worker is refused before a second job", async () => {
    const audits: unknown[] = [];
    const { posted, createWorker } = recordingWorker();
    const host = built.createProjectionWorkerHost({
      keyBytes: KEY,
      resourceLimits: limits,
      jobTimeoutMs: 8_000,
      audit: (event) => audits.push(event),
      createWorker,
    });
    try {
      await expect(
        host.projectChunked(input(giantBlockquote4), { spanTokens: 128 }),
      ).rejects.toThrow(/projection worker unavailable/);
      expect(posted.filter((message) => message.kind === "span")).toHaveLength(1);
      expect(audits).toHaveLength(1);

      // The repeat is refused before posting: no new span job, no new death.
      await expect(
        host.projectChunked(input(giantBlockquote4), { spanTokens: 128 }),
      ).rejects.toThrow(/projection worker unavailable/);
      expect(posted.filter((message) => message.kind === "span")).toHaveLength(1);
      expect(audits).toHaveLength(1);

      // The worker is alive for other reads.
      const small = await host.projectChunked(input("<p>small</p>"), { spanTokens: 128 });
      expect(small.ok).toBe(true);
    } finally {
      await host.shutdown();
    }
  }, 120_000);

  it("three reads of one dying note cost at most one death and leave the breaker closed", async () => {
    const audits: unknown[] = [];
    const { posted, createWorker } = recordingWorker();
    const host = built.createProjectionWorkerHost({
      keyBytes: KEY,
      resourceLimits: limits,
      jobTimeoutMs: 8_000,
      audit: (event) => audits.push(event),
      createWorker,
    });
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await expect(
          host.projectChunked(input(giantBlockquote), { spanTokens: 128 }),
        ).rejects.toThrow(/projection worker unavailable/);
      }
      expect(audits.length).toBeLessThanOrEqual(1);
      expect(posted.filter((message) => message.kind === "span")).toHaveLength(1);
      const small = await host.projectChunked(input("<p>small</p>"), { spanTokens: 128 });
      expect(small.ok).toBe(true);
    } finally {
      await host.shutdown();
    }
  }, 180_000);

  it("a late byte change gets a fresh attempt", async () => {
    const audits: unknown[] = [];
    const { createWorker } = recordingWorker();
    const host = built.createProjectionWorkerHost({
      keyBytes: KEY,
      resourceLimits: limits,
      jobTimeoutMs: 8_000,
      audit: (event) => audits.push(event),
      createWorker,
    });
    try {
      await expect(
        host.projectChunked(input(giantBlockquote4), { spanTokens: 128 }),
      ).rejects.toThrow(/projection worker unavailable/);
      expect(audits).toHaveLength(1);
      // Only the last paragraph differs, near the end of a multi-MiB span: a
      // fingerprint that hashed a prefix would refuse this as the same dead
      // span. It must be attempted again instead.
      const changed = giantBlockquote4.replace(/<p>x<\/p>(<\/blockquote><\/div>)$/, "<p>z</p>$1");
      expect(changed).not.toBe(giantBlockquote4);
      expect(changed.slice(0, 64)).toBe(giantBlockquote4.slice(0, 64));
      await expect(host.projectChunked(input(changed), { spanTokens: 128 })).rejects.toThrow(
        /projection worker unavailable/,
      );
      expect(audits).toHaveLength(2);
    } finally {
      await host.shutdown();
    }
  }, 120_000);

  it("a concurrent burst of one dying note produces exactly one death", async () => {
    for (const burst of [3, 5]) {
      const audits: unknown[] = [];
      const { createWorker } = recordingWorker();
      const host = built.createProjectionWorkerHost({
        keyBytes: KEY,
        resourceLimits: limits,
        jobTimeoutMs: 8_000,
        audit: (event) => audits.push(event),
        createWorker,
      });
      try {
        const results = await Promise.allSettled(
          Array.from({ length: burst }, () =>
            host.projectChunked(input(giantBlockquote4), { spanTokens: 128 }),
          ),
        );
        expect(results.every((result) => result.status === "rejected")).toBe(true);
        expect(audits, `burst of ${burst}`).toHaveLength(1);
        const small = await host.projectChunked(input("<p>small</p>"), { spanTokens: 128 });
        expect(small.ok).toBe(true);
      } finally {
        await host.shutdown();
      }
    }
  }, 240_000);

  it("a changed note gets a fresh attempt", async () => {
    const audits: unknown[] = [];
    const { createWorker } = recordingWorker();
    const host = built.createProjectionWorkerHost({
      keyBytes: KEY,
      resourceLimits: limits,
      jobTimeoutMs: 8_000,
      audit: (event) => audits.push(event),
      createWorker,
    });
    try {
      await expect(
        host.projectChunked(input(giantBlockquote4), { spanTokens: 128 }),
      ).rejects.toThrow(/projection worker unavailable/);
      expect(audits).toHaveLength(1);
      // One byte different is a different fingerprint: it is attempted again
      // (and dies again), rather than being refused from the store.
      const changed = giantBlockquote4.replace("<blockquote>", "<blockquote >");
      await expect(host.projectChunked(input(changed), { spanTokens: 128 })).rejects.toThrow(
        /projection worker unavailable/,
      );
      expect(audits).toHaveLength(2);
    } finally {
      await host.shutdown();
    }
  }, 120_000);
});

describe("the scan half carries its fault instead of settling", () => {
  // A tolerated fault the scan can see but no span can fix, then a second span
  // whose own block bound is worse. The read must refuse with the span's
  // `document_bounds_exceeded`, not the scan's `attr_unrecognised`.
  const tolerated = '<p foo="1">a</p>';
  // At the 4 MiB second-step caps a 70,000-char paragraph is under every
  // bound; the bound a span can still trip inside the decode bound is the
  // serialized block cap: a 360,000-item list's serialized form is ~8.6 MB
  // against the 8 MiB cap, while its ~4 MB stored form still opens.
  const worse = `<p foo="1">a</p><ul>${"<li>x</li>".repeat(360_000)}</ul>`;

  it("returns the scan's deferred rather than throwing", () => {
    const small = scanNoteDocumentNativeBySpan(envelope(tolerated), BINDING, { spanTokens: 1 });
    expect(small.deferred, "the small body's scan fault").toBe("attr_unrecognised");
    expect(small.spans).toHaveLength(1);

    const large = scanNoteDocumentNativeBySpan(envelope(worse), BINDING, { spanTokens: 1 });
    expect(large.deferred, "the worse body's scan fault").toBe("attr_unrecognised");
    expect(large.spans).toHaveLength(2);

    // The driver still refuses the small body with the tolerated fault: the
    // scan carries it, so the refusal is the same answer, reached later.
    expect(
      reasonOf(() =>
        decodeNoteDocumentNativeBySpan(envelope(tolerated), BINDING, { spanTokens: 1 }),
      ),
    ).toBe("attr_unrecognised");
  });

  it("replies ok from the scan job with the deferred", () => {
    const result = runScanJob(7, {
      envelope: envelope(worse),
      binding: BINDING,
      spanTokens: 1,
    });
    expect(result.reply.kind).toBe("scan");
    expect(result.reply.ok).toBe(true);
    if (!result.reply.ok) return;
    expect(result.reply.scan.deferred).toBe("attr_unrecognised");
    expect(result.reply.scan.spans).toHaveLength(2);
    expect(result.transfer).toEqual([]);
  });

  it("contains the dense list before the span can settle the scan's fault", async () => {
    const { received, createWorker } = recordingWorker();
    const host = built.createProjectionWorkerHost({
      keyBytes: KEY,
      jobTimeoutMs: 60_000,
      createWorker,
    });
    try {
      // The in-process oracle: the span's own bound is worse than the tolerated
      // scan fault, so an unguarded read refused with the span's reason.
      expect(
        reasonOf(() => decodeNoteDocumentNativeBySpan(envelope(worse), BINDING, { spanTokens: 1 })),
      ).toBe("document_bounds_exceeded");

      // The list item guard now refuses it before any span job: the scan's
      // tolerated fault is never settled by a span fault, and nothing dies.
      await expect(host.projectChunked(input(worse), { spanTokens: 1 })).rejects.toThrow(
        /projection worker unavailable/,
      );
      const scanReply = received.find(
        (message) => (message as { kind?: unknown }).kind === "scan",
      ) as { ok?: boolean; scan?: { deferred?: string } } | undefined;
      expect(scanReply?.ok, "the scan job answered").toBe(true);
      expect(scanReply?.scan?.deferred, "the scan's tolerated fault").toBe("attr_unrecognised");
      expect(
        received.filter((message) => (message as { kind?: unknown }).kind === "span"),
      ).toHaveLength(0);

      // With no span worse than the scan, the same fault is the read's refusal.
      const small = await host.projectChunked(input(tolerated), { spanTokens: 1 });
      expect(small).toEqual({ ok: false, reason: "attr_unrecognised" });
    } finally {
      await host.shutdown();
    }
  }, 60_000);
});

describe("a span's Markdown piece", () => {
  it("is transferred, not cloned", async () => {
    const data = wrapText(body);
    const scan = scanOf(data, 2);
    const first = runSpanJob(1, spanJobInput(data, scan, 0, createNativeFoldRecord()));
    expect(first.reply.ok).toBe(true);
    if (!first.reply.ok || first.reply.markdown === undefined) return;
    const bytes = first.reply.markdown;
    expect(bytes.byteOffset, "the piece owns its bytes").toBe(0);
    expect(bytes.buffer.byteLength, "the piece owns its bytes").toBe(bytes.byteLength);
    expect(first.transfer).toEqual([bytes.buffer]);

    const { port1, port2 } = new MessageChannel();
    const received = new Promise<{ markdown: Uint8Array }>((resolveMessage) =>
      port2.once("message", resolveMessage),
    );
    try {
      port1.postMessage(first.reply, [...first.transfer]);
      // A transfer detaches the sender's view before `postMessage` returns.
      expect(bytes.byteLength, "the worker's view is detached").toBe(0);
      const arrived = (await received).markdown;
      expect(arrived.byteLength).toBeGreaterThan(0);
      const reference = decodeNoteDocumentNativeBySpan(envelope(data), BINDING, { spanTokens: 2 });
      expect(new TextDecoder().decode(arrived)).toBe(reference.pieces[0]);
    } finally {
      port1.close();
      port2.close();
    }
  });

  it("carries the serializer's closed code when the piece is undefined", () => {
    const data = wrapText(body);
    const scan = scanOf(data, 0);
    injected.refuse = true;
    try {
      const result = runSpanJob(1, spanJobInput(data, scan, 0, createNativeFoldRecord()));
      expect(result.reply.ok).toBe(true);
      if (!result.reply.ok) return;
      expect(result.reply.markdown).toBeUndefined();
      expect(result.reply.serializationReason).toBe<NoteDocumentErrorCode>("malformed_link");
      expect(result.reply.serializationStage).toBe("markdown_emission");
      expect(result.transfer).toEqual([]);
    } finally {
      injected.refuse = false;
    }
  });
});

/** A worker the test drives by hand; it records every post. */
class ScriptedWorker implements ProjectionWorkerLike {
  readonly sent: { kind?: string; id: number; input: Record<string, unknown> }[] = [];
  terminations = 0;
  onPost:
    | ((
        worker: ScriptedWorker,
        message: { kind?: string; id: number; input: Record<string, unknown> },
      ) => void)
    | undefined;
  private message: ((message: unknown) => void) | undefined;
  private failure: ((error: unknown) => void) | undefined;
  private ended: ((code: number) => void) | undefined;

  postMessage(message: unknown): void {
    const posted = message as { kind?: string; id: number; input: Record<string, unknown> };
    this.sent.push(posted);
    this.onPost?.(this, posted);
  }

  onMessage(listener: (message: unknown) => void): void {
    this.message = listener;
  }

  onError(listener: (error: unknown) => void): void {
    this.failure = listener;
  }

  onExit(listener: (code: number) => void): void {
    this.ended = listener;
  }

  terminate(): void {
    this.terminations += 1;
  }

  reply(reply: unknown): void {
    this.message?.(reply);
  }

  die(error: unknown): void {
    this.failure?.(error);
  }

  exit(code = 0): void {
    this.ended?.(code);
  }

  get lastId(): number {
    return this.sent.at(-1)?.id ?? -1;
  }
}

const ANSWER = {
  outcome: "strict",
  markdown: "project\n",
  preservedBlocks: 0,
  preservedTaskLists: 0,
  carriesBody: false,
} as const;

function scriptedHarness() {
  const builtWorkers: ScriptedWorker[] = [];
  const audits: { event: string; reason: string }[] = [];
  let onPost:
    | ((
        worker: ScriptedWorker,
        message: { kind?: string; id: number; input: Record<string, unknown> },
      ) => void)
    | undefined;
  const host = built.createProjectionWorkerHost({
    keyBytes: KEY,
    jobTimeoutMs: 5_000,
    createWorker: () => {
      const worker = new ScriptedWorker();
      worker.onPost = (self, message) => onPost?.(self, message);
      builtWorkers.push(worker);
      return worker;
    },
    audit: (event) => audits.push({ event: event.event, reason: event.reason }),
  });
  return {
    host,
    builtWorkers,
    audits,
    setAutoReply(reply: typeof onPost): void {
      onPost = reply;
    },
  };
}

describe("a chunked read's sequencing and failures", () => {
  it("posts one job of a read at a time", async () => {
    const harness = scriptedHarness();
    const data = '<div data-type="document"><p>a</p><p>b</p><p>c</p></div>';
    const scan = scanOf(data, 1);
    try {
      const read = harness.host.projectChunked(input(data), { spanTokens: 1 });
      await tick();
      expect(harness.builtWorkers[0]!.sent.map((message) => message.kind)).toEqual(["scan"]);

      const worker = harness.builtWorkers[0]!;
      worker.reply({ kind: "scan", id: worker.lastId, ok: true, scan });
      await tick();
      // The scan replied, so exactly span 0 is in flight; span 1 is not.
      expect(worker.sent.map((message) => message.kind)).toEqual(["scan", "span"]);
      expect(worker.sent).toHaveLength(2);

      for (let index = 0; index < scan.spans.length; index += 1) {
        // One in flight: the scan, then the spans replied so far, then this one.
        expect(worker.sent).toHaveLength(Math.min(index + 2, scan.spans.length + 1));
        const job = worker.sent.at(-1)!;
        worker.reply({
          kind: "span",
          id: job.id,
          ok: true,
          markdown: new TextEncoder().encode(`${index}\n`),
          record: job.input.fold,
          deferred: undefined,
        });
        await tick();
        // Only after this span's reply is the next one posted; the last span
        // posts nothing because there is nothing left to read.
        expect(worker.sent).toHaveLength(Math.min(index + 3, scan.spans.length + 1));
      }
      const outcome = await read;
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.pieces).toHaveLength(scan.spans.length);
      expect(harness.audits).toEqual([]);
    } finally {
      await harness.host.shutdown();
    }
  });

  it("rejects that read categorically after a death and leaves the next reads working", async () => {
    const harness = scriptedHarness();
    const canary = "CANARY-c4d3b-death";
    const data = wrapText(`<p>${canary}</p><p>second</p><p>third</p>`);
    const scan = scanOf(data, 1);
    const autoReply = (worker: ScriptedWorker, message: { kind?: string; id: number }) => {
      setImmediate(() => {
        if (message.kind === "scan") {
          worker.reply({
            kind: "scan",
            id: message.id,
            ok: true,
            scan: {
              container: undefined,
              spans: [{ start: 0, end: data.length, tokens: 1, count: 0 }],
              deferred: undefined,
            },
          });
        } else if (message.kind === "span") {
          worker.reply({
            kind: "span",
            id: message.id,
            ok: true,
            markdown: new TextEncoder().encode("ok\n"),
            record: (message as unknown as { input: { fold: NativeFoldRecord } }).input.fold,
            deferred: undefined,
          });
        } else {
          worker.reply({ id: message.id, ok: true, projection: ANSWER });
        }
      });
    };
    try {
      // Phase 1: drive the scan by hand, then die on the first span.
      const first = harness.host.projectChunked(input(data), { spanTokens: 1 });
      await tick();
      const dying = harness.builtWorkers[0]!;
      dying.reply({ kind: "scan", id: dying.lastId, ok: true, scan });
      await tick();
      expect(dying.sent.at(-1)!.kind).toBe("span");
      dying.die(new Error(`boom ${canary}`));
      const error = await first.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(built.ProjectionWorkerUnavailableError);
      expect(String((error as Error).message)).not.toContain(canary);
      expect(harness.audits.map((event) => event.reason)).toEqual(["crash"]);

      // Phase 2: the next project and the next chunked read both succeed, on a
      // fresh worker, on the same host.
      harness.setAutoReply(autoReply);
      const projected = harness.host.project({
        envelope: envelope('<div data-type="document"><p>project after death</p></div>'),
        binding: BINDING,
      });
      await tick();
      await expect(projected).resolves.toEqual(ANSWER);

      const next = harness.host.projectChunked(input(data), { spanTokens: 1 });
      const outcome = await next;
      expect(outcome.ok).toBe(true);
      expect(harness.builtWorkers.length).toBeGreaterThan(1);
      // The death was counted once; the healthy reads audited nothing more.
      expect(harness.audits.map((event) => event.reason)).toEqual(["crash"]);
    } finally {
      await harness.host.shutdown();
    }
  });
});

type PostedJob = { kind?: string; id: number; input: Record<string, unknown> };
type OnPost = (worker: ScriptedWorker, message: PostedJob) => void;

/** A scripted host with the supervision knobs a deadline/death test needs. */
function deadlineHarness(
  options: {
    readonly now?: () => number;
    readonly jobTimeoutMs?: number;
    readonly maxDeaths?: number;
    readonly deathWindowMs?: number;
    readonly cooldownMs?: number;
    readonly setDeadlineTimer?: (
      callback: () => void,
      delayMs: number,
    ) => ReturnType<typeof setTimeout>;
    readonly clearDeadlineTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  } = {},
) {
  const builtWorkers: ScriptedWorker[] = [];
  const audits: { event: string; reason: string }[] = [];
  let onPost: OnPost | undefined;
  const host = built.createProjectionWorkerHost({
    keyBytes: KEY,
    createWorker: () => {
      const worker = new ScriptedWorker();
      worker.onPost = (self, message) => onPost?.(self, message);
      builtWorkers.push(worker);
      return worker;
    },
    audit: (event) => audits.push({ event: event.event, reason: event.reason }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.jobTimeoutMs === undefined ? {} : { jobTimeoutMs: options.jobTimeoutMs }),
    ...(options.maxDeaths === undefined ? {} : { maxDeaths: options.maxDeaths }),
    ...(options.deathWindowMs === undefined ? {} : { deathWindowMs: options.deathWindowMs }),
    ...(options.cooldownMs === undefined ? {} : { cooldownMs: options.cooldownMs }),
    ...(options.setDeadlineTimer === undefined
      ? {}
      : { setDeadlineTimer: options.setDeadlineTimer }),
    ...(options.clearDeadlineTimer === undefined
      ? {}
      : { clearDeadlineTimer: options.clearDeadlineTimer }),
  });
  return {
    host,
    builtWorkers,
    audits,
    setOnPost(value: OnPost): void {
      onPost = value;
    },
  };
}

/** Answer every job from the scripted worker, off the post's own stack. */
const autoReply = (scan: NativeSpanScanResult, delayMs = 0): OnPost => {
  return (worker, message) => {
    setImmediate(() => {
      setTimeout(() => {
        if (message.kind === "scan") {
          worker.reply({ kind: "scan", id: message.id, ok: true, scan });
        } else if (message.kind === "span") {
          worker.reply({
            kind: "span",
            id: message.id,
            ok: true,
            markdown: new TextEncoder().encode("piece\n"),
            record: (message.input as { fold: NativeFoldRecord }).fold,
            deferred: undefined,
          });
        } else {
          worker.reply({ id: message.id, ok: true, projection: ANSWER });
        }
      }, delayMs);
    });
  };
};

/** A deadline timer registry the test can count, inspect and fire by hand. */
function observingDeadlineTimers() {
  let nextHandle = 1;
  let armed = 0;
  const pending = new Map<number, { callback: () => void; delayMs: number }>();

  const setDeadlineTimer = (
    callback: () => void,
    delayMs: number,
  ): ReturnType<typeof setTimeout> => {
    armed += 1;
    const handle = nextHandle++;
    pending.set(handle, { callback, delayMs });
    return handle as unknown as ReturnType<typeof setTimeout>;
  };
  const clearDeadlineTimer = (handle: ReturnType<typeof setTimeout>): void => {
    pending.delete(handle as unknown as number);
  };

  return {
    setDeadlineTimer,
    clearDeadlineTimer,
    get count(): number {
      return pending.size;
    },
    get armed(): number {
      return armed;
    },
    delays(): number[] {
      return [...pending.values()].map((entry) => entry.delayMs);
    },
    fireNext(): void {
      const first = pending.entries().next();
      if (first.done) return;
      const [handle, entry] = first.value;
      pending.delete(handle);
      entry.callback();
    },
  };
}

describe("a chunked read's own deadline and the shared breaker", () => {
  it("stops between jobs when the deadline has passed and leaves the worker up", async () => {
    let clock = 0;
    const harness = deadlineHarness({ now: () => clock, jobTimeoutMs: 5_000 });
    const data = wrapText("<p>one</p><p>two</p><p>three</p>");
    const scan = scanOf(data, 1);
    try {
      const read = harness.host.projectChunked(input(data), {
        spanTokens: 1,
        deadlineMs: 10_000,
      });
      await tick();
      const worker = harness.builtWorkers[0]!;
      expect(worker.sent.map((message) => message.kind)).toEqual(["scan"]);

      // The deadline passes while the read waits between the scan and its first
      // span; the reply arrives before the real timer could fire.
      clock = 20_000;
      worker.reply({ kind: "scan", id: worker.lastId, ok: true, scan });
      const error = await read.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(built.ProjectionWorkerUnavailableError);
      await tick();

      // No further job was posted, no death recorded, no restart.
      expect(worker.sent.map((message) => message.kind)).toEqual(["scan"]);
      expect(harness.audits).toEqual([]);
      expect(harness.builtWorkers).toHaveLength(1);
      expect(worker.terminations).toBe(0);

      // The next project and the next chunked read succeed on the same worker.
      harness.setOnPost(autoReply(scan));
      await expect(
        harness.host.project({ envelope: envelope(wrapText("<p>project</p>")), binding: BINDING }),
      ).resolves.toEqual(ANSWER);
      const next = await harness.host.projectChunked(input(data), { spanTokens: 1 });
      expect(next.ok).toBe(true);
      expect(harness.builtWorkers).toHaveLength(1);
      expect(harness.audits).toEqual([]);
    } finally {
      await harness.host.shutdown();
    }
  });

  it("rejects while a job is in flight without terminating it or counting a death", async () => {
    const harness = deadlineHarness({ jobTimeoutMs: 5_000 });
    const canary = "CANARY-c4d3c-deadline";
    const data = wrapText(`<p>${canary}</p><p>second</p>`);
    const scan = scanOf(data, 1);
    try {
      const read = harness.host.projectChunked(input(data), {
        spanTokens: 1,
        deadlineMs: 25,
      });
      await tick();
      const worker = harness.builtWorkers[0]!;
      expect(worker.sent.map((message) => message.kind)).toEqual(["scan"]);

      const error = await read.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(built.ProjectionWorkerUnavailableError);
      expect(String((error as Error).message)).not.toContain(canary);
      // Healthy worker: not terminated, not restarted, no audit, no death.
      expect(harness.audits).toEqual([]);
      expect(harness.builtWorkers).toHaveLength(1);
      expect(worker.terminations).toBe(0);
      expect(worker.sent.map((message) => message.kind)).toEqual(["scan"]);

      // The late scan reply is discarded: it posts no span, audits nothing, and
      // cannot settle the read that already rejected.
      worker.reply({ kind: "scan", id: worker.lastId, ok: true, scan });
      await tick();
      expect(worker.sent.map((message) => message.kind)).toEqual(["scan"]);
      expect(harness.audits).toEqual([]);

      // The same worker serves the next project and the next chunked read.
      harness.setOnPost(autoReply(scan));
      await expect(
        harness.host.project({ envelope: envelope(wrapText("<p>project</p>")), binding: BINDING }),
      ).resolves.toEqual(ANSWER);
      const next = await harness.host.projectChunked(input(data), { spanTokens: 1 });
      expect(next.ok).toBe(true);
      expect(harness.builtWorkers).toHaveLength(1);
      expect(harness.audits).toEqual([]);
    } finally {
      await harness.host.shutdown();
    }
  });

  it("removes the read's queued job without disturbing the read in flight", async () => {
    const harness = deadlineHarness({ jobTimeoutMs: 5_000 });
    const data = wrapText("<p>a</p><p>b</p>");
    const scan = scanOf(data, 1);
    try {
      const read = harness.host.projectChunked(input(data), {
        spanTokens: 1,
        deadlineMs: 30,
      });
      await tick();
      const worker = harness.builtWorkers[0]!;
      expect(worker.sent.map((message) => message.kind)).toEqual(["scan"]);

      // Another read's job queues behind this read's scan.
      const other = harness.host.project({
        envelope: envelope(wrapText("<p>other</p>")),
        binding: BINDING,
      });
      // The scan reply dispatches `other`; this read's first span is then queued.
      worker.reply({ kind: "scan", id: worker.lastId, ok: true, scan });
      await tick();
      expect(worker.sent.map((message) => message.kind)).toEqual(["scan", undefined]);
      expect(worker.sent.filter((message) => message.kind === "span")).toHaveLength(0);

      const error = await read.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(built.ProjectionWorkerUnavailableError);
      // The queued span was removed and never posted.
      expect(worker.sent.filter((message) => message.kind === "span")).toHaveLength(0);
      expect(harness.audits).toEqual([]);
      expect(worker.terminations).toBe(0);

      // The other read is unaffected: still in flight, its reply settles it.
      const otherId = worker.sent.find((message) => message.kind === undefined)!.id;
      worker.reply({ id: otherId, ok: true, projection: ANSWER });
      await expect(other).resolves.toEqual(ANSWER);
      // The purged span is not dispatched when the worker becomes free either.
      await tick();
      expect(worker.sent.filter((message) => message.kind === "span")).toHaveLength(0);
      expect(harness.builtWorkers).toHaveLength(1);
    } finally {
      await harness.host.shutdown();
    }
  });

  it("does not open the breaker after repeated deadline expiries", async () => {
    let clock = 0;
    const harness = deadlineHarness({
      now: () => clock,
      jobTimeoutMs: 5_000,
      maxDeaths: 3,
      cooldownMs: 500,
    });
    const data = wrapText("<p>repeated</p><p>deadline</p>");
    const scan = scanOf(data, 1);
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const read = harness.host.projectChunked(input(data), {
          spanTokens: 1,
          deadlineMs: 10_000,
        });
        await tick();
        const worker = harness.builtWorkers.at(-1)!;
        // Jump past the deadline and deliver the scan: the read rejects at the
        // job boundary. Three of these must not open the breaker.
        clock += 20_000;
        worker.reply({ kind: "scan", id: worker.lastId, ok: true, scan });
        await expect(read).rejects.toBeInstanceOf(built.ProjectionWorkerUnavailableError);
      }
      expect(harness.audits).toEqual([]);
      expect(harness.builtWorkers).toHaveLength(1);

      harness.setOnPost(autoReply(scan));
      const next = await harness.host.projectChunked(input(data), { spanTokens: 1 });
      expect(next.ok).toBe(true);
      expect(harness.builtWorkers).toHaveLength(1);
      expect(harness.audits).toEqual([]);
    } finally {
      await harness.host.shutdown();
    }
  });

  it("counts a chunked job timeout as one death and opens the breaker after three", async () => {
    let clock = 0;
    const harness = deadlineHarness({
      now: () => clock,
      jobTimeoutMs: 10,
      maxDeaths: 3,
      deathWindowMs: 60_000,
      cooldownMs: 500,
    });
    const canary = "CANARY-c4d3c-timeout";
    const data = wrapText(`<p>${canary}</p>`);
    const scan = scanOf(data, 1);
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const read = harness.host.projectChunked(input(data), { spanTokens: 1 });
        const error = await read.then(
          () => undefined,
          (reason: unknown) => reason,
        );
        expect(error).toBeInstanceOf(built.ProjectionWorkerUnavailableError);
        expect(String((error as Error).message)).not.toContain(canary);
      }
      // One death per job timeout, one restart per read.
      expect(harness.audits.map((event) => event.reason)).toEqual([
        "timeout",
        "timeout",
        "timeout",
      ]);
      expect(harness.builtWorkers).toHaveLength(3);
      expect(JSON.stringify(harness.audits)).not.toContain(canary);
      const postedBefore = harness.builtWorkers.reduce(
        (total, worker) => total + worker.sent.length,
        0,
      );

      // While the breaker is open the read rejects before posting or starting.
      const blocked = await harness.host.projectChunked(input(data), { spanTokens: 1 }).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(blocked).toBeInstanceOf(built.ProjectionWorkerUnavailableError);
      expect(harness.builtWorkers).toHaveLength(3);
      expect(harness.builtWorkers.reduce((total, worker) => total + worker.sent.length, 0)).toBe(
        postedBefore,
      );

      // After the cooldown a fresh read works again.
      clock = 600;
      harness.setOnPost(autoReply(scan));
      const next = await harness.host.projectChunked(input(data), { spanTokens: 1 });
      expect(next.ok).toBe(true);
      expect(harness.builtWorkers).toHaveLength(4);
      expect(harness.audits).toHaveLength(3);
    } finally {
      await harness.host.shutdown();
    }
  });

  it("never counts a slow span inside its job timeout as a death", async () => {
    const harness = deadlineHarness({ jobTimeoutMs: 200 });
    const data = wrapText("<p>slow</p><p>span</p>");
    const scan = scanOf(data, 1);
    try {
      // Every job is answered 40 ms after dispatch, well inside its 200 ms
      // timeout, so the read is slow but healthy.
      harness.setOnPost(autoReply(scan, 40));
      const outcome = await harness.host.projectChunked(input(data), {
        spanTokens: 1,
        deadlineMs: 5_000,
      });
      expect(outcome.ok).toBe(true);
      expect(harness.audits).toEqual([]);
      expect(harness.builtWorkers).toHaveLength(1);
      expect(harness.builtWorkers[0]!.terminations).toBe(0);
    } finally {
      await harness.host.shutdown();
    }
  });

  it("creates no deadline timer for an omitted or infinite deadline", async () => {
    const timers = observingDeadlineTimers();
    const harness = deadlineHarness({
      setDeadlineTimer: timers.setDeadlineTimer,
      clearDeadlineTimer: timers.clearDeadlineTimer,
    });
    const data = wrapText("<p>unbounded</p><p>read</p>");
    const scan = scanOf(data, 1);
    try {
      harness.setOnPost(autoReply(scan));
      for (const deadlineMs of [Number.POSITIVE_INFINITY, undefined]) {
        const read = harness.host.projectChunked(input(data), {
          spanTokens: 1,
          ...(deadlineMs === undefined ? {} : { deadlineMs }),
        });
        await expect(read).resolves.toMatchObject({ ok: true });
        expect(timers.armed, `deadlineMs ${String(deadlineMs)}`).toBe(0);
        expect(timers.count).toBe(0);
      }
      expect(harness.audits).toEqual([]);
    } finally {
      await harness.host.shutdown();
    }
  });

  it("rejects an invalid deadline before any job or worker start", async () => {
    const timers = observingDeadlineTimers();
    const harness = deadlineHarness({
      setDeadlineTimer: timers.setDeadlineTimer,
      clearDeadlineTimer: timers.clearDeadlineTimer,
    });
    try {
      const invalid = [0, -1, Number.NaN, Number.NEGATIVE_INFINITY, "5" as unknown as number];
      for (const deadlineMs of invalid) {
        await expect(
          harness.host.projectChunked(input(wrapText("<p>x</p>")), { deadlineMs }),
        ).rejects.toBeInstanceOf(RangeError);
      }
      // A caller error is neither a job, a worker start, nor a death.
      expect(harness.builtWorkers).toHaveLength(0);
      expect(harness.audits).toEqual([]);
      expect(timers.armed).toBe(0);
    } finally {
      await harness.host.shutdown();
    }
  });

  it("clears the deadline timer when the read settles by reply", async () => {
    const timers = observingDeadlineTimers();
    const harness = deadlineHarness({
      setDeadlineTimer: timers.setDeadlineTimer,
      clearDeadlineTimer: timers.clearDeadlineTimer,
    });
    const data = wrapText("<p>reply</p><p>before</p><p>deadline</p>");
    const scan = scanOf(data, 1);
    try {
      harness.setOnPost(autoReply(scan));
      const read = harness.host.projectChunked(input(data), {
        spanTokens: 1,
        deadlineMs: 60_000,
      });
      await expect(read).resolves.toMatchObject({ ok: true });
      // Armed once and cleared by the read's `finally`.
      expect(timers.armed).toBe(1);
      expect(timers.count).toBe(0);
    } finally {
      await harness.host.shutdown();
    }
  });

  it("clears the deadline timer when it expires at a job boundary", async () => {
    let clock = 0;
    const timers = observingDeadlineTimers();
    const harness = deadlineHarness({
      now: () => clock,
      setDeadlineTimer: timers.setDeadlineTimer,
      clearDeadlineTimer: timers.clearDeadlineTimer,
    });
    const data = wrapText("<p>boundary</p><p>expiry</p>");
    const scan = scanOf(data, 1);
    try {
      const read = harness.host.projectChunked(input(data), {
        spanTokens: 1,
        deadlineMs: 10_000,
      });
      await tick();
      const worker = harness.builtWorkers[0]!;
      expect(timers.count).toBe(1);
      // The clock passes the deadline before the timer fires; the boundary check
      // rejects and the `finally` clears the still-pending timer.
      clock = 20_000;
      worker.reply({ kind: "scan", id: worker.lastId, ok: true, scan });
      await expect(read).rejects.toBeInstanceOf(built.ProjectionWorkerUnavailableError);
      expect(timers.count).toBe(0);
    } finally {
      await harness.host.shutdown();
    }
  });

  it("does not expire a deadline beyond the setTimeout clamp early", async () => {
    const maxDelay = 2_147_483_647;
    let clock = 0;
    const timers = observingDeadlineTimers();
    const harness = deadlineHarness({
      now: () => clock,
      jobTimeoutMs: 50,
      setDeadlineTimer: timers.setDeadlineTimer,
      clearDeadlineTimer: timers.clearDeadlineTimer,
    });
    const data = wrapText("<p>long</p><p>deadline</p>");
    try {
      const read = harness.host.projectChunked(input(data), {
        spanTokens: 1,
        deadlineMs: maxDelay + 5_000,
      });
      let rejected = false;
      void read.catch(() => {
        rejected = true;
      });
      await tick();
      expect(timers.armed).toBe(1);
      // The initial arm is clamped to Node's maximum delay.
      expect(timers.delays()).toEqual([maxDelay]);

      // Firing the clamped timer before the clock reaches the deadline re-arms
      // instead of expiring the read.
      timers.fireNext();
      await tick();
      expect(rejected).toBe(false);
      expect(timers.count).toBe(1);
      expect(timers.delays()).toEqual([maxDelay]);

      // Once the clock reaches the deadline, the next firing expires it.
      clock = maxDelay + 5_000;
      timers.fireNext();
      await expect(read).rejects.toBeInstanceOf(built.ProjectionWorkerUnavailableError);
      expect(rejected).toBe(true);
      expect(timers.count).toBe(0);
    } finally {
      await harness.host.shutdown();
    }
  });

  it("records one death when the deadline expires and the in-flight job then times out", async () => {
    const harness = deadlineHarness({ jobTimeoutMs: 15, maxDeaths: 3, cooldownMs: 100 });
    const canary = "CANARY-c4d3c-combined";
    const data = wrapText(`<p>${canary}</p>`);
    const scan = scanOf(data, 1);
    try {
      const read = harness.host.projectChunked(input(data), {
        spanTokens: 1,
        deadlineMs: 5,
      });
      const error = await read.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(built.ProjectionWorkerUnavailableError);
      expect(String((error as Error).message)).not.toContain(canary);
      // The deadline is not a death.
      expect(harness.audits).toEqual([]);
      expect(harness.builtWorkers).toHaveLength(1);

      // The job it left in flight now reaches its own timeout: one real death.
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      expect(harness.audits.map((event) => event.reason)).toEqual(["timeout"]);
      expect(harness.builtWorkers[0]!.terminations).toBe(1);
      expect(JSON.stringify(harness.audits)).not.toContain(canary);

      // The read rejected once; a fresh read works on the restarted worker.
      harness.setOnPost(autoReply(scan));
      const next = await harness.host.projectChunked(input(data), { spanTokens: 1 });
      expect(next.ok).toBe(true);
      expect(harness.builtWorkers).toHaveLength(2);
    } finally {
      await harness.host.shutdown();
    }
  });
});
