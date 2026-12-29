/**
 * Verifier tests for scripts/apply-core-patch.mjs, run by `npm run build`
 * before tsc. Fixtures are temporary synthetic copies; no repository state is
 * modified.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const verifier = join(repoRoot, "scripts", "apply-core-patch.mjs");
const realCoreDist = join(repoRoot, "node_modules", "@notesnook", "core", "dist");
const realPatch = join(repoRoot, "patches", "@notesnook+core+8.1.3.patch");

const PATCHED_BLOCK = `          } else {
            throw new Error(
              "Sync send failed: server did not accept the batch."
            );
          }`;
const OLD_BLOCK = `          } else {
            this.logger.error(
              new Error(\`Failed to send batch. Server returned falsy response.\`)
            );
          }`;

const fixtures: string[] = [];

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

function patchedSource(file: string): string {
  const source = readFileSync(join(realCoreDist, file), "utf8");
  if (!source.includes(PATCHED_BLOCK)) {
    throw new Error(`fixture source ${file} does not contain the patched block`);
  }
  return source;
}

function unpatchedSource(file: string): string {
  return patchedSource(file).replace(PATCHED_BLOCK, OLD_BLOCK);
}

function createFixture(options: {
  readonly patched: boolean;
  readonly patchFile?: "copy" | "absent" | "invalid";
  readonly patchPackage?: boolean;
  readonly version?: string;
}): string {
  const root = mkdtempSync(join(tmpdir(), "apply-core-patch-test-"));
  fixtures.push(root);
  const coreDir = join(root, "node_modules", "@notesnook", "core");
  const distDir = join(coreDir, "dist");
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(root, "package.json"), '{"name":"fixture","version":"0.0.0"}\n');
  writeFileSync(
    join(coreDir, "package.json"),
    `${JSON.stringify({ name: "@notesnook/core", version: options.version ?? "8.1.3" })}\n`,
  );
  for (const file of ["index.js", "index.mjs"]) {
    writeFileSync(
      join(distDir, file),
      options.patched ? patchedSource(file) : unpatchedSource(file),
    );
  }

  if (options.patchPackage !== false) {
    symlinkSync(
      join(repoRoot, "node_modules", "patch-package"),
      join(root, "node_modules", "patch-package"),
      "dir",
    );
  }

  const patchFile = options.patchFile ?? "copy";
  if (patchFile !== "absent") {
    mkdirSync(join(root, "patches"), { recursive: true });
    let content = readFileSync(realPatch, "utf8");
    if (patchFile === "invalid") {
      content = content.replace(
        'sendSyncProgressEvent(this.db.eventManager, "upload", done);',
        'sendSyncProgressEvent(this.db.eventManager, "upload", broken);',
      );
      if (!content.includes('"upload", broken)')) {
        throw new Error("fixture patch alteration did not apply");
      }
    }
    writeFileSync(join(root, "patches", "@notesnook+core+8.1.3.patch"), content);
  }
  return root;
}

function runVerifier(root: string, args: readonly string[] = []) {
  return spawnSync(process.execPath, [verifier, "--root", root, ...args], {
    encoding: "utf8",
  });
}

function distContainsPatch(root: string): boolean {
  for (const file of ["index.js", "index.mjs"]) {
    const source = readFileSync(
      join(root, "node_modules", "@notesnook", "core", "dist", file),
      "utf8",
    );
    if (
      !source.includes('"Sync send failed: server did not accept the batch."') ||
      source.includes("Server returned falsy response.")
    ) {
      return false;
    }
  }
  return true;
}

describe("apply-core-patch verifier", () => {
  it("applies and verifies the patch on an unpatched core, then is idempotent", () => {
    const root = createFixture({ patched: false });
    expect(distContainsPatch(root)).toBe(false);

    const first = runVerifier(root);
    expect(first.status).toBe(0);
    expect(first.stderr).toBe("");
    expect(distContainsPatch(root)).toBe(true);

    const afterFirst = readFileSync(
      join(root, "node_modules", "@notesnook", "core", "dist", "index.js"),
      "utf8",
    );
    const second = runVerifier(root);
    expect(second.status).toBe(0);
    expect(
      readFileSync(join(root, "node_modules", "@notesnook", "core", "dist", "index.js"), "utf8"),
    ).toBe(afterFirst);
  });

  it("passes when the core is already patched", () => {
    const root = createFixture({ patched: true });
    const before = readFileSync(
      join(root, "node_modules", "@notesnook", "core", "dist", "index.js"),
      "utf8",
    );

    const result = runVerifier(root);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(
      readFileSync(join(root, "node_modules", "@notesnook", "core", "dist", "index.js"), "utf8"),
    ).toBe(before);
  });

  it("fails closed when the patch file is absent", () => {
    for (const patched of [false, true]) {
      const root = createFixture({ patched, patchFile: "absent" });
      const result = runVerifier(root);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("vendored core patch is missing");
      if (!patched) expect(distContainsPatch(root)).toBe(false);
    }
  });

  it("fails closed when the patch does not apply", () => {
    const root = createFixture({ patched: false, patchFile: "invalid" });

    const result = runVerifier(root);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("patch-package failed applying");
    expect(distContainsPatch(root)).toBe(false);
  });

  it("requires patch-package for a build", () => {
    const root = createFixture({ patched: false, patchPackage: false });

    const result = runVerifier(root);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("patch-package is not installed");
  });

  it("fails closed when the installed core version differs from the patched version", () => {
    for (const args of [[], ["--postinstall"]]) {
      const root = createFixture({ patched: false, version: "8.1.4" });
      const result = runVerifier(root, args);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("installed @notesnook/core 8.1.4");
      expect(result.stderr).toContain("does not match the patched version 8.1.3");
      expect(result.stderr).toContain("re-evaluate");
      expect(distContainsPatch(root)).toBe(false);
    }
  });

  it("postinstall tolerates an install without dev dependencies", () => {
    const root = createFixture({ patched: false, patchPackage: false });

    const result = runVerifier(root, ["--postinstall"]);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("postinstall still applies and verifies when patch-package is present", () => {
    const root = createFixture({ patched: false });
    expect(existsSync(join(root, "node_modules", "patch-package", "index.js"))).toBe(true);

    const result = runVerifier(root, ["--postinstall"]);

    expect(result.status).toBe(0);
    expect(distContainsPatch(root)).toBe(true);
  });
});
