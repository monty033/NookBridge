import { describe, expect, it } from "vitest";

import { createNotesEditCensus } from "../src/service/notes-edit-census.js";
import { createStoredProjectionRoute } from "../src/service/stored-projection-route.js";
import type { LargeRowPermit } from "../src/service/large-row-gate.js";
import {
  projectStoredContent,
  type ProjectStoredContentInput,
  type StoredContentProjection,
} from "../src/service/stored-content-projection.js";

const NOTE_ID = "note-1";
const REVISION = `rev_${"0".repeat(32)}`;

function input(text: string): ProjectStoredContentInput {
  return {
    envelope: { type: "tiptap", data: `<p>${text}</p>` },
    binding: { noteId: NOTE_ID, revision: REVISION },
  };
}

function permit() {
  const state = { released: 0 };
  const value: LargeRowPermit = {
    kind: "acquired",
    release() {
      state.released += 1;
    },
  };
  return { value, state };
}

describe("the stored projection route", () => {
  it("projects a row at the budget inline without touching the worker", async () => {
    let projected = 0;
    const route = createStoredProjectionRoute(
      {
        worker: {
          project: async () => {
            projected += 1;
            return undefined;
          },
        },
        rowBudget: 8, // `<p>x</p>` is exactly 8
      },
      projectStoredContent,
    );
    const result = await route(input("x"));
    expect(projected).toBe(0);
    expect(result?.outcome).toBe("strict");
  });

  it("gives a row over the budget to the worker under the slot", async () => {
    const taken = permit();
    let acquired = 0;
    let projected = 0;
    const route = createStoredProjectionRoute(
      {
        worker: {
          project: async (projectionInput): Promise<StoredContentProjection> => {
            projected += 1;
            return projectStoredContent(projectionInput) as StoredContentProjection;
          },
        },
        slot: {
          tryAcquire: () => {
            acquired += 1;
            return taken.value;
          },
          wait: async () => undefined,
          busy: true,
        },
        rowBudget: 8,
      },
      projectStoredContent,
    );
    const result = await route(input("large"));
    expect(projected).toBe(1);
    expect(acquired).toBe(1);
    expect(result?.outcome).toBe("strict");
    expect(taken.state.released).toBe(1);
  });

  it("waits for the slot when it is held, then projects", async () => {
    const taken = permit();
    let waited = 0;
    let projected = 0;
    const route = createStoredProjectionRoute(
      {
        worker: {
          project: async (projectionInput): Promise<StoredContentProjection> => {
            projected += 1;
            return projectStoredContent(projectionInput) as StoredContentProjection;
          },
        },
        slot: {
          tryAcquire: () => undefined,
          wait: async () => {
            waited += 1;
            return taken.value;
          },
          busy: true,
        },
        rowBudget: 8,
      },
      projectStoredContent,
    );
    const result = await route(input("large"));
    expect(waited).toBe(1);
    expect(projected).toBe(1);
    expect(result?.outcome).toBe("strict");
    expect(taken.state.released).toBe(1);
  });

  it("answers nothing when the slot cannot be taken in time", async () => {
    let projected = 0;
    const route = createStoredProjectionRoute(
      {
        worker: {
          project: async () => {
            projected += 1;
            return undefined;
          },
        },
        slot: { tryAcquire: () => undefined, wait: async () => undefined, busy: true },
        rowBudget: 8,
      },
      projectStoredContent,
    );
    await expect(route(input("large"))).resolves.toBeUndefined();
    expect(projected).toBe(0);
  });

  it("falls back inline when the worker answers nothing", async () => {
    const taken = permit();
    const route = createStoredProjectionRoute(
      {
        worker: { project: async () => undefined },
        slot: { tryAcquire: () => taken.value, wait: async () => undefined, busy: true },
        rowBudget: 8,
      },
      projectStoredContent,
    );
    const result = await route(input("large"));
    expect(result?.outcome).toBe("strict");
    expect(taken.state.released).toBe(1);
  });

  it("falls back inline when the worker throws, and still gives the slot back", async () => {
    const taken = permit();
    const route = createStoredProjectionRoute(
      {
        worker: {
          project: async () => {
            throw new Error("worker exploded");
          },
        },
        slot: { tryAcquire: () => taken.value, wait: async () => undefined, busy: true },
        rowBudget: 8,
      },
      projectStoredContent,
    );
    const result = await route(input("large"));
    expect(result?.outcome).toBe("strict");
    expect(taken.state.released).toBe(1);
  });

  it("projects inline when there is no worker at all", async () => {
    const route = createStoredProjectionRoute({ rowBudget: 8 }, projectStoredContent);
    const result = await route(input("large"));
    expect(result?.outcome).toBe("strict");
  });
});

describe("the census on the read route", () => {
  const snapshot = (text: string) => ({
    metadata: { id: NOTE_ID, title: "Title", revision: REVISION },
    content: { type: "tiptap", data: `<p>${text}</p>` },
  });

  it("classifies through the injected route instead of doing the work itself", async () => {
    const seen: ProjectStoredContentInput[] = [];
    const census = createNotesEditCensus({
      listVisibleNotes: async () => [{ id: NOTE_ID }],
      readNoteSnapshot: async () => snapshot("large"),
      projectStored: async (projectionInput) => {
        seen.push(projectionInput);
        return projectStoredContent(projectionInput);
      },
    });
    const result = await census.corpus();
    expect(seen).toHaveLength(1);
    expect(result.projection.strict).toBe(1);
    expect(result.total).toBe(1);
  });

  it("classifies every note inline when no route is supplied", async () => {
    const census = createNotesEditCensus({
      listVisibleNotes: async () => [{ id: NOTE_ID }],
      readNoteSnapshot: async () => snapshot("large"),
    });
    const result = await census.corpus();
    expect(result.projection.strict).toBe(1);
    expect(result.total).toBe(1);
  });
});
