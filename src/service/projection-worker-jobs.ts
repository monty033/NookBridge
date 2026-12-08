/**
 * The worker-side work for the chunked-read job kinds. Pure functions: the
 * entry decides where a reply goes and which buffers are transferred, so this
 * module can be exercised on one thread without a port.
 *
 * `scan` reads the row once and answers only boundaries; `span` folds exactly
 * one span from bytes it was given, never the whole body. The placeholder key is
 * module state configured from `workerData` before any job arrives; a job
 * carries the binding, never the key.
 */

import { TextEncoder } from "node:util";

import {
  scanNoteDocumentNativeBySpan,
  foldNativeSpan,
  NoteDocumentNativeError,
  type NativeSpanScanResult,
} from "../core/note-document-native.js";
import {
  isNoteDocumentError,
  type NoteBlock,
  type NoteDocumentErrorCode,
  type NoteDocumentSerializationStage,
} from "../core/note-document.js";
import { serializeNoteDocumentMarkdown } from "../core/note-document-markdown.js";
import type {
  JobRefusalReply,
  ScanJobInput,
  ScanJobReply,
  SpanJobInput,
  SpanJobReply,
} from "./projection-worker-entry.js";

/** A job's answer plus the buffers the caller must transfer, not clone. */
export interface ProjectionJobResult<R> {
  readonly reply: R;
  readonly transfer: readonly ArrayBuffer[];
}

const NO_TRANSFER: readonly ArrayBuffer[] = Object.freeze([]);

const encoder = new TextEncoder();

function refusal(
  kind: "scan" | "span",
  id: number,
  error: unknown,
): ProjectionJobResult<JobRefusalReply> {
  return {
    // Only the decoder's own refusal has a closed reason to carry. Anything
    // else is outside the job's contract, and the host treats a reasonless
    // refusal as no answer rather than inventing a category.
    reply:
      error instanceof NoteDocumentNativeError
        ? { kind, id, ok: false, reason: error.reason }
        : { kind, id, ok: false },
    transfer: NO_TRANSFER,
  };
}

/**
 * Recover the strict serializer's closed reason for a span whose fold could not
 * produce Markdown. The fold swallows the error by design (a missing piece is a
 * per-span signal for C4d-4, not a verdict); the serializer is deterministic,
 * so running it again over the same blocks recovers the code and stage.
 */
function serializationRefusal(blocks: readonly NoteBlock[]): {
  readonly reason: NoteDocumentErrorCode | "unclassified";
  readonly stage: NoteDocumentSerializationStage;
} {
  try {
    serializeNoteDocumentMarkdown({ version: 1, blocks });
    // The fold had no Markdown but the same blocks now serialize: nothing about
    // the refusal is known, which is exactly what `unclassified` says.
    return { reason: "unclassified", stage: "unclassified" };
  } catch (error) {
    if (isNoteDocumentError(error)) {
      return { reason: error.code, stage: error.serializationStage ?? "unclassified" };
    }
    return { reason: "unclassified", stage: "unclassified" };
  }
}

/** One scan job: the row's body into spans, offsets and a tolerated fault. */
export function runScanJob(
  id: number,
  input: ScanJobInput,
): ProjectionJobResult<ScanJobReply | JobRefusalReply> {
  try {
    const scan = scanNoteDocumentNativeBySpan(input.envelope, input.binding, {
      spanTokens: input.spanTokens,
      ...(input.stepTokens === undefined ? {} : { stepTokens: input.stepTokens }),
    });
    return { reply: { kind: "scan", id, ok: true, scan }, transfer: NO_TRANSFER };
  } catch (error) {
    return refusal("scan", id, error);
  }
}

/** One span job: exactly one span's bytes in, its Markdown piece out. */
export function runSpanJob(
  id: number,
  input: SpanJobInput,
): ProjectionJobResult<SpanJobReply | JobRefusalReply> {
  try {
    const scan: NativeSpanScanResult = {
      container: input.container,
      spans: [input.span],
      // The scan's fault is carried by the incoming record, and this range
      // restates the container's opening-tag fault; a fresh `deferred` here
      // would claim this job had seen the scan.
      deferred: undefined,
    };
    const folded = foldNativeSpan(input.body, scan, 0, input.fold, input.binding);
    if (folded.markdown === undefined) {
      const reason = serializationRefusal(folded.blocks);
      return {
        reply: {
          kind: "span",
          id,
          ok: true,
          markdown: undefined,
          record: folded.record,
          deferred: folded.deferred,
          serializationReason: reason.reason,
          serializationStage: reason.stage,
        },
        transfer: NO_TRANSFER,
      };
    }
    // `TextEncoder` allocates exactly these bytes: byteOffset 0 and a buffer
    // whose length is the array's, so the transfer moves the Markdown and
    // nothing else that happened to share an allocation.
    const markdown = encoder.encode(folded.markdown);
    return {
      reply: {
        kind: "span",
        id,
        ok: true,
        markdown,
        record: folded.record,
        deferred: folded.deferred,
      },
      // The post detaches this view; nothing in this module touches it after.
      transfer: [markdown.buffer as ArrayBuffer],
    };
  } catch (error) {
    return refusal("span", id, error);
  }
}
