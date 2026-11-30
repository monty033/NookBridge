/**
 * The worker side of the stored-content projection.
 *
 * This file is an entry point, not a library: the host starts it as a
 * `worker_threads` Worker and talks to it over `parentPort`. It deliberately
 * imports nothing that reads configuration, the database, or the request, so a
 * job is exactly the three values `projectStoredContent` takes.
 *
 * The placeholder key is module state in `note-document-native.ts`, and a
 * worker's copy of a module starts empty. The host therefore passes the
 * *derived* 32-byte key in `workerData` — never the database key it came from —
 * and a handover that does not fit throws before the port is read, so the worker
 * dies rather than minting tokens with a random key the main thread would reject
 * as a projection defect. That death is reported as an ordinary `crash`: it is
 * the same categorical fact as any other, and the host does not try to tell them
 * apart.
 */

import { parentPort, workerData } from "node:worker_threads";

import { configureOpaquePlaceholderKeyBytes } from "../core/note-document-native.js";
import {
  projectStoredContent,
  type ProjectStoredContentInput,
  type StoredContentProjection,
} from "./stored-content-projection.js";

/** A job from the host. `id` echoes back so a late reply cannot match a newer job. */
export interface ProjectionWorkerJob {
  readonly id: number;
  readonly input: ProjectStoredContentInput;
}

export type ProjectionWorkerReply =
  | { readonly id: number; readonly ok: true; readonly projection: StoredContentProjection }
  | { readonly id: number; readonly ok: false };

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

port.on("message", (job: ProjectionWorkerJob) => {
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
