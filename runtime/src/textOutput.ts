// Renderer-specific output for text helpers. The browser adapter preserves the HTML Squiffy has
// always written; the native Markdown adapter keeps the same interactions as data beside Markdown.

export type TextOutputKind = "html" | "native-markdown";

export type StoryActionType = "section" | "passage" | "restart" | "saves" | "settings";

export interface StoryAction {
    id: string;
    type: StoryActionType;
    target?: string;
    label: string;
    setters: string[];
    confirm?: boolean;
}

export interface EveryOutput {
    id: string;
    body: string;
    delay: number;
    times?: number;
    append: boolean;
    block: boolean;
}

export interface LinkRenderInput {
    type: StoryActionType;
    target?: string;
    text: unknown;
    setters: string[];
    confirm?: boolean;
}

export interface EveryRenderInput {
    body: string;
    delay: number;
    times?: number;
    append: boolean;
    block: boolean;
}

export interface StyleRenderInput {
    content: string;
    classes: string[];
    block: boolean;
}

export interface TextOutputAdapter {
    readonly kind: TextOutputKind;
    // Whether Handlebars should HTML-escape interpolated values in link labels. Browser output
    // has always done that; native Markdown output must not inherit HTML entities.
    readonly escapeLinkValues: boolean;
    link(input: LinkRenderInput): string;
    every(input: EveryRenderInput): string;
    clear(): string;
    style(input: StyleRenderInput): string;
    error(label: string, message: string): string;
}

const escapeAttr = (s: unknown) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// The built-in effects for {{#style}} (#453), in squiffy.runtime.css
const styleEffects = new Set([
    "shake", "shudder", "rumble", "sway", "buoy", "pulse", "fade-in-out", "blink", "flicker",
    "blur", "blurrier", "smear", "mirror", "upside-down",
    "shadow", "emboss", "outline", "condense", "expand", "tall", "flat",
    "double-underline", "wavy-underline", "double-strike", "wavy-strike",
]);

export class BrowserTextOutputAdapter implements TextOutputAdapter {
    readonly kind = "html" as const;
    readonly escapeLinkValues = true;

    link(input: LinkRenderInput): string {
        const setters = input.setters.length ? ` data-set="${escapeAttr(JSON.stringify(input.setters))}"` : "";
        switch (input.type) {
            case "section":
                return `<a class="squiffy-link link-section" data-section="${escapeAttr(input.target)}"${setters} role="link" tabindex="0">${input.text}</a>`;
            case "passage":
                return `<a class="squiffy-link link-passage" data-passage="${escapeAttr(input.target)}"${setters} role="link" tabindex="0">${input.text}</a>`;
            case "restart": {
                const confirm = input.confirm === false ? " data-confirm=\"false\"" : "";
                return `<a class="squiffy-link link-restart" data-handler="restart"${confirm} role="link" tabindex="0">${input.text}</a>`;
            }
            case "saves":
                return `<a class="squiffy-link link-saves" data-handler="saves" role="link" tabindex="0">${input.text}</a>`;
            case "settings":
                return `<a class="squiffy-link link-settings" data-handler="settings" role="link" tabindex="0">${input.text}</a>`;
        }
    }

    every(input: EveryRenderInput): string {
        let attrs = ` data-every="${input.body}" data-every-delay="${input.delay}" data-every-count="0"`;
        if (input.times !== undefined) attrs += ` data-every-times="${input.times}"`;
        if (input.append) attrs += " data-every-append=\"\"";
        const tag = input.block ? "div" : "span";
        return `<${tag} class="squiffy-every"${attrs}></${tag}>`;
    }

    clear(): string {
        return `<!--squiffy-clear-->`;
    }

    style(input: StyleRenderInput): string {
        // An element has one animation and one transform, so a second effect would replace the
        // first. Each effect after the first goes on an element of its own inside it, where they add up.
        const extraEffects = input.classes.filter(c => styleEffects.has(c)).slice(1);
        const outer = input.classes.filter(c => !extraEffects.includes(c));
        const tag = input.block ? "div" : "span";
        // The blank lines around a block's content let Markdown in it be rendered inside the div
        let html = input.block ? `\n\n${input.content.trim()}\n\n` : input.content;
        for (const c of [...extraEffects].reverse()) {
            html = `<${tag} class="squiffy-style ${escapeAttr(c)}">${html}</${tag}>`;
        }
        return `<${tag} class="${escapeAttr(["squiffy-style", ...outer].join(" "))}">${html}</${tag}>`;
    }

    error(label: string, message: string): string {
        return `<div class="squiffy-error" style="color: red; background: #ffe0e0; padding: 8px; border: 1px solid red; margin: 4px 0; font-family: monospace; white-space: pre-wrap;"><strong>${escapeHtml(label)}</strong> ${escapeHtml(message)}</div>`;
    }
}

export const NATIVE_CLEAR_MARKER = "\uE100squiffy-clear\uE101";
export const NATIVE_CLEAR_PATTERN = /\uE100squiffy-clear\uE101/g;
export const NATIVE_ACTION_SCHEME = "squiffy-action://";
export const NATIVE_ACTION_LINK_PATTERN = /\[([^\]]*)\]\(squiffy-action:\/\/([^)\s]+)\)/g;

const escapeMarkdownLinkText = (text: string) => text
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");

const escapeMarkdownText = (text: string) => text
    .replace(/\\/g, "\\\\")
    .replace(/([*_`[\]])/g, "\\$1");

// A native Markdown representation. Semantic actions are collected beside the Markdown and are
// referenced through controlled action URIs, so a native Markdown renderer can turn them into
// buttons without parsing HTML or reimplementing Squiffy's helpers.
export class NativeMarkdownTextOutputAdapter implements TextOutputAdapter {
    readonly kind = "native-markdown" as const;
    readonly escapeLinkValues = false;

    actions: Record<string, StoryAction> = {};
    everyOutputs: Record<string, EveryOutput> = {};
    private nextId = 1;

    reset() {
        this.actions = {};
        this.everyOutputs = {};
        this.nextId = 1;
    }

    link(input: LinkRenderInput): string {
        const id = `a${this.nextId++}`;
        const label = String(input.text ?? "");
        this.actions[id] = {
            id,
            type: input.type,
            target: input.target,
            label,
            setters: [...input.setters],
            confirm: input.confirm,
        };
        return `[${escapeMarkdownLinkText(label)}](${NATIVE_ACTION_SCHEME}${id})`;
    }

    every(input: EveryRenderInput): string {
        const id = `e${this.nextId++}`;
        this.everyOutputs[id] = {
            id,
            body: decodeURIComponent(input.body),
            delay: input.delay,
            times: input.times,
            append: input.append,
            block: input.block,
        };
        return `\uE100squiffy-every:${id}\uE101`;
    }

    clear(): string {
        return NATIVE_CLEAR_MARKER;
    }

    style(input: StyleRenderInput): string {
        // Native style mapping is a rendering concern. Keep the content intact rather than leaking
        // browser HTML into Markdown; a future structured output API can carry the class list.
        return input.content;
    }

    error(label: string, message: string): string {
        return `\n\n**${escapeMarkdownText(label)}** ${escapeMarkdownText(message)}\n\n`;
    }
}
