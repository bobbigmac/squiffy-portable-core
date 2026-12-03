import { afterEach, expect, test, vi } from "vitest";
import globalJsdom from "global-jsdom";
import { captureEveryBodies, EveryTimers } from "./every.js";

let cleanup: (() => void) | undefined;

afterEach(() => {
    cleanup?.();
    cleanup = undefined;
});

const body = (text: string) => `__body="${encodeURIComponent(text)}"`;

test("captureEveryBodies copies each {{#every}}'s text into it (#451)", () => {
    expect(captureEveryBodies("A {{#every 1000}}Tick {{n}}{{/every}} B"))
        .toBe(`A {{#every 1000 ${body("Tick {{n}}")}}}Tick {{n}}{{/every}} B`);
    expect(captureEveryBodies("{{~#every 1000 times=2~}}x{{~/every~}}"))
        .toBe(`{{~#every 1000 times=2 ${body("x")}~}}x{{~/every~}}`);
    expect(captureEveryBodies("{{#every \"1s\"}}\"quoted}}\"{{/every}}"))
        .toBe(`{{#every "1s" ${body("\"quoted}}\"")}}}"quoted}}"{{/every}}`);
});

test("captureEveryBodies handles {{#every}} inside {{#every}}", () => {
    const inner = "{{#every 500}}in{{/every}}";
    expect(captureEveryBodies(`{{#every 1000}}out ${inner}{{/every}}`))
        .toBe(`{{#every 1000 ${body(`out ${inner}`)}}}out {{#every 500 ${body("in")}}}in{{/every}}{{/every}}`);
});

test("captureEveryBodies leaves other text alone", () => {
    for (const text of ["no tags", "{{#if a}}x{{/if}}", "\\{{#every 1000}}x{{/every}}", "{{#everything}}x{{/everything}}"]) {
        expect(captureEveryBodies(text)).toBe(text);
    }
});

test("EveryTimers do not restart after dispose", async () => {
    cleanup = globalJsdom("<!DOCTYPE html><html><body><div id=\"root\"><span class=\"squiffy-every\" data-every-delay=\"1000\"></span></div></body></html>");
    vi.useFakeTimers();
    try {
        const root = document.getElementById("root")!;
        const tick = vi.fn(() => true);
        const timers = new EveryTimers(() => root, tick);
        timers.sync();
        timers.dispose();
        timers.sync();
        await vi.advanceTimersByTimeAsync(2000);
        expect(tick).not.toHaveBeenCalled();
    }
    finally {
        vi.useRealTimers();
    }
});
