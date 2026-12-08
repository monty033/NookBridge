/**
 * C4d-1 — step 5 of the per-block retry rule.
 *
 * The rule's last step keeps today's whole-document retry for a
 * `document_bounds_exceeded` that no block's own bound explains, so a note the
 * whole-document retry rescues today is never turned into a refusal while
 * document-wide bounds still exist (they go at C6).
 *
 * At today's constants the only document-wide check readable text can cause
 * (`totalBytes > MAX_NOTE_DOCUMENT_BLOCKS * MAX_NOTE_DOCUMENT_BLOCK_BYTES`, with
 * at most `MAX_NOTE_DOCUMENT_BLOCKS` top-level blocks) cannot fire while every
 * block is under its own cap — the product of the two caps is exactly the total
 * ceiling — so a realistic fixture cannot make the real validator take *that*
 * branch. (The block-count check is document-wide too and is reachable; the
 * 4,097-block test in `native-chunked-decode.test.ts` enters step 5 through it
 * and still refuses.) This file instruments `validateNoteDocument` to take the
 * text-driven branch: while
 * `control.forced` is set, any document with more than one block and any
 * readable opaque text is treated as over a document-wide bound, while a single
 * block validates normally. That is exactly the shape step 5 exists for — text
 * no individual block's own bound catches — and it proves the fallback still
 * rescues the note. `validateNoteDocument` delegates to the real one whenever
 * the switch is off, and every accepted document is checked against the real
 * validator through `vi.importActual`.
 */

import { Buffer } from "node:buffer";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  compareChunkedProjection,
  configureOpaquePlaceholderKeyBytes,
  decodeNoteDocumentNative,
  decodeNoteDocumentNativeChunked,
  serializeNoteDocumentNative,
  type NativeNoteBinding,
} from "../src/core/note-document-native.js";
import type { NoteDocumentV1 } from "../src/core/note-document.js";

const control = vi.hoisted(() => ({ forced: false }));

/** The two exports this file needs; importing the module's type is not allowed. */
interface NoteDocumentModule {
  readonly NoteDocumentError: new (code: "oversize_document") => Error;
  readonly validateNoteDocument: (value: unknown) => void;
}

vi.mock("../src/core/note-document.js", async (importOriginal) => {
  const actual = (await importOriginal()) as unknown as NoteDocumentModule;
  const hasReadableText = (blocks: readonly unknown[]): boolean => {
    for (const entry of blocks) {
      if (!entry || typeof entry !== "object") continue;
      const block = entry as Record<string, unknown>;
      if (block.type === "opaque" && typeof block.text === "string") return true;
      for (const key of ["blocks", "children", "items"] as const) {
        const children = block[key];
        if (Array.isArray(children) && hasReadableText(children)) return true;
      }
    }
    return false;
  };
  return {
    ...actual,
    validateNoteDocument: (value: unknown) => {
      const document = value as { blocks?: unknown };
      if (
        control.forced &&
        document !== null &&
        typeof document === "object" &&
        Array.isArray(document.blocks) &&
        document.blocks.length > 1 &&
        hasReadableText(document.blocks)
      ) {
        throw new actual.NoteDocumentError("oversize_document");
      }
      return actual.validateNoteDocument(value);
    },
  };
});

configureOpaquePlaceholderKeyBytes(Buffer.alloc(32, 7));

const binding: NativeNoteBinding = { noteId: "step5-fixture", revision: "rev_step5" };
const envelope = (body: string): unknown => ({
  type: "tiptap" as const,
  data: `<div data-type="document">${body}</div>`,
});
const tallPreserved = () => `<h4><span style="color:red">${"note ".repeat(800)}</span></h4>`;
/** A callout whose own byte cap is reached by its children's text. */
const oversizedCallout = () =>
  `<div data-type="callout" data-variant="info">${`<p>${"word ".repeat(1400)}</p>`.repeat(9)}${tallPreserved().repeat(3)}</div>`;
/** A callout that stays under its own cap, so the per-block retry leaves it alone. */
const smallCallout = () =>
  `<div data-type="callout" data-variant="info"><p>small</p>${tallPreserved()}</div>`;

/** The readable text of every opaque block, in document order. */
function opaqueTexts(document: NoteDocumentV1): Array<string | undefined> {
  const found: Array<string | undefined> = [];
  const walk = (blocks: readonly unknown[]): void => {
    for (const block of blocks as Array<Record<string, unknown>>) {
      if (block.type === "opaque") found.push(block.text as string | undefined);
      for (const key of ["blocks", "children", "items"] as const) {
        const children = block[key];
        if (Array.isArray(children)) walk(children);
      }
    }
  };
  walk(document.blocks);
  return found;
}

afterEach(() => {
  control.forced = false;
});

describe("per-block retry step 5", () => {
  const source = () => `<p>before</p>${smallCallout()}${oversizedCallout()}<p>after</p>`;

  it("falls back to the whole-document retry when a document-wide bound remains", async () => {
    const real = (await vi.importActual(
      "../src/core/note-document.js",
    )) as unknown as NoteDocumentModule;
    const env = envelope(source());

    // Without the forced document-wide bound, the per-block retry accepts the
    // note and keeps the small callout's text: the shape step 5 must preserve.
    const perBlock = decodeNoteDocumentNative(env, binding);
    real.validateNoteDocument(perBlock.document);
    expect(opaqueTexts(perBlock.document).some((text) => text !== undefined)).toBe(true);

    // With it, the per-block retry still fails and the whole-document retry
    // rescues the note exactly as today's build does: every opaque text is gone.
    control.forced = true;
    const rescued = decodeNoteDocumentNative(env, binding);
    real.validateNoteDocument(rescued.document);
    expect(opaqueTexts(rescued.document).every((text) => text === undefined)).toBe(true);

    // The edit preimage and the echo still describe the accepted document.
    const wrapped = `<div data-type="document">${source()}</div>`;
    const echo = serializeNoteDocumentNative(rescued.document, {
      context: rescued.context,
      binding,
    });
    expect(echo.data).toBe(wrapped);

    // Both entry points share the retry tail, so the chunked decode has to take
    // the same fallback at every budget.
    for (const spanTokens of [1, 2, 3, 7, Number.POSITIVE_INFINITY]) {
      const run = decodeNoteDocumentNativeChunked(env, binding, { spanTokens });
      expect(JSON.stringify(run.document), `@${spanTokens}`).toBe(JSON.stringify(rescued.document));
      expect(
        serializeNoteDocumentNative(run.document, { context: run.context, binding }).data,
        `@${spanTokens}`,
      ).toBe(wrapped);
    }

    const comparison = compareChunkedProjection(env, binding, { spanTokens: 2 });
    expect(comparison).toEqual({ scanned: true, equal: true, retried: true });
  });
});
