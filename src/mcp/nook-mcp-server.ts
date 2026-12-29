/**
 * Stage 6 — `nook-mcp` MCP proxy server factory.
 *
 * This module builds the closed MCP server surface the proxy
 * exposes to Hermes. It is intentionally the *only* module in the
 * `src/mcp/` tree that imports `@modelcontextprotocol/sdk`. It is
 * the only module that registers tools, resources, or prompts,
 * the only module that knows how tool calls are translated to the
 *     four allowlisted read-only RPC methods and three bounded write methods.
 *
 * Hard rules (Stage 6 slice):
 *
 *   - Exactly seven tools are registered: the four bounded read-only search,
 *     status, notebook-listing, and note-metadata tools plus create, append,
 *     and update. No delete tool exists.
 *   - The search tool input schema is a fixed JSON Schema for
 *     `{ query: string, limit?: number }`. `limit` is optional;
 *     the proxy applies it to the title-only result set, keeping
 *     the daemon's order. The Stage 5 RPC contract remains
 *     `{ query }` and is unchanged in this slice.
 *   - The tool callback validates the input shape and bounds
 *     BEFORE invoking the socket client. A hostile or empty
 *     query never reaches the daemon.
 *   - The closed categorical MCP error vocabulary
 *     ({@link NookMcpErrorCode}) is the only failure surface.
 *     Note IDs, note bodies, paths, socket errors, errno
 *     strings, and `cause` chains never cross the boundary.
 *   - The factory takes a {@link NookdSocketClient} as a
 *     dependency so tests can inject a fake without ever
 *     opening a real socket.
 */

import { Buffer } from "node:buffer";
import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, Tool, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { parseExactNotePath } from "../service/exact-note-path-resolver.js";
import {} from "../service/rpc-protocol.js";
import { toMcpErrorResult, type NookMcpErrorCode } from "./errors.js";
import { NookdSocketClient, type NookdSocketFailure } from "./socket-client.js";
import { NoteReadService, type NoteReadAnswer } from "./note-read-service.js";
import {
  MCP_QUERY_BYTES,
  RPC_FRAME_BYTES,
  RPC_IDENTIFIER_BYTES,
  RPC_TITLE_BYTES,
  WRITE_TRANSPORT_BYTES,
} from "../core/size-limits.js";
import {
  NOTESNOOK_LIST_KINDS,
  type NotesnookListKind,
} from "../core/notesnook-write-list-intent.js";
import { isNotesnookSyncWarning, SYNC_WARNING_MESSAGE } from "../core/sync-row-bytes.js";

export { NookMcpServerError, nookMcpServiceUnavailableResult } from "./errors.js";

// -----------------------------------------------------------------------
// Version constant — kept in one place so package.json and the SDK
// announcement stay in sync. Declared before the public constants that
// are commonly copied into other modules.
// -----------------------------------------------------------------------

const NOOK_MCP_VERSION = "0.0.0-stage.6" as const;

// -----------------------------------------------------------------------
// Public constants — frozen names that downstream code may import.
// -----------------------------------------------------------------------

/** The original search tool name. Frozen: do NOT change without a
 *  decision-record amendment. */
export const NOOK_MCP_ALLOWED_TOOL_NAME = "notesnook_search_notes" as const;
export const NOOK_MCP_STATUS_TOOL_NAME = "notesnook_status" as const;
export const NOOK_MCP_LIST_NOTEBOOKS_TOOL_NAME = "notesnook_list_notebooks" as const;
export const NOOK_MCP_GET_NOTE_TOOL_NAME = "notesnook_get_note" as const;
export const NOOK_MCP_CREATE_NOTE_TOOL_NAME = "notesnook_create_note" as const;
export const NOOK_MCP_APPEND_NOTE_TOOL_NAME = "notesnook_append_note" as const;
export const NOOK_MCP_UPDATE_NOTE_TOOL_NAME = "notesnook_update_note" as const;
export const NOOK_MCP_DELETE_NOTE_TOOL_NAME = "notesnook_delete_note" as const;
export const NOOK_MCP_SYNC_TOOL_NAME = "notesnook_sync" as const;

/** The exhaustive allowlist of valid tool names. The factory
 *  enforces this at registration time so a future contributor
 *  who adds a second `registerTool` call will fail loudly. */
export const NOOK_MCP_ALLOWED_TOOL_NAMES: ReadonlyArray<string> = Object.freeze([
  NOOK_MCP_ALLOWED_TOOL_NAME,
  NOOK_MCP_STATUS_TOOL_NAME,
  NOOK_MCP_LIST_NOTEBOOKS_TOOL_NAME,
  NOOK_MCP_GET_NOTE_TOOL_NAME,
  NOOK_MCP_CREATE_NOTE_TOOL_NAME,
  NOOK_MCP_APPEND_NOTE_TOOL_NAME,
  NOOK_MCP_UPDATE_NOTE_TOOL_NAME,
  NOOK_MCP_DELETE_NOTE_TOOL_NAME,
  NOOK_MCP_SYNC_TOOL_NAME,
]);

/**
 * Names that MUST NEVER appear as tool names in this slice.
 * Captured here so the static-guard test can compare against a
 * single source of truth rather than a hand-edited list.
 */
export const FORBIDDEN_TOOL_NAMES: ReadonlyArray<string> = Object.freeze([
  "notesnook_list_notes",
  "notesnook_full_sync",
  "notesnook_send_sync",
  "notesnook_unlock_vault",
  "notesnook_auth_login",
  "notesnook_call",
  "notesnook_eval",
]);

/**
 * Maximum query byte budget. Mirrors
 * `STAGE5_RPC_LIMITS.maxQueryBytes` so the MCP layer cannot
 * accept a query that the underlying RPC would reject.
 */
export const NOOK_MCP_MAX_QUERY_BYTES = MCP_QUERY_BYTES;
// Owner ruling (unbounded writes): the MCP surface imposes no note-size limit
// of its own. These are the write transport ceiling, not content rules; the
// daemon's frame and body bounds are the only wire limits.
export const NOOK_MCP_MAX_CONTENT_BYTES = WRITE_TRANSPORT_BYTES;
/** The read selector's title bound: unchanged by the write ruling. */
export const NOOK_MCP_MAX_TITLE_BYTES = RPC_TITLE_BYTES;
/**
 * The write title bound: the single frame that carries it.
 *
 * A title never uses the declared-body path (only content and
 * markdownFragment do), so the 64 KiB RPC frame is the real maximum. This is
 * framing, not a title rule: no smaller title limit exists.
 */
export const NOOK_MCP_MAX_WRITE_TITLE_BYTES = RPC_FRAME_BYTES;
export const NOOK_MCP_MAX_IDENTIFIER_BYTES = RPC_IDENTIFIER_BYTES;
export const NOOK_MCP_MAX_TAGS = 16;
export const NOOK_MCP_MAX_REVISION_BYTES = 36;
export const NOOK_MCP_MAX_NOTE_PATH_BYTES = 512;

/** Maximum `limit` we will ever accept.  The proxy applies the
 *  bound to the title-only result set itself; the underlying RPC
 *  stays `{ query }`. */
export const NOOK_MCP_MAX_LIMIT = 64;

function isSafeIdentifier(value: string): boolean {
  if (value.length === 0) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const allowed =
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      code === 0x2d ||
      code === 0x5f;
    if (!allowed) return false;
  }
  return true;
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if ((code >= 0 && code <= 0x1f) || code === 0x7f) return true;
  }
  return false;
}

/**
 * Markdown fragments must permit structural whitespace — line breaks
 * separate blocks and tabs indent code — while still rejecting every
 * other ASCII control byte.  The pinned codec re-tokenises the
 * fragment, so a permissive boundary here does not weaken the
 * stored-content validator.  Used only by the append tool input
 * gate; titles, queries, and identifiers keep the strict check.
 */
function isAppendableMarkdown(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0) return false;
  if (value.length > NOOK_MCP_MAX_CONTENT_BYTES) return false;
  if (Buffer.byteLength(value, "utf8") > NOOK_MCP_MAX_CONTENT_BYTES) return false;
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

// -----------------------------------------------------------------------
// Tool definitions.
// -----------------------------------------------------------------------

const SEARCH_TOOL_ANNOTATIONS: ToolAnnotations = Object.freeze({
  title: "Search notes",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const SEARCH_TOOL_DESCRIPTION =
  "Search notes via the local nookd service. " +
  "The query also matches note bodies, so search is only available where reading notes is allowed. " +
  "Returns title-only hits; note IDs, bodies, and notebook IDs are intentionally not exposed.";

/** Static tool descriptor returned by the factory so tests can
 *  introspect the registered surface without standing up an MCP
 *  transport. */
const SEARCH_TOOL_DEFINITION = Object.freeze({
  name: NOOK_MCP_ALLOWED_TOOL_NAME,
  description: SEARCH_TOOL_DESCRIPTION,
  inputSchema: Object.freeze({
    type: "object",
    properties: Object.freeze({
      query: Object.freeze({
        type: "string",
        description:
          "Search query string. Must be non-empty after trimming and within the published byte budget.",
        minLength: 1,
        maxLength: NOOK_MCP_MAX_QUERY_BYTES,
      }),
      limit: Object.freeze({
        type: "integer",
        description:
          "Optional upper bound on the number of returned titles. " +
          "Applied by the proxy in the daemon's order; the query is sent unchanged.",
        minimum: 1,
        maximum: NOOK_MCP_MAX_LIMIT,
      }),
    }),
    required: Object.freeze(["query"]),
    additionalProperties: false,
  }),
  annotations: SEARCH_TOOL_ANNOTATIONS,
}) as unknown as Tool;

const EMPTY_INPUT_SCHEMA = Object.freeze({
  type: "object",
  properties: Object.freeze({}),
  required: Object.freeze([]),
  additionalProperties: false,
});

const STATUS_TOOL_DEFINITION = Object.freeze({
  name: NOOK_MCP_STATUS_TOOL_NAME,
  description:
    "Return sync status without exposing credentials, paths, or note content. hasUnsyncedChanges=false does NOT mean nothing is stranded: conflicted notes are excluded from it, so read conflictedCount (a count only) for those. conflictedCount is omitted when not measured; absence means not measured, never zero.",
  inputSchema: EMPTY_INPUT_SCHEMA,
  annotations: SEARCH_TOOL_ANNOTATIONS,
}) as unknown as Tool;

const LIST_NOTEBOOKS_TOOL_DEFINITION = Object.freeze({
  name: NOOK_MCP_LIST_NOTEBOOKS_TOOL_NAME,
  description: "List notebook identifiers and titles from the local nookd service.",
  inputSchema: EMPTY_INPUT_SCHEMA,
  annotations: SEARCH_TOOL_ANNOTATIONS,
}) as unknown as Tool;

const GET_NOTE_TOOL_DEFINITION = Object.freeze({
  name: NOOK_MCP_GET_NOTE_TOOL_NAME,
  description:
    "Return note metadata and Markdown. Notes at or below the paging threshold return the whole note exactly as before. " +
    "Larger notes return an outline plus one page: pass `page` (global index) or `section` (outline entry) to navigate, " +
    "and pass back `integrityToken` to prove which revision you are reading. " +
    "When the answer is `status: preparing`, call this tool again with the same `handle` until it is ready; do not treat preparing as a result. " +
    "A `status: expired` handle means the fetch is gone: call again with the note selector. " +
    "locked, oversize, and unavailable notes include no content.",
  inputSchema: Object.freeze({
    type: "object",
    properties: Object.freeze({
      id: Object.freeze({ type: "string", minLength: 1, maxLength: NOOK_MCP_MAX_IDENTIFIER_BYTES }),
      path: Object.freeze({
        type: "string",
        minLength: 1,
        maxLength: NOOK_MCP_MAX_NOTE_PATH_BYTES,
      }),
      notebookPath: Object.freeze({
        type: "string",
        minLength: 1,
        maxLength: NOOK_MCP_MAX_NOTE_PATH_BYTES,
      }),
      noteTitle: Object.freeze({
        type: "string",
        minLength: 1,
        maxLength: NOOK_MCP_MAX_TITLE_BYTES,
      }),
      page: Object.freeze({
        type: "integer",
        minimum: 0,
        description: "Global page index for a note above the paging threshold.",
      }),
      section: Object.freeze({
        type: "integer",
        minimum: 0,
        description: "Outline entry index; returns the first page of that section.",
      }),
      integrityToken: Object.freeze({
        type: "string",
        minLength: 32,
        maxLength: 32,
        description: "Token from an earlier paged answer; a mismatch answers status 'stale'.",
      }),
      handle: Object.freeze({
        type: "string",
        minLength: 1,
        maxLength: 64,
        description: "Opaque handle from a 'preparing' answer; poll with it until ready.",
      }),
    }),
    required: Object.freeze([]),
    additionalProperties: false,
  }),
  annotations: SEARCH_TOOL_ANNOTATIONS,
}) as unknown as Tool;

const CREATE_NOTE_TOOL_DEFINITION = Object.freeze({
  name: NOOK_MCP_CREATE_NOTE_TOOL_NAME,
  description:
    "Create a note with bounded title, content, optional notebook identifier, and optional explicit Notesnook list intent (simple-checklist or task-list). On a successful save whose sync row may exceed the Notesnook sync server's item size limit as stored (HTML with block IDs, not its text), the result is still a success and also carries syncWarning 'may_exceed_sync_limit' with syncWarningMessage: the note was saved locally, may not sync or may hold up other changes waiting to sync, and splitting it into smaller notes would avoid the warning.",
  inputSchema: Object.freeze({
    type: "object",
    properties: Object.freeze({
      title: Object.freeze({
        type: "string",
        minLength: 1,
        maxLength: NOOK_MCP_MAX_WRITE_TITLE_BYTES,
      }),
      content: Object.freeze({
        type: "string",
        minLength: 1,
        maxLength: NOOK_MCP_MAX_CONTENT_BYTES,
      }),
      notebookId: Object.freeze({
        type: "string",
        minLength: 1,
        maxLength: NOOK_MCP_MAX_IDENTIFIER_BYTES,
      }),
      listKind: Object.freeze({
        type: "string",
        // Closed vocabulary: `simple-checklist` (default when omitted)
        // or `task-list`.  Documented in docs/implementation-plan-v1.5.md
        // and reproduced verbatim from the wire-protocol schema.
        enum: Object.freeze([...NOTESNOOK_LIST_KINDS]),
        description:
          "Optional Notesnook list intent.  Omit to default to `simple-checklist` (backward compatible).",
      }),
    }),
    required: Object.freeze(["title", "content"]),
    additionalProperties: false,
  }),
  annotations: Object.freeze({
    title: "Create note",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  }),
}) as unknown as Tool;

const APPEND_NOTE_TOOL_DEFINITION = Object.freeze({
  name: NOOK_MCP_APPEND_NOTE_TOOL_NAME,
  description:
    "Append a bounded markdown fragment to a note with an expected note revision and optional explicit Notesnook list intent (simple-checklist or task-list). On a successful save whose composed sync row may exceed the Notesnook sync server's item size limit as stored (HTML with block IDs, not its text), the result is still a success and also carries syncWarning 'may_exceed_sync_limit' with syncWarningMessage: the note was saved locally, may not sync or may hold up other changes waiting to sync, and splitting it into smaller notes would avoid the warning.",
  inputSchema: Object.freeze({
    type: "object",
    properties: Object.freeze({
      id: Object.freeze({ type: "string", minLength: 1, maxLength: NOOK_MCP_MAX_IDENTIFIER_BYTES }),
      markdownFragment: Object.freeze({
        type: "string",
        minLength: 1,
        maxLength: NOOK_MCP_MAX_CONTENT_BYTES,
      }),
      expectedRevision: Object.freeze({
        type: "string",
        minLength: NOOK_MCP_MAX_REVISION_BYTES,
        maxLength: NOOK_MCP_MAX_REVISION_BYTES,
      }),
      listKind: Object.freeze({
        type: "string",
        enum: Object.freeze([...NOTESNOOK_LIST_KINDS]),
        description:
          "Optional Notesnook list intent.  Omit to default to `simple-checklist` (backward compatible).",
      }),
    }),
    required: Object.freeze(["id", "markdownFragment", "expectedRevision"]),
    additionalProperties: false,
  }),
  annotations: Object.freeze({
    title: "Append to note",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  }),
}) as unknown as Tool;

const UPDATE_NOTE_TOOL_DEFINITION = Object.freeze({
  name: NOOK_MCP_UPDATE_NOTE_TOOL_NAME,
  description:
    "Update bounded note fields using an expected note revision and optional explicit Notesnook list intent (simple-checklist or task-list) for content rewrites. On a successful content rewrite whose sync row may exceed the Notesnook sync server's item size limit as stored (HTML with block IDs, not its text), the result is still a success and also carries syncWarning 'may_exceed_sync_limit' with syncWarningMessage: the note was saved locally, may not sync or may hold up other changes waiting to sync, and splitting it into smaller notes would avoid the warning.",
  inputSchema: Object.freeze({
    type: "object",
    properties: Object.freeze({
      id: Object.freeze({ type: "string", minLength: 1, maxLength: NOOK_MCP_MAX_IDENTIFIER_BYTES }),
      expectedRevision: Object.freeze({
        type: "string",
        minLength: NOOK_MCP_MAX_REVISION_BYTES,
        maxLength: NOOK_MCP_MAX_REVISION_BYTES,
      }),
      patch: Object.freeze({
        type: "object",
        minProperties: 1,
        maxProperties: 7,
        properties: Object.freeze({
          title: Object.freeze({
            type: "string",
            minLength: 1,
            maxLength: NOOK_MCP_MAX_WRITE_TITLE_BYTES,
          }),
          content: Object.freeze({
            type: "string",
            minLength: 1,
            maxLength: NOOK_MCP_MAX_CONTENT_BYTES,
          }),
          notebookId: Object.freeze({
            type: "string",
            minLength: 1,
            maxLength: NOOK_MCP_MAX_IDENTIFIER_BYTES,
          }),
          tags: Object.freeze({
            type: "array",
            minItems: 1,
            maxItems: NOOK_MCP_MAX_TAGS,
            items: Object.freeze({
              type: "string",
              minLength: 1,
              maxLength: NOOK_MCP_MAX_IDENTIFIER_BYTES,
            }),
          }),
          pinned: Object.freeze({ type: "boolean" }),
          favorite: Object.freeze({ type: "boolean" }),
          listKind: Object.freeze({
            type: "string",
            enum: Object.freeze([...NOTESNOOK_LIST_KINDS]),
            description:
              "Optional Notesnook list intent applied when the patch also rewrites `content`.",
          }),
        }),
        additionalProperties: false,
      }),
    }),
    required: Object.freeze(["id", "expectedRevision", "patch"]),
    additionalProperties: false,
  }),
  annotations: Object.freeze({
    title: "Update note",
    readOnlyHint: false,
    // A patch can replace the body and drop tags omitted from a replacement
    // array. Repeating it is still idempotent in effect: the stale revision
    // fails the guard, so a replay changes nothing.
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  }),
}) as unknown as Tool;

const DELETE_NOTE_TOOL_DEFINITION = Object.freeze({
  name: NOOK_MCP_DELETE_NOTE_TOOL_NAME,
  description:
    "Move exactly one note to trash using an exact path, or explicit notebookPath and noteTitle fields when the title contains '/'.",
  inputSchema: Object.freeze({
    type: "object",
    properties: Object.freeze({
      path: Object.freeze({
        type: "string",
        minLength: 1,
        maxLength: NOOK_MCP_MAX_NOTE_PATH_BYTES,
        description: "Existing slash-delimited notebook hierarchy and note title form.",
      }),
      notebookPath: Object.freeze({
        type: "string",
        minLength: 1,
        maxLength: NOOK_MCP_MAX_NOTE_PATH_BYTES,
        description: "Notebook hierarchy path used with noteTitle.",
      }),
      noteTitle: Object.freeze({
        type: "string",
        minLength: 1,
        maxLength: NOOK_MCP_MAX_TITLE_BYTES,
        description: "Exact title; may contain '/' when supplied separately.",
      }),
    }),
    required: Object.freeze([]),
    additionalProperties: false,
  }),
  annotations: Object.freeze({
    title: "Delete note",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  }),
}) as unknown as Tool;

const SYNC_TOOL_DESCRIPTION =
  "Explicitly request the edit-authorized, upload-gated outbound sync coordinator. " +
  "If the result is `unapproved_pending`, do not retry: local changes remain committed and the upload was refused, either because the batch was empty while unsynced changes remained or its dirty status was unavailable, or because it carried operator- or unknown-origin changes without approval. Tell the user. A non-empty releasable batch — every marker MCP-origin or approved — still uploads every dirty item.";

const SYNC_TOOL_DEFINITION = Object.freeze({
  name: NOOK_MCP_SYNC_TOOL_NAME,
  description: SYNC_TOOL_DESCRIPTION,
  inputSchema: EMPTY_INPUT_SCHEMA,
  annotations: Object.freeze({
    title: "Sync notes",
    readOnlyHint: false,
    idempotentHint: false,
    // The drain uploads to the Notesnook service, so it leaves this host, and
    // it sends queued deletions: a full sync propagates them upstream. It
    // deletes nothing locally.
    destructiveHint: true,
    openWorldHint: true,
  }),
}) as unknown as Tool;

/** Static list of every tool the proxy is allowed to expose. */
export const NOOK_MCP_TOOL_DEFINITIONS: ReadonlyArray<Tool> = Object.freeze([
  SEARCH_TOOL_DEFINITION,
  STATUS_TOOL_DEFINITION,
  LIST_NOTEBOOKS_TOOL_DEFINITION,
  GET_NOTE_TOOL_DEFINITION,
  CREATE_NOTE_TOOL_DEFINITION,
  APPEND_NOTE_TOOL_DEFINITION,
  UPDATE_NOTE_TOOL_DEFINITION,
  DELETE_NOTE_TOOL_DEFINITION,
  SYNC_TOOL_DEFINITION,
]);

// -----------------------------------------------------------------------
// Input schemas — Zod shapes used by `registerTool`.
// -----------------------------------------------------------------------

const searchInputSchema = {
  query: z
    .string()
    .min(1)
    .max(NOOK_MCP_MAX_QUERY_BYTES)
    .describe("Search query string (non-empty, within the published byte budget)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(NOOK_MCP_MAX_LIMIT)
    .optional()
    .describe("Optional upper bound on returned titles, applied in the daemon's order."),
};

const emptyInputSchema = {};
const getNoteInputSchema = {
  id: z
    .string()
    .min(1)
    .max(NOOK_MCP_MAX_IDENTIFIER_BYTES)
    .optional()
    .describe("Opaque note identifier."),
  path: z
    .string()
    .min(1)
    .max(NOOK_MCP_MAX_NOTE_PATH_BYTES)
    .optional()
    .describe("Exact notebook hierarchy/note path, or a bare root-note title."),
  notebookPath: z.string().min(1).max(NOOK_MCP_MAX_NOTE_PATH_BYTES).optional(),
  noteTitle: z.string().min(1).max(NOOK_MCP_MAX_TITLE_BYTES).optional(),
  page: z.number().int().min(0).optional().describe("Global page index (paged notes only)."),
  section: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Outline entry index; returns that section's first page."),
  integrityToken: z
    .string()
    .length(32)
    .regex(/^[0-9a-f]{32}$/)
    .optional()
    .describe("Token from an earlier paged answer."),
  handle: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("Opaque preparing handle; exclusive with every selector."),
};
const createNoteInputSchema = {
  title: z.string().min(1).max(NOOK_MCP_MAX_WRITE_TITLE_BYTES),
  content: z.string().min(1).max(NOOK_MCP_MAX_CONTENT_BYTES),
  notebookId: z.string().min(1).max(NOOK_MCP_MAX_IDENTIFIER_BYTES).optional(),
  // Closed-list-intent selector.  The Zod enum is generated from the
  // same NOTESNOOK_LIST_KINDS array the wire surface uses so the MCP
  // boundary can never accept an unknown intent.
  listKind: z
    .enum(NOTESNOOK_LIST_KINDS as readonly [NotesnookListKind, ...NotesnookListKind[]])
    .optional(),
};
const appendNoteInputSchema = {
  id: z.string().min(1).max(NOOK_MCP_MAX_IDENTIFIER_BYTES),
  markdownFragment: z.string().min(1).max(NOOK_MCP_MAX_CONTENT_BYTES),
  expectedRevision: z
    .string()
    .length(NOOK_MCP_MAX_REVISION_BYTES)
    .regex(/^rev_[0-9a-f]{32}$/),
  listKind: z
    .enum(NOTESNOOK_LIST_KINDS as readonly [NotesnookListKind, ...NotesnookListKind[]])
    .optional(),
};
const updateNoteInputSchema = {
  id: z.string().min(1).max(NOOK_MCP_MAX_IDENTIFIER_BYTES),
  expectedRevision: z
    .string()
    .length(NOOK_MCP_MAX_REVISION_BYTES)
    .regex(/^rev_[0-9a-f]{32}$/),
  patch: z
    .object({
      title: z.string().min(1).max(NOOK_MCP_MAX_WRITE_TITLE_BYTES).optional(),
      content: z.string().min(1).max(NOOK_MCP_MAX_CONTENT_BYTES).optional(),
      notebookId: z.string().min(1).max(NOOK_MCP_MAX_IDENTIFIER_BYTES).optional(),
      tags: z
        .array(z.string().min(1).max(NOOK_MCP_MAX_IDENTIFIER_BYTES))
        .min(1)
        .max(NOOK_MCP_MAX_TAGS)
        .optional(),
      pinned: z.boolean().optional(),
      favorite: z.boolean().optional(),
      listKind: z
        .enum(NOTESNOOK_LIST_KINDS as readonly [NotesnookListKind, ...NotesnookListKind[]])
        .optional(),
    })
    .strict()
    .refine((patch) => Object.keys(patch).length > 0),
};

const deleteNoteInputSchema = {
  path: z
    .string()
    .min(1)
    .max(NOOK_MCP_MAX_NOTE_PATH_BYTES)
    .optional()
    .describe("Existing exact notebook hierarchy and note title form."),
  notebookPath: z
    .string()
    .min(1)
    .max(NOOK_MCP_MAX_NOTE_PATH_BYTES)
    .optional()
    .describe("Notebook hierarchy path used with noteTitle."),
  noteTitle: z
    .string()
    .min(1)
    .max(NOOK_MCP_MAX_TITLE_BYTES)
    .optional()
    .describe("Exact title; may contain '/' when supplied separately."),
};

const permissiveCallRequestSchema = z
  .object({
    method: z.literal("tools/call"),
    params: z.unknown().optional(),
  })
  .passthrough();

// -----------------------------------------------------------------------
// Public factory.
// -----------------------------------------------------------------------

export interface BuildNookMcpServerOptions {
  readonly client: NookdSocketClient;
}

/**
 * A single registered tool, paired with the canonical name we
 * registered it under. We track the name locally because the
 * SDK's {@link RegisteredTool} type does NOT expose `name` as
 * a property in @modelcontextprotocol/sdk 1.30.0 — the name is
 * only stored in the server's private `_registeredTools` map.
 * Pairing the handle with the registered name lets the static
 * guards below compare against the closed allowlist without
 * touching the private SDK map.
 */
interface RegisteredToolRecord {
  readonly name: string;
  readonly handle: RegisteredTool;
}

/**
 * Public introspection handle returned by {@link buildNookMcpServer}.
 *
 * Tests use this to walk the registered tools / prompts /
 * resources without standing up an MCP transport.
 */
export interface NookMcpServerHandle {
  readonly server: McpServer;
  readonly tools: ReadonlyArray<Tool>;
  readonly prompts: ReadonlyArray<unknown>;
  readonly resources: ReadonlyArray<unknown>;
  /** Direct tool invocation surface, useful for unit tests. */
  readonly callTool: (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;
}

/**
 * Build the closed MCP proxy server.
 *
 * The factory:
 *
 *   1. Constructs an {@link McpServer} with explicit
 *      `capabilities: {}` so no resources / prompts / tools
 *      are advertised except what we register.
 *   2. Registers exactly four read-only tools,
 *      with the published JSON Schema + annotations.
 *   3. Returns a handle exposing the registered surface plus a
 *      `callTool` helper for direct invocation.
 */
export function buildNookMcpServer(options: BuildNookMcpServerOptions): NookMcpServerHandle {
  if (!(options.client instanceof NookdSocketClient)) {
    throw new TypeError("nook-mcp: client must be a NookdSocketClient");
  }
  // One paging cache / preparing registry per proxy server instance: the
  // registered tool callbacks and the direct test surface must share it.
  const noteReads = new NoteReadService({ client: options.client });
  const server = new McpServer(
    {
      name: "nook-mcp",
      version: NOOK_MCP_VERSION,
    },
    {
      capabilities: {},
    },
  );
  const registered: RegisteredToolRecord[] = [];
  registered.push({
    name: NOOK_MCP_ALLOWED_TOOL_NAME,
    handle: server.registerTool(
      NOOK_MCP_ALLOWED_TOOL_NAME,
      {
        title: "Search notes",
        description: SEARCH_TOOL_DESCRIPTION,
        inputSchema: searchInputSchema,
        annotations: SEARCH_TOOL_ANNOTATIONS,
      },
      async (input) => invokeSearch(options.client, input as SearchInput),
    ),
  });

  registered.push({
    name: NOOK_MCP_STATUS_TOOL_NAME,
    handle: server.registerTool(
      NOOK_MCP_STATUS_TOOL_NAME,
      {
        title: "Sync status",
        description: "Return bounded local sync status.",
        inputSchema: emptyInputSchema,
        annotations: SEARCH_TOOL_ANNOTATIONS,
      },
      async () => invokeStatus(options.client),
    ),
  });
  registered.push({
    name: NOOK_MCP_LIST_NOTEBOOKS_TOOL_NAME,
    handle: server.registerTool(
      NOOK_MCP_LIST_NOTEBOOKS_TOOL_NAME,
      {
        title: "List notebooks",
        description: "List bounded notebook metadata.",
        inputSchema: emptyInputSchema,
        annotations: SEARCH_TOOL_ANNOTATIONS,
      },
      async () => invokeListNotebooks(options.client),
    ),
  });
  registered.push({
    name: NOOK_MCP_GET_NOTE_TOOL_NAME,
    handle: server.registerTool(
      NOOK_MCP_GET_NOTE_TOOL_NAME,
      {
        title: "Get note metadata",
        description:
          "Return note metadata and bounded Markdown when contentStatus is 'ok'; locked, oversize, and unavailable notes include no content.",
        inputSchema: getNoteInputSchema,
        annotations: SEARCH_TOOL_ANNOTATIONS,
      },
      async (input) => invokeGetNote(noteReads, input as GetNoteInput),
    ),
  });
  registered.push({
    name: NOOK_MCP_CREATE_NOTE_TOOL_NAME,
    handle: server.registerTool(
      NOOK_MCP_CREATE_NOTE_TOOL_NAME,
      {
        title: "Create note",
        description:
          "Create a bounded note. On local_sync_marker_failed the note exists locally, so do not retry the create. A syncWarning field means the note was saved locally but may not sync; splitting it would avoid the warning.",
        inputSchema: createNoteInputSchema,
        annotations: CREATE_NOTE_TOOL_DEFINITION.annotations as ToolAnnotations,
      },
      async (input) => invokeCreateNote(options.client, noteReads, input as CreateNoteInput),
    ),
  });
  registered.push({
    name: NOOK_MCP_APPEND_NOTE_TOOL_NAME,
    handle: server.registerTool(
      NOOK_MCP_APPEND_NOTE_TOOL_NAME,
      {
        title: "Append to note",
        description:
          "Append a bounded markdown fragment to a note. A syncWarning field means the note was saved locally but may not sync; splitting it would avoid the warning.",
        inputSchema: appendNoteInputSchema,
        annotations: APPEND_NOTE_TOOL_DEFINITION.annotations as ToolAnnotations,
      },
      async (input) => invokeAppendNote(options.client, noteReads, input as AppendNoteInput),
    ),
  });
  registered.push({
    name: NOOK_MCP_UPDATE_NOTE_TOOL_NAME,
    handle: server.registerTool(
      NOOK_MCP_UPDATE_NOTE_TOOL_NAME,
      {
        title: "Update note",
        description:
          "Update bounded fields on a note. A syncWarning field means the note was saved locally but may not sync; splitting it would avoid the warning.",
        inputSchema: updateNoteInputSchema,
        annotations: UPDATE_NOTE_TOOL_DEFINITION.annotations as ToolAnnotations,
      },
      async (input) => invokeUpdateNote(options.client, noteReads, input as UpdateNoteInput),
    ),
  });
  registered.push({
    name: NOOK_MCP_DELETE_NOTE_TOOL_NAME,
    handle: server.registerTool(
      NOOK_MCP_DELETE_NOTE_TOOL_NAME,
      {
        title: "Delete note",
        description: "Move one note to trash using an expected note revision.",
        inputSchema: deleteNoteInputSchema,
        annotations: DELETE_NOTE_TOOL_DEFINITION.annotations as ToolAnnotations,
      },
      async (input) => invokeDeleteNote(options.client, noteReads, input as DeleteNoteInput),
    ),
  });
  registered.push({
    name: NOOK_MCP_SYNC_TOOL_NAME,
    handle: server.registerTool(
      NOOK_MCP_SYNC_TOOL_NAME,
      {
        title: "Sync notes",
        description: SYNC_TOOL_DESCRIPTION,
        inputSchema: emptyInputSchema,
        annotations: SYNC_TOOL_DEFINITION.annotations as ToolAnnotations,
      },
      async (input) => invokeRequestSync(options.client, input as Record<string, unknown>),
    ),
  });

  // The high-level McpServer dispatcher emits SDK-generated validation and
  // unknown-tool text. Replace only its tools/call handler with the same
  // SDK-backed transport seam, while retaining registerTool's exact schema
  // for tools/list. All call inputs therefore cross our categorical boundary.
  server.server.removeRequestHandler("tools/call");
  server.server.setRequestHandler(permissiveCallRequestSchema, async (request) => {
    try {
      const params = request.params;
      if (typeof params !== "object" || params === null || Array.isArray(params)) {
        return toMcpErrorResult("invalid_request");
      }
      const paramsRecord = params as Record<string, unknown>;
      const name = paramsRecord.name;
      if (typeof name !== "string") {
        return toMcpErrorResult("invalid_request");
      }
      if (
        name !== NOOK_MCP_ALLOWED_TOOL_NAME &&
        name !== NOOK_MCP_STATUS_TOOL_NAME &&
        name !== NOOK_MCP_LIST_NOTEBOOKS_TOOL_NAME &&
        name !== NOOK_MCP_GET_NOTE_TOOL_NAME &&
        name !== NOOK_MCP_CREATE_NOTE_TOOL_NAME &&
        name !== NOOK_MCP_APPEND_NOTE_TOOL_NAME &&
        name !== NOOK_MCP_UPDATE_NOTE_TOOL_NAME &&
        name !== NOOK_MCP_DELETE_NOTE_TOOL_NAME &&
        name !== NOOK_MCP_SYNC_TOOL_NAME
      ) {
        return toMcpErrorResult("unknown_tool");
      }
      const args = paramsRecord.arguments;
      if (name === NOOK_MCP_ALLOWED_TOOL_NAME)
        return invokeSearch(options.client, args as SearchInput);
      if (name === NOOK_MCP_STATUS_TOOL_NAME)
        return invokeStatus(options.client, args as Record<string, unknown>);
      if (name === NOOK_MCP_LIST_NOTEBOOKS_TOOL_NAME)
        return invokeListNotebooks(options.client, args as Record<string, unknown>);
      if (name === NOOK_MCP_GET_NOTE_TOOL_NAME)
        return invokeGetNote(noteReads, args as GetNoteInput);
      if (name === NOOK_MCP_CREATE_NOTE_TOOL_NAME)
        return invokeCreateNote(options.client, noteReads, args as CreateNoteInput);
      if (name === NOOK_MCP_APPEND_NOTE_TOOL_NAME)
        return invokeAppendNote(options.client, noteReads, args as AppendNoteInput);
      if (name === NOOK_MCP_UPDATE_NOTE_TOOL_NAME)
        return invokeUpdateNote(options.client, noteReads, args as UpdateNoteInput);
      if (name === NOOK_MCP_DELETE_NOTE_TOOL_NAME)
        return invokeDeleteNote(options.client, noteReads, args as DeleteNoteInput);
      return invokeRequestSync(options.client, args as Record<string, unknown>);
    } catch {
      return toMcpErrorResult("invalid_request");
    }
  });

  // Defence-in-depth: refuse to construct if anything beyond the
  // allowlist was registered.  If a future contributor adds a
  // second `registerTool` call above, this guard fires.
  for (const tool of registered) {
    if (!NOOK_MCP_ALLOWED_TOOL_NAMES.includes(tool.name)) {
      throw new Error(`nook-mcp: tool "${tool.name}" is not in the closed allowlist`);
    }
  }
  for (const forbidden of FORBIDDEN_TOOL_NAMES) {
    for (const tool of registered) {
      if (tool.name === forbidden) {
        throw new Error(`nook-mcp: forbidden tool "${forbidden}" was registered`);
      }
    }
  }
  if (registered.length !== NOOK_MCP_ALLOWED_TOOL_NAMES.length) {
    throw new Error(
      `nook-mcp: registered ${registered.length} tool(s) but allowlist has ${NOOK_MCP_ALLOWED_TOOL_NAMES.length}`,
    );
  }

  const handle: NookMcpServerHandle = Object.freeze({
    server,
    tools: NOOK_MCP_TOOL_DEFINITIONS,
    prompts: Object.freeze([]) as ReadonlyArray<unknown>,
    resources: Object.freeze([]) as ReadonlyArray<unknown>,
    callTool: (name: string, args: Record<string, unknown>) =>
      callToolDirectly(options.client, noteReads, name, args),
  });
  return handle;
}

interface SearchInput {
  query?: unknown;
  limit?: unknown;
}
interface GetNoteInput {
  id?: unknown;
  path?: unknown;
  notebookPath?: unknown;
  noteTitle?: unknown;
  page?: unknown;
  section?: unknown;
  handle?: unknown;
  integrityToken?: unknown;
}
interface CreateNoteInput {
  title?: unknown;
  content?: unknown;
  notebookId?: unknown;
  listKind?: unknown;
}
interface AppendNoteInput {
  id?: unknown;
  markdownFragment?: unknown;
  expectedRevision?: unknown;
  listKind?: unknown;
}
interface DeleteNoteInput {
  path?: unknown;
  notebookPath?: unknown;
  noteTitle?: unknown;
}
interface UpdateNoteInput {
  id?: unknown;
  expectedRevision?: unknown;
  patch?: unknown;
}

type BoundedWriteResult = Awaited<ReturnType<NookdSocketClient["appendNote"]>>;

async function invokeCreateNote(
  client: NookdSocketClient,
  noteReads: NoteReadService,
  input: CreateNoteInput,
): Promise<CallToolResult> {
  let params: {
    title: string;
    content: string;
    notebookId?: string;
    listKind?: NotesnookListKind;
  };
  try {
    if (!hasExactKeys(input, ["title", "content", "notebookId", "listKind"], ["title", "content"]))
      return toMcpErrorResult("invalid_request");
    const title = input.title;
    const content = input.content;
    if (!isBoundedText(title, NOOK_MCP_MAX_WRITE_TITLE_BYTES) || !isAppendableMarkdown(content))
      return toMcpErrorResult("invalid_request");
    const notebookId = input.notebookId;
    if (notebookId !== undefined && !isBoundedIdentifier(notebookId))
      return toMcpErrorResult("invalid_request");
    const listKind = input.listKind;
    if (listKind !== undefined && !isClosedListKind(listKind))
      return toMcpErrorResult("invalid_request");
    params = notebookId === undefined ? { title, content } : { title, content, notebookId };
    if (listKind !== undefined) params.listKind = listKind as NotesnookListKind;
  } catch {
    return toMcpErrorResult("invalid_request");
  }
  let result: BoundedWriteResult;
  try {
    result = await client.createNote(params);
  } catch {
    return toMcpErrorResult("service_unavailable");
  }
  try {
    if (result.ok && result.envelope.result.kind === "create") {
      const created = result.envelope.result as unknown as Record<string, unknown>;
      if (typeof created.id === "string") noteReads.invalidate(created.id);
    }
  } catch {
    // A malformed result is refused categorically by the projection below.
  }
  return projectCreateResult(result);
}

async function invokeAppendNote(
  client: NookdSocketClient,
  noteReads: NoteReadService,
  input: AppendNoteInput,
): Promise<CallToolResult> {
  let params: {
    id: string;
    markdownFragment: string;
    expectedRevision: string;
    listKind?: NotesnookListKind;
  };
  try {
    if (
      !hasExactKeys(
        input,
        ["id", "markdownFragment", "expectedRevision", "listKind"],
        ["id", "markdownFragment", "expectedRevision"],
      )
    )
      return toMcpErrorResult("invalid_request");
    if (
      !isBoundedIdentifier(input.id) ||
      !isAppendableMarkdown(input.markdownFragment) ||
      !isRevision(input.expectedRevision)
    )
      return toMcpErrorResult("invalid_request");
    const listKind = input.listKind;
    if (listKind !== undefined && !isClosedListKind(listKind))
      return toMcpErrorResult("invalid_request");
    params = {
      id: input.id,
      markdownFragment: input.markdownFragment,
      expectedRevision: input.expectedRevision,
    };
    if (listKind !== undefined) params.listKind = listKind as NotesnookListKind;
  } catch {
    return toMcpErrorResult("invalid_request");
  }
  let result: BoundedWriteResult;
  try {
    result = await client.appendNote(params);
  } catch {
    return toMcpErrorResult("service_unavailable");
  }
  try {
    if (result.ok) noteReads.invalidate(params.id);
  } catch {
    // A malformed result is refused categorically by the projection below.
  }
  return projectAppendResult(result);
}

async function invokeDeleteNote(
  client: NookdSocketClient,
  noteReads: NoteReadService,
  input: DeleteNoteInput,
): Promise<CallToolResult> {
  try {
    if (hasExactKeys(input, ["path"])) {
      if (!isBoundedNotePath(input.path)) return toMcpErrorResult("invalid_request");
      const result = await client.deleteNote({ path: input.path });
      if (!result.ok) return toMcpErrorResult(socketFailureToCode(result.code));
      const value = result.envelope.result as unknown as Record<string, unknown>;
      if (value.kind !== "delete" || typeof value.id !== "string")
        return toMcpErrorResult("service_unavailable");
      noteReads.invalidate(value.id);
      return {
        content: [{ type: "text", text: JSON.stringify({ path: input.path, deleted: true }) }],
      };
    }
    if (!hasExactKeys(input, ["notebookPath", "noteTitle"], ["noteTitle"])) {
      return toMcpErrorResult("invalid_request");
    }
    if (!isBoundedText(input.noteTitle, NOOK_MCP_MAX_TITLE_BYTES)) {
      return toMcpErrorResult("invalid_request");
    }
    if (input.notebookPath !== undefined && !isBoundedNotePath(input.notebookPath)) {
      return toMcpErrorResult("invalid_request");
    }
    const params =
      input.notebookPath === undefined
        ? { noteTitle: input.noteTitle }
        : { notebookPath: input.notebookPath, noteTitle: input.noteTitle };
    parseExactNotePath(params);
    const result = await client.deleteNote(params);
    if (!result.ok) return toMcpErrorResult(socketFailureToCode(result.code));
    const value = result.envelope.result as unknown as Record<string, unknown>;
    if (value.kind !== "delete" || typeof value.id !== "string")
      return toMcpErrorResult("service_unavailable");
    noteReads.invalidate(value.id);
    return {
      content: [{ type: "text", text: JSON.stringify({ ...params, deleted: true }) }],
    };
  } catch {
    return toMcpErrorResult("service_unavailable");
  }
}

async function invokeUpdateNote(
  client: NookdSocketClient,
  noteReads: NoteReadService,
  input: UpdateNoteInput,
): Promise<CallToolResult> {
  let params: {
    id: string;
    expectedRevision: string;
    patch: Record<string, unknown>;
  };
  try {
    if (!hasExactKeys(input, ["id", "expectedRevision", "patch"]))
      return toMcpErrorResult("invalid_request", "invalid_input");
    if (!isBoundedIdentifier(input.id) || !isRevision(input.expectedRevision))
      return toMcpErrorResult("invalid_request", "invalid_input");
    if (isPlainEmptyPatch(input.patch)) return toMcpErrorResult("invalid_request", "empty_patch");
    params = {
      id: input.id,
      expectedRevision: input.expectedRevision,
      patch: normaliseUpdatePatch(input.patch),
    };
    if (Object.keys(params.patch).every((key) => key === "listKind"))
      return toMcpErrorResult("invalid_request", "non_actionable_patch");
  } catch (error) {
    return projectUpdateValidationError(error);
  }
  let result: BoundedWriteResult;
  try {
    result = await client.updateNote(params as Parameters<NookdSocketClient["updateNote"]>[0]);
  } catch {
    return toMcpErrorResult("service_unavailable");
  }
  try {
    if (result.ok) noteReads.invalidate(params.id);
  } catch {
    // A malformed result is refused categorically by the projection below.
  }
  return projectUpdateResult(result);
}

function projectUpdateValidationError(error: unknown): CallToolResult {
  try {
    return toMcpErrorResult(
      "invalid_request",
      error instanceof UpdatePatchValidationError ? error.reason : "invalid_input",
    );
  } catch {
    return toMcpErrorResult("invalid_request", "invalid_input");
  }
}

function isPlainEmptyPatch(value: unknown): boolean {
  try {
    return (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Reflect.ownKeys(value).length === 0
    );
  } catch {
    return false;
  }
}

function hasExactKeys(
  value: unknown,
  allowed: readonly string[],
  required: readonly string[] = allowed,
): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  return (
    Object.getOwnPropertySymbols(record).length === 0 &&
    keys.every((key) => allowed.includes(key)) &&
    required.every((key) => Object.hasOwn(record, key))
  );
}

function isBoundedText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxBytes &&
    Buffer.byteLength(value, "utf8") <= maxBytes &&
    !hasControlCharacter(value)
  );
}

function isBoundedIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    isSafeIdentifier(value) &&
    value.length <= NOOK_MCP_MAX_IDENTIFIER_BYTES &&
    Buffer.byteLength(value, "utf8") <= NOOK_MCP_MAX_IDENTIFIER_BYTES
  );
}

function isBoundedNotePath(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > NOOK_MCP_MAX_NOTE_PATH_BYTES ||
    Buffer.byteLength(value, "utf8") > NOOK_MCP_MAX_NOTE_PATH_BYTES ||
    hasControlCharacter(value) ||
    value.includes("\\")
  ) {
    return false;
  }
  try {
    parseExactNotePath(value);
    return true;
  } catch {
    return false;
  }
}

function isRevision(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === NOOK_MCP_MAX_REVISION_BYTES &&
    /^rev_[0-9a-f]{32}$/.test(value)
  );
}

/**
 * Closed list-intent gate shared by the create / append / update
 * tool callbacks.  Mirrors {@link NOTESNOOK_LIST_KINDS} so the MCP
 * boundary cannot accept an intent the codec, contract, or wire
 * surface would reject.
 */
function isClosedListKind(value: unknown): value is NotesnookListKind {
  return typeof value === "string" && NOTESNOOK_LIST_KINDS.includes(value as NotesnookListKind);
}

class UpdatePatchValidationError extends Error {
  readonly reason: "invalid_patch";
  constructor() {
    super("Invalid update patch");
    this.reason = "invalid_patch";
  }
}

function normaliseUpdatePatch(value: unknown): Record<string, unknown> {
  const allowed = [
    "title",
    "content",
    "notebookId",
    "tags",
    "pinned",
    "favorite",
    "listKind",
  ] as const;
  if (!hasExactKeys(value, allowed, []) || Object.keys(value).length === 0)
    throw new UpdatePatchValidationError();
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const field = value[key];
    if (key === "title" && !isBoundedText(field, NOOK_MCP_MAX_WRITE_TITLE_BYTES))
      throw new UpdatePatchValidationError();
    if (key === "content" && !isAppendableMarkdown(field)) throw new UpdatePatchValidationError();
    if (key === "notebookId" && !isBoundedIdentifier(field)) throw new UpdatePatchValidationError();
    if (key === "listKind" && !isClosedListKind(field)) throw new UpdatePatchValidationError();
    if (key === "tags") {
      if (!Array.isArray(field) || field.length === 0 || field.length > NOOK_MCP_MAX_TAGS)
        throw new UpdatePatchValidationError();
      if (field.some((tag) => !isBoundedText(tag, NOOK_MCP_MAX_IDENTIFIER_BYTES)))
        throw new UpdatePatchValidationError();
      patch[key] = [...field];
      continue;
    }
    if ((key === "pinned" || key === "favorite") && typeof field !== "boolean")
      throw new UpdatePatchValidationError();
    patch[key] = field;
  }
  return patch;
}

function syncWarningFields(value: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!Object.hasOwn(value, "syncWarning")) return {};
  if (!isNotesnookSyncWarning(value.syncWarning)) return undefined;
  return { syncWarning: value.syncWarning, syncWarningMessage: SYNC_WARNING_MESSAGE };
}

function projectCreateResult(result: BoundedWriteResult): CallToolResult {
  try {
    if (!result.ok || result.envelope.result.kind !== "create")
      return result.ok
        ? toMcpErrorResult("service_unavailable")
        : toMcpErrorResult(socketFailureToCode(result.code));
    const value = result.envelope.result as unknown as Record<string, unknown>;
    const warning = syncWarningFields(value);
    if (
      !isBoundedIdentifier(value.id) ||
      !isBoundedCount(value.titleBytes, RPC_FRAME_BYTES) ||
      !isBoundedCount(value.contentBytes) ||
      warning === undefined
    )
      return toMcpErrorResult("service_unavailable");
    return textResult({
      kind: "create",
      id: value.id,
      titleBytes: value.titleBytes,
      contentBytes: value.contentBytes,
      ...warning,
    });
  } catch {
    return toMcpErrorResult("service_unavailable");
  }
}

function projectAppendResult(result: BoundedWriteResult): CallToolResult {
  try {
    if (!result.ok) return toMcpErrorResult(socketFailureToCode(result.code));
    const value = result.envelope.result as unknown as Record<string, unknown>;
    const warning = syncWarningFields(value);
    if (
      value.kind !== "append" ||
      !isBoundedIdentifier(value.id) ||
      !isBoundedCount(value.fragmentBytes) ||
      warning === undefined
    )
      return toMcpErrorResult("service_unavailable");
    return textResult({
      kind: "append",
      id: value.id,
      fragmentBytes: value.fragmentBytes,
      ...warning,
    });
  } catch {
    return toMcpErrorResult("service_unavailable");
  }
}

function projectUpdateResult(result: BoundedWriteResult): CallToolResult {
  try {
    if (!result.ok) {
      return toMcpErrorResult(
        socketFailureToCode(result.code),
        result.code === "invalid_request" ? "request_rejected" : undefined,
      );
    }
    const value = result.envelope.result as unknown as Record<string, unknown>;
    const fields = value.appliedFields;
    const warning = syncWarningFields(value);
    if (
      value.kind !== "update" ||
      !isBoundedIdentifier(value.id) ||
      !Array.isArray(fields) ||
      fields.length === 0 ||
      fields.length > 6 ||
      new Set(fields).size !== fields.length ||
      fields.some(
        (field) =>
          !["title", "content", "notebookId", "tags", "pinned", "favorite"].includes(field),
      ) ||
      (Object.hasOwn(value, "contentBytes") && !isBoundedCount(value.contentBytes)) ||
      warning === undefined
    )
      return toMcpErrorResult("service_unavailable");
    const payload: Record<string, unknown> = {
      kind: "update",
      id: value.id,
      appliedFields: [...fields],
    };
    if (Object.hasOwn(value, "contentBytes")) payload.contentBytes = value.contentBytes;
    Object.assign(payload, warning);
    return textResult(payload);
  } catch {
    return toMcpErrorResult("service_unavailable");
  }
}

function isBoundedCount(value: unknown, maximum = NOOK_MCP_MAX_CONTENT_BYTES): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= maximum;
}

async function invokeStatus(
  client: NookdSocketClient,
  input: Record<string, unknown> = {},
): Promise<CallToolResult> {
  if (
    input === null ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== 0
  )
    return toMcpErrorResult("invalid_request");
  const result = await client.status();
  if (!result.ok) return toMcpErrorResult(socketFailureToCode(result.code));
  try {
    if (result.envelope.result.kind !== "status") return toMcpErrorResult("service_unavailable");
    // conflictedCount is passed through only when measured; absent means "not measured".
    const measured = result.envelope.result.conflictedCount;
    return textResult({
      kind: "status",
      lastSynced: result.envelope.result.lastSynced,
      hasUnsyncedChanges: result.envelope.result.hasUnsyncedChanges,
      ...(measured === undefined ? {} : { conflictedCount: measured }),
    });
  } catch {
    return toMcpErrorResult("service_unavailable");
  }
}

async function invokeListNotebooks(
  client: NookdSocketClient,
  input: Record<string, unknown> = {},
): Promise<CallToolResult> {
  if (
    input === null ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== 0
  )
    return toMcpErrorResult("invalid_request");
  const result = await client.listNotebooks();
  if (!result.ok) return toMcpErrorResult(socketFailureToCode(result.code));
  try {
    if (result.envelope.result.kind !== "notebooks") return toMcpErrorResult("service_unavailable");
    return textResult({ kind: "notebooks", notebooks: result.envelope.result.notebooks });
  } catch {
    return toMcpErrorResult("service_unavailable");
  }
}

async function invokeGetNote(
  noteReads: NoteReadService,
  input: GetNoteInput,
): Promise<CallToolResult> {
  const keys = Object.keys(input);
  if (keys.length === 1 && keys[0] === "handle") {
    const handle = input.handle;
    if (typeof handle !== "string" || !/^[0-9a-f]{32}$/.test(handle))
      return toMcpErrorResult("invalid_request");
    return projectNoteRead(await noteReads.getNote({ handle }));
  }
  const selectorKeys = keys.filter((key) =>
    ["id", "path", "notebookPath", "noteTitle"].includes(key),
  );
  const extraKeys = keys.filter((key) => !selectorKeys.includes(key));
  if (extraKeys.some((key) => !["page", "section", "integrityToken"].includes(key)))
    return toMcpErrorResult("invalid_request");
  const page = input.page;
  if (page !== undefined && (typeof page !== "number" || !Number.isInteger(page) || page < 0))
    return toMcpErrorResult("invalid_request");
  const section = input.section;
  if (
    section !== undefined &&
    (typeof section !== "number" || !Number.isInteger(section) || section < 0)
  )
    return toMcpErrorResult("invalid_request");
  if (page !== undefined && section !== undefined) return toMcpErrorResult("invalid_request");
  const integrityToken = input.integrityToken;
  if (
    integrityToken !== undefined &&
    (typeof integrityToken !== "string" || !/^[0-9a-f]{32}$/.test(integrityToken))
  )
    return toMcpErrorResult("invalid_request");
  let selector:
    | { readonly id: string }
    | { readonly path: string }
    | { readonly notebookPath?: string; readonly noteTitle: string };
  if (selectorKeys.length === 1 && selectorKeys[0] === "id") {
    const id = input.id;
    if (
      typeof id !== "string" ||
      !isSafeIdentifier(id) ||
      id.length > NOOK_MCP_MAX_IDENTIFIER_BYTES ||
      Buffer.byteLength(id, "utf8") > NOOK_MCP_MAX_IDENTIFIER_BYTES
    )
      return toMcpErrorResult("invalid_request");
    selector = { id };
  } else if (selectorKeys.length === 1 && selectorKeys[0] === "path") {
    const path = input.path;
    if (
      typeof path !== "string" ||
      path.length === 0 ||
      Buffer.byteLength(path, "utf8") > NOOK_MCP_MAX_NOTE_PATH_BYTES ||
      hasControlCharacter(path) ||
      path.includes("\\")
    )
      return toMcpErrorResult("invalid_request");
    try {
      parseExactNotePath(path);
    } catch {
      return toMcpErrorResult("invalid_request");
    }
    selector = { path };
  } else if (
    (selectorKeys.length === 1 && selectorKeys[0] === "noteTitle") ||
    (selectorKeys.length === 2 &&
      selectorKeys.includes("noteTitle") &&
      selectorKeys.includes("notebookPath"))
  ) {
    const noteTitle = input.noteTitle;
    const notebookPath = input.notebookPath;
    if (
      typeof noteTitle !== "string" ||
      noteTitle.length === 0 ||
      Buffer.byteLength(noteTitle, "utf8") > NOOK_MCP_MAX_TITLE_BYTES ||
      hasControlCharacter(noteTitle) ||
      (selectorKeys.length === 2 &&
        (typeof notebookPath !== "string" ||
          notebookPath.length === 0 ||
          Buffer.byteLength(notebookPath, "utf8") > NOOK_MCP_MAX_NOTE_PATH_BYTES ||
          hasControlCharacter(notebookPath)))
    )
      return toMcpErrorResult("invalid_request");
    selector =
      selectorKeys.length === 1
        ? { noteTitle }
        : { notebookPath: notebookPath as string, noteTitle };
  } else return toMcpErrorResult("invalid_request");
  return projectNoteRead(
    await noteReads.getNote({
      ...selector,
      ...(page === undefined ? {} : { page }),
      ...(section === undefined ? {} : { section }),
      ...(integrityToken === undefined ? {} : { integrityToken }),
    }),
  );
}

function projectNoteRead(answer: NoteReadAnswer): CallToolResult {
  if (answer.kind === "error") return toMcpErrorResult(answer.code);
  return textResult(answer.payload);
}

async function invokeRequestSync(
  client: NookdSocketClient,
  input: Record<string, unknown> = {},
): Promise<CallToolResult> {
  if (
    input === null ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== 0
  )
    return toMcpErrorResult("invalid_request");
  let result: Awaited<ReturnType<NookdSocketClient["requestSync"]>>;
  try {
    result = await client.requestSync();
  } catch {
    return toMcpErrorResult("service_unavailable");
  }
  if (!result.ok) return toMcpErrorResult(socketFailureToCode(result.code));
  try {
    const value = result.envelope.result;
    if (
      value.kind !== "sync" ||
      (value.status !== "idle" && value.status !== "synced") ||
      typeof value.pendingSync !== "boolean" ||
      !isBoundedCount(value.attempts, 8)
    )
      return toMcpErrorResult("service_unavailable");
    return textResult({
      kind: "sync",
      status: value.status,
      pendingSync: value.pendingSync,
      attempts: value.attempts,
    });
  } catch {
    return toMcpErrorResult("service_unavailable");
  }
}

function textResult(payload: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

/**
 * MCP-side tool callback. Validates the input shape and bounds
 * BEFORE invoking the socket client; any deviation collapses to
 * a categorical MCP error result.
 */
async function invokeSearch(
  client: NookdSocketClient,
  input: SearchInput,
): Promise<CallToolResult> {
  let normalised: NormalisedSearchInput | NormalisedSearchFailure;
  try {
    normalised = normaliseSearchInput(input);
  } catch {
    return toMcpErrorResult("invalid_request");
  }
  if (!normalised.ok) {
    return toMcpErrorResult(normalised.code);
  }
  let result: Awaited<ReturnType<NookdSocketClient["search"]>>;
  try {
    result = await client.search({ query: normalised.query });
  } catch {
    return toMcpErrorResult("service_unavailable");
  }
  if (!result.ok) {
    return toMcpErrorResult(socketFailureToCode(result.code));
  }
  try {
    if (result.envelope.result.kind !== "search") return toMcpErrorResult("service_unavailable");
    const notes = result.envelope.result.notes.map((note) => ({ title: note.title }));
    const payload = {
      kind: "search",
      notes: normalised.limit === undefined ? notes : notes.slice(0, normalised.limit),
    };
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(payload),
        },
      ],
    };
  } catch {
    return toMcpErrorResult("service_unavailable");
  }
}

/**
 * Direct (non-SDK) tool invocation. Mirrors the SDK callback
 * logic exactly so unit tests can exercise the boundary without
 * standing up an MCP transport.
 */
async function callToolDirectly(
  client: NookdSocketClient,
  noteReads: NoteReadService,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  if (name === NOOK_MCP_ALLOWED_TOOL_NAME) return invokeSearch(client, args as SearchInput);
  if (name === NOOK_MCP_STATUS_TOOL_NAME) return invokeStatus(client, args);
  if (name === NOOK_MCP_LIST_NOTEBOOKS_TOOL_NAME) return invokeListNotebooks(client, args);
  if (name === NOOK_MCP_GET_NOTE_TOOL_NAME) return invokeGetNote(noteReads, args as GetNoteInput);
  if (name === NOOK_MCP_CREATE_NOTE_TOOL_NAME)
    return invokeCreateNote(client, noteReads, args as CreateNoteInput);
  if (name === NOOK_MCP_APPEND_NOTE_TOOL_NAME)
    return invokeAppendNote(client, noteReads, args as AppendNoteInput);
  if (name === NOOK_MCP_UPDATE_NOTE_TOOL_NAME)
    return invokeUpdateNote(client, noteReads, args as UpdateNoteInput);
  if (name === NOOK_MCP_DELETE_NOTE_TOOL_NAME)
    return invokeDeleteNote(client, noteReads, args as DeleteNoteInput);
  if (name === NOOK_MCP_SYNC_TOOL_NAME) return invokeRequestSync(client, args);
  return toMcpErrorResult("unknown_tool");
}

interface NormalisedSearchInput {
  readonly ok: true;
  readonly query: string;
  readonly limit?: number;
}
interface NormalisedSearchFailure {
  readonly ok: false;
  readonly code: NookMcpErrorCode;
}

function normaliseSearchInput(input: SearchInput): NormalisedSearchInput | NormalisedSearchFailure {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "invalid_request" };
  }
  const keys = Object.keys(input);
  if (keys.some((key) => key !== "query" && key !== "limit")) {
    return { ok: false, code: "invalid_request" };
  }
  const query = (input as { query?: unknown }).query;
  if (typeof query !== "string") {
    return { ok: false, code: "invalid_request" };
  }
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    return { ok: false, code: "invalid_request" };
  }
  if (hasControlCharacter(trimmed)) {
    return { ok: false, code: "invalid_request" };
  }
  if (Buffer.byteLength(trimmed, "utf8") > NOOK_MCP_MAX_QUERY_BYTES) {
    return { ok: false, code: "invalid_request" };
  }
  // `limit` is optional; the proxy applies it to the returned
  // title-only hits after validation. The daemon RPC stays `{ query }`.
  const limit = (input as { limit?: unknown }).limit;
  if (
    limit !== undefined &&
    (typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > NOOK_MCP_MAX_LIMIT)
  ) {
    return { ok: false, code: "invalid_request" };
  }
  return { ok: true, query: trimmed, ...(typeof limit === "number" ? { limit } : {}) };
}

/**
 * Map a Stage 5 RPC error envelope code to the closed MCP vocabulary.
 * The Stage 5 set is the closed authoritative vocabulary; every code is
 * passed through unchanged so the proxy never invents an externally
 * visible category.  Anything outside the Stage 5 set falls back to
 * `service_unavailable`.
 *
 * Note: prior to PR-64 this function deliberately collapsed `stale_revision`
 * and `conflict` into `service_unavailable` (Astra finding P1-6).  The
 * MCP vocabulary has now been widened to carry both categories so the
 * agent receives the same closed semantics the daemon emits.
 */
function socketFailureToCode(reason: NookdSocketFailure): NookMcpErrorCode {
  switch (reason) {
    case "invalid_request":
      return "invalid_request";
    case "too_large":
      return "too_large";
    case "permission_denied":
      return "permission_denied";
    case "stale_revision":
      return "stale_revision";
    case "conflict":
      return "conflict";
    case "sync_failed":
      return "sync_failed";
    case "vault_locked":
      return "vault_locked";
    case "not_found":
      return "not_found";
    case "local_sync_marker_failed":
      return "local_sync_marker_failed";
    case "unapproved_pending":
      return "unapproved_pending";
    case "unsupported_content":
      return "unsupported_content";
    case "sync_required":
      return "sync_required";
    case "service_unavailable":
      return "service_unavailable";
    default:
      return "service_unavailable";
  }
}
