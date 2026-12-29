#!/usr/bin/env node
/**
 * Apply and verify the vendored @notesnook/core patch for issue #382.
 *
 * `npm run build` runs this before `tsc`, so every build route (Nix packages,
 * the Linux artifact workflow and documented artifact builds) applies the
 * patch and fails closed if it is missing or does not take effect. Applying is
 * idempotent: patch-package recognises an already-patched tree.
 *
 * `--postinstall` runs the same check after an install, but tolerates an
 * install without dev dependencies, where patch-package is not present. The
 * build entry point still requires patch-package and always verifies both dist
 * builds before tsc runs.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const PATCHED_VERSION = "8.1.3";
const PATCH_FILE = `patches/@notesnook+core+${PATCHED_VERSION}.patch`;
const PATCH_ERROR = "Sync send failed: server did not accept the batch.";
const OLD_BRANCH = "Server returned falsy response.";
const DIST_FILES = ["dist/index.js", "dist/index.mjs"];

function parseRoot(argv) {
  const index = argv.indexOf("--root");
  if (index === -1) return resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const value = argv[index + 1];
  if (value === undefined || value.length === 0) {
    fail("--root requires a directory");
  }
  return resolve(value);
}

function fail(message) {
  process.stderr.write(`apply-core-patch: ${message}\n`);
  process.exit(1);
}

function installedCoreVersion(root) {
  const packageJson = join(root, "node_modules", "@notesnook", "core", "package.json");
  if (!existsSync(packageJson)) {
    fail("@notesnook/core is not installed; run npm ci before building");
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(packageJson, "utf8"));
  } catch {
    fail("cannot read installed @notesnook/core package.json");
  }
  const version =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed.version
      : undefined;
  if (typeof version !== "string" || version.length === 0) {
    fail("installed @notesnook/core package.json has no version");
  }
  return version;
}

function verifyPatched(root) {
  const missing = [];
  for (const file of DIST_FILES) {
    const path = join(root, "node_modules", "@notesnook", "core", file);
    if (!existsSync(path)) {
      missing.push(file);
      continue;
    }
    const source = readFileSync(path, "utf8");
    const hasThrow =
      /throw new Error\(\s*"Sync send failed: server did not accept the batch\."\s*\);/.test(
        source,
      );
    if (!hasThrow || source.includes(OLD_BRANCH)) {
      missing.push(file);
    }
  }
  if (missing.length > 0) {
    fail(
      `@notesnook/core dist verification failed (${missing.join(", ")}): ` +
        `expected the patched throw "${PATCH_ERROR}" and no old falsy-response branch`,
    );
  }
}

const argv = process.argv.slice(2);
const postinstall = argv.includes("--postinstall");
const root = parseRoot(argv);
const patchFile = join(root, PATCH_FILE);
const patchPackage = join(root, "node_modules", "patch-package", "index.js");

if (!existsSync(patchPackage)) {
  if (postinstall) {
    // An install without devDependencies (for example an artifact tree that
    // was pruned) has no patch-package; do not fail the install. The build
    // entry point requires it and verifies the result.
    process.exit(0);
  }
  fail(`patch-package is not installed; run npm ci before npm run build`);
}

if (!existsSync(patchFile)) {
  fail(`vendored core patch is missing: ${PATCH_FILE}`);
}

const installedVersion = installedCoreVersion(root);
if (installedVersion !== PATCHED_VERSION) {
  fail(
    `installed @notesnook/core ${installedVersion} does not match the patched version ` +
      `${PATCHED_VERSION}; re-evaluate and recreate ${PATCH_FILE} for the new core version ` +
      `before building`,
  );
}

const result = spawnSync(process.execPath, [patchPackage, "--error-on-fail"], {
  cwd: root,
  stdio: "inherit",
});
if (result.error !== undefined) {
  fail(`could not run patch-package: ${result.error.message}`);
}
if (result.status !== 0) {
  fail(`patch-package failed applying ${PATCH_FILE} (exit ${String(result.status)})`);
}

verifyPatched(root);
