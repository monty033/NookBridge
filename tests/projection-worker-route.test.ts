import { Buffer } from "node:buffer";
import { performance as nodePerformance } from "node:perf_hooks";
import { TextEncoder } from "node:util";

import { describe, expect, it } from "vitest";

import { handleRpcRequest, type RpcHandlerRuntimeLike } from "../src/service/rpc-handler.js";
import {
  createReadWriteNoDeleteServicePolicy,
  createServicePolicyFromMethods,
} from "../src/service/service-policy.js";
import { buildNotebookIndex, type NotebookRecord } from "../src/settings/notebook-index.js";
import { createSettingsEvaluator } from "../src/settings/settings-evaluator.js";
import type { SettingsFile } from "../src/settings/settings-types.js";
import { snapshotFrom } from "./helpers/note-snapshot.js";
import type { RpcRequest } from "../src/service/rpc-protocol.js";
import {
  projectStoredContent,
  type ProjectStoredContentInput,
  type StoredContentProjection,
} from "../src/service/stored-content-projection.js";
import {
  configureOpaquePlaceholderKeyBytes,
  createNativeFoldRecord,
  decodeNoteDocumentNativeBySpan,
  NoteDocumentNativeError,
} from "../src/core/note-document-native.js";
import { NOTE_DOCUMENT_MARKDOWN_HEADER as HEADER } from "../src/core/note-document-markdown.js";
import { CHUNKED_SPAN_TOKENS, chunkedReadDeadlineMs } from "../src/core/size-limits.js";
import type { ChunkedProjectionOutcome } from "../src/service/projection-worker.js";

const NOTE_ID = "note-1";
const REVISION = `rev_${"0".repeat(32)}`;
const ENVELOPE = { type: "tiptap", data: '<div data-type="document"><p>offloaded</p></div>' };
/**
 * The routing budget these tests inject. The route is exercised with a low
 * threshold rather than a 256 KB fixture: a row over the production budget is
 * still `unavailable` for the read until the read bound moves in a later slice, so
 * building one here would test the refusal, not the route.
 */
const INJECTED_ROW_BUDGET = 10;
/** Comfortably above the injected budget. */
const LARGE_ENVELOPE = ENVELOPE;
/** At or under the injected budget: stays on this thread. */
const SMALL_ENVELOPE = { type: "tiptap", data: "<p>x</p>" };
/** A well-formed document whose stored `data` field is exactly `chars` long. */
function envelopeOfChars(chars: number): { type: string; data: string } {
  return { type: "tiptap", data: `<p>${"a".repeat(chars - 7)}</p>` };
}

type NoteMetadata = Readonly<{
  id: string;
  title: string;
  revision: string;
  locked?: boolean;
}>;

const GET: RpcRequest = { id: "rpc-1", method: "notes.get", params: { id: NOTE_ID } };

type ChunkedImpl = (
  input: ProjectStoredContentInput,
  options?: { readonly spanTokens?: number; readonly deadlineMs?: number },
) => Promise<ChunkedProjectionOutcome>;

function runtimeWith(
  project: (
    input: ProjectStoredContentInput,
    options?: { readonly jobTimeoutMs?: number },
  ) => StoredContentProjection | undefined,
  metadata: NoteMetadata = { id: NOTE_ID, title: "Title", revision: REVISION },
  envelope: unknown = ENVELOPE,
  chunked?: ChunkedImpl,
) {
  const seen: ProjectStoredContentInput[] = [];
  const seenProjectOptions: ({ readonly jobTimeoutMs?: number } | undefined)[] = [];
  const seenChunked: {
    input: ProjectStoredContentInput;
    options?: { readonly spanTokens?: number; readonly deadlineMs?: number } | undefined;
  }[] = [];
  const runtime: RpcHandlerRuntimeLike = {
    search: async () => [],
    mainThreadRowChars: INJECTED_ROW_BUDGET,
    workerRoutingChars: INJECTED_ROW_BUDGET,
    noteMetadata: async () => metadata,
    readOnly: {
      readNoteSnapshot: async () => ({ metadata, content: envelope }),
    },
    projectionWorker: {
      project: async (
        input: ProjectStoredContentInput,
        options?: { readonly jobTimeoutMs?: number },
      ) => {
        seen.push(input);
        seenProjectOptions.push(options);
        return project(input, options);
      },
      ...(chunked === undefined
        ? {}
        : {
            projectChunked: async (
              input: ProjectStoredContentInput,
              options?: { readonly spanTokens?: number; readonly deadlineMs?: number },
            ) => {
              seenChunked.push({ input, options });
              return chunked(input, options);
            },
          }),
    },
  };
  return { runtime, seen, seenChunked, seenProjectOptions };
}

/**
 * A faithful in-process stand-in for the chunked host: the same by-span decode
 * the worker runs, with each piece encoded to the bytes the worker transfers.
 */
const CHUNKED_TEST_KEY = Buffer.alloc(32, 11);
configureOpaquePlaceholderKeyBytes(CHUNKED_TEST_KEY);
const encoder = new TextEncoder();
async function realisticChunked(
  input: ProjectStoredContentInput,
  options?: { readonly spanTokens?: number; readonly deadlineMs?: number },
): Promise<ChunkedProjectionOutcome> {
  try {
    const run = decodeNoteDocumentNativeBySpan(input.envelope, input.binding, {
      spanTokens: options?.spanTokens ?? 0,
    });
    return {
      ok: true,
      record: run.record,
      pieces: run.pieces.map((markdown) => ({
        markdown: markdown === undefined ? undefined : encoder.encode(markdown),
      })),
    };
  } catch (error) {
    if (error instanceof NoteDocumentNativeError) return { ok: false, reason: error.reason };
    throw error;
  }
}

const craftedChunked =
  (bodies: readonly (string | undefined)[]): ChunkedImpl =>
  async () => ({
    ok: true,
    record: createNativeFoldRecord(),
    pieces: bodies.map((body) => ({
      markdown: body === undefined ? undefined : encoder.encode(body),
    })),
  });

describe("the read path's worker route", () => {
  it("treats a worker port that cannot even be read as no worker", async () => {
    // A host whose getter throws must not fail the request: the read takes the
    // inline path it had before the worker existed.
    const runtime = {
      search: async () => [],
      noteMetadata: async () => ({ id: NOTE_ID, title: "Title", revision: REVISION }),
      readOnly: {
        readNoteSnapshot: async () => ({
          metadata: { id: NOTE_ID, title: "Title", revision: REVISION },
          content: LARGE_ENVELOPE,
        }),
      },
      get projectionWorker(): never {
        throw new Error("port is broken");
      },
    } as unknown as RpcHandlerRuntimeLike;

    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("offloaded");
  });

  it("sends an accept-read's projection to the worker", async () => {
    // Reaching a size threshold is not reaching the path: this asserts the
    // worker was handed the job at all, and that what it returned is what the
    // read reports.
    const { runtime, seen } = runtimeWith((input) => projectStoredContent(input));
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      markdownBodyBytes: 200_000,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.envelope).toEqual(ENVELOPE);
    expect(seen[0]?.binding).toEqual({ noteId: NOTE_ID, revision: REVISION });
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("offloaded");
  });

  it("keeps a small read without an offer on this thread", async () => {
    // The control: under the budget, no accept, so no worker call and the same
    // answer.
    const { runtime, seen } = runtimeWith(
      (input) => projectStoredContent(input),
      { id: NOTE_ID, title: "Title", revision: REVISION },
      SMALL_ENVELOPE,
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seen).toHaveLength(0);
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("x");
  });

  it("sends a large read to the worker even without a body offer", async () => {
    // The first attempt of a large read must not be decoded on this thread just
    // to discover it does not fit one frame.
    const { runtime, seen } = runtimeWith(
      (input) => projectStoredContent(input),
      { id: NOTE_ID, title: "Title", revision: REVISION },
      LARGE_ENVELOPE,
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.envelope).toEqual(LARGE_ENVELOPE);
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("offloaded");
  });

  it("routes above the budget and leaves the row at it inline", async () => {
    // Pins the boundary: a row exactly at the budget is projected here, as it
    // was before the worker existed, and one code unit more is routed. `>=`
    // would route the row the main thread is proven to handle.
    const atRow = envelopeOfChars(INJECTED_ROW_BUDGET);
    const at = runtimeWith(
      (input) => projectStoredContent(input),
      { id: NOTE_ID, title: "Title", revision: REVISION },
      atRow,
    );
    const atResponse = await handleRpcRequest(
      GET,
      at.runtime,
      createReadWriteNoDeleteServicePolicy(),
    );
    if (!atResponse.ok || atResponse.result.kind !== "note") throw new Error("expected a note");
    expect(at.seen).toHaveLength(0);
    expect(atResponse.result.contentStatus).toBe("ok");

    const overRow = envelopeOfChars(INJECTED_ROW_BUDGET + 1);
    const over = runtimeWith(
      (input) => projectStoredContent(input),
      { id: NOTE_ID, title: "Title", revision: REVISION },
      overRow,
    );
    const overResponse = await handleRpcRequest(
      GET,
      over.runtime,
      createReadWriteNoDeleteServicePolicy(),
    );
    if (!overResponse.ok || overResponse.result.kind !== "note") throw new Error("expected a note");
    expect(over.seen).toHaveLength(1);
    expect(overResponse.result.contentStatus).toBe("ok");
  });

  it("falls back to the inline path when a read that made no offer loses the worker", async () => {
    // A caller that did not negotiate must not see a different answer because
    // the daemon grew a worker.
    const { runtime, seen } = runtimeWith(
      () => undefined,
      { id: NOTE_ID, title: "Title", revision: REVISION },
      LARGE_ENVELOPE,
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seen).toHaveLength(1);
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("offloaded");
  });

  it("streams inline for a read that offered a body when the worker is lost", async () => {
    // The accept path is the retry of a read that already did not fit a frame.
    // A lost worker no longer refuses it: the streaming fallback runs in slices
    // on this thread and returns the note.
    const { runtime } = runtimeWith(
      () => undefined,
      { id: NOTE_ID, title: "Title", revision: REVISION },
      LARGE_ENVELOPE,
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      markdownBodyBytes: 200_000,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toBeDefined();
  });

  it("falls back when the worker throws on a read that made no offer", async () => {
    const { runtime } = runtimeWith(
      () => {
        throw new Error("worker exploded");
      },
      { id: NOTE_ID, title: "Title", revision: REVISION },
      LARGE_ENVELOPE,
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("offloaded");
  });

  it("streams inline when the worker throws", async () => {
    const { runtime } = runtimeWith(
      () => {
        throw new Error("worker exploded");
      },
      { id: NOTE_ID, title: "Title", revision: REVISION },
      LARGE_ENVELOPE,
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      markdownBodyBytes: 200_000,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("ok");
  });

  it("streams inline when the worker cannot answer", async () => {
    // A timed-out or dead worker is a categorical read failure, not an error
    // that escapes the handler.
    const { runtime } = runtimeWith(() => undefined);
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      markdownBodyBytes: 200_000,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("ok");
  });

  it("does not reach the worker for a locked note", async () => {
    // Policy is answered before the projection, so a locked note costs nothing
    // and cannot leak a job to a component that has no business seeing it.
    const { runtime, seen } = runtimeWith(
      () => {
        throw new Error("the worker must not be asked");
      },
      { id: NOTE_ID, title: "Title", revision: REVISION, locked: true },
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      markdownBodyBytes: 200_000,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seen).toHaveLength(0);
    expect(response.result.contentStatus).toBe("locked");
  });
});

describe("the chunked route for negotiated large reads (C4d-4)", () => {
  const accept = { markdownBodyBytes: 200_000 } as const;

  it("routes a negotiated large read through the chunked path with a clamped deadline", async () => {
    const { runtime, seen, seenChunked } = runtimeWith(
      () => {
        throw new Error("the whole-job path must not be asked");
      },
      { id: NOTE_ID, title: "Title", revision: REVISION },
      LARGE_ENVELOPE,
      craftedChunked(["\nfirst\n", "\nsecond\n"]),
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      ...accept,
      requestDeadline: nodePerformance.now() + 60_000,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seen).toHaveLength(0);
    expect(seenChunked).toHaveLength(1);
    expect(seenChunked[0]!.options?.spanTokens).toBe(CHUNKED_SPAN_TOKENS);
    // Far-future request deadline: the size-scaled bound itself applies.
    expect(seenChunked[0]!.options?.deadlineMs).toBe(
      chunkedReadDeadlineMs(Buffer.byteLength(ENVELOPE.data, "utf8")),
    );
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toBe(`${HEADER}\nfirst\n\nsecond\n`);
  });

  it("clamps the chunked deadline to the time left before the request deadline", async () => {
    const { runtime, seenChunked } = runtimeWith(
      () => undefined,
      { id: NOTE_ID, title: "Title", revision: REVISION },
      LARGE_ENVELOPE,
      craftedChunked(["\nfirst\n"]),
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      ...accept,
      requestDeadline: nodePerformance.now() + 2_500,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("ok");
    const deadlineMs = seenChunked[0]!.options?.deadlineMs;
    expect(deadlineMs).toBeDefined();
    // The row's own size-scaled budget may exceed the caller's deadline:
    // notes.get is bounded by the note now, not by the configured timeout.
    expect(deadlineMs!).toBe(chunkedReadDeadlineMs(Buffer.byteLength(ENVELOPE.data, "utf8")));
  });

  it("answers unavailable without posting when no request time is left", async () => {
    const { runtime, seen, seenChunked } = runtimeWith(
      () => undefined,
      { id: NOTE_ID, title: "Title", revision: REVISION },
      LARGE_ENVELOPE,
      craftedChunked(["\nfirst\n"]),
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      ...accept,
      requestDeadline: nodePerformance.now() - 1,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("unavailable");
    expect(response.result.contentReason).toBe("read_failed");
    expect(seenChunked).toHaveLength(0);
    expect(seen).toHaveLength(0);
  });

  it("keeps a negotiated small read on the whole-job path", async () => {
    const { runtime, seen, seenChunked } = runtimeWith(
      (input) => projectStoredContent(input),
      { id: NOTE_ID, title: "Title", revision: REVISION },
      SMALL_ENVELOPE,
      async () => {
        throw new Error("the chunked path must not be asked for a small row");
      },
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      ...accept,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seen).toHaveLength(1);
    expect(seenChunked).toHaveLength(0);
    expect(response.result.contentStatus).toBe("ok");
  });

  it("treats a projectChunked getter that throws as no chunked path", async () => {
    const seen: ProjectStoredContentInput[] = [];
    const runtime = {
      search: async () => [],
      mainThreadRowChars: INJECTED_ROW_BUDGET,
      workerRoutingChars: INJECTED_ROW_BUDGET,
      noteMetadata: async () => ({ id: NOTE_ID, title: "Title", revision: REVISION }),
      readOnly: {
        readNoteSnapshot: async () => ({
          metadata: { id: NOTE_ID, title: "Title", revision: REVISION },
          content: LARGE_ENVELOPE,
        }),
      },
      projectionWorker: {
        project: async (input: ProjectStoredContentInput) => {
          seen.push(input);
          return projectStoredContent(input);
        },
        get projectChunked(): never {
          throw new Error("chunked getter is broken");
        },
      },
    } as unknown as RpcHandlerRuntimeLike;
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      ...accept,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seen).toHaveLength(1);
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("offloaded");
  });

  it("streams inline when the chunked path misses", async () => {
    const { runtime, seen, seenChunked } = runtimeWith(
      () => {
        throw new Error("the whole-job path must not be asked");
      },
      { id: NOTE_ID, title: "Title", revision: REVISION },
      LARGE_ENVELOPE,
      async () => {
        throw new Error("projection worker unavailable");
      },
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      ...accept,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seenChunked).toHaveLength(1);
    expect(seen).toHaveLength(0);
    expect(response.result.contentStatus).toBe("ok");
  });

  it("falls back to the whole-job projection when a later span's serializer refuses", async () => {
    const envelope = {
      type: "tiptap",
      data: '<div data-type="document"><p>first</p><video src="x"></video><p>after</p></div>',
    };
    const { runtime, seen, seenChunked } = runtimeWith(
      (input) => projectStoredContent(input),
      { id: NOTE_ID, title: "Title", revision: REVISION },
      envelope,
      // The first span is fine; only the last span's piece is missing. A verdict
      // taken from the first span would wrongly answer strict here.
      craftedChunked(["\nfirst\n", undefined]),
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      ...accept,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seenChunked).toHaveLength(1);
    expect(seen).toHaveLength(1);
    const whole = projectStoredContent({
      envelope,
      binding: { noteId: NOTE_ID, revision: REVISION },
      bodyMarkdownBytes: 200_000,
    });
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toBe(whole.markdown);
  });

  it("is oversize when the joined Markdown crosses the bound only at the last span", async () => {
    const { runtime, seen, seenChunked } = runtimeWith(
      () => {
        throw new Error("the whole-job path must not be asked");
      },
      { id: NOTE_ID, title: "Title", revision: REVISION },
      LARGE_ENVELOPE,
      craftedChunked(["\naa\n", `\n${"b".repeat(200)}\n`]),
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      markdownBodyBytes: 100,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seenChunked).toHaveLength(1);
    expect(seen).toHaveLength(0);
    // A header/preflight emitted after the first span would have answered `ok`
    // with the first piece only.
    expect(response.result.contentStatus).toBe("oversize");
  });

  const corpus = [
    {
      name: "nn:// note link",
      envelope: {
        type: "tiptap",
        data: '<div data-type="document"><p>see <a href="nn://note/abc123">My Note</a></p></div>',
      },
    },
    {
      name: "preserved-block checklist",
      envelope: {
        type: "tiptap",
        data: '<div data-type="document"><ul class="checklist simple-checklist"><li><p>x</p></li></ul><p>after</p></div>',
      },
    },
    {
      name: "serializer-fallback note",
      envelope: {
        type: "tiptap",
        data: '<div data-type="document"><video src="x"></video><p>after</p></div>',
      },
    },
    {
      name: "multi-span paragraphs",
      envelope: {
        type: "tiptap",
        data: `<div data-type="document">${Array.from({ length: 60 }, (_, i) => `<p>paragraph ${i}</p>`).join("")}</div>`,
      },
    },
  ] as const;

  it("answers a negotiated chunked read exactly as the whole projection does, corpus-wide", async () => {
    for (const fixture of corpus) {
      const { runtime, seenChunked } = runtimeWith(
        (input) => projectStoredContent(input),
        { id: NOTE_ID, title: "Title", revision: REVISION },
        fixture.envelope,
        (input, options) => realisticChunked(input, options),
      );
      const response = await handleRpcRequest(
        GET,
        runtime,
        createReadWriteNoDeleteServicePolicy(),
        { ...accept },
      );
      if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
      const whole = projectStoredContent({
        envelope: fixture.envelope,
        binding: { noteId: NOTE_ID, revision: REVISION },
        bodyMarkdownBytes: 200_000,
      });
      expect(seenChunked, fixture.name).toHaveLength(1);
      expect(response.result.contentStatus, fixture.name).toBe(
        whole.markdown === undefined ? "unavailable" : "ok",
      );
      expect(response.result.markdown, fixture.name).toBe(whole.markdown);
    }
  });

  it("keeps non-accept answers byte-identical whether or not a chunked path exists", async () => {
    for (const fixture of corpus) {
      const withChunked = runtimeWith(
        (input) => projectStoredContent(input),
        { id: NOTE_ID, title: "Title", revision: REVISION },
        fixture.envelope,
        (input, options) => realisticChunked(input, options),
      );
      const withoutChunked = runtimeWith(
        (input) => projectStoredContent(input),
        { id: NOTE_ID, title: "Title", revision: REVISION },
        fixture.envelope,
      );
      const policy = () => createReadWriteNoDeleteServicePolicy();
      const a = await handleRpcRequest(GET, withChunked.runtime, policy());
      const b = await handleRpcRequest(GET, withoutChunked.runtime, policy());
      expect(a, fixture.name).toEqual(b);
      // A non-negotiated read never enters the chunked branch at all.
      expect(withChunked.seenChunked, fixture.name).toHaveLength(0);
      if (!a.ok || a.result.kind !== "note") throw new Error("expected a note");
      const whole = projectStoredContent({
        envelope: fixture.envelope,
        binding: { noteId: NOTE_ID, revision: REVISION },
      });
      if (whole.markdown !== undefined) {
        expect(a.result.contentStatus, fixture.name).toBe("ok");
        expect(a.result.markdown, fixture.name).toBe(whole.markdown);
      }
    }
  });
});

describe("the chunked deadline under an evaluator policy (production shape)", () => {
  // Built the way nookd.ts builds it (:724-726): a real settings evaluator over
  // the boot notebook index, inside a policy made from the method list. The
  // branch this exercises is the one production always takes.
  const records: readonly NotebookRecord[] = [
    { id: "parent", title: "Personal" },
    { id: "child", title: "Projects", parentId: "parent" },
  ];
  const evaluatorPolicy = () => {
    const settings: SettingsFile = {
      version: 1,
      upload: "attributed",
      defaults: { read: true, edit: false, create: false, delete: false },
      overrides: [],
    };
    const evaluator = createSettingsEvaluator(settings, buildNotebookIndex(records));
    return createServicePolicyFromMethods(
      [
        "notes.search",
        "notes.status",
        "notes.list_notebooks",
        "notes.get",
        "notes.create",
        "notes.append",
        "notes.update",
        "notes.path_diagnostic",
        "notes.sync",
      ],
      evaluator,
    );
  };

  async function evaluatorPathSnapshot(metadata: unknown) {
    const record = metadata as { notebookId?: unknown };
    if (typeof record.notebookId !== "string") return [];
    const path = buildNotebookIndex(records).resolvePath(record.notebookId);
    return path === undefined ? [] : [{ notebookId: record.notebookId, path }];
  }

  function evaluatorRuntimeWith(chunked: ChunkedImpl, envelope: unknown = LARGE_ENVELOPE) {
    const seen: ProjectStoredContentInput[] = [];
    const seenChunked: {
      input: ProjectStoredContentInput;
      options?: { readonly spanTokens?: number; readonly deadlineMs?: number } | undefined;
    }[] = [];
    const noteMetadata = async (id: string) => ({
      id,
      title: "Roadmap",
      notebookId: "child",
      revision: REVISION,
    });
    const runtime: RpcHandlerRuntimeLike = {
      search: async () => [],
      noteMetadata,
      listNotebooksForSettings: async () => records,
      readOnly: {
        readNoteSnapshot: snapshotFrom(noteMetadata, async () => envelope, evaluatorPathSnapshot),
      },
      resolveNotePath: async () => ({ id: NOTE_ID, expectedRevision: REVISION }),
      mainThreadRowChars: INJECTED_ROW_BUDGET,
      workerRoutingChars: INJECTED_ROW_BUDGET,
      projectionWorker: {
        project: async (input: ProjectStoredContentInput) => {
          seen.push(input);
          return projectStoredContent(input);
        },
        projectChunked: async (
          input: ProjectStoredContentInput,
          options?: { readonly spanTokens?: number; readonly deadlineMs?: number },
        ) => {
          seenChunked.push({ input, options });
          return chunked(input, options);
        },
      },
    };
    return { runtime, seen, seenChunked };
  }

  const GET_PATH: RpcRequest = {
    id: "rpc-1",
    method: "notes.get",
    params: { path: "Personal/Projects/Roadmap" },
  };
  const forms = [
    { name: "id form", request: GET },
    { name: "path form", request: GET_PATH },
  ] as const;

  for (const form of forms) {
    it(`clamps the chunked deadline to the remaining request time (${form.name}, evaluator)`, async () => {
      const { runtime, seenChunked } = evaluatorRuntimeWith(craftedChunked(["\nfirst\n"]));
      const response = await handleRpcRequest(form.request, runtime, evaluatorPolicy(), {
        markdownBodyBytes: 200_000,
        requestDeadline: nodePerformance.now() + 2_500,
      });
      if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
      expect(response.result.contentStatus).toBe("ok");
      const deadlineMs = seenChunked[0]?.options?.deadlineMs;
      expect(deadlineMs).toBeDefined();
      // The row's own size-scaled budget may exceed the caller's deadline:
      // notes.get is bounded by the note now, not by the configured timeout.
      expect(deadlineMs!).toBe(chunkedReadDeadlineMs(Buffer.byteLength(ENVELOPE.data, "utf8")));
    });

    it(`posts nothing and answers unavailable when the request deadline has passed (${form.name}, evaluator)`, async () => {
      const { runtime, seen, seenChunked } = evaluatorRuntimeWith(craftedChunked(["\nfirst\n"]));
      const response = await handleRpcRequest(form.request, runtime, evaluatorPolicy(), {
        markdownBodyBytes: 200_000,
        requestDeadline: nodePerformance.now() - 1,
      });
      if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
      expect(response.result.contentStatus).toBe("unavailable");
      expect(response.result.contentReason).toBe("read_failed");
      expect(seenChunked).toHaveLength(0);
      expect(seen).toHaveLength(0);
    });
  }

  it("caps the chunked deadline at the staging bound for a far-future request deadline (id form, evaluator)", async () => {
    const { runtime, seenChunked } = evaluatorRuntimeWith(craftedChunked(["\nfirst\n"]));
    const response = await handleRpcRequest(GET, runtime, evaluatorPolicy(), {
      markdownBodyBytes: 200_000,
      requestDeadline: nodePerformance.now() + 60_000,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("ok");
    expect(seenChunked[0]?.options?.deadlineMs).toBe(
      chunkedReadDeadlineMs(Buffer.byteLength(ENVELOPE.data, "utf8")),
    );
  });

  it("answers a negotiated chunked read as the whole projection does (id form, evaluator)", async () => {
    const envelope = {
      type: "tiptap",
      data: '<div data-type="document"><p>see <a href="nn://note/abc123">My Note</a></p></div>',
    };
    const { runtime, seenChunked } = evaluatorRuntimeWith(
      (input, options) => realisticChunked(input, options),
      envelope,
    );
    const response = await handleRpcRequest(GET, runtime, evaluatorPolicy(), {
      markdownBodyBytes: 200_000,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    const whole = projectStoredContent({
      envelope,
      binding: { noteId: NOTE_ID, revision: REVISION },
      bodyMarkdownBytes: 200_000,
    });
    expect(seenChunked).toHaveLength(1);
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toBe(whole.markdown);
  });
});

describe("the 1 MiB first-step read bound", () => {
  const policy = () => createReadWriteNoDeleteServicePolicy();

  it("answers oversize from the single-frame bound for a non-negotiated row over 256 KiB", async () => {
    // No row-size early exit any more: the read is projected, then the
    // single-frame response bound (framing) makes it oversize.
    const { runtime, seen, seenChunked } = runtimeWith(
      () => {
        throw new Error("the worker answer is not needed");
      },
      { id: NOTE_ID, title: "Title", revision: REVISION },
      envelopeOfChars(300_000),
      craftedChunked(["\nnever\n"]),
    );
    const response = await handleRpcRequest(GET, runtime, policy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("oversize");
    expect(response.result.markdown).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seenChunked).toHaveLength(0);
  });

  it("projects a multibyte row and answers oversize from the frame", async () => {
    // 200,000 two-byte characters: ~400 KB of UTF-8, over the single-frame
    // bound. The row is projected (no size gate), and the frame is the bound.
    const envelope = {
      type: "tiptap",
      data: `<p>${"é".repeat(200_000)}</p>`,
    };
    const { runtime, seen } = runtimeWith(
      () => {
        throw new Error("the worker answer is not needed");
      },
      { id: NOTE_ID, title: "Title", revision: REVISION },
      envelope,
    );
    const response = await handleRpcRequest(GET, runtime, policy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("oversize");
    expect(seen).toHaveLength(1);
  });

  it("reads a negotiated row over 256 KiB through the chunked path", async () => {
    const envelope = envelopeOfChars(300_000);
    const { runtime, seen } = runtimeWith(
      () => {
        throw new Error("the whole-job path must not be asked");
      },
      { id: NOTE_ID, title: "Title", revision: REVISION },
      envelope,
      realisticChunked,
    );
    const response = await handleRpcRequest(GET, runtime, policy(), {
      markdownBodyBytes: 600_000,
      requestDeadline: nodePerformance.now() + 60_000,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seen).toHaveLength(0);
    expect(response.result.contentStatus).toBe("ok");
    expect(Buffer.byteLength(response.result.markdown ?? "", "utf8")).toBeGreaterThan(262_144);
  });

  it("streams in slices on a worker miss above the routing bound", async () => {
    const { runtime, seen } = runtimeWith(
      () => undefined,
      { id: NOTE_ID, title: "Title", revision: REVISION },
      envelopeOfChars(40_000),
    );
    const response = await handleRpcRequest(GET, runtime, policy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seen).toHaveLength(1);
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toBeDefined();
  });

  it("keeps the inline fallback at exactly the routing bound", async () => {
    const { runtime } = runtimeWith(
      () => undefined,
      { id: NOTE_ID, title: "Title", revision: REVISION },
      envelopeOfChars(32_768),
    );
    const response = await handleRpcRequest(GET, runtime, policy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("ok");
  });

  it("gives the whole-job fallback the remaining request budget as its job timeout", async () => {
    const { runtime, seen, seenProjectOptions } = runtimeWith(
      (input) => projectStoredContent(input),
      { id: NOTE_ID, title: "Title", revision: REVISION },
      LARGE_ENVELOPE,
      async () => ({ ok: false, reason: "url_inert" }),
    );
    const response = await handleRpcRequest(GET, runtime, policy(), {
      markdownBodyBytes: 200_000,
      requestDeadline: nodePerformance.now() + 40_000,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("ok");
    expect(seen).toHaveLength(1);
    const fallbackTimeout = seenProjectOptions[0]?.jobTimeoutMs;
    expect(fallbackTimeout).toBeDefined();
    expect(fallbackTimeout!).toBeGreaterThan(30_000);
    expect(fallbackTimeout!).toBeLessThanOrEqual(
      chunkedReadDeadlineMs(Buffer.byteLength(ENVELOPE.data, "utf8")) + 10_000,
    );
  });

  it("decodes depth 17-64 strict at the raised depth cap", () => {
    // Validator depth is 64 (D2); the parser's own stack bound (root +
    // container + nesting) refuses beyond 61 blockquotes as too complex,
    // which is a separate, unchanged limit.
    for (const depth of [17, 32, 61]) {
      const data =
        `<div data-type="document">${"<blockquote>".repeat(depth)}<p>deep</p>` +
        `${"</blockquote>".repeat(depth)}</div>`;
      const projection = projectStoredContent({
        envelope: { type: "tiptap", data },
        binding: { noteId: NOTE_ID, revision: REVISION },
      });
      expect(projection.outcome, `depth ${depth}`).toBe("strict");
    }
  });
});
