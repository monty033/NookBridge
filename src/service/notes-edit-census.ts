/**
 * EA-2 — `notes.edit-census`: an operator-only, read-only measurement.
 *
 * It answers one question per note: which `notes.get` projection outcome would
 * this note take, and if a whole-document refusal is the cause, under which
 * closed internal reason. It never returns a body, a title, a raw note id or a
 * snippet. A scoped call echoes only the opaque handle the caller supplied.
 *
 * Visibility comes first, and it is decided before any snapshot is read. A note
 * in no bucket is never read. A corpus call counts the notes the discovery
 * visibility listing carries; a scoped call decides the named note itself, with
 * the same rule, because the listing is narrower than what the read path
 * serves — `notes.search-operator` and `notes.get` reach notes the listing
 * omits, and a scoped census that consulted only the listing answered `missing`
 * for a note the caller could open. The listing is bounded upstream at 256
 * notes (`MAX_LIST_NOTES`), so a corpus call covers at most the listed notes;
 * that ceiling is upstream and is not removed here.
 *
 * Bounded per run: a corpus call counts at most `MAX_EDIT_CENSUS_NOTES_PER_RUN`
 * visible notes, in listing order, and reports the cap, how many visible notes
 * it skipped and `truncated`. There is no cursor: every run measures the same
 * first notes, and the notes after the cap are never measured. Each counted
 * note is decoded synchronously, so the cap is what keeps a large corpus from
 * stalling live requests on the same loop.
 *
 * Chunked comparison (`chunked`, counts only, never content):
 *
 *   - `compared` — the scan finished, so the primitive produced a comparison.
 *     `equal`, `different` and `failedAfterScan` partition it.
 *   - `equal` — the primitive says both decodes accepted the body and their
 *     canonical documents are identical.
 *   - `different` — the chunked side accepted and the comparison is not equal.
 *     `wholeRefused` is the subset where the whole side refused a body the
 *     chunked side accepted; the remainder (`different - wholeRefused`) is a
 *     divergence between two accepted documents. Both are parity faults.
 *   - `failedAfterScan` — the chunked side refused AFTER the scan finished.
 *     `refusedBoth` is the subset where the whole side refused with the same
 *     reason. The C2 early-exit gate (design §2/§6) is
 *     `failedAfterScan - refusedBoth`: every remaining note passed the scan and
 *     then refused for a reason the whole decode did not share, which a
 *     size-based early exit could have answered as `oversize` instead.
 *   - `retried` — the chunked side accepted only after a `mintText` retry,
 *     whether the retry was per block or whole document. It counts notes, not
 *     re-decoded blocks.
 *   - `scanRefused` — the scan itself refused before producing a span, so no
 *     comparison exists (the task's "skipped" note). Never counted as compared.
 *   - `notCompared` — the note was classified but had no decodable envelope to
 *     compare: locked, refused at the snapshot, unreadable, or the
 *     classification was deferred to the large-row route and the route had no
 *     slot. `compared`, `scanRefused` and `notCompared` partition `total`.
 *   - `spanTokens` — the span budget the chunked side was scheduled with.
 *
 * Cost: three decodes per compared note. The census classifies the note first
 * (inline, or in the worker above the row threshold), then
 * `compareChunkedProjection` decodes the same envelope whole and again chunked
 * (scan, one parse per range, fold, and a second fold when the retry fires).
 * That is four canonical-document fingerprints: each decode fingerprints its
 * document for the context baseline, and the comparison fingerprints both
 * accepted documents again. This all runs on the main thread except the
 * classification decode that a worker took; the owner accepted an
 * operator-triggered census at a quiet time for exactly that cost. Follow-up:
 * a `compareChunkedProjectionWith(document, ...)` variant that accepted the
 * already-decoded document would remove one of the three decodes; not built
 * here.
 *
 * Deploy-together: the `chunked` section is required by both the daemon's
 * serializer and the operator client's normalizer, and neither tolerates an
 * unknown key. A CLI and a daemon from different builds therefore fail the
 * command closed as `invalid_response` (exit 3) instead of printing a number
 * they cannot account for. This is acceptable because `nookctl` and the daemon
 * ship from one package; if a CLI may outlive its daemon, the census needs a
 * tolerated-absent section or a version gate, not a guess.
 *
 * Unknown is not empty, and undecided is not hidden: when the visibility
 * listing cannot be established, or a scoped call cannot decide the named note
 * (no hierarchy snapshot, or the note's metadata cannot be read), the census
 * throws `NotesEditCensusUnavailableError` (an unavailable outcome on the wire)
 * instead of reporting a zero or claiming the note does not exist.
 *
 * Read-only by construction:
 *   - the source methods are `listVisibleNotes`, the optional `isNoteVisible`
 *     (visibility only) and `readNoteSnapshot`;
 *   - the classifier is the same pure function `notes.get` uses;
 *   - no write adapter, operation store, pending marker or mutation is imported.
 */

import { Buffer } from "node:buffer";

import {
  compareChunkedProjection,
  nativeFailureClass,
  type ChunkedProjectionComparison,
  type NativeFailureClass,
  type NativeNoteBinding,
} from "../core/note-document-native.js";
import {
  NOTE_DOCUMENT_SERIALIZATION_STAGES,
  type NoteDocumentSerializationStage,
} from "../core/note-document.js";
import { CHUNKED_SPAN_TOKENS, NON_NEGOTIATED_ROW_BYTES } from "../core/size-limits.js";
import type { RpcNotesEditCensusResult } from "./rpc-protocol.js";
import {
  classifyPreparedNoteProjection,
  finishNoteProjection,
  prepareNoteProjection,
  type NoteProjectionClassification,
  type NoteProjectionOutcome,
} from "./note-content-projection.js";
import type {
  ProjectStoredContentInput,
  StoredContentProjection,
} from "./stored-content-projection.js";

const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const bufferByteLength = Buffer.byteLength;

/** Visible notes decoded by one corpus call; the rest are counted as skipped. */
export const MAX_EDIT_CENSUS_NOTES_PER_RUN = 500;

/**
 * The span budget the chunked comparison uses when the caller does not name one.
 *
 * The design names no span size: `N` is a node budget for scheduling, not a
 * token span, and the primitive's own default is one span for the whole body,
 * which would measure no boundary at all. A top-level block costs 3-10 tokens,
 * so 128 tokens splits an ordinary body every ~13-40 blocks: the design's
 * 240-block span probe gives about 14 spans, while a single-paragraph note stays
 * one span. That is enough to carry opaque ordinals, the text budget and block
 * records across a real boundary without paying a container rebuild at every
 * block as a budget of 1 would. It is a scheduling quantity, never a refusal:
 * any positive whole number of tokens is accepted, and the operator can
 * override it.
 */
export const DEFAULT_EDIT_CENSUS_SPAN_TOKENS = CHUNKED_SPAN_TOKENS;

/** The decode-refusal classes; the edit-refusal class is counted apart from them. */
type DecodeRefusalClass = Exclude<NativeFailureClass, "edit_refusal">;

export interface NotesEditCensusSource {
  /**
   * The visibility-filtered listing `notes.browse` uses; never the raw note
   * list. `undefined` means the filter could not be established.
   */
  readonly listVisibleNotes: () => Promise<ReadonlyArray<Readonly<{ id: string }>> | undefined>;
  /**
   * The read route's projector: the worker for a large row, inline otherwise.
   * Optional so a census can run without a worker, in which case every note is
   * classified on this thread exactly as before.
   */
  readonly projectStored?: (
    input: ProjectStoredContentInput,
  ) => Promise<StoredContentProjection | undefined>;
  /**
   * Visibility of ONE named note.
   *
   * The listing is not the whole corpus: a note `search` and `notes.get`
   * serve can be absent from it, and a scoped census that consulted only the
   * listing reported such a note as missing. `undefined` means unknown, which
   * is reported as unavailable rather than as a missing note.
   */
  readonly isNoteVisible?: (id: string) => Promise<boolean | undefined>;
  readonly readNoteSnapshot: (id: string) => Promise<unknown | undefined>;
  /**
   * The chunked-vs-whole comparison. Defaults to `compareChunkedProjection`;
   * a test may substitute one to pin the aggregation of an outcome the real
   * primitive cannot honestly produce (a divergence between two accepted
   * documents). Never supplied by the daemon.
   */
  readonly compareChunked?: (
    envelope: unknown,
    binding: NativeNoteBinding,
    options: { readonly spanTokens: number },
  ) => ChunkedProjectionComparison;
}

/** Visibility is unknown, so nothing was measured. Maps to `service_unavailable`. */
export class NotesEditCensusUnavailableError extends Error {
  constructor() {
    super("census unavailable");
    this.name = "NotesEditCensusUnavailableError";
  }
}

/** The synthetic response id charged while classifying: never wire-visible. */
const CENSUS_REQUEST_ID = "notes.edit-census";

export interface NotesEditCensus {
  /** Whole corpus, one count per note, optionally at a named span budget. */
  readonly corpus: (spanTokens?: number) => Promise<RpcNotesEditCensusResult>;
  /** One note, addressed by an already-resolved id; echoes only `handle`. */
  readonly note: (
    noteId: string,
    handle: string,
    spanTokens?: number,
  ) => Promise<RpcNotesEditCensusResult | undefined>;
}

type OutcomeCounts = Record<NoteProjectionOutcome, number>;

interface Accumulator {
  total: number;
  readonly reasons: Record<DecodeRefusalClass, number>;
  /**
   * Serializer refusals by the validator's closed code. Kept separate from
   * `reasons` on purpose: those partition *decode* refusals, and this field is
   * already published, so a stage is not folded into it after the fact.
   */
  readonly serializationRefusals: Record<string, number>;
  readonly serializationStages: Record<NoteDocumentSerializationStage, number>;
  /** Notes that decoded with preserved blocks and then fell back. */
  serializationFallbackWithPreserved: number;
  /** Never a decode failure and never preservable: counted on its own. */
  editRefusals: number;
  readonly projection: OutcomeCounts;
  preservedBlocks: number;
  preservedTaskLists: number;
  /** Counts only; see the module header for each field's definition. */
  readonly chunked: {
    spanTokens: number;
    compared: number;
    equal: number;
    different: number;
    /** Subset of `different`: the whole side refused, the chunked side accepted. */
    wholeRefused: number;
    failedAfterScan: number;
    refusedBoth: number;
    retried: number;
    scanRefused: number;
    notCompared: number;
  };
}

function emptyAccumulator(spanTokens: number): Accumulator {
  return {
    total: 0,
    reasons: { hostile: 0, uninterpretable: 0, limit: 0, unclassified: 0 },
    serializationRefusals: {},
    serializationStages: Object.fromEntries(
      NOTE_DOCUMENT_SERIALIZATION_STAGES.map((stage) => [stage, 0]),
    ) as Record<NoteDocumentSerializationStage, number>,
    serializationFallbackWithPreserved: 0,
    editRefusals: 0,
    projection: {
      strict: 0,
      strict_with_preserved_blocks: 0,
      opaque_heading_fallback: 0,
      serializer_fallback: 0,
      locked: 0,
      oversize: 0,
      unavailable: 0,
    },
    preservedBlocks: 0,
    preservedTaskLists: 0,
    chunked: {
      spanTokens,
      compared: 0,
      equal: 0,
      different: 0,
      wholeRefused: 0,
      failedAfterScan: 0,
      refusedBoth: 0,
      retried: 0,
      scanRefused: 0,
      notCompared: 0,
    },
  };
}

function ownRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  return value as Record<string, unknown>;
}

function ownField(record: Record<string, unknown>, key: string): unknown {
  try {
    const descriptor = objectGetOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    return descriptor.value;
  } catch {
    return undefined;
  }
}

function record(acc: Accumulator, classification: NoteProjectionClassification): void {
  acc.total += 1;
  acc.projection[classification.outcome] += 1;
  acc.preservedBlocks += classification.preservedBlocks;
  acc.preservedTaskLists += classification.preservedTaskLists;
  // Only a serializer fallback is a serializer refusal. A note whose refusal
  // then turned out to be over budget, or unreadable, keeps the reason but is
  // counted under `oversize` or `unavailable` — and counting it here as well
  // would make the client's own invariant (refusals are a subset of the
  // fallbacks) fail. The outcome check is therefore not redundant: the reason
  // survives into the oversize and unavailable outcomes.
  if (
    classification.outcome === "serializer_fallback" &&
    classification.serializationReason !== undefined
  ) {
    const code = classification.serializationReason;
    acc.serializationRefusals[code] = (acc.serializationRefusals[code] ?? 0) + 1;
    const stage = classification.serializationStage ?? "unclassified";
    acc.serializationStages[stage] += 1;
    if (classification.preservedBlocks > 0) acc.serializationFallbackWithPreserved += 1;
  }
  const reason = classification.reason;
  if (reason === undefined) return;
  const failureClass = nativeFailureClass(reason);
  if (failureClass === "edit_refusal") acc.editRefusals += 1;
  else acc.reasons[failureClass] += 1;
}

/** What one counted note produced: its bucket, and its comparison when it has an envelope. */
interface NoteMeasurement {
  readonly classification: NoteProjectionClassification;
  /**
   * Absent when there was no decodable envelope to compare: locked, refused at
   * the snapshot, unreadable, or the classification was deferred to the
   * large-row route and the route had no slot. Counted as `notCompared`.
   */
  readonly comparison?: ChunkedProjectionComparison;
}

async function classify(
  noteId: string,
  metadata: Record<string, unknown> | undefined,
  snapshot: unknown,
  requestId: string,
  projectStored: NotesEditCensusSource["projectStored"],
  compareChunked: NonNullable<NotesEditCensusSource["compareChunked"]>,
  spanTokens: number,
): Promise<NoteMeasurement> {
  const snapshotRecord = ownRecord(snapshot);
  if (snapshotRecord === undefined) {
    // The note was listed but its consistent pair could not be read. Mirror the
    // read path's "unavailable" category, with no refusal reason.
    return {
      classification: { outcome: "unavailable", preservedBlocks: 0, preservedTaskLists: 0 },
    };
  }
  const snapshotMetadata = ownRecord(ownField(snapshotRecord, "metadata")) ?? metadata ?? {};
  const input = {
    contentRefusal: ownField(snapshotRecord, "contentRefusal"),
    envelope: ownField(snapshotRecord, "content"),
    noteId,
    note: snapshotMetadata,
    requestId,
  };
  // Prepared once: the census needs the same envelope and binding the read path
  // would use, and a second read of `locked`/`revision` could disagree.
  const prepared = prepareNoteProjection(input);
  // The chunked comparison decodes the row twice in-process (whole +
  // chunked) plus fingerprints — seconds of main-thread work at the
  // 1 MiB read bound. Above the pre-step bound it is skipped and the
  // note counts as notCompared, exactly as a note the slot could not be
  // taken for does below. Classification still comes from the routed
  // worker projection on the production wiring.
  const overComparisonGate = (envelope: unknown): boolean => {
    const envelopeRecord = ownRecord(envelope);
    const storedDataValue =
      envelopeRecord === undefined ? undefined : ownField(envelopeRecord, "data");
    return (
      typeof storedDataValue === "string" &&
      bufferByteLength(storedDataValue, "utf8") > NON_NEGOTIATED_ROW_BYTES
    );
  };
  // Policy (locked, snapshot refusal) answers before any decode.
  if (prepared.kind !== "project") {
    return { classification: classifyPreparedNoteProjection(input, prepared) };
  }
  if (projectStored === undefined) {
    // No route: the census classifies and compares on this thread, as before.
    // (Not the production wiring — nookd always supplies the route — but
    // the comparison gate applies here too.)
    const classification = classifyPreparedNoteProjection(input, prepared);
    return {
      classification,
      ...(overComparisonGate(prepared.input.envelope)
        ? {}
        : {
            comparison: compareChunked(prepared.input.envelope, prepared.input.binding, {
              spanTokens,
            }),
          }),
    };
  }
  const projection = await projectStored(prepared.input);
  // The route answered nothing only when the slot could not be taken in time.
  // Decoding the row here instead would do exactly the main-thread work the slot
  // exists to prevent, so the note is reported the way any other note this census
  // could not classify is: unavailable, with no reason invented for it. The
  // comparison is skipped for the same reason: it would decode the row twice
  // in-process right at the moment the slot is saturated.
  if (projection === undefined) {
    return {
      classification: { outcome: "unavailable", preservedBlocks: 0, preservedTaskLists: 0 },
    };
  }
  return {
    classification: finishNoteProjection(input, projection),
    ...(overComparisonGate(prepared.input.envelope)
      ? {}
      : {
          comparison: compareChunked(prepared.input.envelope, prepared.input.binding, {
            spanTokens,
          }),
        }),
  };
}

/**
 * Fold one comparison into the counts. The buckets are disjoint:
 *   - an unfinished scan is `scanRefused` and is never `compared`;
 *   - a chunked refusal after the scan is `failedAfterScan` (the early-exit
 *     signal) and not `different`, so the two C2 gates stay independent;
 *   - `refusedBoth` is a sub-count of `failedAfterScan` where both sides gave
 *     the same reason, which is an agreement rather than a disagreement;
 *   - `retried` is a sub-count of the accepted notes, equal or not;
 *   - `wholeRefused` is a sub-count of `different`: the whole decode refused a
 *     body the chunked side accepted. The rest of `different` is a divergence
 *     between two accepted documents. Both are parity faults.
 */
function recordComparison(acc: Accumulator, comparison: ChunkedProjectionComparison): void {
  if (!comparison.scanned) {
    acc.chunked.scanRefused += 1;
    return;
  }
  acc.chunked.compared += 1;
  if (comparison.chunked !== undefined) {
    acc.chunked.failedAfterScan += 1;
    if (comparison.whole !== undefined && comparison.whole === comparison.chunked)
      acc.chunked.refusedBoth += 1;
    return;
  }
  if (comparison.retried) acc.chunked.retried += 1;
  if (comparison.equal) {
    acc.chunked.equal += 1;
    return;
  }
  acc.chunked.different += 1;
  if (comparison.whole !== undefined) acc.chunked.wholeRefused += 1;
}

function result(
  acc: Accumulator,
  handle: string | undefined,
  skipped: number,
): RpcNotesEditCensusResult {
  const projection = Object.freeze({
    strict: acc.projection.strict,
    strictWithPreservedBlocks: acc.projection.strict_with_preserved_blocks,
    opaqueHeadingFallback: acc.projection.opaque_heading_fallback,
    serializerFallback: acc.projection.serializer_fallback,
    locked: acc.projection.locked,
    oversize: acc.projection.oversize,
    unavailable: acc.projection.unavailable,
  });
  return Object.freeze({
    kind: "edit-census" as const,
    scope: handle === undefined ? ("corpus" as const) : ("note" as const),
    ...(handle === undefined ? {} : { note: handle }),
    total: acc.total,
    reasons: Object.freeze({ ...acc.reasons }),
    serializationRefusals: Object.freeze({ ...acc.serializationRefusals }),
    serializationStages: Object.freeze({ ...acc.serializationStages }),
    serializationFallbackWithPreserved: acc.serializationFallbackWithPreserved,
    editRefusals: acc.editRefusals,
    projection,
    preservedBlocks: acc.preservedBlocks,
    preservedTaskLists: acc.preservedTaskLists,
    chunked: Object.freeze({
      spanTokens: acc.chunked.spanTokens,
      compared: acc.chunked.compared,
      equal: acc.chunked.equal,
      different: acc.chunked.different,
      wholeRefused: acc.chunked.wholeRefused,
      failedAfterScan: acc.chunked.failedAfterScan,
      refusedBoth: acc.chunked.refusedBoth,
      retried: acc.chunked.retried,
      scanRefused: acc.chunked.scanRefused,
      notCompared: acc.chunked.notCompared,
    }),
    cap: MAX_EDIT_CENSUS_NOTES_PER_RUN,
    skipped,
    truncated: skipped > 0,
  });
}

export function createNotesEditCensus(source: NotesEditCensusSource): NotesEditCensus {
  const readSnapshot = source.readNoteSnapshot;
  const projectStored = source.projectStored;
  const listVisibleNotes = source.listVisibleNotes;
  const isNoteVisible = source.isNoteVisible;
  const compareChunked = source.compareChunked ?? compareChunkedProjection;

  /**
   * The span budget for one run. `undefined` takes the documented default; a
   * value that is not a positive whole number is the caller's mistake, not the
   * body's, so it raises before any note is read.
   */
  const spanBudget = (spanTokens: number | undefined): number => {
    if (spanTokens === undefined) return DEFAULT_EDIT_CENSUS_SPAN_TOKENS;
    if (!Number.isSafeInteger(spanTokens) || spanTokens <= 0)
      throw new RangeError("a census span budget must be a positive whole number of tokens");
    return spanTokens;
  };

  /**
   * The visible notes, as `[id, listed record]`; malformed entries are skipped.
   * Throws when visibility is unknown, so no snapshot is read and no zero is
   * reported for a corpus that was not measured.
   */
  const visibleNotes = async (): Promise<Array<[string, Record<string, unknown>]>> => {
    const listing = await listVisibleNotes();
    if (listing === undefined) throw new NotesEditCensusUnavailableError();
    const visible: Array<[string, Record<string, unknown>]> = [];
    for (const listed of listing) {
      const metadata = ownRecord(listed);
      const noteId = metadata === undefined ? undefined : ownField(metadata, "id");
      if (metadata !== undefined && typeof noteId === "string" && noteId.length > 0)
        visible.push([noteId, metadata]);
    }
    return visible;
  };

  return Object.freeze({
    corpus: async (requestedSpanTokens?: number): Promise<RpcNotesEditCensusResult> => {
      const spanTokens = spanBudget(requestedSpanTokens);
      const acc = emptyAccumulator(spanTokens);
      const visible = await visibleNotes();
      const counted = visible.slice(0, MAX_EDIT_CENSUS_NOTES_PER_RUN);
      for (const [noteId, metadata] of counted) {
        const snapshot = await readSnapshot(noteId);
        const measured = await classify(
          noteId,
          metadata,
          snapshot,
          CENSUS_REQUEST_ID,
          projectStored,
          compareChunked,
          spanTokens,
        );
        record(acc, measured.classification);
        if (measured.comparison === undefined) acc.chunked.notCompared += 1;
        else recordComparison(acc, measured.comparison);
      }
      return result(acc, undefined, visible.length - counted.length);
    },
    note: async (
      noteId: string,
      handle: string,
      requestedSpanTokens?: number,
    ): Promise<RpcNotesEditCensusResult | undefined> => {
      if (bufferByteLength(handle, "utf8") === 0) return undefined;
      const spanTokens = spanBudget(requestedSpanTokens);
      // A handle outlives the minting call; a note hidden since then is
      // indistinguishable from an unknown handle, and its snapshot is not read.
      if (isNoteVisible === undefined) {
        if (!(await visibleNotes()).some(([visibleId]) => visibleId === noteId)) return undefined;
      } else {
        const visible = await isNoteVisible(noteId);
        // Unknown visibility is not a hidden note: reporting "missing" would
        // assert something the census could not establish.
        if (visible === undefined) throw new NotesEditCensusUnavailableError();
        if (visible !== true) return undefined;
      }
      const snapshot = await readSnapshot(noteId);
      const snapshotRecord = ownRecord(snapshot);
      const metadata =
        snapshotRecord === undefined ? undefined : ownRecord(ownField(snapshotRecord, "metadata"));
      if (snapshotRecord === undefined && metadata === undefined) return undefined;
      const acc = emptyAccumulator(spanTokens);
      const measured = await classify(
        noteId,
        metadata ?? undefined,
        snapshot,
        CENSUS_REQUEST_ID,
        projectStored,
        compareChunked,
        spanTokens,
      );
      record(acc, measured.classification);
      if (measured.comparison === undefined) acc.chunked.notCompared += 1;
      else recordComparison(acc, measured.comparison);
      return result(acc, handle, 0);
    },
  });
}
