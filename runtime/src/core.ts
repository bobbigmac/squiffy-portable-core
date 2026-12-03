import { cloneValue } from "./clone.js";
import { Emitter, type SquiffyEventHandler, type SquiffyEventMap } from "./events.js";
import { PlayerSettings } from "./playerSettings.js";
import { applySetter } from "./setters.js";
import { DEFAULT_FADE } from "./sound.js";
import { State } from "./state.js";
import { listPassages, listSections, tagsOf } from "./storyLists.js";
import {
    NATIVE_ACTION_SCHEME,
    NATIVE_CLEAR_MARKER,
    NativeMarkdownTextOutputAdapter,
    type EveryOutput,
    type StoryAction,
} from "./textOutput.js";
import { TextProcessor } from "./textProcessor.js";
import type {
    LoadSaveResult,
    Passage,
    PlayerSetting,
    Section,
    SettingValue,
    StartAt,
    Story,
    TagFilter,
} from "./types.js";

export interface CoreAction extends StoryAction {
    disabled?: boolean;
    clicked?: boolean;
    deactivatedBy?: string;
}

export interface CoreEveryTick {
    markdown: string;
    actions: Record<string, CoreAction>;
}

export interface CoreEveryOutput extends EveryOutput {
    count: number;
    stopped: boolean;
    ticks: CoreEveryTick[];
}

export interface CoreBlock {
    id: string;
    entryId: string;
    sectionEntryId: string;
    source: string;
    markdown: string;
    actions: Record<string, CoreAction>;
    every: Record<string, CoreEveryOutput>;
    hidden: boolean;
}

export interface CoreAudioEvent {
    type: "music" | "sound" | "stop-sounds";
    file?: string | null;
    volume?: number;
    fade?: number;
}

export interface CoreSnapshot {
    started: boolean;
    section: string | null;
    passage: string | null;
    // The visible transcript. Blocks hidden by @clear or {{clear}} remain in saved games and can
    // be restored by goBack(), but are not shown here.
    blocks: CoreBlock[];
    choices: CoreAction[];
    canGoBack: boolean;
    ended: boolean;
    attributes: Record<string, unknown>;
    persistent: Record<string, unknown>;
    settings: Record<string, SettingValue>;
    headerTitle: string;
}

export interface CoreSave {
    format: "squiffy-core-save";
    version: 1;
    storyId: string | null;
    section: string | null;
    passage: string | null;
    summary: string;
    savedAt: string;
    // Persistent attributes are the player's rather than the playthrough's, as in the browser runtime.
    state: Record<string, unknown>;
    blocks: CoreBlock[];
    history: CoreHistoryEntry[];
    currentSectionEntryId: string | null;
    sequences: {
        block: number;
        entry: number;
        render: number;
    };
}

export interface CoreHistoryEntry {
    id: string;
    kind: "section" | "passage";
    name: string;
    sectionName: string;
    sectionEntryId: string;
    blockIds: string[];
    clearedBlockIds: string[];
    deactivatedActionIds: string[];
    clickedActionId?: string;
    goto?: { section: string; after: number } | null;
    // Each attribute's value before this section or passage was shown. Kept whole rather than in
    // the browser save's compressed DOM form; native transcripts are data already.
    undoValues: Record<string, unknown>;
}

export interface SquiffyCoreOptions {
    story: Story;
    onSet?: (attribute: string, value: unknown) => void;
    persistent?: Record<string, unknown>;
    playerSettings?: Record<string, SettingValue>;
    showUnsetNames?: boolean;
    strings?: {
        restart?: string;
        saves?: string;
        settings?: string;
    };
    onAudio?: (event: CoreAudioEvent) => void;
}

interface ProcessedFragment {
    markdown: string;
    actions: Record<string, CoreAction>;
    every: Record<string, CoreEveryOutput>;
}

const clone = cloneValue;
const isHelperOptions = (value: unknown) => typeof value == "object" && value !== null && "hash" in value;

// A DOM-free Squiffy runtime. It uses the same compiler output, state, template and setter
// semantics as the browser runtime, but its transcript is Markdown plus semantic action data
// rather than HTML. Rendering, input widgets, audio playback and dialogs remain host concerns.
export class SquiffyCore {
    private story: Story;
    private readonly emitter = new Emitter<SquiffyEventMap>();
    private readonly state: State;
    private readonly output = new NativeMarkdownTextOutputAdapter();
    private readonly textProcessor: TextProcessor;
    private readonly playerSettings: PlayerSettings;
    private readonly onAudio?: (event: CoreAudioEvent) => void;

    private blocks: CoreBlock[] = [];
    private history: CoreHistoryEntry[] = [];
    private currentSection: Section | undefined;
    private currentSectionEntryId: string | null = null;
    private activeEntry: CoreHistoryEntry | null = null;

    private blockSequence = 0;
    private entrySequence = 0;
    private renderSequence = 0;
    private started = false;
    private uiJsRun = false;
    private inAfterWrite = false;
    private quiet = false;
    private navigating = 0;

    private pendingErrors: string[] = [];
    private audioEvents: CoreAudioEvent[] = [];
    private undoLog: Record<string, unknown> = {};
    private shownHeaderTitle: string | undefined;

    private gotoTimer: ReturnType<typeof setTimeout> | undefined;
    private gotoHops = 0;
    private readonly MAX_GOTO_HOPS = 100;

    private everyTimers = new Map<string, ReturnType<typeof setTimeout>>();

    private snapshotListeners = new Set<() => void>();
    private snapshotVersion = 0;
    private cachedSnapshot: CoreSnapshot | null = null;
    private cachedSnapshotVersion = -1;

    constructor(options: SquiffyCoreOptions) {
        this.story = options.story;
        this.onAudio = options.onAudio;
        const userOnSet = options.onSet ?? (() => {});
        this.state = new State(false, this.story.projectId ?? this.story.id ?? "squiffy-core", userOnSet, this.emitter,
            (attribute, oldValue) => {
                if (!(attribute in this.undoLog)) this.undoLog[attribute] = oldValue;
            });
        this.state.persistentNames = () => this.story.persistent ?? [];
        this.state.initPersistent(undefined, options.persistent);

        this.playerSettings = new PlayerSettings(() => this.story.settings ?? []);
        if (options.playerSettings) {
            for (const setting of this.playerSettings.definitions()) {
                if (setting.name in options.playerSettings) {
                    this.playerSettings.set(setting.name, options.playerSettings[setting.name]);
                }
            }
        }
        this.state.playerSettings = () => this.playerSettings.any() ? this.playerSettings.all() : null;

        this.textProcessor = new TextProcessor(
            () => this.story,
            this.state,
            () => (this.currentSection ?? {}) as Section,
            this.output,
        );
        this.textProcessor.showUnsetNames = !!options.showUnsetNames;
        if (typeof options.strings?.restart == "string") this.textProcessor.strings.restart = options.strings.restart;
        if (typeof options.strings?.saves == "string") this.textProcessor.strings.saves = options.strings.saves;
        if (typeof options.strings?.settings == "string") this.textProcessor.strings.settings = options.strings.settings;
        this.registerRuntimeHelpers();
    }

    on<E extends keyof SquiffyEventMap>(event: E, handler: SquiffyEventHandler<E>) {
        return this.emitter.on(event, handler);
    }

    off<E extends keyof SquiffyEventMap>(event: E, handler: SquiffyEventHandler<E>) {
        this.emitter.off(event, handler);
    }

    subscribe(listener: () => void) {
        this.snapshotListeners.add(listener);
        return () => this.snapshotListeners.delete(listener);
    }

    getSnapshot(): CoreSnapshot {
        if (this.cachedSnapshot && this.cachedSnapshotVersion === this.snapshotVersion) return this.cachedSnapshot;
        const visibleBlocks = this.blocks.filter(block => !block.hidden);
        const attributes = Object.fromEntries(Object.entries(this.state.store).filter(([name]) => !this.state.isPersistent(name)));
        this.cachedSnapshot = {
            started: this.started,
            section: this.get("_section"),
            passage: this.get("_passage"),
            blocks: clone(visibleBlocks),
            choices: clone(this.collectChoices()),
            canGoBack: this.canGoBack(),
            ended: this.collectChoices().length === 0,
            attributes: clone(attributes),
            persistent: clone(this.state.getPersistent()),
            settings: clone(this.playerSettings.all()),
            headerTitle: this.headerTitle(),
        };
        this.cachedSnapshotVersion = this.snapshotVersion;
        return this.cachedSnapshot;
    }

    // Audio events are data, not playback. A native host drains them after navigation and maps
    // them to its own audio implementation.
    drainAudioEvents(): CoreAudioEvent[] {
        return this.audioEvents.splice(0);
    }

    get(attribute: string) {
        return this.state.get(attribute);
    }

    set(attribute: string, value: unknown) {
        this.state.set(attribute, value);
        this.notify();
    }

    getPersistent() {
        return this.state.getPersistent();
    }

    // Player-setting definitions, matching the browser API's getSettings(). Values are separate
    // because native save envelopes need them without the presentation metadata.
    getSettings(): PlayerSetting[] {
        return clone(this.playerSettings.definitions());
    }

    getSettingValues(): Record<string, SettingValue> {
        return this.playerSettings.all();
    }

    setSetting(name: string, value: SettingValue): boolean {
        const changed = this.playerSettings.set(name, value);
        if (changed) {
            this.emitter.emit("settingChanged", { name, value: this.playerSettings.get(name) });
            this.emitter.emit("set", { attribute: "settings", value: this.playerSettings.all() });
            this.notify();
        }
        return changed;
    }

    resetSettings() {
        const before = this.playerSettings.all();
        this.playerSettings.reset();
        const after = this.playerSettings.all();
        for (const setting of this.playerSettings.definitions()) {
            if (before[setting.name] !== after[setting.name]) {
                this.emitter.emit("settingChanged", { name: setting.name, value: after[setting.name] });
            }
        }
        this.emitter.emit("set", { attribute: "settings", value: after });
        this.notify();
    }

    headerTitle(): string {
        const value = this.get("_headertitle");
        return typeof value == "string" ? value : this.story.headerTitle ?? "";
    }

    private syncHeaderTitle() {
        const title = this.headerTitle();
        if (title === this.shownHeaderTitle) return;
        this.shownHeaderTitle = title;
        this.emitter.emit("headerTitleChanged", { title });
    }

    async begin(startAt?: StartAt): Promise<void> {
        if (this.started) return;
        this.runUiJs();
        this.started = true;
        if (startAt && startAt.section in this.story.sections) {
            // Start somewhere else in a fresh story. The start section's setters often establish
            // globals, so apply them first, then the explicit testing overrides.
            const start = this.story.sections[this.story.start];
            if (start?.attributes && startAt.section !== this.story.start) {
                await this.processAttributes(start.attributes);
            }
            if (startAt.set) await this.processAttributes(startAt.set);
            await this.go(startAt.section);
            if (startAt.passage !== undefined && this.get("_section") === startAt.section) {
                await this.showPassage(startAt.passage);
            }
            this.syncHeaderTitle();
            this.notify();
            return;
        }
        await this.go(this.story.start);
        this.syncHeaderTitle();
        this.notify();
    }

    async restart(): Promise<void> {
        this.cancelGoto();
        this.stopEveryTimers();
        this.state.reset();
        this.blocks = [];
        this.history = [];
        this.currentSection = undefined;
        this.currentSectionEntryId = null;
        this.activeEntry = null;
        this.blockSequence = 0;
        this.entrySequence = 0;
        this.renderSequence = 0;
        this.pendingErrors = [];
        this.audioEvents = [];
        this.undoLog = {};
        this.uiJsRun = false;
        this.started = false;
        await this.begin();
    }

    // Stops timers owned by this transcript. Hosts that unmount a native player must call this;
    // unlike browser pages, there is no document unload that implicitly ends the session.
    dispose(): void {
        this.cancelGoto();
        this.stopEveryTimers();
    }

    update(story: Story) {
        // Native hot-update reconciliation is intentionally conservative for now: future embeds
        // and navigation see the new story immediately, while already-rendered transcript blocks
        // remain as they were. Browser DOM diffing is a renderer concern and does not translate
        // directly to immutable native blocks.
        this.story = story;
        this.emitter.emit("storyUpdated", {});
        this.syncHeaderTitle();
        this.notify();
    }

    async clickAction(actionId: string): Promise<boolean> {
        const found = this.findAction(actionId);
        if (!found || found.action.disabled) return false;
        if (!this.isInCurrentSection(found.block)) return false;
        const action = found.action;

        if (action.type === "section" || action.type === "passage") {
            const missing = this.missingLinkTarget(action);
            if (missing) {
                this.emitter.emit("brokenLink", missing);
                return false;
            }

            this.gotoHops = 0;
            // A {{goto}} isn't a turn, as the player didn't click it.
            this.state.set("turns", (this.get("turns") || 0) + 1);
        }

        if (action.type === "passage") {
            const target = action.target ?? "";
            const repeat = target ? this.isRepeatPassage(target) : false;
            if (!repeat) {
                action.disabled = true;
                action.clicked = true;
                const entry = this.currentEntry();
                if (entry) entry.clickedActionId = action.id;
                this.state.set("_turncount", (this.get("_turncount") || 0) + 1);
            }
            await this.processActionSetters(action);
            if (target) await this.showPassage(target, action.id);
            this.emitter.emit("linkClick", { linkType: "passage" });
            this.notify();
            return true;
        }

        if (action.type === "section") {
            // Browser output makes the old section inaccessible rather than marking the link. In
            // the structural transcript, clicked is renderer metadata so a chat UI can show the
            // selection as the player's reply; it does not disable or change navigation semantics.
            action.clicked = true;
            await this.processActionSetters(action);
            if (action.target) await this.go(action.target);
            const entry = this.currentEntry();
            if (entry) entry.clickedActionId = action.id;
            this.emitter.emit("linkClick", { linkType: "section" });
            this.notify();
            return true;
        }

        if (action.type === "restart") {
            this.emitter.emit("restartRequested", { confirm: action.confirm !== false });
        }
        else if (action.type === "saves") {
            this.emitter.emit("savesRequested", {});
        }
        else if (action.type === "settings") {
            this.emitter.emit("settingsRequested", {});
        }
        this.emitter.emit("linkClick", { linkType: action.type });
        this.notify();
        return true;
    }

    async goBack(): Promise<void> {
        if (!this.canGoBack()) return;
        this.cancelGoto();
        do {
            this.undoLast();
        } while ((this.history[this.history.length - 1]?.goto) && this.history.length > 1);
        this.syncEveryTimers();
        this.syncHeaderTitle();
        if (!this.canGoBack()) this.emitter.emit("canGoBackChanged", { canGoBack: false });
        const passage = this.get("_passage");
        this.emitter.emit("navigated", passage ? { section: this.get("_section"), passage } : { section: this.get("_section") });
        this.notify();
    }

    canGoBack(): boolean {
        const current = this.history[this.history.length - 1];
        return this.history.filter(entry => entry === current || !entry.goto).length > 1;
    }

    getSave(): CoreSave {
        return {
            format: "squiffy-core-save",
            version: 1,
            storyId: this.story.projectId ?? null,
            section: this.get("_section"),
            passage: this.get("_passage"),
            summary: this.summary(),
            savedAt: new Date().toISOString(),
            state: Object.fromEntries(Object.entries(clone(this.state.store)).filter(([name]) => !this.state.isPersistent(name))),
            blocks: clone(this.blocks),
            history: clone(this.history),
            currentSectionEntryId: this.currentSectionEntryId,
            sequences: {
                block: this.blockSequence,
                entry: this.entrySequence,
                render: this.renderSequence,
            },
        };
    }

    async loadSave(save: CoreSave): Promise<LoadSaveResult> {
        if (isNewerCoreSave(save)) return { success: false, error: "newerSave" };
        if (!isCoreSave(save)) return { success: false, error: "notASave" };
        if (save.storyId && this.story.projectId && save.storyId !== this.story.projectId) {
            return { success: false, error: "wrongStory" };
        }
        this.cancelGoto();
        this.stopEveryTimers();
        this.pendingErrors = [];
        this.undoLog = {};
        this.state.reset();
        for (const [attribute, value] of Object.entries(save.state)) {
            this.state.setInternal(attribute, value, false);
        }
        this.blocks = clone(save.blocks);
        this.history = clone(save.history);
        this.currentSectionEntryId = save.currentSectionEntryId;
        this.blockSequence = save.sequences.block;
        this.entrySequence = save.sequences.entry;
        this.renderSequence = save.sequences.render;
        this.currentSection = this.story.sections[this.get("_section")];
        this.activeEntry = null;
        this.started = true;
        this.runUiJs();

        if (!this.currentSection) {
            this.blocks = [];
            this.history = [];
            await this.go(this.story.start);
            this.syncHeaderTitle();
            this.emitter.emit("canGoBackChanged", { canGoBack: this.canGoBack() });
            return { success: true };
        }

        const passage = this.get("_passage");
        this.emitter.emit("canGoBackChanged", { canGoBack: this.canGoBack() });
        this.emitter.emit("navigated", passage ? { section: this.get("_section"), passage } : { section: this.get("_section") });
        await this.resumeGoto();
        this.syncEveryTimers();
        this.syncHeaderTitle();
        this.notify();
        return { success: true };
    }

    renderPassage(name: string): ProcessedFragment {
        const passage = this.story.sections[""]?.passages?.[name];
        if (!passage) {
            return {
                markdown: this.output.error("Error in panel:", `there is no passage called "${name}" in the master section [[]]`).trim(),
                actions: {},
                every: {},
            };
        }
        const goto = this.textProcessor.goto;
        const deactivate = [...this.textProcessor.deactivate];
        this.state.readOnly = true;
        this.quiet = true;
        try {
            const fragment = this.processFragment(passage.text || "");
            for (const action of Object.values(fragment.actions)) action.disabled = true;
            return fragment;
        }
        finally {
            this.state.readOnly = false;
            this.quiet = false;
            this.textProcessor.goto = goto;
            this.textProcessor.deactivate = new Set(deactivate);
        }
    }

    private notify() {
        this.snapshotVersion++;
        for (const listener of this.snapshotListeners) listener();
    }

    private async go(sectionName: string): Promise<void> {
        this.navigating++;
        try {
            await this.goNow(sectionName);
        }
        finally {
            this.navigating--;
            this.syncEveryTimers();
            this.notify();
        }
    }

    private async goNow(sectionName: string): Promise<void> {
        this.cancelGoto();
        const oldCanGoBack = this.canGoBack();
        const section = this.story.sections[sectionName];
        if (!section) return;

        const entry = this.beginEntry("section", sectionName, sectionName);
        this.currentSectionEntryId = entry.id;
        this.currentSection = section;
        const sectionBefore = this.get("_section");
        if (sectionBefore !== null) {
            this.state.set("previous", this.get("_passage") ?? sectionBefore);
            this.state.set("previous_section", sectionBefore);
        }
        if (this.get("_passage") !== null) this.state.set("_passage", null);
        this.state.set("_section", sectionName);
        if (this.get("turns") === null) this.state.setInternal("turns", 0, false);
        this.state.setSeen(sectionName);

        const master = this.story.sections[""];
        if (master?.clear || section.clear) this.clearTranscript(entry);

        if (master) {
            await this.runContent(master, "[[]]", entry);
            if (this.get("_section") !== sectionName) {
                this.discardEmptyEntry(entry);
                return;
            }
        }
        await this.runContent(section, `[[${sectionName}]]`, entry);
        if (this.get("_section") !== sectionName) {
            this.discardEmptyEntry(entry);
            return;
        }

        this.state.set("_turncount", 0);
        this.takeDeactivate(entry);
        const pending = this.takeGoto(entry);
        this.finishEntry(entry);

        const newCanGoBack = this.canGoBack();
        if (newCanGoBack !== oldCanGoBack) this.emitter.emit("canGoBackChanged", { canGoBack: newCanGoBack });
        this.emitter.emit("navigated", { section: sectionName });
        await this.followGoto(pending);
    }

    private async showPassage(passageName: string, clickedActionId?: string): Promise<void> {
        this.navigating++;
        try {
            await this.showPassageNow(passageName, clickedActionId);
        }
        finally {
            this.navigating--;
            this.syncEveryTimers();
            this.notify();
        }
    }

    private async showPassageNow(passageName: string, clickedActionId?: string): Promise<void> {
        this.cancelGoto();
        const oldCanGoBack = this.canGoBack();
        const sectionName = this.get("_section");
        const section = this.currentSection ?? this.story.sections[sectionName];
        const masterSection = this.story.sections[""];
        let passage = section?.passages?.[passageName];
        if (!passage && masterSection?.passages) passage = masterSection.passages[passageName];
        if (!section || !passage) {
            throw new Error(`No passage named ${passageName} in the current section or master section`);
        }

        const entry = this.beginEntry("passage", passageName, sectionName);
        if (clickedActionId) entry.clickedActionId = clickedActionId;
        this.state.set("previous", this.get("_passage") ?? this.get("_section"));
        this.state.set("_passage", passageName);
        this.state.setSeen(passageName);

        const parts: { passage: Passage; source: string }[] = [];
        const masterBlank = masterSection?.passages?.[""];
        if (masterBlank) parts.push({ passage: masterBlank, source: "[[]][]" });
        const sectionBlank = section.passages?.[""];
        if (sectionBlank) parts.push({ passage: sectionBlank, source: `[[${sectionName}]][]` });
        parts.push({ passage, source: `[[${sectionName}]][${passageName}]` });
        const sectionAfter = section.passages?.["@after"];
        if (sectionAfter) parts.push({ passage: sectionAfter, source: `[[${sectionName}]][@after]` });
        const masterAfter = masterSection?.passages?.["@after"];
        if (masterAfter) parts.push({ passage: masterAfter, source: "[[]][@after]" });

        const turnPassageName = "@" + this.get("_turncount");
        if (!passage.repeat) {
            const turnPassage = section.passages?.[turnPassageName];
            if (turnPassage) parts.push({ passage: turnPassage, source: `[[${sectionName}]][${turnPassageName}]` });
            const last = section.passages?.["@last"];
            if (last && this.get("_turncount") >= (section.passageCount || 0)) {
                parts.push({ passage: last, source: `[[${sectionName}]][@last]` });
            }
        }

        if (parts.some(part => part.passage.clear)) this.clearTranscript(entry);
        for (const part of parts) {
            await this.runContent(part.passage, part.source, entry);
            if (this.get("_section") !== sectionName) return;
        }

        this.takeDeactivate(entry);
        const pending = this.takeGoto(entry);
        this.finishEntry(entry);

        const newCanGoBack = this.canGoBack();
        if (newCanGoBack !== oldCanGoBack) this.emitter.emit("canGoBackChanged", { canGoBack: newCanGoBack });
        this.emitter.emit("navigated", { section: sectionName, passage: passageName });
        await this.followGoto(pending);
    }

    private beginEntry(kind: "section" | "passage", name: string, sectionName: string): CoreHistoryEntry {
        const entry: CoreHistoryEntry = {
            id: `h${++this.entrySequence}`,
            kind,
            name,
            sectionName,
            sectionEntryId: kind === "section" ? `h${this.entrySequence}` : this.currentSectionEntryId ?? `h${this.entrySequence}`,
            blockIds: [],
            clearedBlockIds: [],
            deactivatedActionIds: [],
            undoValues: {},
        };
        this.history.push(entry);
        this.activeEntry = entry;
        return entry;
    }

    private finishEntry(entry: CoreHistoryEntry) {
        entry.undoValues = { ...this.undoLog };
        this.undoLog = {};
        if (this.activeEntry === entry) this.activeEntry = null;
    }

    private discardEmptyEntry(entry: CoreHistoryEntry) {
        const index = this.history.indexOf(entry);
        if (index >= 0 && !entry.blockIds.length) this.history.splice(index, 1);
        if (this.activeEntry === entry) this.activeEntry = null;
    }

    private currentEntry() {
        return this.history[this.history.length - 1] ?? null;
    }

    private async runContent(content: Section | Passage, source: string, entry: CoreHistoryEntry): Promise<void> {
        if (content.attributes) await this.processAttributes(content.attributes);
        if (content.music !== undefined) this.state.set("_music", content.music);
        for (const file of content.sounds ?? []) {
            if (file === "stop") this.recordAudio({ type: "stop-sounds" });
            else this.recordAudio({ type: "sound", file });
        }

        const afterWrite: (() => void)[] = [];
        if (content.jsIndex !== undefined) {
            const sectionBefore = this.get("_section");
            this.runJs(content.jsIndex, afterWrite, entry);
            if (this.get("_section") !== sectionBefore) return;
        }

        this.appendProcessedBlock(content.text || "", source, entry);

        this.inAfterWrite = true;
        try {
            for (const fn of afterWrite) fn();
        }
        finally {
            this.inAfterWrite = false;
        }
    }

    private appendProcessedBlock(text: string, source: string, entry: CoreHistoryEntry) {
        const fragment = this.processFragment(text);
        let markdown = fragment.markdown;
        const clearAt = markdown.lastIndexOf(NATIVE_CLEAR_MARKER);
        if (clearAt >= 0) {
            markdown = markdown.slice(clearAt + NATIVE_CLEAR_MARKER.length).trim();
            this.clearTranscript(entry);
        }
        markdown = this.pendingErrors.splice(0).join("") + markdown;
        const block: CoreBlock = {
            id: `b${++this.blockSequence}`,
            entryId: entry.id,
            sectionEntryId: entry.sectionEntryId,
            source,
            markdown,
            actions: fragment.actions,
            every: fragment.every,
            hidden: false,
        };
        this.blocks.push(block);
        entry.blockIds.push(block.id);
    }

    private processFragment(text: string): ProcessedFragment {
        const processed = this.textProcessor.processNative(text);
        const prefix = `r${++this.renderSequence}:`;
        let markdown = processed.markdown;
        const actions: Record<string, CoreAction> = {};
        for (const [oldId, action] of Object.entries(processed.actions)) {
            const id = prefix + oldId;
            markdown = markdown.split(`${NATIVE_ACTION_SCHEME}${oldId})`).join(`${NATIVE_ACTION_SCHEME}${id})`);
            actions[id] = { ...action, id };
        }
        const every: Record<string, CoreEveryOutput> = {};
        for (const [oldId, output] of Object.entries(processed.every)) {
            const id = prefix + oldId;
            markdown = markdown.split(`\uE100squiffy-every:${oldId}\uE101`).join(`\uE100squiffy-every:${id}\uE101`);
            every[id] = { ...output, id, count: 0, stopped: false, ticks: [] };
        }
        return { markdown, actions, every };
    }

    private clearTranscript(entry: CoreHistoryEntry) {
        for (const block of this.blocks) {
            if (block.hidden) continue;
            block.hidden = true;
            if (!entry.clearedBlockIds.includes(block.id)) entry.clearedBlockIds.push(block.id);
        }
    }

    private async processAttributes(attributes: string[]) {
        for (const attribute of attributes) this.setAttribute(attribute);
    }

    private setAttribute(expr: string) {
        applySetter(expr, {
            story: this.story,
            state: this.state,
            textProcessor: this.textProcessor,
            processText: text => this.textProcessor.processNativeValue(text),
            onError: (expression, message) => {
                console.error(`Squiffy error in "${expression}":`, message);
                this.pendingErrors.push(this.output.error(`Error in "${expression}":`, message));
            },
        });
    }

    private async processActionSetters(action: CoreAction) {
        for (const setter of action.setters) this.setAttribute(setter);
    }

    private takeDeactivate(entry: CoreHistoryEntry) {
        const names = this.textProcessor.deactivate;
        if (!names.size) return;
        const id = String((this.get("_deactivations") || 0) + 1);
        this.state.set("_deactivations", Number(id));
        for (const block of this.blocks) {
            if (block.hidden || block.sectionEntryId !== entry.sectionEntryId) continue;
            const actionGroups = [block.actions, ...Object.values(block.every).flatMap(output => output.ticks.map(tick => tick.actions))];
            for (const group of actionGroups) {
                for (const action of Object.values(group)) {
                    if (action.type === "passage" && action.target && names.has(action.target) && !action.disabled) {
                        action.disabled = true;
                        action.deactivatedBy = id;
                        entry.deactivatedActionIds.push(action.id);
                    }
                }
            }
        }
        names.clear();
    }

    private takeGoto(entry: CoreHistoryEntry) {
        const pending = this.textProcessor.goto;
        this.textProcessor.goto = null;
        entry.goto = pending;
        return pending;
    }

    private async followGoto(pending: { section: string; after: number } | null): Promise<void> {
        if (!pending) return;
        if (pending.after > 0) {
            this.gotoTimer = setTimeout(() => {
                this.gotoTimer = undefined;
                this.gotoHops = 0;
                void this.go(pending.section);
            }, pending.after);
            return;
        }
        if (++this.gotoHops > this.MAX_GOTO_HOPS) {
            this.gotoHops = 0;
            const message = `stopped after ${this.MAX_GOTO_HOPS} in a row without the player clicking anything, going to "${pending.section}". Is there a loop?`;
            console.error("Squiffy error in {{goto}}:", message);
            const entry = this.currentEntry();
            if (entry) {
                const block: CoreBlock = {
                    id: `b${++this.blockSequence}`,
                    entryId: entry.id,
                    sectionEntryId: entry.sectionEntryId,
                    source: "goto-error",
                    markdown: this.output.error("Error in {{goto}}:", message).trim(),
                    actions: {},
                    every: {},
                    hidden: false,
                };
                this.blocks.push(block);
                entry.blockIds.push(block.id);
            }
            return;
        }
        await this.go(pending.section);
    }

    private cancelGoto() {
        if (this.gotoTimer) clearTimeout(this.gotoTimer);
        this.gotoTimer = undefined;
        this.textProcessor.goto = null;
        this.textProcessor.deactivate.clear();
    }

    private async resumeGoto() {
        const pending = this.history[this.history.length - 1]?.goto;
        if (pending && pending.section in this.story.sections) await this.followGoto(pending);
    }

    private missingLinkTarget(action: CoreAction): SquiffyEventMap["brokenLink"] | undefined {
        if (action.type === "section" && action.target && !Object.prototype.hasOwnProperty.call(this.story.sections, action.target)) {
            return { linkType: "section", name: action.target };
        }
        if (action.type === "passage" && action.target) {
            const has = (section: Section | undefined) => !!section?.passages && Object.prototype.hasOwnProperty.call(section.passages, action.target!);
            if (!has(this.currentSection) && !has(this.story.sections[""])) return { linkType: "passage", name: action.target };
        }
        return undefined;
    }

    private isRepeatPassage(passageName: string) {
        if (!passageName) return false;
        const sectionPassages = this.currentSection?.passages;
        if (sectionPassages && passageName in sectionPassages) return !!sectionPassages[passageName].repeat;
        const masterPassages = this.story.sections[""]?.passages;
        return !!(masterPassages && passageName in masterPassages && masterPassages[passageName].repeat);
    }

    private isInCurrentSection(block: CoreBlock) {
        return !!this.currentSectionEntryId && block.sectionEntryId === this.currentSectionEntryId && !block.hidden;
    }

    private findAction(actionId: string): { block: CoreBlock; action: CoreAction } | undefined {
        for (const block of this.blocks) {
            const action = block.actions[actionId];
            if (action) return { block, action };
            for (const output of Object.values(block.every)) {
                for (const tick of output.ticks) {
                    const tickAction = tick.actions[actionId];
                    if (tickAction) return { block, action: tickAction };
                }
            }
        }
        return undefined;
    }

    private collectChoices(): CoreAction[] {
        const choices: CoreAction[] = [];
        const seen = new Set<string>();
        const addMarkdownActions = (markdown: string, actions: Record<string, CoreAction>) => {
            for (const match of markdown.matchAll(/squiffy-action:\/\/([^)\s]+)/g)) {
                const action = actions[match[1]];
                if (action && !action.disabled && !seen.has(action.id)) {
                    seen.add(action.id);
                    choices.push(action);
                }
            }
        };
        for (const block of this.blocks) {
            if (!this.isInCurrentSection(block)) continue;
            addMarkdownActions(block.markdown, block.actions);
            for (const output of Object.values(block.every)) {
                for (const tick of output.ticks) addMarkdownActions(tick.markdown, tick.actions);
            }
        }
        return choices;
    }

    private undoLast() {
        const entry = this.history.pop();
        if (!entry) return;
        for (const [attribute, value] of Object.entries(entry.undoValues)) {
            this.state.setInternal(attribute, value, false);
        }

        const keepAndRestore = new Set(entry.clearedBlockIds);
        const remove = new Set(entry.blockIds.filter(id => !keepAndRestore.has(id)));
        this.blocks = this.blocks.filter(block => !remove.has(block.id));
        for (const id of entry.clearedBlockIds) {
            const block = this.blocks.find(candidate => candidate.id === id);
            if (block) block.hidden = false;
        }

        const actionIds = new Set(entry.deactivatedActionIds);
        if (entry.clickedActionId) actionIds.add(entry.clickedActionId);
        for (const id of actionIds) {
            const found = this.findAction(id);
            if (found) {
                found.action.disabled = false;
                found.action.clicked = false;
                delete found.action.deactivatedBy;
            }
        }

        const last = this.history[this.history.length - 1];
        this.currentSectionEntryId = last?.sectionEntryId ?? null;
        this.currentSection = this.story.sections[this.get("_section")];
    }

    private mergeUndoLog() {
        const entry = this.currentEntry();
        if (!entry) {
            this.undoLog = {};
            return;
        }
        for (const [attribute, value] of Object.entries(this.undoLog)) {
            if (!(attribute in entry.undoValues)) entry.undoValues[attribute] = value;
        }
        this.undoLog = {};
    }

    private syncEveryTimers() {
        const active = new Map<string, { output: CoreEveryOutput; delay: number }>();
        for (const block of this.blocks) {
            if (!this.isInCurrentSection(block)) continue;
            for (const output of Object.values(block.every)) {
                if (!output.stopped) active.set(output.id, { output, delay: output.delay });
            }
        }
        for (const [id, timer] of this.everyTimers) {
            if (!active.has(id)) {
                clearTimeout(timer);
                this.everyTimers.delete(id);
            }
        }
        for (const [id, item] of active) {
            if (!this.everyTimers.has(id)) this.scheduleEvery(id, item.delay);
        }
    }

    private stopEveryTimers() {
        for (const timer of this.everyTimers.values()) clearTimeout(timer);
        this.everyTimers.clear();
    }

    private scheduleEvery(id: string, delay: number) {
        const timer = setTimeout(() => {
            this.everyTimers.delete(id);
            if (!this.tickEvery(id)) {
                this.scheduleEvery(id, 50);
                return;
            }
            this.syncEveryTimers();
        }, delay);
        this.everyTimers.set(id, timer);
    }

    private tickEvery(id: string): boolean {
        if (this.navigating > 0) return false;
        let output: CoreEveryOutput | undefined;
        let owner: CoreBlock | undefined;
        for (const block of this.blocks) {
            if (!this.isInCurrentSection(block)) continue;
            if (block.every[id]) {
                output = block.every[id];
                owner = block;
                break;
            }
        }
        if (!output || !owner || output.stopped) return true;

        this.textProcessor.stopEvery = false;
        let fragment: ProcessedFragment;
        try {
            fragment = this.processFragment(output.body);
        }
        catch (error) {
            fragment = {
                markdown: this.output.error("Error in {{#every}}:", error instanceof Error ? error.message : String(error)).trim(),
                actions: {},
                every: {},
            };
            this.textProcessor.stopEvery = true;
        }
        const tickMarkdown = output.block
            ? fragment.markdown
            : (/^\s/.test(output.body) ? " " : "") + fragment.markdown + (/\s$/.test(output.body) ? " " : "");
        const tick = { markdown: tickMarkdown, actions: fragment.actions };
        if (output.append) output.ticks.push(tick);
        else output.ticks = [tick];
        output.count++;
        if (this.textProcessor.stopEvery || (output.times !== undefined && output.count >= output.times)) {
            output.stopped = true;
        }
        this.textProcessor.stopEvery = false;

        const entry = this.currentEntry();
        if (entry) {
            this.takeDeactivate(entry);
            const pending = this.takeGoto(entry);
            this.mergeUndoLog();
            if (pending) {
                if (this.gotoTimer) clearTimeout(this.gotoTimer);
                this.gotoHops = 0;
                void this.followGoto(pending);
            }
        }
        this.notify();
        return true;
    }

    private runJs(index: number, afterWrite: (() => void)[], entry: CoreHistoryEntry, extra: Record<string, unknown> = {}) {
        const get = this.state.get.bind(this.state);
        const set = this.state.set.bind(this.state);
        const squiffy = {
            get,
            set,
            ui: {
                transition: () => {},
                write: (text: string, source = "javascript") => this.appendProcessedBlock(text, source, entry),
                scrollToEnd: () => {},
                afterWrite: (fn: () => void) => {
                    afterWrite.push(fn);
                },
            },
            story: {
                go: (sectionName: string) => {
                    if (!this.inAfterWrite) return this.go(sectionName);
                    this.textProcessor.goto ??= { section: sectionName, after: 0 };
                    return Promise.resolve();
                },
                seen: (sectionOrPassage: string) => this.state.getSeen(sectionOrPassage),
                visits: (sectionOrPassage: string) => this.state.getVisits(sectionOrPassage),
                lastVisited: (sectionOrPassage: string) => this.state.getLastVisited(sectionOrPassage),
                passages: (section?: string, filter?: TagFilter) => listPassages(this.story, section, this.get("_section"), filter),
                sections: (filter?: TagFilter) => listSections(this.story, filter),
                tags: (name?: string) => name === undefined
                    ? [...(this.story.sections[this.get("_section")]?.tags ?? [])]
                    : tagsOf(this.story, name, this.get("_section")),
            },
            element: undefined,
            // Browser-only libraries such as anime.js are deliberately not imported into the
            // portable core bundle: pulling them in here would make every native story depend on
            // DOM/animation globals even when it never runs JavaScript.
            import: {},
            ...extra,
        };
        this.story.js[index](squiffy as any, get, set);
    }

    private runUiJs() {
        if (this.uiJsRun) return;
        this.uiJsRun = true;
        if (this.story.uiJsIndex !== undefined) {
            const entry = this.currentEntry() ?? {
                id: "ui",
                kind: "section" as const,
                name: "",
                sectionName: "",
                sectionEntryId: "ui",
                blockIds: [],
                clearedBlockIds: [],
                deactivatedActionIds: [],
                undoValues: {},
            };
            this.runJs(this.story.uiJsIndex, [], entry, {
                registerAnimation: () => {},
                registerHelper: this.textProcessor.registerOwnHelper,
                SafeString: this.textProcessor.handlebars.SafeString,
            });
        }
    }

    private registerRuntimeHelpers() {
        const get = this.state.get.bind(this.state);
        const set = this.state.set.bind(this.state);
        let musicFade = DEFAULT_FADE;
        const fadeOption = (options: { hash?: Record<string, unknown> } | undefined) => {
            const fade = Number(options?.hash?.fade);
            return options?.hash && "fade" in options.hash && Number.isFinite(fade) && fade >= 0 ? fade : DEFAULT_FADE;
        };
        this.emitter.on("set", ({ attribute, value }) => {
            if (attribute === "_music") {
                this.recordAudio({ type: "music", file: value ?? null, fade: musicFade });
                musicFade = DEFAULT_FADE;
            }
            if (attribute === "_headertitle") this.syncHeaderTitle();
        });
        this.textProcessor.handlebars.registerHelper("music", (file: unknown, options?: { hash?: Record<string, unknown> }) => {
            if (isHelperOptions(file)) return get("music");
            if (this.state.readOnly || typeof file != "string") return "";
            musicFade = fadeOption(options);
            set("_music", file || null);
            musicFade = DEFAULT_FADE;
            return "";
        });
        this.textProcessor.handlebars.registerHelper("stopmusic", (options?: { hash?: Record<string, unknown> }) => {
            if (this.state.readOnly) return "";
            musicFade = fadeOption(options);
            set("_music", null);
            musicFade = DEFAULT_FADE;
            return "";
        });
        this.textProcessor.handlebars.registerHelper("sound", (file: unknown, options?: { hash?: Record<string, unknown> }) => {
            if (isHelperOptions(file)) return get("sound");
            if (this.state.readOnly || this.quiet || typeof file != "string" || !file) return "";
            const volume = Number(options?.hash?.volume ?? 1);
            this.recordAudio({ type: "sound", file, volume: Number.isFinite(volume) ? volume : 1 });
            return "";
        });
        this.textProcessor.handlebars.registerHelper("stopsounds", () => {
            if (!this.state.readOnly && !this.quiet) this.recordAudio({ type: "stop-sounds" });
            return "";
        });

        this.textProcessor.handlebars.registerHelper("headertitle", (...args: unknown[]) => {
            if (this.state.readOnly) return "";
            const values = args.filter(value => !isHelperOptions(value));
            set("_headertitle", values.length ? String(values[0] ?? "") : null);
            return "";
        });
    }

    private recordAudio(event: CoreAudioEvent) {
        this.audioEvents.push(event);
        if (event.type === "sound") this.emitter.emit("sound", {});
        this.onAudio?.(event);
    }

    private summary(): string {
        const MAX_LENGTH = 100;
        for (const block of this.blocks) {
            if (block.hidden) continue;
            const text = block.markdown
                .replace(/\[([^\]]*)\]\(squiffy-action:\/\/[^)\s]+\)/g, "$1")
                .replace(/[`*_#>\uE100\uE101]/g, "")
                .replace(/\s+/g, " ")
                .trim();
            if (!text) continue;
            if (text.length <= MAX_LENGTH) return text;
            const cut = text.substring(0, MAX_LENGTH);
            const space = cut.lastIndexOf(" ");
            return (space > MAX_LENGTH / 2 ? cut.substring(0, space) : cut) + "…";
        }
        return "";
    }
}

function isNewerCoreSave(save: unknown): boolean {
    const candidate = save as Partial<CoreSave> | null;
    return !!candidate && typeof candidate == "object" && candidate.format === "squiffy-core-save"
        && typeof candidate.version == "number" && candidate.version > 1;
}

function isCoreSave(save: unknown): save is CoreSave {
    if (!save || typeof save != "object") return false;
    const candidate = save as Partial<CoreSave>;
    return candidate.format === "squiffy-core-save" && candidate.version === 1
        && !!candidate.state && typeof candidate.state == "object" && !Array.isArray(candidate.state)
        && Array.isArray(candidate.blocks) && Array.isArray(candidate.history) && !!candidate.sequences;
}

export function createSquiffyCore(options: SquiffyCoreOptions) {
    return new SquiffyCore(options);
}
