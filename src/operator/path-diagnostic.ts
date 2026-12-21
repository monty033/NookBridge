import { Buffer } from "node:buffer";

import { OperatorSocketClient } from "./operator-socket-client.js";
import type { RpcNotesPathDiagnosticResult } from "../service/rpc-protocol.js";
import { RPC_FRAME_BYTES } from "../core/size-limits.js";
import { readSafeOperatorEnvironment } from "./production-runtime.js";

export type PathDiagnosticReport = Readonly<Omit<RpcNotesPathDiagnosticResult, "kind">>;

export type PathDiagnosticRuntime = Readonly<{
  readonly pathDiagnostic: (path: string) => Promise<RpcNotesPathDiagnosticResult>;
}>;

const SOCKET_PATH = "/run/nookbridge/operator.sock";
const MAX_PATH_BYTES = RPC_FRAME_BYTES;

function unavailable(pathBytes: number): PathDiagnosticReport {
  return Object.freeze({
    pathBytes,
    title: "unavailable",
    notebook: "unavailable",
    directMembership: "unavailable",
    recursiveMembership: "unavailable",
    revision: "unavailable",
    contentType: "unavailable",
    htmlPrefix: "unavailable",
    simpleChecklist: "unavailable",
    taskList: "unavailable",
    literalMarkdown: "unavailable",
  });
}

export async function runPathDiagnostic(
  path: unknown,
  runtime: PathDiagnosticRuntime,
): Promise<PathDiagnosticReport> {
  if (typeof path !== "string") return unavailable(0);
  const pathBytes = Buffer.byteLength(path, "utf8");
  if (path.length === 0 || pathBytes > MAX_PATH_BYTES || hasControlCharacter(path)) {
    return unavailable(pathBytes);
  }
  try {
    const result = await runtime.pathDiagnostic(path);
    if (
      result.kind !== "path_diagnostic" ||
      result.pathBytes !== pathBytes ||
      !isTitle(result.title) ||
      !isStage(result.notebook) ||
      !isStage(result.directMembership) ||
      !isStage(result.recursiveMembership) ||
      !isRevision(result.revision) ||
      !isContentType(result.contentType) ||
      !isContentMarker(result.htmlPrefix) ||
      !isContentMarker(result.simpleChecklist) ||
      !isContentMarker(result.taskList) ||
      !isContentMarker(result.literalMarkdown)
    ) {
      return unavailable(pathBytes);
    }
    return Object.freeze({
      pathBytes,
      title: result.title,
      notebook: result.notebook,
      directMembership: result.directMembership,
      recursiveMembership: result.recursiveMembership,
      revision: result.revision,
      contentType: result.contentType,
      htmlPrefix: result.htmlPrefix,
      simpleChecklist: result.simpleChecklist,
      taskList: result.taskList,
      literalMarkdown: result.literalMarkdown,
    });
  } catch {
    return unavailable(pathBytes);
  }
}

export function formatPathDiagnostic(report: PathDiagnosticReport): string {
  return JSON.stringify(report);
}

export async function createProductionPathDiagnosticRuntime(
  environment: Readonly<Record<string, string | undefined>>,
): Promise<Readonly<{ runtime: PathDiagnosticRuntime; cleanup: () => void }>> {
  readSafeOperatorEnvironment(environment);
  const client = new OperatorSocketClient({ socketPath: SOCKET_PATH });
  return {
    runtime: Object.freeze({
      pathDiagnostic: async (path: string): Promise<RpcNotesPathDiagnosticResult> => {
        const response = await client.request("notes.path_diagnostic", { path });
        if (!response.ok) throw new Error("diagnostic response unavailable");
        const result = response.result;
        if (result.kind !== "path_diagnostic") throw new Error("diagnostic response unavailable");
        return result;
      },
    }),
    cleanup: () => undefined,
  };
}

function isTitle(value: unknown): value is PathDiagnosticReport["title"] {
  return value === "none" || value === "one" || value === "multiple" || value === "unavailable";
}

function isStage(value: unknown): value is PathDiagnosticReport["notebook"] {
  return (
    value === "present" ||
    value === "absent" ||
    value === "unavailable" ||
    value === "not_applicable"
  );
}

function isRevision(value: unknown): value is PathDiagnosticReport["revision"] {
  return (
    value === "valid" ||
    value === "invalid" ||
    value === "unavailable" ||
    value === "not_applicable"
  );
}

function isContentType(value: unknown): value is "tiptap" | "other" | "unavailable" {
  return value === "tiptap" || value === "other" || value === "unavailable";
}

function isContentMarker(value: unknown): value is "present" | "absent" | "unavailable" {
  return value === "present" || value === "absent" || value === "unavailable";
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
