/**
 * The worker side of the stored-content projection.
 *
 * This file is an entry point, not a library: the host starts it as a
 * `worker_threads` Worker and talks to it over `parentPort`. It deliberately
 * imports nothing that reads configuration, the database, or the request, so a
 * job is exactly the values its handler takes.
 *
 * The placeholder key is module state in `note-document-native.ts`, and a
 * worker's copy of a module starts empty. The host therefore passes the
 * *derived* 32-byte key in `workerData` — never the database key it came from —
 * and a handover that does not fit throws before the port is read, so the worker
 * dies rather than minting tokens with a random key the main thread would reject
 * as a projection defect. That death is reported as an ordinary `crash`: it is
 * the same categorical fact as any other, and the host does not try to tell them
 * apart.
 *
 * Three job kinds share the port. The project job is the original shape
 * (`{id, input}`) and stays exactly that, so a host that has not been updated
 * still talks to this worker. The chunked read adds `scan` and `span` jobs,
 * which name their kind; a span job carries only its own bytes.
 */

import { parentPort, workerData } from "node:worker_threads";

import {
  configureOpaquePlaceholderKeyBytes,
  type NativeFailureReason,
  type NativeFoldRecord,
  type NativeSpan,
  type NativeSpanScanResult,
} from "../core/note-document-native.js";
import type {
  NoteDocumentErrorCode,
  NoteDocumentSerializationStage,
} from "../core/note-document.js";
import { runScanJob, runSpanJob } from "./projection-worker-jobs.js";
import {
  projectStoredContent,
  type ProjectStoredContentInput,
  type StoredContentBinding,
  type StoredContentProjection,
} from "./stored-content-projection.js";

/** A project job from the host. `id` echoes back so a late reply cannot match a newer job. */
export interface ProjectionWorkerJob {
  readonly id: number;
  readonly input: ProjectStoredContentInput;
}

export type ProjectionWorkerReply =
  | { readonly id: number; readonly ok: true; readonly projection: StoredContentProjection }
  | { readonly id: number; readonly ok: false };

/** A chunked read's first job: the row, sent once, cut into spans. */
export interface ScanJobInput {
  readonly envelope: unknown;
  readonly binding: StoredContentBinding;
  /** Scan budget in tokens. Zero means one span, as in `scanNativeSpans`. */
  readonly spanTokens: number;
  readonly stepTokens?: number;
}

/**
 * One span: the container's opening tag plus exactly this span's bytes, with
 * `span` rebased to that buffer. Never the whole body. `fold` is the carried
 * record, plain data that `postMessage` clones.
 */
export interface SpanJobInput {
  readonly body: string;
  readonly binding: StoredContentBinding;
  /** Extent of the container's opening tag inside `body`, or undefined. */
  readonly container: { readonly start: number; readonly openEnd: number } | undefined;
  /** `start`/`end` are rebased to `body`; `tokens` and `count` are the scan's. */
  readonly span: NativeSpan;
  readonly fold: NativeFoldRecord;
}

export interface ScanJobReply {
  readonly kind: "scan";
  readonly id: number;
  readonly ok: true;
  readonly scan: NativeSpanScanResult;
}

export interface SpanJobReply {
  readonly kind: "span";
  readonly id: number;
  readonly ok: true;
  /**
   * The span's Markdown body, owning exactly its bytes. Posted in the transfer
   * list, so this view is detached on this side.
   */
  readonly markdown: Uint8Array | undefined;
  readonly record: NativeFoldRecord;
  /** This range's own tolerated fault, not the accumulated record's. */
  readonly deferred: NativeFailureReason | undefined;
  /** Present exactly when `markdown` is undefined: the strict serializer's code. */
  readonly serializationReason?: NoteDocumentErrorCode | "unclassified";
  readonly serializationStage?: NoteDocumentSerializationStage;
}

export interface JobRefusalReply {
  readonly kind: "scan" | "span";
  readonly id: number;
  readonly ok: false;
  /** Present for the decoder's own refusal; absent for an unexpected throw. */
  readonly reason?: NativeFailureReason;
}

export type IncomingProjectionWorkerJob =
  | ProjectionWorkerJob
  | { readonly kind: "scan"; readonly id: number; readonly input: ScanJobInput }
  | { readonly kind: "span"; readonly id: number; readonly input: SpanJobInput };

export interface ProjectionWorkerData {
  /** The derived 32-byte placeholder key. Copied by the setter. */
  readonly placeholderKeyBytes: Uint8Array;
}

const port = parentPort;
if (port === null) {
  throw new Error("projection worker entry must run as a worker thread");
}

// A bad handover is a transport defect. Throwing here ends the worker, which the
// host reports as a crash, rather than letting it answer with tokens the main
// thread cannot validate.
configureOpaquePlaceholderKeyBytes((workerData as ProjectionWorkerData).placeholderKeyBytes);

port.on("message", (job: IncomingProjectionWorkerJob) => {
  if ("kind" in job) {
    if (job.kind === "scan") {
      port.postMessage(runScanJob(job.id, job.input).reply);
    } else if (job.kind === "span") {
      const { reply, transfer } = runSpanJob(job.id, job.input);
      port.postMessage(reply, transfer);
    }
    // An unknown kind is not a job this worker knows: answering it as a project
    // job would decode whatever its `input` happened to look like.
    return;
  }
  let reply: ProjectionWorkerReply;
  try {
    reply = { id: job.id, ok: true, projection: projectStoredContent(job.input) };
  } catch {
    // The projection answers rather than throws for every case it knows about;
    // a throw that reaches here is outside that contract, and the host treats it
    // as an unusable answer for this job only.
    reply = { id: job.id, ok: false };
  }
  port.postMessage(reply);
});
