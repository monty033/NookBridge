/**
 * The stored-content projection, separated from the decision order around it.
 *
 * Issue #337 moves decode and Markdown projection off the daemon's main thread.
 * A worker can only be given a function that is pure and clone-safe: it must not
 * read the note's metadata, the request, or any process-wide policy, because
 * those belong to the caller that owns the operation. This module is the piece
 * that travels. It takes the stored envelope, the binding the decode is charged
 * against, and the Markdown bound the read negotiated — and returns everything
 * that follows from those three alone.
 *
 * Steps 1-2 of the projection order stay with the caller in
 * `note-content-projection.ts`: whether the note is locked, and whether the
 * snapshot refused the body. They are policy, they are answered before the
 * expensive part runs, and they are why a locked note never reaches this
 * function at all.
 */

import { Buffer } from "node:buffer";

import {
  decodeNoteDocumentNative,
  NoteDocumentNativeError,
  type NativeFailureReason,
} from "../core/note-document-native.js";
import {
  isNoteDocumentError,
  type NoteBlock,
  type NoteDocumentErrorCode,
  type NoteDocumentSerializationStage,
} from "../core/note-document.js";
import { serializeNoteDocumentMarkdown } from "../core/note-document-markdown.js";
import { noteHtmlReadonlyMarkdown } from "../core/note-html-readonly-markdown.js";
import {
  noteHtmlStreamingMarkdown,
  StreamingOutputBoundError,
} from "../core/note-html-streaming-markdown.js";
import {
  PROJECTION_MARKDOWN_BYTES,
  STRUCTURED_PROJECTION_BYTES,
  TREE_FALLBACK_BYTES,
} from "../core/size-limits.js";

const bufferByteLength = Buffer.byteLength;

/**
 * The outcomes of a successful decode whose document held preserved blocks.
 *
 * `opaque_heading_fallback` was one of them until EA-4 deleted that branch; it
 * is no longer produced, so counting preserved blocks for it would be counting a
 * case that cannot occur.
 */
const PRESERVING_OUTCOMES: ReadonlySet<StoredContentOutcome> = new Set([
  "strict_with_preserved_blocks",
]);

/**
 * Bounded Markdown content size when the read carries no `accept`. It is the
 * single-frame response bound, so the two are equal by definition. A body-framed
 * read that can send Markdown as a declared body does not raise this value: it
 * uses the bound it negotiated.
 */
const MAX_PROJECTION_MARKDOWN_BYTES = PROJECTION_MARKDOWN_BYTES;

export type StoredContentOutcome =
  | "strict"
  | "strict_with_preserved_blocks"
  | "opaque_heading_fallback"
  | "serializer_fallback"
  | "oversize"
  | "unavailable";

/** The binding a native decode is charged against. */
export interface StoredContentBinding {
  readonly noteId: string;
  readonly revision: string;
}

export interface ProjectStoredContentInput {
  readonly envelope: unknown;
  readonly binding: StoredContentBinding;
  /**
   * Present only for a read that offered to take its Markdown as a declared
   * response body. Markdown a body cannot carry is measured against
   * `PROJECTION_MARKDOWN_BYTES` instead, so the answer matches the read without
   * `accept`. The daemon passes `min(accept.bodyBytes, RESPONSE_BODY_BYTES)`.
   */
  readonly bodyMarkdownBytes?: number;
}

export interface StoredContentProjection {
  readonly outcome: StoredContentOutcome;
  /**
   * Internal refusal reason, present exactly when the native decoder refused the
   * document. Never included in the `notes.get` projection.
   */
  readonly reason?: NativeFailureReason;
  /**
   * Internal reason the strict Markdown serializer refused a document that
   * decoded successfully: the validator's own closed code, or `unclassified`
   * for anything else. Present exactly when the decode succeeded and the
   * serializer threw and the error could be read, so it and {@link reason} never
   * appear together.
   */
  readonly serializationReason?: NoteDocumentErrorCode | "unclassified";
  /** Content-free stage of the strict serializer refusal, when known. */
  readonly serializationStage?: NoteDocumentSerializationStage;
  readonly markdown?: string;
  readonly markdownBytes?: number;
  readonly preservedBlocks: number;
  readonly preservedTaskLists: number;
  /**
   * Whether the Markdown was measured against the caller's body bound rather
   * than the single-frame one. The response's own preflight needs this answer,
   * and recomputing it there would run the whole Markdown through the predicate
   * again — on the main thread, which is the work this slice is moving away.
   */
  readonly carriesBody: boolean;
}

function countPreserved(
  blocks: readonly NoteBlock[],
  acc: { blocks: number; lists: number },
): void {
  for (const block of blocks) {
    if (block.type === "opaque") {
      acc.blocks += 1;
      // A preserved list region is the signal EA-7 needs: a checklist whose
      // class/structure could not be represented is opaque with a list tag.
      if (block.nodeType === "ul" || block.nodeType === "ol") acc.lists += 1;
      continue;
    }
    if (block.type === "blockquote" || block.type === "callout") {
      countPreserved(block.blocks, acc);
      continue;
    }
    if (block.type === "bullet-list" || block.type === "ordered-list") {
      for (const item of block.items) countPreserved(item.blocks ?? [], acc);
    }
  }
}

/**
 * Can this Markdown travel as a declared body? Raw bytes cannot carry a lone
 * surrogate (encoding would replace it), and the body path must not deliver a
 * control character the inline serializer refuses. Both therefore go back to the
 * single-frame bound, and the daemon's split uses this same predicate so the
 * projection and the framing agree on which bound applies.
 */
export function canCarryMarkdownAsBody(markdown: string): boolean {
  return isWellFormedUtf16(markdown) && !hasDisallowedMarkdownControl(markdown);
}

/** A lone surrogate would be replaced on encoding rather than carried. */
function isWellFormedUtf16(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** The serializer's rule for inline Markdown: tab, LF and CR only. */
function hasDisallowedMarkdownControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

interface FailureClassification {
  readonly reason?: NativeFailureReason;
  readonly serializationReason?: NoteDocumentErrorCode | "unclassified";
  readonly serializationStage?: NoteDocumentSerializationStage;
}

/**
 * Sort a caught error into the closed reasons the census counts.
 *
 * This runs inside a `catch`, so nothing above it can guard it: the reader of a
 * hostile error object can throw from its getters as easily as the throw it is
 * being asked about. A failure to classify returns `undefined`, and the caller
 * answers `unavailable`, as this path did before the extraction for every shape
 * but one: an error whose `code` reads and whose `serializationStage` then
 * throws. That shape cannot occur with the guarded errors in use, and answering
 * it with an invented code would claim a decode that may not have happened.
 */
function classifyFailure(error: unknown): FailureClassification | undefined {
  try {
    if (error instanceof NoteDocumentNativeError) return { reason: error.reason };
    if (isNoteDocumentError(error)) {
      return {
        serializationReason: error.code,
        serializationStage: error.serializationStage ?? "unclassified",
      };
    }
    return { serializationReason: "unclassified", serializationStage: "unclassified" };
  } catch {
    // The reader of a hostile error object can throw as easily as the error it
    // is being asked about. Before the extraction the outer guard turned that
    // into `unavailable`, and it still does: reporting it as an unclassified
    // serializer refusal would claim the decode succeeded when nothing about the
    // failure is known.
    return undefined;
  }
}

/** The classification half of a projection, before its Markdown is bound-checked. */
export interface MarkdownProjectionBase {
  readonly outcome: StoredContentOutcome;
  readonly reason?: NativeFailureReason;
  readonly serializationReason?: NoteDocumentErrorCode | "unclassified";
  readonly serializationStage?: NoteDocumentSerializationStage;
  readonly preservedBlocks: number;
  readonly preservedTaskLists: number;
}

/**
 * The bound tail shared by the whole-job projection and the chunked strict
 * assembly in the RPC handler: Markdown a declared body cannot carry is
 * measured against the single-frame bound, Markdown it can against the
 * negotiated one, and an over-bound result is `oversize` with the preserved
 * counts zeroed — never truncated. The caller decides the outcome and which
 * preserved counts to report (the whole path's fallback-reporting rule stays
 * with `projectStoredContent`); this helper only applies the bound, so the two
 * paths cannot drift on it.
 */
export function boundMarkdownProjection(
  base: MarkdownProjectionBase,
  markdown: string,
  bodyMarkdownBytes: number | undefined,
): StoredContentProjection {
  const markdownBytes = bufferByteLength(markdown, "utf8");
  const carriesBody = bodyMarkdownBytes !== undefined && canCarryMarkdownAsBody(markdown);
  const bound = carriesBody ? bodyMarkdownBytes : MAX_PROJECTION_MARKDOWN_BYTES;
  if (markdownBytes > bound) {
    return {
      ...base,
      outcome: "oversize",
      carriesBody,
      preservedBlocks: 0,
      preservedTaskLists: 0,
    };
  }
  return { ...base, carriesBody, markdown, markdownBytes };
}

/** The stored body, read without invoking an accessor. */
function storedData(envelope: unknown): string | undefined {
  if (!envelope || typeof envelope !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(envelope, "data");
  if (descriptor === undefined || !("value" in descriptor)) return undefined;
  return typeof descriptor.value === "string" ? descriptor.value : undefined;
}

function readOnlyMarkdownFallback(data: string): string {
  return noteHtmlReadonlyMarkdown(data);
}

/**
 * The last renderer: streaming, linear, iterative, bounded by depth and output.
 * It is the path that must return something for every note the tokenizer can
 * walk, so it is tried after both the structured decoder and the tree renderer.
 */
function streamingMarkdownFallback(data: string, maxOutputChars: number): string {
  return noteHtmlStreamingMarkdown(data, { maxOutputChars });
}

/**
 * Project a stored envelope to Markdown without touching policy or the request.
 *
 * Pure with respect to its arguments: it reads no metadata, no settings, no
 * clock and no request, and every value it returns is a string, a number or a
 * boolean, so the result survives a `structuredClone` — which is how a worker
 * hands it back. The one process-wide value it depends on is the opaque
 * placeholder key, which both sides must configure identically; see
 * `configureOpaquePlaceholderKey` and its byte form.
 *
 * It does not throw. A fallback that cannot render the envelope at all is the
 * `unavailable` outcome, carrying whatever reason the decoder already recorded,
 * exactly as the caller used to produce from its own catch.
 */
export function projectStoredContent(input: ProjectStoredContentInput): StoredContentProjection {
  const nothing = { preservedBlocks: 0, preservedTaskLists: 0 } as const;
  let reason: NativeFailureReason | undefined;
  let serializationReason: NoteDocumentErrorCode | "unclassified" | undefined;
  let serializationStage: NoteDocumentSerializationStage | undefined;
  const preserved = { blocks: 0, lists: 0 };
  let markdown: string | undefined;
  let outcome: StoredContentOutcome | undefined;
  const data = storedData(input.envelope);
  const dataBytes = data === undefined ? 0 : bufferByteLength(data, "utf8");
  // Routing, not refusal: the structured decoder is attempted only inside the
  // size it was measured at. Above it the streaming fallback is the path, and
  // it returns the whole note.
  if (dataBytes <= STRUCTURED_PROJECTION_BYTES) {
    try {
      const decoded = decodeNoteDocumentNative(input.envelope, input.binding);
      countPreserved(decoded.document.blocks, preserved);
      if (decoded.document.blocks.length === 0) {
        markdown = "";
        outcome = "strict";
      } else {
        markdown = serializeNoteDocumentMarkdown(decoded.document);
        outcome = preserved.blocks > 0 ? "strict_with_preserved_blocks" : "strict";
      }
    } catch (error) {
      // Every throw inside the decoder already arrives as a native refusal
      // (`guard`). Anything else came from the Markdown steps after a successful
      // decode, and the serializer's own guard makes those a `NoteDocumentError`
      // carrying a closed code — the only thing that can tell an operator why a
      // note is not editable.
      const failure = classifyFailure(error);
      if (failure === undefined) {
        return { outcome: "unavailable", ...nothing, carriesBody: false };
      }
      reason = failure.reason;
      serializationReason = failure.serializationReason;
      serializationStage = failure.serializationStage;
    }
  }
  if (markdown === undefined) {
    // The fallbacks only run on a stored body of a kind the envelope admits; a
    // malformed envelope is the one shape with nothing to render.
    if (data !== undefined && input.envelope !== null && typeof input.envelope === "object") {
      const type = Object.getOwnPropertyDescriptor(input.envelope, "type")?.value;
      if (type === "tiptap" || type === "html") {
        // Routing, not refusal: the tree renderer is richer but holds the whole
        // tree, so only the sizes it was measured at use it. The streaming
        // renderer is the last path and must always answer.
        if (dataBytes <= TREE_FALLBACK_BYTES) {
          try {
            markdown = readOnlyMarkdownFallback(data);
            outcome = "serializer_fallback";
          } catch {
            // Odd nesting or a token the tree renderer refuses: stream it.
          }
        }
        if (markdown === undefined) {
          try {
            markdown = streamingMarkdownFallback(
              data,
              input.bodyMarkdownBytes ?? PROJECTION_MARKDOWN_BYTES,
            );
            outcome = "serializer_fallback";
          } catch (error) {
            // The incremental bound stopped the renderer: the answer is the
            // same oversize the post-hoc bound would have produced.
            if (error instanceof StreamingOutputBoundError) {
              return {
                outcome: "oversize",
                carriesBody: false,
                preservedBlocks: 0,
                preservedTaskLists: 0,
              };
            }
            // The tokenizer itself refused the body; nothing is left.
          }
        }
      }
    }
    if (markdown === undefined) {
      return {
        outcome: "unavailable",
        ...(reason === undefined ? {} : { reason }),
        ...(serializationReason === undefined ? {} : { serializationReason }),
        ...nothing,
        carriesBody: false,
      };
    }
  }
  // A fallback is counted with its preserved totals only when the decode
  // succeeded: that is the note shape the preservation work is about, and
  // zeroing it would hide whether a refused note even had preserved content.
  const settledOutcome: StoredContentOutcome = outcome ?? "serializer_fallback";
  const reportsPreserved =
    PRESERVING_OUTCOMES.has(settledOutcome) ||
    (serializationReason !== undefined && settledOutcome === "serializer_fallback");
  const result = {
    outcome: settledOutcome,
    ...(reason === undefined ? {} : { reason }),
    ...(serializationReason === undefined ? {} : { serializationReason }),
    ...(serializationStage === undefined ? {} : { serializationStage }),
    ...(reportsPreserved
      ? { preservedBlocks: preserved.blocks, preservedTaskLists: preserved.lists }
      : nothing),
  } as const;
  // Markdown a declared body cannot carry is measured against the bound the same
  // read without `accept` would get, not against the offer: otherwise a small
  // offer alone would turn an inline answer into `oversize`. The whole
  // projection exists before this point, so a refusal is categorical — nothing
  // is truncated to fit either bound.
  return boundMarkdownProjection(result, markdown, input.bodyMarkdownBytes);
}
