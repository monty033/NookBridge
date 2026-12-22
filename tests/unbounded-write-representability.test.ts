/**
 * F1 adversarial representability: the decoder's per-block shortcut must never
 * claim the Markdown grammar can represent text it cannot.
 *
 * The shortcut skips the round-trip probe for "obviously representable" plain
 * text. Getting that wrong turns a preserved native block into a typed one, and
 * a later update then rewrites the stored row through the legacy codec and
 * loses content. This file generates adversarial documents from every Unicode
 * whitespace class, the Markdown-significant characters, leading/trailing
 * whitespace, line separators, headings and nesting, and asserts the observable
 * property: whenever a document decodes, its projection must not throw.
 *
 * The generator is deterministic and the file takes the first 1,000 documents,
 * so the gate covers a stable, seeded subset of the full space.
 */

import { Buffer } from "node:buffer";

import { describe, expect, it } from "vitest";

import {
  decodeNoteDocumentNative,
  type NativeNoteBinding,
} from "../src/core/note-document-native.js";
import {
  parseNoteDocumentMarkdown,
  serializeNoteDocumentMarkdown,
} from "../src/core/note-document-markdown.js";

const BINDING: NativeNoteBinding = Object.freeze({ noteId: "note-1", revision: "rev" });

/** Every JavaScript whitespace code point the parser can meet. */
const WHITESPACES = [
  "\t",
  "\n",
  "\v",
  "\f",
  "\r",
  " ",
  "\u00a0",
  "\u1680",
  "\u2000",
  "\u2001",
  "\u2002",
  "\u2003",
  "\u2004",
  "\u2005",
  "\u2006",
  "\u2007",
  "\u2008",
  "\u2009",
  "\u200a",
  "\u2028",
  "\u2029",
  "\u202f",
  "\u205f",
  "\u3000",
  "\ufeff",
] as const;

/** Characters that can open, close or change a Markdown construct. */
const MARKDOWN = [
  "#",
  "##",
  "###",
  "-",
  "*",
  "+",
  ">",
  ":",
  "```",
  "|",
  "[",
  "]",
  "(",
  ")",
  "_",
  "~",
  "\\",
  "!",
  "1.",
  "2)",
  "<",
  "&",
  "=",
  "{",
  "}",
] as const;

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

interface AdversarialDocument {
  readonly label: string;
  readonly html: string;
}

/** Build the adversarial document space, deterministically ordered. */
function adversarialDocuments(): AdversarialDocument[] {
  const texts: Array<{ label: string; text: string }> = [];
  for (const ws of WHITESPACES) {
    const name = `U+${(ws.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;
    texts.push({ label: `${name} leading`, text: `${ws}leading` });
    texts.push({ label: `${name} trailing`, text: `trailing${ws}` });
    texts.push({ label: `${name} middle`, text: `mid${ws}dle` });
    texts.push({ label: `${name} alone`, text: ws });
    texts.push({ label: `${name} doubled`, text: `${ws}${ws}double` });
  }
  for (const md of MARKDOWN) {
    texts.push({ label: `${JSON.stringify(md)} leading`, text: `${md} marker` });
    texts.push({ label: `${JSON.stringify(md)} middle`, text: `word ${md} word` });
    texts.push({ label: `${JSON.stringify(md)} repeated`, text: `${md}${md}${md}` });
    texts.push({ label: `${JSON.stringify(md)} adjacent`, text: `a${md}b` });
  }
  for (const ws of WHITESPACES) {
    for (const md of MARKDOWN) {
      texts.push({
        label: `${JSON.stringify(ws)} then ${JSON.stringify(md)}`,
        text: `${ws}${md} x`,
      });
      texts.push({
        label: `${JSON.stringify(md)} then ${JSON.stringify(ws)}`,
        text: `${md}${ws}x`,
      });
    }
  }

  const documents: AdversarialDocument[] = [];
  const wrappers: Array<{ label: string; render: (inner: string) => string }> = [
    { label: "paragraph", render: (inner) => `<p>${inner}</p>` },
    { label: "heading-1", render: (inner) => `<h1>${inner}</h1>` },
    { label: "heading-2", render: (inner) => `<h2>${inner}</h2>` },
    { label: "heading-3", render: (inner) => `<h3>${inner}</h3>` },
    {
      label: "second-paragraph",
      render: (inner) => `<p>first</p><p>${inner}</p>`,
    },
    {
      label: "blockquote",
      render: (inner) => `<blockquote><p>${inner}</p></blockquote>`,
    },
    {
      label: "nested-list",
      render: (inner) => `<ul><li><p>${inner}</p></li></ul>`,
    },
  ];
  for (const { label: textLabel, text } of texts) {
    for (const wrapper of wrappers) {
      documents.push({
        label: `${wrapper.label}: ${textLabel}`,
        html: `<div data-type="document">${wrapper.render(escapeHtml(text))}</div>`,
      });
    }
  }
  return documents;
}

const DOCUMENTS = adversarialDocuments();
const SEEDED_SUBSET = DOCUMENTS.slice(0, 1_000);

describe("F1 adversarial representability", () => {
  it("generates at least 1,000 documents", () => {
    expect(DOCUMENTS.length).toBeGreaterThanOrEqual(1_000);
  });

  it("never decodes a document the Markdown grammar cannot represent", () => {
    for (const doc of SEEDED_SUBSET) {
      let decoded: ReturnType<typeof decodeNoteDocumentNative>;
      try {
        decoded = decodeNoteDocumentNative({ type: "html", data: doc.html }, BINDING);
      } catch {
        // A categorical decode refusal loses nothing: the row stays untouched.
        continue;
      }
      // The property that was lost: if the document decoded, its projection
      // must not throw. A shortcut that accepts unrepresentable text makes this
      // throw invalid_shape/round_trip.
      expect(() => serializeNoteDocumentMarkdown(decoded.document), doc.label).not.toThrow();
    }
  });

  it("keeps the projection stable through a second parse", () => {
    for (const doc of SEEDED_SUBSET.slice(0, 200)) {
      let decoded: ReturnType<typeof decodeNoteDocumentNative>;
      try {
        decoded = decodeNoteDocumentNative({ type: "html", data: doc.html }, BINDING);
      } catch {
        continue;
      }
      const projected = serializeNoteDocumentMarkdown(decoded.document);
      expect(
        serializeNoteDocumentMarkdown(
          parseNoteDocumentMarkdown(projected, { preimage: decoded.document }),
        ),
        doc.label,
      ).toBe(projected);
    }
  });

  it("never lets a whitespace-leading paragraph reach the transport as typed text", () => {
    // Direct guard on the predicate's observable effect: a paragraph that starts
    // with a JS whitespace character must be preserved as an opaque block, not
    // decoded as a paragraph.
    for (const ws of WHITESPACES) {
      let decoded: ReturnType<typeof decodeNoteDocumentNative>;
      try {
        decoded = decodeNoteDocumentNative(
          {
            type: "html",
            data: `<div data-type="document"><p>${escapeHtml(`${ws}x`)}</p></div>`,
          },
          BINDING,
        );
      } catch {
        continue;
      }
      const first = decoded.document.blocks[0];
      expect(first?.type, `U+${(ws.codePointAt(0) ?? 0).toString(16)}`).not.toBe("paragraph");
    }
  });

  it("keeps an ordinary paragraph typed, so the shortcut still does its job", () => {
    const decoded = decodeNoteDocumentNative(
      { type: "html", data: '<div data-type="document"><p>An ordinary paragraph.</p></div>' },
      BINDING,
    );
    expect(decoded.document.blocks[0]?.type).toBe("paragraph");
    expect(Buffer.byteLength(JSON.stringify(decoded.document), "utf8")).toBeGreaterThan(0);
  });
});
