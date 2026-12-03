import { afterEach, describe, expect, test, vi } from "vitest";

const originalStructuredClone = globalThis.structuredClone;

afterEach(() => {
    vi.resetModules();
    Object.defineProperty(globalThis, "structuredClone", {
        value: originalStructuredClone,
        configurable: true,
        writable: true,
    });
});

describe("cloneValue", () => {
    test("falls back when structuredClone is absent, as on older Hermes", async () => {
        Object.defineProperty(globalThis, "structuredClone", {
            value: undefined,
            configurable: true,
            writable: true,
        });
        vi.resetModules();
        const { cloneValue } = await import("./clone.js");

        const input = { nested: { list: [1, { flag: true }] }, missing: undefined };
        const output = cloneValue(input);
        expect(output).toEqual(input);
        expect(output).not.toBe(input);
        expect(output.nested).not.toBe(input.nested);
        expect(output.nested.list).not.toBe(input.nested.list);
        expect("missing" in output).toBe(true);
    });
});
