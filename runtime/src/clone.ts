// structuredClone is a Web API rather than an ECMAScript feature. Browser runtimes have it, but
// React Native versions before its own Web API polyfill do not. Story attributes are saveable
// data, so a small recursive fallback is enough where the native API is absent.
export const cloneValue: <T>(value: T) => T =
    typeof globalThis.structuredClone === "function"
        ? globalThis.structuredClone.bind(globalThis)
        : cloneFallback;

function cloneFallback<T>(value: T, seen = new Map<object, unknown>()): T {
    if (value === null || typeof value !== "object") return value;
    const object = value as object;
    const existing = seen.get(object);
    if (existing) return existing as T;

    if (value instanceof Date) return new Date(value.getTime()) as T;
    if (Array.isArray(value)) {
        const result: unknown[] = [];
        seen.set(object, result);
        for (const item of value) result.push(cloneFallback(item, seen));
        return result as T;
    }

    const result: Record<string, unknown> = {};
    seen.set(object, result);
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        result[key] = cloneFallback(item, seen);
    }
    return result as T;
}
