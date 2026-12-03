import { afterEach, expect, test, vi } from "vitest";

import { randomUUID } from "./uuid.js";

afterEach(() => {
    vi.unstubAllGlobals();
});

test("randomUUID uses crypto when it is available", () => {
    vi.stubGlobal("crypto", { randomUUID: () => "00000000-0000-0000-0000-000000000000" });
    expect(randomUUID()).toBe("00000000-0000-0000-0000-000000000000");
});

test("randomUUID falls back where crypto is unavailable", () => {
    vi.stubGlobal("crypto", undefined);
    expect(randomUUID()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
});
