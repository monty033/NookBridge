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
 *   7. decoded Markdown over the budget it was measured against -> oversize
 *
 * Step 7's Markdown half travels with the projection: the bound is one number
 * the caller passes in, and measuring the string against it belongs beside the
 * string. Its response half — the header's own fields charged alongside the
 * Markdown — stays here, because it is about the response and not the document.
 *
 * Steps 3-6, and step 7's Markdown half, live in `stored-content-projection.ts`
 * — the part a worker can be handed. This module keeps the order itself: the
 * policy questions first, then the projection, then step 7's response half.
 *
 * The refusal reason is carried only so the operator census can count it.  It is
 * never included in the `notes.get` projection.
 */

import { Buffer } from "node:buffer";

import type {
  NoteDocumentErrorCode,
  NoteDocumentSerializationStage,
} from "../core/note-document.js";
import type { NativeFailureReason } from "../core/note-document-native.js";
import { canCarryMarkdownAsBody, projectStoredContent } from "./stored-content-projection.js";
import type {
  ProjectStoredContentInput,
  StoredContentProjection,
} from "./stored-content-projection.js";
import { fitsResponsePreflight } from "./rpc-protocol.js";
import { PROJECTION_MARKDOWN_BYTES } from "../core/size-limits.js";

export { canCarryMarkdownAsBody };

const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const bufferByteLength = Buffer.byteLength;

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
   * serializer threw and the error could be read, so it and {@link reason} never
   * appear together.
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
   * Opaque blocks (and of those, list regions) in the decoded document. The
   * projection counts them only for a document it decoded and rendered — a
   * strict render with preserved blocks, or a strict render that then fell back
   * to read-only Markdown. A native refusal, an unavailable envelope, an
   * oversize document or a response that will not fit reports zero, so a count
   * is never reported for a note the caller cannot see.
   */
  readonly preservedBlocks: number;
  readonly preservedTaskLists: number;
}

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
  if (bufferByteLength(markdown, "utf8") > PROJECTION_MARKDOWN_BYTES) return false;
  const charged = chargedNoteFields(requestId, note);
  charged.push(markdown);
  return fitsResponsePreflight(charged);
}

/**
 * Steps 1-2, and the arguments for steps 3-6.
 *
 * Split out so that the expensive half can run somewhere other than this thread
 * without moving any policy with it: a locked note, and one the snapshot refused,
 * are answered here and never reach the projection.
 */
export type PreparedNoteProjection =
  | { readonly kind: "locked" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "project"; readonly input: ProjectStoredContentInput };

export function prepareNoteProjection(input: ClassifyNoteContentInput): PreparedNoteProjection {
  if (readOwnBooleanField(input.note, "locked") === true || input.contentRefusal === "locked") {
    return { kind: "locked" };
  }
  if (input.contentRefusal !== undefined || input.envelope === undefined) {
    return { kind: "unavailable" };
  }
  const revision = readOwnStringField(input.note, "revision") ?? `rev_${"0".repeat(32)}`;
  return {
    kind: "project",
    input: {
      envelope: input.envelope,
      binding: { noteId: input.noteId, revision },
      ...(input.bodyMarkdownBytes === undefined
        ? {}
        : { bodyMarkdownBytes: input.bodyMarkdownBytes }),
    },
  };
}

/**
 * Step 7's response half, over a projection produced anywhere: the header's own
 * fields are charged alongside the Markdown, so this stays where the request is
 * known. The predicate that decided which bound applied travelled with the
 * projection, so it is not run a second time over the whole Markdown here.
 */
export function finishNoteProjection(
  input: ClassifyNoteContentInput,
  projection: StoredContentProjection,
): NoteProjectionClassification {
  const nothing = { preservedBlocks: 0, preservedTaskLists: 0 } as const;
  const result = {
    outcome: projection.outcome,
    ...(projection.reason === undefined ? {} : { reason: projection.reason }),
    ...(projection.serializationReason === undefined
      ? {}
      : { serializationReason: projection.serializationReason }),
    ...(projection.serializationStage === undefined
      ? {}
      : { serializationStage: projection.serializationStage }),
    preservedBlocks: projection.preservedBlocks,
    preservedTaskLists: projection.preservedTaskLists,
  } as const;
  if (projection.markdown === undefined) return result;
  const markdown = projection.markdown;
  try {
    const charged = chargedNoteFields(input.requestId, input.note);
    if (projection.carriesBody) charged.push(...BODY_DECLARATION_CHARGE);
    else charged.push(markdown);
    if (!fitsResponsePreflight(charged)) {
      return { ...result, outcome: "oversize", ...nothing };
    }
  } catch {
    // Reading the header's fields runs their getters. A metadata object whose
    // getter throws used to be classified `unavailable` by the outer guard that
    // this step used to sit inside, and the census can hand that object over, so
    // the answer is the same one it gave then.
    return {
      outcome: "unavailable",
      ...(projection.reason === undefined ? {} : { reason: projection.reason }),
      ...(projection.serializationReason === undefined
        ? {}
        : { serializationReason: projection.serializationReason }),
      ...nothing,
    };
  }
  return { ...result, markdown, markdownBytes: projection.markdownBytes ?? 0 };
}

/**
 * The whole order in one call, for a caller that projects where it stands.
 * `notes.get` uses the three steps separately so the projection can be handed to
 * a worker; the edit census projects each note inline, in the same process and on
 * the same thread it always has, and uses this.
 */
export function classifyNoteContentProjection(
  input: ClassifyNoteContentInput,
): NoteProjectionClassification {
  return classifyPreparedNoteProjection(input, prepareNoteProjection(input));
}

/**
 * Steps 3-7 over an already-prepared projection.
 *
 * Split out for the census, which needs the prepared envelope and binding for
 * its chunked comparison and must not read the note's metadata a second time
 * to get them: a second read could see a different `locked` flag or revision.
 */
export function classifyPreparedNoteProjection(
  input: ClassifyNoteContentInput,
  prepared: PreparedNoteProjection,
): NoteProjectionClassification {
  const nothing = { preservedBlocks: 0, preservedTaskLists: 0 } as const;
  if (prepared.kind === "locked") return { outcome: "locked", ...nothing };
  if (prepared.kind === "unavailable") return { outcome: "unavailable", ...nothing };
  return finishNoteProjection(input, projectStoredContent(prepared.input));
}
