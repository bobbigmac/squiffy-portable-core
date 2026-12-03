export function randomUUID(): string {
    if (typeof globalThis.crypto?.randomUUID == "function") return globalThis.crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, () => Math.floor(Math.random() * 16).toString(16));
}
