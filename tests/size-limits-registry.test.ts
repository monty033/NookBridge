import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { SIZE_LIMITS } from "../src/core/size-limits.js";
import { MAX_NOTE_DOCUMENT_MARKDOWN_BYTES } from "../src/core/note-document-markdown.js";
import {
  MAX_NOTE_DOCUMENT_NATIVE_EMIT_BYTES,
  MAX_NOTE_DOCUMENT_NATIVE_DECODE_BYTES,
} from "../src/core/note-document-native.js";
import {
  MAX_NOTE_DOCUMENT_BLOCK_BYTES,
  MAX_NOTE_DOCUMENT_INLINE_BYTES,
  MAX_NOTE_DOCUMENT_OPAQUE_SENTINEL_BYTES,
  MAX_NOTE_DOCUMENT_OPAQUE_TEXT_BYTES,
  MAX_NOTE_DOCUMENT_OPAQUE_TEXT_TOTAL_BYTES,
  MAX_NOTE_DOCUMENT_REFERENCE_LABEL_BYTES,
  MAX_NOTE_DOCUMENT_REFERENCE_URL_BYTES,
} from "../src/core/note-document.js";
import { STAGE4_WRITE_LIMITS } from "../src/core/notesnook-write-contract.js";
import { MAX_RESULT_CONTENT_BYTES } from "../src/core/notesnook-write-composition.js";
import { MAX_NOTES_QUERY_BYTES, MAX_NOTES_GET_MARKDOWN_BYTES } from "../src/operator/notes-cli.js";
import { MAX_EDITOR_MARKDOWN_BYTES } from "../src/operator/notes-editor-runner.js";
import { MAX_NOTES_READ_QUERY_BYTES } from "../src/operator/notes-read-runtime.js";
import { NOTES_UNDO_CONTENT_MAX_BYTES } from "../src/operator/notes-undo-journal.js";
import { STAGE5_RPC_LIMITS } from "../src/service/rpc-protocol.js";
import { DEFAULT_EDIT_CENSUS_SPAN_TOKENS } from "../src/service/notes-edit-census.js";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src");

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

/**
 * The value of a numeric constant expression, or null when it is not one.
 *
 * Evaluating the expression rather than matching spellings is the point:
 * `65_536`, `65536`, `64 * 1024` and `1 << 16` are the same number, and all of
 * them are found. A definition that reads from the registry is an identifier,
 * so it evaluates to null and is not a hit — which is exactly the distinction
 * this test is built on.
 */
function constantValue(node: ts.Node): number | null {
  if (ts.isNumericLiteral(node)) return Number(node.text.replace(/_/g, ""));
  if (ts.isParenthesizedExpression(node)) return constantValue(node.expression);
  // `as const`, `as number` and `satisfies` wrap the value without changing it,
  // and `as const` is this codebase's idiom for a fixed constant.
  if (
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node)
  ) {
    return constantValue(node.expression);
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    const inner = constantValue(node.operand);
    return inner === null ? null : -inner;
  }
  if (ts.isBinaryExpression(node)) {
    const left = constantValue(node.left);
    const right = constantValue(node.right);
    if (left === null || right === null) return null;
    switch (node.operatorToken.kind) {
      case ts.SyntaxKind.AsteriskToken:
        return left * right;
      case ts.SyntaxKind.PlusToken:
        return left + right;
      case ts.SyntaxKind.MinusToken:
        return left - right;
      case ts.SyntaxKind.LessThanLessThanToken:
        return left << right;
      case ts.SyntaxKind.AsteriskAsteriskToken:
        return left ** right;
      default:
        return null;
    }
  }
  return null;
}

describe("size limit registry", () => {
  it("pins every limit at its current value", () => {
    // A change here is a deliberate limit change and belongs in a diff that
    // says so, together with the tests that exercise the new ceiling.
    expect(SIZE_LIMITS).toEqual({
      OPERATOR_FRAME_BYTES: 65_536,
      RPC_FRAME_BYTES: 65_536,
      RPC_RESPONSE_BYTES: 65_536,
      PROJECTION_MARKDOWN_BYTES: 65_536,
      RPC_CONTENT_BYTES: 27_000,
      RPC_QUERY_BYTES: 512,
      RPC_TITLE_BYTES: 256,
      DOCUMENT_TASK_TITLE_BYTES: 256,
      RPC_IDENTIFIER_BYTES: 256,
      RPC_REVISION_BYTES: 64,
      MCP_MESSAGE_BYTES: 65_536,
      MCP_QUERY_BYTES: 512,
      MCP_STDIO_MAX_BUFFER_BYTES: 33_554_432,
      MCP_SOCKET_IO_TIMEOUT_MS: 44_000,
      MCP_PAGING_THRESHOLD_BYTES: 65_536,
      MCP_PAGE_BYTES: 32_768,
      MCP_OUTLINE_MAX_ENTRIES: 256,
      MCP_CACHE_TOTAL_BYTES: 67_108_864,
      MCP_CACHE_MAX_ENTRIES: 8,
      MCP_CACHE_IDLE_TTL_MS: 600_000,
      MCP_CACHE_ABSOLUTE_TTL_MS: 3_600_000,
      MCP_PAGE_INDEX_ENTRY_CHARGE_BYTES: 16,
      MCP_OUTLINE_ENTRY_CHARGE_BYTES: 48,
      MCP_PREPARING_POLL_AFTER_MS: 2_000,
      MCP_PREPARING_MAX_CONCURRENT_FETCHES: 2,
      MCP_PREPARING_MAX_QUEUED_FETCHES: 16,
      MCP_PREPARING_HANDLE_TTL_MS: 3_642_000,
      STORED_CONTENT_BYTES: 262_144,
      STORED_CONTENT_READ_BYTES: 4_194_304,
      STAGING_READ_ROW_BYTES: 4_198_400,
      ADMISSION_ROW_BYTES: 262_144,
      NOTESNOOK_ROW_BYTES: 12_533_744,
      NOTESNOOK_ROW_GUARD_BYTES: 4_096,
      NOTESNOOK_ROW_ADMISSION_BYTES: 12_529_648,
      SYNC_ROW_PENDING_BUDGET_BYTES: 67_108_864,
      LEGACY_SYNC_ROW_CHARGE_BYTES: 262_144,
      REQUEST_BODY_BYTES: 2 * SIZE_LIMITS.ADMISSION_ROW_BYTES,
      RESPONSE_BODY_BYTES: 2 * SIZE_LIMITS.STORED_CONTENT_READ_BYTES,
      COMPOSITION_RELAY_BYTES: 262_144,
      LARGE_BODY_SLOT_BYTES: 8_388_608,
      MAIN_THREAD_ROW_CHARS: 262_144,
      WORKER_ROUTING_CHARS: 32_768,
      CHUNKED_SPAN_TOKENS: 128,
      CHUNKED_MAX_LIST_ITEMS: 150_000,
      CHUNKED_SINGLE_DIV_SPAN_BYTES: 2_097_152,
      CHUNKED_SINGLE_TABLE_SPAN_BYTES: 2_097_152,
      CHUNKED_READ_DEADLINE_MS: 30_000,
      NEGOTIATED_READ_REQUEST_TIMEOUT_MS: 42_000,
      NON_NEGOTIATED_ROW_BYTES: 262_144,
      PROJECTION_WORKER_OLD_GENERATION_MB: 256,
      PROJECTION_WORKER_YOUNG_GENERATION_MB: 32,
      PROJECTION_WORKER_STACK_MB: 8,
      BODY_RECEIVE_TIMEOUT_MS: 30_000,
      NATIVE_DECODE_BYTES: 8_388_608,
      NATIVE_EMIT_BYTES: 262_144,
      STORED_TITLE_BYTES: 1_024,
      FRAGMENT_BYTES: 32_768,
      MARKDOWN_CODEC_STORED_BYTES: 1_048_576,
      CONFLICT_RESOLVE_PAYLOAD_BYTES: 65_536,
      DOCUMENT_BLOCK_BYTES: 8_388_608,
      DOCUMENT_INLINE_BYTES: 8_388_608,
      DOCUMENT_OPAQUE_SENTINEL_BYTES: 128,
      DOCUMENT_OPAQUE_TEXT_BYTES: 8_192,
      DOCUMENT_OPAQUE_TEXT_TOTAL_BYTES: 16_384,
      DOCUMENT_REFERENCE_URL_BYTES: 2_048,
      DOCUMENT_REFERENCE_LABEL_BYTES: 256,
      PROJECTION_HTML_BYTES: 4_198_400,
      NOTES_GET_MARKDOWN_BYTES: 262_144,
      NOTES_QUERY_BYTES: 4_194_304,
      DOCUMENT_MARKDOWN_BYTES: 4_194_304,
      EDITOR_MARKDOWN_BYTES: 4_194_304,
      NOTES_READ_QUERY_BYTES: 4_194_304,
      NOTES_UNDO_CONTENT_BYTES: 4_194_304,
      UNDO_RECORD_BYTES: 65_536,
      UNDO_TOTAL_BYTES: 8_388_608,
    });
  });

  it("is what the enforcing modules actually use", () => {
    // Every assertion below reads a value exported by a module that enforces
    // the cap, so it fails if that module stops taking the value from the
    // registry. Comparing `SIZE_LIMITS.X` against `X` would assert nothing.
    expect(STAGE5_RPC_LIMITS.maxFrameBytes).toBe(SIZE_LIMITS.RPC_FRAME_BYTES);
    expect(STAGE5_RPC_LIMITS.maxResponseBytes).toBe(SIZE_LIMITS.RPC_RESPONSE_BYTES);
    expect(STAGE5_RPC_LIMITS.maxContentBytes).toBe(SIZE_LIMITS.RPC_CONTENT_BYTES);
    expect(STAGE5_RPC_LIMITS.maxQueryBytes).toBe(SIZE_LIMITS.RPC_QUERY_BYTES);
    expect(STAGE5_RPC_LIMITS.maxTitleBytes).toBe(SIZE_LIMITS.RPC_TITLE_BYTES);
    expect(STAGE5_RPC_LIMITS.maxIdentifierBytes).toBe(SIZE_LIMITS.RPC_IDENTIFIER_BYTES);
    expect(STAGE4_WRITE_LIMITS.maxContentBytes).toBe(SIZE_LIMITS.STORED_CONTENT_BYTES);
    expect(STAGE4_WRITE_LIMITS.maxFragmentBytes).toBe(SIZE_LIMITS.FRAGMENT_BYTES);
    expect(MAX_NOTE_DOCUMENT_NATIVE_EMIT_BYTES).toBe(SIZE_LIMITS.NATIVE_EMIT_BYTES);
    expect(MAX_NOTE_DOCUMENT_NATIVE_DECODE_BYTES).toBe(SIZE_LIMITS.NATIVE_DECODE_BYTES);
    expect(MAX_NOTE_DOCUMENT_BLOCK_BYTES).toBe(SIZE_LIMITS.DOCUMENT_BLOCK_BYTES);
    expect(MAX_NOTE_DOCUMENT_INLINE_BYTES).toBe(SIZE_LIMITS.DOCUMENT_INLINE_BYTES);
    expect(MAX_NOTE_DOCUMENT_OPAQUE_SENTINEL_BYTES).toBe(
      SIZE_LIMITS.DOCUMENT_OPAQUE_SENTINEL_BYTES,
    );
    expect(MAX_NOTE_DOCUMENT_OPAQUE_TEXT_BYTES).toBe(SIZE_LIMITS.DOCUMENT_OPAQUE_TEXT_BYTES);
    expect(MAX_NOTE_DOCUMENT_OPAQUE_TEXT_TOTAL_BYTES).toBe(
      SIZE_LIMITS.DOCUMENT_OPAQUE_TEXT_TOTAL_BYTES,
    );
    expect(MAX_NOTE_DOCUMENT_REFERENCE_URL_BYTES).toBe(SIZE_LIMITS.DOCUMENT_REFERENCE_URL_BYTES);
    expect(MAX_NOTE_DOCUMENT_REFERENCE_LABEL_BYTES).toBe(
      SIZE_LIMITS.DOCUMENT_REFERENCE_LABEL_BYTES,
    );
    expect(MAX_NOTE_DOCUMENT_MARKDOWN_BYTES).toBe(SIZE_LIMITS.DOCUMENT_MARKDOWN_BYTES);
    expect(MAX_NOTES_GET_MARKDOWN_BYTES).toBe(SIZE_LIMITS.NOTES_GET_MARKDOWN_BYTES);
    expect(MAX_NOTES_QUERY_BYTES).toBe(SIZE_LIMITS.NOTES_QUERY_BYTES);
    expect(MAX_NOTES_READ_QUERY_BYTES).toBe(SIZE_LIMITS.NOTES_READ_QUERY_BYTES);
    expect(MAX_EDITOR_MARKDOWN_BYTES).toBe(SIZE_LIMITS.EDITOR_MARKDOWN_BYTES);
    expect(NOTES_UNDO_CONTENT_MAX_BYTES).toBe(SIZE_LIMITS.NOTES_UNDO_CONTENT_BYTES);
    expect(MAX_RESULT_CONTENT_BYTES).toBe(SIZE_LIMITS.COMPOSITION_RELAY_BYTES);
    expect(DEFAULT_EDIT_CENSUS_SPAN_TOKENS).toBe(SIZE_LIMITS.CHUNKED_SPAN_TOKENS);
  });

  it("is a leaf module: it defines numbers and imports nothing", () => {
    // Two boundary tests allow this module into the codec's and the write
    // composition's import lists on the grounds that it pulls in nothing of its
    // own. Nothing else checks that, so check it here.
    const source = readFileSync(resolve(SRC, "core", "size-limits.ts"), "utf8");
    const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]);
    expect(imports).toEqual([]);
  });

  it("keeps the invariants that make the caps safe to reason about", () => {
    // The read threshold must not be tighter than what admission accepts: a row
    // the write path admitted has to stay openable. Asserted as an ordering, not
    // an equality, because the two move at different times by design — the read
    // side can rise first, admission never gets ahead of it.
    expect(SIZE_LIMITS.STORED_CONTENT_READ_BYTES).toBeGreaterThanOrEqual(
      SIZE_LIMITS.ADMISSION_ROW_BYTES,
    );
    // The inbound contract cap is the entry-point bound and stays at least as
    // loose as the rule applied to what the path produces.
    expect(SIZE_LIMITS.STORED_CONTENT_BYTES).toBeGreaterThanOrEqual(
      SIZE_LIMITS.ADMISSION_ROW_BYTES,
    );
    // Keep-both conflict resolution writes a side verbatim, bounded only by the
    // inbound cap and never through the admission guard, so the read threshold
    // has to cover the inbound cap as well as admission.
    expect(SIZE_LIMITS.STORED_CONTENT_READ_BYTES).toBeGreaterThanOrEqual(
      SIZE_LIMITS.STORED_CONTENT_BYTES,
    );
    // The content cap has to survive JSON escaping of the whole body plus the
    // rest of the envelope: 2x the body for escaping, and roughly 5 KiB of id,
    // revision, title and tag fields. This is the assertion that fails if the
    // cap is raised without raising the frame.
    expect(2 * SIZE_LIMITS.RPC_CONTENT_BYTES + 5_200).toBeLessThanOrEqual(
      SIZE_LIMITS.RPC_FRAME_BYTES,
    );
    // Wire bodies retain the deliberate 2x projection/escape allowance, and each
    // direction tracks its own rule: a request body follows admission, a response
    // body follows the read threshold. Kept as two relationships rather than one
    // value so the read side can be widened without widening what may be sent.
    expect(SIZE_LIMITS.REQUEST_BODY_BYTES).toBe(2 * SIZE_LIMITS.ADMISSION_ROW_BYTES);
    expect(SIZE_LIMITS.RESPONSE_BODY_BYTES).toBe(2 * SIZE_LIMITS.STORED_CONTENT_READ_BYTES);
    expect(SIZE_LIMITS.RESPONSE_BODY_BYTES).toBeGreaterThanOrEqual(SIZE_LIMITS.REQUEST_BODY_BYTES);
    // The shared slot holds one operation of either direction, so it must be able
    // to hold whichever is larger. Asserted both ways round rather than as an
    // equality with one of them, which is what the old single constant did.
    expect(SIZE_LIMITS.LARGE_BODY_SLOT_BYTES).toBeGreaterThanOrEqual(
      SIZE_LIMITS.REQUEST_BODY_BYTES,
    );
    expect(SIZE_LIMITS.LARGE_BODY_SLOT_BYTES).toBeGreaterThanOrEqual(
      SIZE_LIMITS.RESPONSE_BODY_BYTES,
    );
    // A relayed result is a caller's text for a Markdown write and a produced row
    // for a native one, so the relay bound has to cover both sources.
    expect(SIZE_LIMITS.COMPOSITION_RELAY_BYTES).toBeGreaterThanOrEqual(
      SIZE_LIMITS.STORED_CONTENT_BYTES,
    );
    expect(SIZE_LIMITS.COMPOSITION_RELAY_BYTES).toBeGreaterThanOrEqual(
      SIZE_LIMITS.ADMISSION_ROW_BYTES,
    );
    // This equality is permanent by definition: a read without `accept` is
    // bounded by the frame it has to fit, so the projection bound is that
    // frame. A body read is what moves content past it.
    expect(SIZE_LIMITS.PROJECTION_MARKDOWN_BYTES).toBe(SIZE_LIMITS.RPC_RESPONSE_BYTES);
    // The serializer measures the JSON envelope, which is always larger than the
    // row it carries, so it binds before the adapter's admission check does.
    expect(SIZE_LIMITS.NATIVE_EMIT_BYTES).toBeLessThanOrEqual(SIZE_LIMITS.ADMISSION_ROW_BYTES);
    // On the read paths the decoder is charged on a row the read threshold has
    // already admitted, so that threshold is the read side's ceiling. It is not a
    // global one: the write adapter also decodes rows straight from its own store
    // (`notesnook-write-adapter.ts`), under this same entry. The decode bound
    // sits at twice the read threshold (4 MiB second step): it measures the
    // whole JSON envelope while the read threshold sizes from `data`, and the
    // JSON overhead over a row at exactly the threshold is what the factor
    // covers.
    expect(SIZE_LIMITS.NATIVE_DECODE_BYTES).toBeGreaterThanOrEqual(
      SIZE_LIMITS.STORED_CONTENT_READ_BYTES,
    );
    // The row gate judges P, which is never smaller than `data`, so it sits at
    // or above the data-size companion. The exact value is the 4 MiB step's
    // derivation: four MiB plus the 4 KiB allowance for row overhead and
    // field-form drift (M8). A value at exactly 4 MiB would refuse a plain
    // 4 MiB row (its P carries the row overhead).
    expect(SIZE_LIMITS.STAGING_READ_ROW_BYTES).toBe(4 * 1_048_576 + 4_096);
    expect(SIZE_LIMITS.STAGING_READ_ROW_BYTES).toBeGreaterThanOrEqual(
      SIZE_LIMITS.STORED_CONTENT_READ_BYTES,
    );
    // And what the serializer emits, the decoder must be able to open again —
    // otherwise the bridge writes a document it cannot read back. This is the
    // property the two entries exist to express, and neither bound against the
    // read threshold implies it.
    expect(SIZE_LIMITS.NATIVE_EMIT_BYTES).toBeLessThanOrEqual(SIZE_LIMITS.NATIVE_DECODE_BYTES);
    // The codec's guard is looser than the admission rule on purpose: it bounds
    // allocation, and the adapter measures the produced row against admission
    // afterwards. `tests/write-implies-readable.test.ts` proves that
    // check binds, including for an injected codec that ignores this value.
    expect(SIZE_LIMITS.MARKDOWN_CODEC_STORED_BYTES).toBeGreaterThan(
      SIZE_LIMITS.ADMISSION_ROW_BYTES,
    );
    // The daemon store retains at least one maximum-size record.
    expect(SIZE_LIMITS.UNDO_TOTAL_BYTES).toBeGreaterThan(SIZE_LIMITS.UNDO_RECORD_BYTES);
    // Batch-jam guard (S1j): admission is the server ceiling minus exactly
    // the 4 KiB guard, and the pending budget admits five maximum rows
    // but not six — seven near-ceiling rows would jam one 100 MiB push
    // message (≈117 MB of cipher), and their ciphers at five rows
    // (≈83.6M chars at the exact base64url length for the admission
    // bound) stay inside that limit. At 4 MiB rows exactly sixteen fit.
    expect(SIZE_LIMITS.NOTESNOOK_ROW_ADMISSION_BYTES).toBe(
      SIZE_LIMITS.NOTESNOOK_ROW_BYTES - SIZE_LIMITS.NOTESNOOK_ROW_GUARD_BYTES,
    );
    expect(SIZE_LIMITS.NOTESNOOK_ROW_GUARD_BYTES).toBe(4_096);
    expect(5 * SIZE_LIMITS.NOTESNOOK_ROW_ADMISSION_BYTES).toBeLessThanOrEqual(
      SIZE_LIMITS.SYNC_ROW_PENDING_BUDGET_BYTES,
    );
    expect(6 * SIZE_LIMITS.NOTESNOOK_ROW_ADMISSION_BYTES).toBeGreaterThan(
      SIZE_LIMITS.SYNC_ROW_PENDING_BUDGET_BYTES,
    );
    expect(16 * 4_194_304).toBe(SIZE_LIMITS.SYNC_ROW_PENDING_BUDGET_BYTES);
    expect(17 * 4_194_304).toBeGreaterThan(SIZE_LIMITS.SYNC_ROW_PENDING_BUDGET_BYTES);
    // Cipher arithmetic behind the budget: base64url(P+16) at the
    // admission bound is 16,710,219 chars; five rows fit the 100 MiB
    // message limit, seven do not.
    expect(5 * 16_710_219).toBeLessThan(100 * 1024 * 1024);
    expect(7 * 16_710_219).toBeGreaterThan(100 * 1024 * 1024);
    // The legacy charge is fixed at today's admission bound and does not
    // derive from ADMISSION_ROW_BYTES, which rises in later steps.
    expect(SIZE_LIMITS.LEGACY_SYNC_ROW_CHARGE_BYTES).toBe(262_144);
    expect(SIZE_LIMITS.LEGACY_SYNC_ROW_CHARGE_BYTES).toBe(SIZE_LIMITS.ADMISSION_ROW_BYTES);
    // Deliberately not asserted: that a single-frame response can carry a
    // maximum-size stored row. It cannot, which is why a large note is refused
    // `oversize` there rather than returned whole; a protocol-2 body read up to
    // `RESPONSE_BODY_BYTES` is what returns it in one piece.
  });

  it("defines named byte caps by import, not by literal", () => {
    // The risk this guards is a cap defined away from the registry, so that a
    // later change leaves it behind. The rule is the inverse of "must not be a
    // literal": a cap must BE an imported binding. A literal, a product, a
    // property read off another constants table, a call or a local alias is
    // reported, because each is a second definition site.
    //
    // Fixed-size primitives are not caps and are excluded by name: key, nonce,
    // tag, salt, hash and frame-prefix lengths are properties of a format.
    const fixedPrimitive = /(KEY|NONCE|TAG|SALT|HASH|DIGEST|IV|PREFIX)_?bytes$/i;
    const allowed = new Map([
      [
        "config/service-config.ts: SERVICE_CONFIG_MAX_BYTES",
        "the service config file, not note content",
      ],
      [
        "core/note-document-version-claim.ts: MARKDOWN_VERSION_CLAIM_MAX_HEADER_BYTES",
        "the window scanned for the version header; it never refuses a note",
      ],
      [
        "core/note-document.ts: MAX_NOTE_DOCUMENT_OPAQUE_PAYLOAD_BYTES",
        "a policy zero, not a budget",
      ],
      ["service/exact-note-path-resolver.ts: MAX_PATH_BYTES", "a path or title length, not a body"],
      ["operator/path-diagnostic.ts: MAX_PATH_BYTES", "a path length"],
      ["operator/locked-note-proof.ts: MAX_PATH_BYTES", "a path length"],
      ["mcp/nook-mcp-server.ts: NOOK_MCP_MAX_NOTE_PATH_BYTES", "a path length"],
      ["mcp/nook-mcp-server.ts: NOOK_MCP_MAX_REVISION_BYTES", "a revision id length"],
      ["settings/notebook-index.ts: MAX_ID_BYTES", "an id length"],
      ["operator/notes-production-runtime.ts: SOURCE_ID_MAX_BYTES", "an id length"],
      ["operator/notes-production-runtime.ts: HANDLE_PAYLOAD_MAX_BYTES", "a handle length"],
      ["cli.ts: MAX_UPLOAD_CONFIRMATION_BYTES", "a confirmation word length"],
      [
        "keystore/systemd-credential-keystore.ts: SYSTEMD_CREDENTIAL_MAX_BYTES",
        "a credential file read, not note content",
      ],
      [
        "config/lock.ts: MAX_LOCK_RECORD_BYTES",
        "a lock holder record read, not note content (#370)",
      ],
      ["service/operator-capabilities.ts: MAX_DIRECTORY_FILE_BYTES", "a passwd/group file read"],
      ["service/socket-group-resolver.ts: MAX_GROUP_FILE_BYTES", "a passwd/group file read"],
      ["service/peer-credentials.ts: MAX_HELPER_STDOUT_BYTES", "helper stdout, not note content"],
      ["service/operator-socket-server.ts: UNIX_SOCKET_PATH_MAX_BYTES", "a socket path length"],
      ["service/rpc-protocol.ts: PREFLIGHT_ARRAY_ENVELOPE_BYTES", "envelope overhead arithmetic"],
      [
        "service/rpc-protocol.ts: PREFLIGHT_ENVELOPE_OVERHEAD_BYTES",
        "envelope overhead arithmetic, not a body cap",
      ],
      [
        "core/note-document.ts: MAX_NOTE_DOCUMENT_TEXT_BYTES",
        "re-export of MAX_NOTE_DOCUMENT_INLINE_BYTES, which is DOCUMENT_INLINE_BYTES",
      ],
      [
        "service/rpc-protocol.ts: PREFLIGHT_ITEM_STRUCTURE_BYTES",
        "a frozen record of per-field structural sizes, not a single budget",
      ],
      [
        "service/nookd-server.ts: MAX_PAYLOAD_BYTES",
        "the frame payload bound: the registry frame minus its four-byte prefix",
      ],
      [
        "service/nookd-server.ts: MAX_PENDING_BYTES",
        "twice the wire frame: a per-connection read budget, not a note cap",
      ],
    ]);
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      if (resolve(file) === resolve(SRC, "core", "size-limits.ts")) continue;
      const ast = ts.createSourceFile(
        "scan.ts",
        readFileSync(file, "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      // Bindings this file imports. A cap has to be one of these, not merely a
      // local name that happens to hold the same number.
      const imported = new Set<string>();
      for (const statement of ast.statements) {
        if (!ts.isImportDeclaration(statement) || !statement.importClause) continue;
        const bindings = statement.importClause.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) imported.add(element.name.text);
        } else if (bindings && ts.isNamespaceImport(bindings)) {
          imported.add(bindings.name.text);
        } else if (statement.importClause.name) {
          imported.add(statement.importClause.name.text);
        }
      }
      const visit = (node: ts.Node): void => {
        // Module consts, and the object members both published limit tables are
        // built from, plus class fields — the shapes a cap can hide in.
        let name: string | undefined;
        let initializer: ts.Expression | undefined;
        let isAssignment = false;
        // Module constants are SCREAMING_SNAKE. A camelCase `contentBytes` is
        // a field on a value object, not a cap, so properties are only checked
        // in the assignment shape below.
        if (
          ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          /^[A-Z][A-Z0-9_]*$/.test(node.name.text)
        ) {
          name = node.name.text;
          initializer = node.initializer;
        } else if (
          // `limitsTable.maxBodyBytes = 65_536;` — how both published limit
          // tables are built, and the shape a new cap would arrive in.
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isPropertyAccessExpression(node.left) &&
          ts.isIdentifier(node.left.name)
        ) {
          name = node.left.name.text;
          initializer = node.right;
          isAssignment = true;
        }
        if (name !== undefined && initializer !== undefined) {
          // Both `MAX_FRAME_BYTES` and the camelCase `maxBodyBytes`. An
          // assignment also has to be named like a cap: `payload.contentBytes
          // = ...` is a value field, and both published tables use `max*`.
          const capShaped = !isAssignment || /^max/i.test(name);
          if (/bytes$/i.test(name) && capShaped && !fixedPrimitive.test(name)) {
            // A cap must BE an imported value. Anything else — a literal, a
            // derived product, a property read off another table — is a second
            // definition site, and a derived one is the shape that hid a
            // production 1 MiB cap from this check.
            // A cap must BE an imported value, not a local alias of one: two
            // hops — a literal into a non-`bytes` name, then that name into a
            // cap — would otherwise be invisible.
            if (ts.isIdentifier(initializer)) {
              if (imported.has(initializer.text)) return;
              const key = `${file.slice(SRC.length + 1)}: ${name}`;
              if (!allowed.has(key)) offenders.push(`${key} = (local alias)`);
              return;
            }
            // Only numeric forms can be a rewritten cap; an object literal or a
            // call is configuration, not a budget.
            const numeric =
              ts.isBinaryExpression(initializer) ||
              ts.isPropertyAccessExpression(initializer) ||
              ts.isNumericLiteral(initializer) ||
              ts.isAsExpression(initializer) ||
              ts.isSatisfiesExpression(initializer) ||
              ts.isTypeAssertionExpression(initializer) ||
              ts.isCallExpression(initializer);
            if (!numeric) return;
            const value = constantValue(initializer);
            if (value === 0) return; // a policy zero, not a size budget
            const key = `${file.slice(SRC.length + 1)}: ${name}`;
            if (!allowed.has(key)) {
              offenders.push(value === null ? `${key} = (derived)` : `${key} = ${value}`);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
    }
    expect(offenders).toEqual([]);
  });
});
