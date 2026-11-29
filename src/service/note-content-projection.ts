/**
 * EA-2 — the one decision order shared by `notes.get` and `notes.edit-census`.
 *
 * `readBoundedNoteContent` used to own this logic privately.  The census has to
 * partition the corpus exactly the way a read does, so the order lives here once
 * and both callers use it:
 *
 *   1. metadata says locked, or the snapshot refused the body as locked -> locked
 *   2. no body, or the snapshot refused it for another reason -> unavailable
 *   3. decode; a decode refusal -> serializer fallback (tolerant HTML)
 *   4. empty document -> strict (empty Markdown)
 *   5. otherwise strict; "strict with preserved blocks" when the decoded
 *      document still carries opaque blocks
 *   6. a failing strict serializer -> serializer fallback, whose closed
 *      validator code is recorded so the census can say why
 *   7. decoded Markdown over the response budget, or the whole response over
 *      preflight -> oversize
 *
 * The refusal reason is carried only so the operator census can count it.  It is
 * never included in the `notes.get` projection.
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
import { fitsResponsePreflight } from "./rpc-protocol.js";
import { PROJECTION_MARKDOWN_BYTES } from "../core/size-limits.js";

const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const bufferByteLength = Buffer.byteLength;

/**
 * Bounded Markdown content size for `notes.get` when the read carries no
 * `accept`. It is the single-frame response bound, so the two are equal by
 * definition. A body-framed read that can send Markdown as a declared body
 * does not raise this value: it uses the bound it negotiated. Text a declared
 * body cannot carry is measured here, so the answer matches the read without
 * `accept`.
 */
const MAX_PROJECTION_MARKDOWN_BYTES = PROJECTION_MARKDOWN_BYTES;

export type NoteProjectionOutcome =
  | "strict"
  | "strict_with_preserved_blocks"
  /**
   * Never produced from EA-4 on: the fallback was deleted, so an opaque heading is
   * preserved with readable `text` like any other preserved block. The value
   * stays in the closed vocabulary because the census field is on the wire and
   * a published field is not removed from under a client.
   */
  | "opaque_heading_fallback"
  | "serializer_fallback"
  | "locked"
  | "oversize"
  | "unavailable";

export interface NoteProjectionClassification {
  readonly outcome: NoteProjectionOutcome;
  /**
   * Internal refusal reason, present exactly when the native decoder refused
   * the document. Its outcome is then `serializer_fallback`, `oversize` when
   * the fallback is over budget, or `unavailable` when the fallback cannot
   * render it either (an `envelope_shape` refusal always lands there).
   */
  readonly reason?: NativeFailureReason;
  /**
   * Internal reason the strict Markdown serializer refused a document that
   * decoded successfully: the validator's own closed code, or `unclassified`
   * for anything else. Present exactly when the decode succeeded and the
   * serializer threw, so it and {@link reason} never appear together.
   *
   * `invalid_shape` is the serializer's catch-all: its own guard turns every
   * throw it does not recognise into that code, so it means "the serializer
   * refused, cause not named", not a precise shape fault.
   *
   * It exists so the census can name the failing stage instead of reporting
   * every refusal as a generic serializer fallback. Like {@link reason} it is
   * never included in the `notes.get` projection.
   */
  readonly serializationReason?: NoteDocumentErrorCode | "unclassified";
  /** Content-free stage of the strict serializer refusal, when known. */
  readonly serializationStage?: NoteDocumentSerializationStage;
  readonly markdown?: string;
  readonly markdownBytes?: number;
  /**
   * Opaque blocks (and of those, list regions) in the decoded document, counted
   * only when the outcome is one of {@link PRESERVING_OUTCOMES}. Any other
   * outcome, including a note that decoded and then fell back or went over
   * budget, carries zero.
   */
  readonly preservedBlocks: number;
  readonly preservedTaskLists: number;
}

/**
 * The outcomes of a successful decode whose document held preserved blocks.
 *
 * `opaque_heading_fallback` was one of them until EA-4 deleted that branch; it
 * is no longer produced, so counting preserved blocks for it would be counting
 * a case that cannot occur.
 */
const PRESERVING_OUTCOMES: ReadonlySet<NoteProjectionOutcome> = new Set([
  "strict_with_preserved_blocks",
]);

export interface ClassifyNoteContentInput {
  readonly contentRefusal: unknown;
  readonly envelope: unknown;
  readonly noteId: string;
  readonly note: Record<string, unknown>;
  readonly requestId: string;
  /**
   * Present only for a read that offered to take its Markdown as a declared
   * response body: when the Markdown can travel as one, the projection is
   * bounded by this value instead of `PROJECTION_MARKDOWN_BYTES` and is charged
   * the declaration, not the whole Markdown, in the header preflight. Markdown
   * a body cannot carry keeps `PROJECTION_MARKDOWN_BYTES` and the inline
   * charge, so the answer matches the read without `accept`. The daemon passes
   * `min(accept.bodyBytes, RESPONSE_BODY_BYTES)`; it is never raised here.
   */
  readonly bodyMarkdownBytes?: number;
}

/**
 * The bytes a body-framed header carries in place of the Markdown: the field
 * name and a hex SHA-256. Charged so the preflight still covers the header.
 */
const BODY_DECLARATION_CHARGE: readonly string[] = ["markdown", "0".repeat(64)];

function readOwnBooleanField(record: Record<string, unknown>, key: string): boolean | undefined {
  try {
    const descriptor = objectGetOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    return typeof descriptor.value === "boolean" ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function readOwnStringField(record: Record<string, unknown>, key: string): string | undefined {
  try {
    const descriptor = objectGetOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    return typeof descriptor.value === "string" ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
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

/** The response-owned strings a note result charges besides its Markdown. */
function chargedNoteFields(requestId: string, note: object): string[] {
  const record = note as Record<string, unknown>;
  const charged: string[] = [requestId];
  for (const key of ["id", "title", "revision", "notebookId"] as const) {
    const value = record[key];
    if (typeof value === "string") charged.push(value);
  }
  return charged;
}

/**
 * Would this Markdown be delivered by a read without `accept`: within
 * `PROJECTION_MARKDOWN_BYTES` and the single frame's preflight. The daemon
 * uses it for Markdown a declared body cannot carry, so that a read with
 * `accept` answers exactly what the same read without it would.
 */
export function fitsSingleFrameNoteProjection(
  requestId: string,
  note: object,
  markdown: string,
): boolean {
  if (bufferByteLength(markdown, "utf8") > MAX_PROJECTION_MARKDOWN_BYTES) return false;
  const charged = chargedNoteFields(requestId, note);
  charged.push(markdown);
  return fitsResponsePreflight(charged);
}

/**
 * Can this Markdown travel as a declared body? Raw bytes cannot carry a lone
 * surrogate (encoding would replace it), and the body path must not deliver a
 * control character the inline serializer refuses. Both therefore go back to
 * the single-frame bound, and the daemon's split uses this same predicate so
 * the projection and the framing agree on which bound applies.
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

function readOnlyMarkdownFallback(envelope: unknown): string {
  if (!envelope || typeof envelope !== "object") throw new Error("unavailable");
  const candidate = envelope as { type?: unknown; data?: unknown };
  if (
    (candidate.type !== "tiptap" && candidate.type !== "html") ||
    typeof candidate.data !== "string"
  )
    throw new Error("unavailable");
  return noteHtmlReadonlyMarkdown(candidate.data);
}

export function classifyNoteContentProjection(
  input: ClassifyNoteContentInput,
): NoteProjectionClassification {
  const nothing = { preservedBlocks: 0, preservedTaskLists: 0 } as const;
  if (readOwnBooleanField(input.note, "locked") === true || input.contentRefusal === "locked") {
    return { outcome: "locked", ...nothing };
  }
  if (input.contentRefusal !== undefined || input.envelope === undefined) {
    return { outcome: "unavailable", ...nothing };
  }
  // Outside the try, so a refusal survives a fallback that throws as well.
  let reason: NativeFailureReason | undefined;
  let serializationReason: NoteDocumentErrorCode | "unclassified" | undefined;
  let serializationStage: NoteDocumentSerializationStage | undefined;
  try {
    const revision = readOwnStringField(input.note, "revision") ?? `rev_${"0".repeat(32)}`;
    let markdown: string;
    let outcome: NoteProjectionOutcome;
    const preserved = { blocks: 0, lists: 0 };
    try {
      const decoded = decodeNoteDocumentNative(input.envelope, {
        noteId: input.noteId,
        revision,
      });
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
      // (`guard`). Anything else came from the Markdown steps after a
      // successful decode, and the serializer's own guard makes those a
      // `NoteDocumentError` carrying a closed code — which is the only thing
      // that can tell an operator why a note is not editable.
      if (error instanceof NoteDocumentNativeError) reason = error.reason;
      else if (isNoteDocumentError(error)) {
        serializationReason = error.code;
        serializationStage = error.serializationStage ?? "unclassified";
      } else {
        serializationReason = "unclassified";
        serializationStage = "unclassified";
      }
      markdown = readOnlyMarkdownFallback(input.envelope);
      outcome = "serializer_fallback";
    }
    const markdownBytes = bufferByteLength(markdown, "utf8");
    // A fallback is counted with its preserved totals only when the decode
    // succeeded: that is the note shape the preservation work is about, and
    // zeroing it would hide whether a refused note even had preserved content.
    const reportsPreserved =
      PRESERVING_OUTCOMES.has(outcome) ||
      (serializationReason !== undefined && outcome === "serializer_fallback");
    const result = {
      outcome,
      ...(reason === undefined ? {} : { reason }),
      ...(serializationReason === undefined ? {} : { serializationReason }),
      ...(serializationStage === undefined ? {} : { serializationStage }),
      ...(reportsPreserved
        ? { preservedBlocks: preserved.blocks, preservedTaskLists: preserved.lists }
        : nothing),
    } as const;
    const oversize = { ...result, outcome: "oversize", ...nothing } as const;
    // The whole projection exists before this point, so a refusal here is
    // categorical: nothing is truncated to fit either bound.
    const bodyBound = input.bodyMarkdownBytes;
    // Markdown a declared body cannot carry is measured against the bound the
    // same read without `accept` would get, not against the offer: otherwise a
    // small offer alone would turn an inline answer into `oversize`.
    const carriesBody = bodyBound !== undefined && canCarryMarkdownAsBody(markdown);
    if (markdownBytes > (carriesBody ? (bodyBound as number) : MAX_PROJECTION_MARKDOWN_BYTES))
      return oversize;
    // Mirror the serializer's preflight over every response-owned string field
    // it will charge, so the census classifies a note the same way a read does.
    const charged = chargedNoteFields(input.requestId, input.note);
    if (carriesBody) charged.push(...BODY_DECLARATION_CHARGE);
    else charged.push(markdown);
    if (!fitsResponsePreflight(charged)) return oversize;
    return { ...result, markdown, markdownBytes };
  } catch {
    return {
      outcome: "unavailable",
      ...(reason === undefined ? {} : { reason }),
      ...(serializationReason === undefined ? {} : { serializationReason }),
      ...nothing,
    };
  }
}
