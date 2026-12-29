/**
 * P — the size of a Notesnook content row exactly as core's sync collector
 * serializes it (ceiling step S0; measurement only, no caller gates on this
 * yet).
 *
 * The pipeline this replicates, from the vendored `@notesnook/core@8.1.3`
 * (`node_modules/@notesnook/core/dist/index.js`):
 *
 *   1. `SqliteBooleanPlugin.transformResult` (dist:1053-1077) reshapes every
 *      database row before any caller sees it:
 *        - a deleted row (`isDeleted`, dist:2603-2605: `!!deleted` and type
 *          is not `"trash"`) is truncated to `{deleted, synced, dateModified,
 *          id}` — before the boolean loop, so its `synced` is still the raw
 *          database value there;
 *        - otherwise each present boolean property (`BooleanProperties`,
 *          dist:924-936) becomes `row[key] === 1`, so a NULL database
 *          boolean stringifies as `false` (5 bytes), not `null` (4);
 *        - then the type's DataMapper runs (`tiptap`, dist:948-951): a
 *          truthy `conflicted` is `JSON.parse`d to an object, and a locked
 *          row's `data` is `JSON.parse`d to its Cipher object. There is no
 *          mapper for `tiny`, so a `tiny` row's `conflicted` stays stored
 *          text at this stage.
 *   2. `filterSyncableItems` (dist:6739-6756) deletes `synced`, replaces a
 *      `localOnly` row with the tombstone `{id, deleted: true,
 *      dateModified}`, and otherwise `JSON.stringify`s the item. That
 *      string's UTF-8 byte length is P, the quantity
 *      {@link NOTESNOOK_ROW_BYTES} bounds.
 *
 * Input contract: a content row record, either raw database-shaped
 * (booleans `0`/`1`/`null`, `conflicted` stored JSON text or `null`, locked
 * `data` stored JSON text) or already plugin-shaped (booleans `false`/
 * `true`, `conflicted` a parsed object, locked `data` the parsed Cipher).
 * The two forms are brought to the same collector form: boolean
 * normalisation applies the plugin's `=== 1` rule, extended idempotently so
 * an already-normalised `true` stays `true` (the plugin itself only ever
 * sees raw `0`/`1`/`null`). Field set and order are the input's, minus
 * `synced`: database rows arrive in table-column order, and key order does
 * not affect the byte count, only the field set does — the content table
 * has no `migrated`/`remote` columns (those are in-memory flags core
 * deletes on upsert), so a real row's field set is exactly its columns.
 * A deleted row collapses to the plugin's truncated shape minus `synced`;
 * a `localOnly` row to the tombstone — both sized by their `id` and
 * `dateModified` only, whatever `data` holds.
 *
 * The projection is a shallow clone: string values (including `data`) are
 * referenced, never copied, so the only large allocation is the single
 * `JSON.stringify` result the collector itself builds. A stored
 * `conflicted`/locked-`data` string that is not valid JSON throws from
 * `JSON.parse`, exactly as the plugin's parse would on read; such a row
 * never reaches the collector.
 *
 * Contract edges, resolved for admission use (S1j review nits):
 *
 *   - A boolean property that is *present* with value `undefined`
 *     normalises to `false` here (the plugin's loop assigns
 *     `row[key] = row[key] === 1` for every present key), measuring
 *     `,"locked":false` where an absent key measures nothing. Real
 *     database/plugin rows never carry `undefined`; admission replicas
 *     must not emit it (the adapter's replica builder never does), so
 *     admission measures the stored form by construction.
 *   - A lone surrogate in a pre-storage JS string is escaped by
 *     `JSON.stringify` to six ASCII bytes, but core/SQLite storage turns
 *     it into three U+FFFD codepoints, which the collector stringifies
 *     back as nine UTF-8 bytes: measuring a pre-storage string
 *     undercounts pushed P by 3 bytes per lone surrogate. Admission
 *     therefore measures the stored form (the adapter replica builder
 *     substitutes the stored U+FFFD sequence); read-path parity on
 *     stored rows is exact without any substitution.
 */

import { Buffer } from "node:buffer";

import { NOTESNOOK_ROW_BYTES } from "./size-limits.js";

/**
 * Categorical warning on a local write whose produced row is larger than the
 * open-source Notesnook sync server's per-item limit. The note is still saved;
 * the warning only says it may not sync.
 */
export const SYNC_WARNING_MAY_EXCEED_SYNC_LIMIT = "may_exceed_sync_limit" as const;

export type NotesnookSyncWarning = typeof SYNC_WARNING_MAY_EXCEED_SYNC_LIMIT;

/** True when `value` is the one published sync-warning category. */
export function isNotesnookSyncWarning(value: unknown): value is NotesnookSyncWarning {
  return value === SYNC_WARNING_MAY_EXCEED_SYNC_LIMIT;
}

/**
 * Human-readable wording for every surface that shows the warning. The
 * ceiling comes from the open-source sync server and is unverified for the
 * hosted service, so this deliberately says "may".
 */
export const SYNC_WARNING_MESSAGE =
  "Saved locally, but this note may exceed the Notesnook sync server's item size limit as stored (HTML with block IDs, not its text) and may not sync or may hold up other changes waiting to sync. Splitting it into smaller notes would avoid this warning. The limit comes from the open-source sync server and is unverified for the hosted service.";

/**
 * Warning for a produced row's serialized size P, measured in UTF-8 bytes of
 * core's `JSON.stringify(row)` collector form. Exactly at the limit is
 * accepted with no warning; one byte over warns.
 */
export function syncWarningForRowBytes(rowBytes: number): NotesnookSyncWarning | undefined {
  return rowBytes > NOTESNOOK_ROW_BYTES ? SYNC_WARNING_MAY_EXCEED_SYNC_LIMIT : undefined;
}

/** Core's `BooleanProperties` set (dist:924-936), verbatim. */
const BOOLEAN_PROPERTIES: ReadonlySet<string> = new Set([
  "compressed",
  "deleted",
  "disabled",
  "favorite",
  "localOnly",
  "locked",
  "migrated",
  "pinned",
  "readonly",
  "remote",
  "synced",
]);

/**
 * The plugin's boolean rule (`row[key] === 1`, dist:1066-1070), extended
 * idempotently: `true` (already plugin-shaped) also normalises to `true`.
 */
function pluginBoolean(value: unknown): boolean {
  return value === true || value === 1;
}

/** A content row record in raw database shape or plugin shape. */
export type SyncRow = Readonly<Record<string, unknown>>;

/**
 * UTF-8 byte length of `JSON.stringify(row)` exactly as core's collector
 * would build it from this row after the SQLite plugin layer (P).
 */
export function syncRowBytes(row: SyncRow): number {
  // Plugin deleted-row truncation (dist:1057-1065), then the collector
  // deletes `synced` (dist:6744): what remains, in order, is
  // `{deleted, dateModified, id}` — `id`-length dependent, never `data`.
  if (Boolean(row["deleted"]) && row["type"] !== "trash") {
    return Buffer.byteLength(
      JSON.stringify({
        deleted: true,
        dateModified: row["dateModified"],
        id: row["id"],
      }),
      "utf8",
    );
  }

  // Shallow clone minus `synced` (dist:6744), preserving the input's field
  // set and order, with the plugin's boolean normalisation applied to each
  // present boolean property (dist:1066-1070). No string is copied here.
  const projected: Record<string, unknown> = {};
  for (const key of Object.keys(row)) {
    if (key === "synced") continue;
    const value = row[key];
    projected[key] = BOOLEAN_PROPERTIES.has(key) ? pluginBoolean(value) : value;
  }

  // Collector tombstone (dist:6748-6752): a `localOnly` row serializes as
  // `{id, deleted: true, dateModified}` whatever else it carries.
  if ("localOnly" in projected && projected["localOnly"] === true) {
    return Buffer.byteLength(
      JSON.stringify({
        id: projected["id"],
        deleted: true,
        dateModified: projected["dateModified"],
      }),
      "utf8",
    );
  }

  // The tiptap DataMapper (dist:948-951), applied after boolean
  // normalisation exactly as the plugin applies it: `conflicted` as the
  // parsed object, a locked row's `data` as the parsed Cipher. Values
  // already in parsed form are referenced unchanged.
  if (projected["type"] === "tiptap") {
    const conflicted: unknown = projected["conflicted"];
    if (conflicted) {
      projected["conflicted"] =
        typeof conflicted === "string" ? JSON.parse(conflicted) : conflicted;
    }
    const data: unknown = projected["data"];
    if (projected["locked"] === true && data) {
      projected["data"] = typeof data === "string" ? JSON.parse(data) : data;
    }
  }

  return Buffer.byteLength(JSON.stringify(projected), "utf8");
}
