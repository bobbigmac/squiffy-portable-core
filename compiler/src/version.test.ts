import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

import { compile } from "./compiler.js";

// emit.ts stamps a version constant into generated output instead of importing package.json,
// because import attributes don't parse in every runtime the compiler runs in (Hermes, some
// bundlers). This test is the sync check: the stamped version must be package.json's.
test("generated output stamps the package.json version", async () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const result = await compile({ scriptBaseFilename: "version-test.squiffy", script: "Start here.\n" });
    if (!result.success) throw new Error("fixture failed to compile");
    expect(await result.getJs()).toContain(`// Created with Squiffy ${pkg.version}`);
});
