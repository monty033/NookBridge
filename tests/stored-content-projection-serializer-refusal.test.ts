/**
 * The path a projection takes when the serializer refuses a document.
 *
 * The other projection tests use documents the codec can represent, so the strict
 * serializer succeeds and the refusal path is never taken. Since EA-5 an ordinary
 * unknown element is preserved rather than refused, so a fixture that merely
 * looks unusual does not reach the path either — the serializer has to refuse,
 * and the only honest way to make it refuse on demand is to make it do so.
 *
 * This file therefore mocks the serializer module for its own cases only. The
 * order matters: the error has to come from the same module instance the
 * projection imports, or `isNoteDocumentError` will not recognise it and the
 * refusal will be counted as `unclassified`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import type * as NoteDocumentMarkdownModule from "../src/core/note-document-markdown.js";
import type * as StoredContentProjectionModule from "../src/service/stored-content-projection.js";

const MARKDOWN = "../src/core/note-document-markdown.js";
const PROJECTION = "../src/service/stored-content-projection.js";

const BINDING = { noteId: "note-1", revision: "rev_1" } as const;

/** Two ordinary paragraphs: each is representable, the pair is not. */
const TWO_PARAGRAPHS = '<div data-type="document"><p>alpha</p><p>beta</p></div>';
/** One preserved heading beside an ordinary paragraph. */
const PRESERVED_HEADING_AND_PARAGRAPH =
  '<div data-type="document"><p>alpha</p><h4><span style="color:red">H</span></h4></div>';

afterEach(() => {
  vi.doUnmock(MARKDOWN);
  vi.resetModules();
});

/**
 * Project `data` with a serializer that refuses any document of more than one
 * block. Single blocks are let through because they are the decoder's own
 * representability probe: refusing those would turn every document into a decode
 * failure and test nothing.
 */
async function projectWithRefusingSerializer(data: string) {
  const document = await import("../src/core/note-document.js");
  vi.doMock(MARKDOWN, async (importOriginal) => {
    const actual = await importOriginal<typeof NoteDocumentMarkdownModule>();
    return {
      ...actual,
      serializeNoteDocumentMarkdown: ((
        input: Parameters<typeof actual.serializeNoteDocumentMarkdown>[0],
      ) => {
        if (input.blocks.length > 1) {
          throw new document.NoteDocumentError("unsupported_node", "markdown_emission");
        }
        return actual.serializeNoteDocumentMarkdown(input);
      }) as typeof actual.serializeNoteDocumentMarkdown,
    };
  });
  const { projectStoredContent } = (await import(
    PROJECTION
  )) as typeof StoredContentProjectionModule;
  return projectStoredContent({
    envelope: { type: "tiptap", data },
    binding: BINDING,
  });
}

describe("a serializer refusal inside the projection", () => {
  it("falls back to readable Markdown and keeps the closed code", async () => {
    const projection = await projectWithRefusingSerializer(TWO_PARAGRAPHS);
    // The note stays readable...
    expect(projection.outcome).toBe("serializer_fallback");
    expect(projection.markdown).toContain("alpha");
    expect(projection.markdown).toContain("beta");
    // ...and the census is told which closed code refused it, with no decode
    // reason beside it: the decode succeeded, so claiming a decode failure here
    // would be the one thing this field must never do.
    expect(projection.serializationReason).toBe("unsupported_node");
    expect(projection.serializationStage).toBe("markdown_emission");
    expect(projection.reason).toBeUndefined();
  });

  it("still counts preserved content for a note that decoded and then fell back", async () => {
    // The count exists so an operator can tell "no preserved content" from
    // "preserved content the serializer refused". A fallback that zeroed it
    // would defeat the point of recording the refusal at all.
    const projection = await projectWithRefusingSerializer(PRESERVED_HEADING_AND_PARAGRAPH);
    expect(projection.outcome).toBe("serializer_fallback");
    expect(projection.preservedBlocks).toBe(1);
  });

  it("answers unavailable when the error itself cannot be read", async () => {
    // Classifying a caught error happens inside a `catch`, where nothing above it
    // can guard it: reading the code off a hostile error can throw as easily as
    // the refusal it is being asked about. Before the extraction that produced
    // `unavailable`, and it still does rather than inventing an unclassified
    // serializer code — which would claim a decode that may not have happened.
    const document = await import("../src/core/note-document.js");
    vi.doMock(MARKDOWN, async (importOriginal) => {
      const actual = await importOriginal<typeof NoteDocumentMarkdownModule>();
      return {
        ...actual,
        serializeNoteDocumentMarkdown: ((
          input: Parameters<typeof actual.serializeNoteDocumentMarkdown>[0],
        ) => {
          if (input.blocks.length > 1) {
            const hostile = Object.create(document.NoteDocumentError.prototype) as object;
            Object.defineProperty(hostile, "code", {
              configurable: true,
              get() {
                throw new Error("hostile");
              },
            });
            throw hostile;
          }
          return actual.serializeNoteDocumentMarkdown(input);
        }) as typeof actual.serializeNoteDocumentMarkdown,
      };
    });
    const { projectStoredContent } = (await import(
      PROJECTION
    )) as typeof StoredContentProjectionModule;
    const projection = projectStoredContent({
      envelope: { type: "tiptap", data: TWO_PARAGRAPHS },
      binding: BINDING,
    });
    expect(projection.outcome).toBe("unavailable");
    expect(projection.markdown).toBeUndefined();
    expect(projection.reason).toBeUndefined();
    expect(projection.serializationReason).toBeUndefined();
  });
});
