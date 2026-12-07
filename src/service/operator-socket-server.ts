import { Buffer } from "node:buffer";
import { chmodSync } from "node:fs";
import { lstat, unlink } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";

import {
  parseRpcFrame,
  serializeRpcResponse,
  type RpcAnyResponseEnvelope,
  type RpcRequest,
  RPC_ERROR_MESSAGES,
} from "./rpc-protocol.js";
import { isOperatorTransportMethod, type OperatorTransportMethod } from "./operator-methods.js";
import type { OperatorPeer } from "./operator-server.js";
import type { OperatorRefusalSink } from "./operator-refusal.js";
import { UNATTRIBUTED_METHOD, classifyOperatorError } from "./operator-refusal.js";
import type { OperatorPolicyDecision } from "./operator-policy.js";
import { defaultPeerCredentialHelperPath, resolvePeerAsync } from "./peer-credentials.js";
import { OPERATOR_FRAME_BYTES } from "../core/size-limits.js";

const FRAME_PREFIX_BYTES = 4;
const MAX_FRAME_BYTES = OPERATOR_FRAME_BYTES;
/** The mode the operator socket is created with unless a caller asks for 0o770. */
export const DEFAULT_OPERATOR_SOCKET_MODE = 0o660;
export const ACCEPTED_OPERATOR_SOCKET_MODES: ReadonlyArray<number> = [
  DEFAULT_OPERATOR_SOCKET_MODE,
  0o770,
];
const DEFAULT_MAX_CONNECTIONS = 64;
const DEFAULT_IDLE_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_CONNECTION_LIFETIME_MS = 60_000;
const SOCKET_ROOT = "/run/nookbridge";

/**
 * Conservative maximum byte length for a Unix socket path.
 *
 * Chosen below the `sun_path` limits of common platforms rather than equal to
 * any one of them: macOS allows 104 bytes including the terminator, and the
 * Linux kernel accepts 108, but on this host a 109-byte path silently binds
 * without creating a socket file, so the guard must sit below that edge.
 */
export const UNIX_SOCKET_PATH_MAX_BYTES = 103;

export type OperatorSocketPeerResolver = (
  socket: net.Socket,
  signal: AbortSignal,
) => OperatorPeer | undefined | Promise<OperatorPeer | undefined>;
export type OperatorSocketAuthorization = (
  method: OperatorTransportMethod,
  peer: OperatorPeer,
  request?: RpcRequest,
) => OperatorPolicyDecision | Promise<OperatorPolicyDecision>;
export type OperatorSocketHandler = (
  request: RpcRequest,
  peer: OperatorPeer,
) => Promise<RpcAnyResponseEnvelope>;

export type StartOperatorSocketServerOptions = Readonly<{
  socketPath: string;
  /** Test-only root override; production callers must omit this. */
  socketPathRoot?: string;
  resolvePeer?: OperatorSocketPeerResolver;
  /** Absolute helper path; defaults to the packaged Linux peer-credential helper. */
  peerCredentialHelperPath?: string;
  authorize: OperatorSocketAuthorization;
  handle: OperatorSocketHandler;
  /**
   * Records why a refusal happened. Optional: without it the endpoint behaves
   * exactly as before, so an embedder that does not want the log keeps it off.
   */
  refusalLog?: OperatorRefusalSink;
  socketMode?: number;
  maxConnections?: number;
  idleTimeoutMs?: number;
  maxConnectionLifetimeMs?: number;
}>;

export type OperatorSocketServerHandle = Readonly<{
  socketPath: string;
  close: () => Promise<void>;
}>;

/**
 * Bind the daemon-owned operator endpoint. Node versions without a native
 * peer-credential accessor fail closed; production must provide a resolver
 * backed by SO_PEERCRED rather than falling back to socket reachability.
 */
export async function startOperatorSocketServer(
  options: StartOperatorSocketServerOptions,
): Promise<OperatorSocketServerHandle> {
  const socketPath = validateSocketPath(options.socketPath, options.socketPathRoot);
  const socketMode = validateSocketMode(options.socketMode ?? DEFAULT_OPERATOR_SOCKET_MODE);
  const maxConnections = validateConnectionLimit(
    options.maxConnections ?? DEFAULT_MAX_CONNECTIONS,
    1_024,
  );
  const idleTimeoutMs = validateConnectionLimit(
    options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    3_600_000,
  );
  const maxConnectionLifetimeMs = validateConnectionLimit(
    options.maxConnectionLifetimeMs ?? DEFAULT_MAX_CONNECTION_LIFETIME_MS,
    3_600_000,
  );
  if (typeof options.authorize !== "function" || typeof options.handle !== "function")
    throw new Error("operator socket configuration is invalid");
  if (await exists(socketPath)) throw new Error("operator socket path is occupied");

  const helperPath = options.peerCredentialHelperPath ?? defaultPeerCredentialHelperPath();
  const resolvePeer: OperatorSocketPeerResolver =
    options.resolvePeer ?? ((socket, signal) => resolvePeerAsync(socket, { helperPath, signal }));
  let owned = false;
  const sockets = new Set<net.Socket>();
  // A connection that has not produced a request yet. Only these may be
  // dropped at shutdown; one whose handler is running is left to finish so a
  // mutation is never cut off while its backing resources are being closed.
  const idleSockets = new Set<net.Socket>();
  // Requests that have been taken but whose handler has not settled. Shutdown
  // waits for these: a socket destroyed by the lifetime cap must not let
  // cleanup start while the handler is still running.
  const inFlight = new Set<Promise<void>>();
  const server = net.createServer((socket) => {
    if (sockets.size >= maxConnections) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    idleSockets.add(socket);
    socket.setTimeout(idleTimeoutMs, () => socket.destroy());
    const lifetimeTimer = setTimeout(() => socket.destroy(), maxConnectionLifetimeMs);
    socket.once("close", () => {
      sockets.delete(socket);
      idleSockets.delete(socket);
      clearTimeout(lifetimeTimer);
    });
    // Resolution is asynchronous so a slow helper never blocks the event loop,
    // and it is aborted if the client leaves first.
    const controller = new AbortController();
    socket.once("close", () => controller.abort());
    let lookup: Promise<OperatorPeer | undefined>;
    try {
      lookup = Promise.resolve(resolvePeer(socket, controller.signal));
    } catch {
      lookup = Promise.resolve(undefined);
    }
    const peerLookup = lookup.catch(() => undefined);
    // An unresolved peer is dropped as soon as that is known, as before.
    void peerLookup.then((peer) => {
      if (peer === undefined) {
        // The connection closes either way; the record is written only when the
        // caller is still there to have been refused. A client that already
        // left, and the idle sockets shutdown drops, are not refusals.
        if (socket.readyState === "open") {
          recordRefusal(options.refusalLog, {
            method: UNATTRIBUTED_METHOD,
            code: "no_reply",
            source: "peer_unresolved",
            errorClass: "other",
          });
        }
        socket.destroy();
      }
    });
    serveOneRequest(
      socket,
      peerLookup,
      options.authorize,
      options.handle,
      () => idleSockets.delete(socket),
      (work) => {
        inFlight.add(work);
        void work.finally(() => inFlight.delete(work));
      },
      options.refusalLog,
    );
  });

  try {
    await listen(server, socketPath, socketMode);
    const bound = await lstat(socketPath);
    if (!bound.isSocket()) throw new Error("operator socket was not created");
    owned = true;
  } catch (error) {
    server.close();
    if (owned) await unlink(socketPath).catch(() => undefined);
    throw error;
  }

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closePromise ??= (async () => {
      // A connection still waiting for a request would hold shutdown until
      // its lifetime timer fired, so drop those. A connection with a request
      // in flight is left alone: cutting it off would abandon a mutation
      // midway through the cleanups that follow.
      for (const socket of idleSockets) socket.destroy();
      await new Promise<void>((closed) => server.close(() => closed()));
      // The lifetime cap can destroy the socket under a handler that is
      // still running, so socket closure alone does not prove the work is
      // done. Wait for the handlers themselves before reporting closed.
      await Promise.allSettled([...inFlight]);
      await unlink(socketPath).catch(() => undefined);
    })();
    return closePromise;
  };
  return Object.freeze({ socketPath, close });
}

function serveOneRequest(
  socket: net.Socket,
  peerLookup: Promise<OperatorPeer | undefined>,
  authorize: OperatorSocketAuthorization,
  handle: OperatorSocketHandler,
  onRequestTaken: () => void,
  trackWork: (work: Promise<void>) => void,
  refusalLog?: OperatorRefusalSink,
): void {
  let pending = Buffer.alloc(0);
  // Set when the first frame is taken, not when its dispatch ends: the
  // connection serves exactly one request, however the client pipelines.
  let completed = false;
  socket.on("data", (chunk: Buffer) => {
    // Anything after the first frame is ignored; the one request in flight is
    // still answered.
    if (completed) return;
    if (pending.length + chunk.length > MAX_FRAME_BYTES) {
      recordRefusal(refusalLog, {
        method: UNATTRIBUTED_METHOD,
        code: "no_reply",
        source: "unparseable",
        errorClass: "other",
      });
      socket.destroy();
      return;
    }
    pending = Buffer.concat([pending, chunk]);
    if (pending.length < FRAME_PREFIX_BYTES) return;
    const declared = pending.readUInt32BE(0);
    if (declared === 0 || declared > MAX_FRAME_BYTES - FRAME_PREFIX_BYTES) {
      recordRefusal(refusalLog, {
        method: UNATTRIBUTED_METHOD,
        code: "no_reply",
        source: "unparseable",
        errorClass: "other",
      });
      socket.destroy();
      return;
    }
    const frameLength = FRAME_PREFIX_BYTES + declared;
    if (pending.length < frameLength) return;
    const frame = pending.subarray(0, frameLength);
    pending = Buffer.alloc(0);
    completed = true;
    onRequestTaken();
    // The idle window guards a connection that has not produced a request. Once
    // a frame is taken, only the lifetime cap bounds the handler's run time, so
    // a slow sync or upload is not mistaken for an idle peer.
    socket.setTimeout(0);
    trackWork(
      peerLookup
        .then(async (peer) => {
          if (peer === undefined) return;
          await dispatchFrame(socket, frame, peer, authorize, handle, refusalLog);
        })
        .finally(() => socket.end()),
    );
  });
  socket.on("error", () => undefined);
}

/** Write one refusal record, where a broken logger cannot change the reply. */
function recordRefusal(
  refusalLog: OperatorRefusalSink | undefined,
  refusal: Parameters<OperatorRefusalSink>[0],
): void {
  try {
    refusalLog?.(refusal);
  } catch {
    // A diagnostic must not change what the caller receives.
  }
}

async function dispatchFrame(
  socket: net.Socket,
  frame: Buffer,
  peer: OperatorPeer,
  authorize: OperatorSocketAuthorization,
  handle: OperatorSocketHandler,
  refusalLog?: OperatorRefusalSink,
): Promise<void> {
  let request: RpcRequest;
  try {
    request = parseRpcFrame(frame);
  } catch (error) {
    // The connection dies with no reply, so a malformed frame used to look from
    // the client side exactly like a daemon that had stopped answering. The
    // method and params are the caller's text and are not recorded.
    recordRefusal(refusalLog, {
      method: UNATTRIBUTED_METHOD,
      code: "no_reply",
      source: "unparseable",
      errorClass: classifyOperatorError(error).errorClass,
    });
    socket.destroy();
    return;
  }
  if (!isOperatorTransportMethod(request.method)) {
    recordRefusal(refusalLog, {
      method: UNATTRIBUTED_METHOD,
      code: "no_reply",
      source: "not_operator_method",
      errorClass: "other",
    });
    socket.destroy();
    return;
  }
  let decision: OperatorPolicyDecision;
  try {
    decision = await authorize(request.method, peer, request);
  } catch (error) {
    // The socket dies without a reply, so without this line the only trace of
    // an authorization failure is a client that saw the connection close.
    recordRefusal(refusalLog, {
      method: request.method,
      source: "authorize_threw",
      code: "no_reply",
      errorClass: classifyOperatorError(error).errorClass,
    });
    socket.destroy();
    return;
  }
  if (decision.allowed !== true) {
    // The policy's categorical reason is the code the operator receives, so a
    // lock refusal stays distinguishable from a permission problem.
    // The fixed strings live in the protocol's one table. Copying them here is
    // how a refusal becomes unserialisable: the serializer checks the message
    // against that table and a mismatch turns an answer into a dropped
    // connection.
    const message =
      decision.reason === "vault_locked"
        ? RPC_ERROR_MESSAGES.vault_locked
        : RPC_ERROR_MESSAGES.permission_denied;
    await writeResponse(
      socket,
      { id: request.id, ok: false, error: { code: decision.reason, message } },
      refusalLog,
      request.method,
    );
    return;
  }
  try {
    const response = await handle(request, peer);
    await writeResponse(socket, response, refusalLog, request.method);
  } catch (error) {
    // The handler is not supposed to throw — it returns envelopes — so a throw
    // here is a defect being hidden behind the same code as a missing runtime.
    recordRefusal(refusalLog, {
      method: request.method,
      code: "service_unavailable",
      source: "uncaught_throw",
      errorClass: classifyOperatorError(error).errorClass,
    });
    await writeResponse(
      socket,
      {
        id: request.id,
        ok: false,
        error: { code: "service_unavailable", message: RPC_ERROR_MESSAGES.service_unavailable },
      },
      refusalLog,
      request.method,
    );
  }
}

async function writeResponse(
  socket: net.Socket,
  response: RpcAnyResponseEnvelope,
  refusalLog?: OperatorRefusalSink,
  method?: string,
): Promise<void> {
  let frame: Uint8Array;
  try {
    frame = serializeRpcResponse(response);
  } catch (error) {
    if (method !== undefined) {
      try {
        refusalLog?.({
          method,
          code: "no_reply",
          source: "serialize_failed",
          errorClass: classifyOperatorError(error).errorClass,
        });
      } catch {
        // A diagnostic must not change what the caller receives.
      }
    }
    socket.destroy();
    return;
  }
  await new Promise<void>((resolve) => {
    socket.write(frame, () => resolve());
  });
}

function validateSocketPath(value: string, testRoot?: string): string {
  const root = testRoot ?? SOCKET_ROOT;
  if (testRoot !== undefined && process.env.NODE_ENV !== "test")
    throw new Error("operator socket test root is unavailable");
  if (
    typeof value !== "string" ||
    !path.isAbsolute(value) ||
    path.resolve(value) !== value ||
    !path.isAbsolute(root) ||
    path.resolve(root) !== root ||
    !value.startsWith(`${root}/`)
  )
    throw new Error("operator socket path is invalid");
  if (Buffer.byteLength(value) > UNIX_SOCKET_PATH_MAX_BYTES)
    throw new Error("operator socket path is too long");
  return value;
}

/** Returns `value` when the operator socket accepts it, and throws otherwise. */
export function validateSocketMode(value: number): number {
  if (!ACCEPTED_OPERATOR_SOCKET_MODES.includes(value))
    throw new Error("operator socket mode is invalid");
  return value;
}

function validateConnectionLimit(value: number, maximum: number): number {
  if (!Number.isInteger(value) || value <= 0 || value > maximum)
    throw new Error("operator socket connection limit is invalid");
  return value;
}

async function exists(value: string): Promise<boolean> {
  try {
    await lstat(value);
    return true;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")
      return false;
    throw error;
  }
}

async function listen(server: net.Server, socketPath: string, socketMode: number): Promise<void> {
  const previousUmask = process.umask(0o777 ^ socketMode);
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (): void => reject(new Error("operator socket bind failed"));
      server.once("error", onError);
      server.once("listening", () => {
        server.removeListener("error", onError);
        try {
          chmodSync(socketPath, socketMode);
          resolve();
        } catch {
          reject(new Error("operator socket permission setup failed"));
        }
      });
      server.listen(socketPath);
    });
  } finally {
    process.umask(previousUmask);
  }
}
