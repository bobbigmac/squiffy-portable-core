import { describe, expect, test, vi } from "vitest";
import { compile as squiffyCompile } from "squiffy-compiler";
import { SquiffyCore, type CoreAction, type CoreSave } from "./squiffy.runtime.js";

const compile = async (script: string, expressions = false) => {
    const compileResult = await squiffyCompile({ script, expressions });
    if (!compileResult.success) throw new Error("Compile failed");
    const story = compileResult.output.story;
    const js = compileResult.output.js.map(jsLines => new Function("squiffy", "get", "set", jsLines.join("\n")));
    return { js: js as any, ...story };
};

const initCore = async (script: string, expressions = false) => {
    const story = await compile(script, expressions);
    const core = new SquiffyCore({ story });
    await core.begin();
    return core;
};

const choice = (core: SquiffyCore, label: string): CoreAction => {
    const found = core.getSnapshot().choices.find(action => action.label === label);
    if (!found) throw new Error(`No enabled choice labelled ${label}. Choices: ${core.getSnapshot().choices.map(a => a.label).join(", ")}`);
    return found;
};

const text = (core: SquiffyCore) => core.getSnapshot().blocks.map(block => block.markdown).join("\n");

describe("SquiffyCore native transcript", () => {
    test("starts with Markdown and semantic section/passage actions rather than HTML", async () => {
        const core = await initCore(`[[start]]:
Start text. [[next]] [ask]

[ask]:
Passage text.

[[next]]:
Next text.`);

        const snapshot = core.getSnapshot();
        expect(text(core)).toContain("Start text.");
        expect(text(core)).not.toContain("<a ");
        expect(text(core)).toContain("squiffy-action://");
        expect(snapshot.choices.map(action => [action.type, action.target, action.label])).toEqual([
            ["section", "next", "next"],
            ["passage", "ask", "ask"],
        ]);
    });

    test("clicking a passage appends its text, disables that link instance and tracks the turn", async () => {
        const core = await initCore(`[[start]]:
Start. [ask] [ask](set=flag)

[ask]:
Answer.

[ask2]:
Unused.`);

        const first = choice(core, "ask");
        expect(core.get("_turncount")).toBe(0);
        await core.clickAction(first.id);
        const snapshot = core.getSnapshot();
        expect(text(core)).toContain("Answer.");
        expect(core.get("_passage")).toBe("ask");
        expect(core.get("_turncount")).toBe(1);
        expect(core.get("turns")).toBe(1);
        expect(snapshot.choices.some(action => action.id === first.id)).toBe(false);
    });

    test("section links run their setters before navigating", async () => {
        const core = await initCore(`[[start]]:
@set gold = 2
Start. [[next]](next, gold += 3)

[[next]]:
Gold {{gold}}.`, true);

        await core.clickAction(choice(core, "next").id);
        expect(core.get("gold")).toBe(5);
        expect(text(core)).toContain("Gold 5.");
    });

    test("passage masters, @after, numbered passages and @last run in browser order", async () => {
        const core = await initCore(`[[]]:
[]:
Master blank.

[@after]:
Master after.

[[start]]:
Start. [one] [two]

[]:
Section blank.

[one]:
One.

[two]:
Two.

[@after]:
Section after.

[@1]:
Turn one.

[@last]:
Last turn.`);

        await core.clickAction(choice(core, "one").id);
        let output = text(core);
        expect(output.indexOf("Master blank.")).toBeLessThan(output.indexOf("Section blank."));
        expect(output.indexOf("Section blank.")).toBeLessThan(output.indexOf("One."));
        expect(output.indexOf("One.")).toBeLessThan(output.indexOf("Section after."));
        expect(output.indexOf("Section after.")).toBeLessThan(output.indexOf("Master after."));
        expect(output.indexOf("Master after.")).toBeLessThan(output.indexOf("Turn one."));
        expect(output).not.toContain("Last turn.");

        await core.clickAction(choice(core, "two").id);
        expect(text(core)).toContain("Last turn.");
    });

    test("@repeat leaves a passage link enabled and does not count towards @last", async () => {
        const core = await initCore(`[[start]]:
Start. [again] [done]

[again]:
@repeat
Again.

[done]:
Done.

[@last]:
No more.`);

        const repeat = choice(core, "again");
        await core.clickAction(repeat.id);
        expect(choice(core, "again").id).toBe(repeat.id);
        expect(core.get("_turncount")).toBe(0);
        await core.clickAction(choice(core, "done").id);
        expect(text(core)).toContain("No more.");
    });

    test("a broken link does nothing: no turn, setters or disabled link", async () => {
        const core = await initCore(`[[start]]:
Start. [[missing]](missing, gold = 1) [nowhere](nowhere, gold = 2)
`, true);
        const events: unknown[] = [];
        core.on("brokenLink", event => events.push(event));
        const section = choice(core, "missing");
        await core.clickAction(section.id);
        expect(core.get("gold")).toBeNull();
        expect(core.get("turns")).toBe(0);
        expect(core.getSnapshot().choices.some(action => action.id === section.id)).toBe(true);
        const passage = choice(core, "nowhere");
        await core.clickAction(passage.id);
        expect(core.get("gold")).toBeNull();
        expect(core.get("turns")).toBe(0);
        expect(events).toEqual([
            { linkType: "section", name: "missing" },
            { linkType: "passage", name: "nowhere" },
        ]);
    });

    test("@clear hides earlier transcript blocks and goBack restores them", async () => {
        const core = await initCore(`[[start]]:
Before. [[cleared]]

[[cleared]]:
@clear
After.`);

        await core.clickAction(choice(core, "cleared").id);
        expect(text(core)).not.toContain("Before.");
        expect(text(core)).toContain("After.");
        expect(core.canGoBack()).toBe(true);
        await core.goBack();
        expect(text(core)).toContain("Before.");
        expect(text(core)).not.toContain("After.");
        expect(core.get("_section")).toBe("start");
    });

    test("inline {{clear}} hides previous output and keeps only text after the last marker", async () => {
        const core = await initCore(`[[start]]:
Before. [next]

[next]:
First part {{clear}} second part {{clear}} final part.`);

        await core.clickAction(choice(core, "next").id);
        const output = text(core);
        expect(output).not.toContain("Before.");
        expect(output).not.toContain("First part");
        expect(output).not.toContain("second part");
        expect(output).toContain("final part.");
        await core.goBack();
        expect(text(core)).toContain("Before.");
    });

    test("{{deactivate}} disables matching passage links and goBack enables them again", async () => {
        const core = await initCore(`[[start]]:
Start. [one] [two]

[one]:
One. {{deactivate "two"}}

[two]:
Two.`);

        const two = choice(core, "two");
        await core.clickAction(choice(core, "one").id);
        expect(core.getSnapshot().choices.some(action => action.id === two.id)).toBe(false);
        await core.goBack();
        expect(core.getSnapshot().choices.some(action => action.id === two.id)).toBe(true);
    });

    test("{{goto}} follows immediately and goBack skips redirected sections", async () => {
        const core = await initCore(`[[start]]:
Start. [[middle]]

[[middle]]:
Middle. {{goto "end"}}

[[end]]:
End.`);

        await core.clickAction(choice(core, "middle").id);
        expect(core.get("_section")).toBe("end");
        expect(text(core)).toContain("End.");
        await core.goBack();
        expect(core.get("_section")).toBe("start");
        expect(text(core)).toContain("Start.");
    });

    test("custom helpers registered in @ui work in native Markdown", async () => {
        const core = await initCore(`@ui
    squiffy.registerHelper("shout", (text) => text.toUpperCase() + "!");
---

{{shout "hello"}}`);
        expect(text(core)).toContain("HELLO!");
    });

    test("JavaScript can set attributes, write native text and use afterWrite", async () => {
        const core = await initCore(`[[start]]:
    set("gold", 7);
    squiffy.ui.write("Written {{gold}}.");
    squiffy.ui.afterWrite(() => set("after", true));

Main.`);
        expect(core.get("gold")).toBe(7);
        expect(core.get("after")).toBe(true);
        expect(text(core)).toContain("Written 7.");
        expect(text(core)).toContain("Main.");
    });

    test("save/load restores transcript, action state and attributes", async () => {
        const core = await initCore(`[[start]]:
@set gold = 4
Start. [ask] [[end]]

[ask]:
Answer {{gold}}.

[[end]]:
End.`);

        const first = choice(core, "ask");
        await core.clickAction(first.id);
        const save = JSON.parse(JSON.stringify(core.getSave())) as CoreSave;
        const restored = new SquiffyCore({ story: await compile(`[[start]]:
@set gold = 4
Start. [ask] [[end]]

[ask]:
Answer {{gold}}.

[[end]]:
End.`) });
        expect(await restored.loadSave(save)).toEqual({ success: true });
        expect(text(restored)).toContain("Answer 4.");
        expect(restored.get("gold")).toBe(4);
        expect(restored.getSnapshot().choices.some(action => action.id === first.id)).toBe(false);
        await restored.clickAction(choice(restored, "end").id);
        expect(text(restored)).toContain("End.");
    });

    test("restart resets playthrough attributes but keeps persistent attributes", async () => {
        const story = await compile(`[[start]]:
@set score = 1
Start.`, true);
        story.persistent = ["total_wins"];
        const core = new SquiffyCore({ story });
        await core.begin();
        expect(core.get("score")).toBe(1);
        expect(core.get("total_wins")).toBeNull();
        core.set("score", 9);
        core.set("total_wins", 5);
        await core.restart();
        expect(core.get("score")).toBe(1);
        expect(core.get("total_wins")).toBe(5);
    });

    test("renderPassage is read-only and its actions are disabled", async () => {
        const core = await initCore(`[[]]:
[status]:
Gold {{gold}}. {{set "gold" 99}} [x]

[x]:
X.

[[start]]:
@set gold = 3
Start.`);
        const panel = core.renderPassage("status");
        expect(panel.markdown).toContain("Gold 3.");
        expect(core.get("gold")).toBe(3);
        expect(Object.values(panel.actions)).toHaveLength(1);
        expect(Object.values(panel.actions)[0].disabled).toBe(true);
    });

    test("player settings are readable as settings.name and can change without restarting", async () => {
        const story = await compile(`[[start]]:
Size {{settings.textSize}}.`, true);
        story.settings = [{
            type: "list",
            name: "textSize",
            label: "Text size",
            options: [{ value: "Small", label: "Small" }, { value: "Large", label: "Large" }],
            default: "Small",
        }];
        const core = new SquiffyCore({ story });
        await core.begin();
        expect(core.get("settings.textSize")).toBe("Small");
        expect(core.setSetting("textSize", "Large")).toBe(true);
        expect(core.get("settings.textSize")).toBe("Large");
        core.resetSettings();
        expect(core.get("settings.textSize")).toBe("Small");
    });

    test("header titles and audio are semantic state/events rather than DOM or HTMLAudio output", async () => {
        const audio: unknown[] = [];
        const titles: string[] = [];
        const story = await compile(`[[start]]:
{{headertitle "Chapter 1"}}{{music "theme.ogg" fade=2}}{{sound "tap.ogg" volume=0.5}}
Start.`);
        story.headerTitle = "Fixture";
        const core = new SquiffyCore({ story, onAudio: event => audio.push(event) });
        core.on("headerTitleChanged", event => titles.push(event.title));
        await core.begin();

        expect(core.getSnapshot().headerTitle).toBe("Chapter 1");
        expect(titles).toEqual(["Chapter 1"]);
        expect(audio).toEqual([
            { type: "music", file: "theme.ogg", fade: 2 },
            { type: "sound", file: "tap.ogg", volume: 0.5 },
        ]);
    });

    test("begin is idempotent and section selections are structural reply metadata until goBack", async () => {
        const core = await initCore(`[[start]]:
Start. [[next]]

[[next]]:
Next.`);

        const before = text(core);
        await core.begin();
        expect(text(core)).toBe(before);

        const action = choice(core, "next");
        await core.clickAction(action.id);
        expect(core.getSnapshot().blocks.some(block => block.actions[action.id]?.clicked)).toBe(true);
        await core.goBack();
        expect(core.getSnapshot().blocks.some(block => block.actions[action.id]?.clicked)).toBe(false);
    });

    test("section masters run before every section", async () => {
        const core = await initCore(`[[]]:
@inc master_seen

[[start]]:
Start. [[next]]

[[next]]:
Next.`, true);

        expect(core.get("master_seen")).toBe(1);
        await core.clickAction(choice(core, "next").id);
        expect(core.get("master_seen")).toBe(2);
    });

    test("previous and previous_section match browser navigation semantics", async () => {
        const core = await initCore(`[[start]]:
Start, previous "{{previous}}". [a] [b] [[cave]]

[a]:
A after {{previous}}.

[b]:
B after {{previous}}.

[[cave]]:
Cave after {{previous}}, from section {{previous_section}}. [c]

[c]:
C after {{previous}}, from section {{previous_section}}.`);

        expect(core.get("previous")).toBeNull();
        await core.clickAction(choice(core, "a").id);
        expect(text(core)).toContain("A after start.");
        await core.clickAction(choice(core, "b").id);
        expect(text(core)).toContain("B after a.");
        await core.clickAction(choice(core, "cave").id);
        expect(text(core)).toContain("Cave after b, from section start.");
        await core.clickAction(choice(core, "c").id);
        expect(text(core)).toContain("C after cave, from section start.");
    });

    test("going back undoes previous and previous_section", async () => {
        const core = await initCore(`[[start]]:
[a] [[next]]

[a]:
A.

[[next]]:
Next.`);

        await core.clickAction(choice(core, "a").id);
        await core.clickAction(choice(core, "next").id);
        expect(core.get("previous")).toBe("a");
        expect(core.get("previous_section")).toBe("start");

        await core.goBack();
        expect(core.get("previous")).toBe("start");
        expect(core.get("previous_section")).toBeNull();

        await core.goBack();
        expect(core.get("previous")).toBeNull();
    });

    test("embedded passages render as Markdown with working links and attributes", async () => {
        const core = await initCore(`[[start]]:
@set gold = 6
{{embed "status"}}

[status]:
Gold {{gold}}. [look]

[look]:
You look.`, true);

        expect(text(core)).toContain("Gold 6.");
        await core.clickAction(choice(core, "look").id);
        expect(text(core)).toContain("You look.");
    });

    test("{{goto after=}} accepts minutes and hours", async () => {
        vi.useFakeTimers();
        try {
            const story = await compile(`[[start]]:
Waiting.{{goto "later" after="2m"}}

[[later]]:
Later.`);
            const core = new SquiffyCore({ story });
            await core.begin();
            expect(core.get("_section")).toBe("start");
            await vi.advanceTimersByTimeAsync(119999);
            expect(core.get("_section")).toBe("start");
            await vi.advanceTimersByTimeAsync(1);
            expect(core.get("_section")).toBe("later");
            core.dispose();
        }
        finally {
            vi.useRealTimers();
        }
    });

    test("a save made during {{goto after=}} carries on waiting after load", async () => {
        vi.useFakeTimers();
        try {
            const story = await compile(`[[start]]:
Waiting.{{goto "later" after=3000}}

[[later]]:
Later.`);
            const first = new SquiffyCore({ story });
            await first.begin();
            expect(first.get("_section")).toBe("start");
            const save = JSON.parse(JSON.stringify(first.getSave())) as CoreSave;
            first.dispose();

            const restored = new SquiffyCore({ story });
            expect(await restored.loadSave(save)).toEqual({ success: true });
            expect(restored.get("_section")).toBe("start");
            await vi.advanceTimersByTimeAsync(3000);
            expect(restored.get("_section")).toBe("later");
            restored.dispose();
        }
        finally {
            vi.useRealTimers();
        }
    });

    test("{{#every}} state resumes after save/load and dispose stops its timer", async () => {
        vi.useFakeTimers();
        try {
            const story = await compile(`[[start]]:
Start. {{#every 1000 append=true}}Tick{{/every}}`, true);
            const first = new SquiffyCore({ story });
            await first.begin();
            await vi.advanceTimersByTimeAsync(1000);
            expect(Object.values(first.getSnapshot().blocks[0].every)[0].ticks).toHaveLength(1);
            const save = JSON.parse(JSON.stringify(first.getSave())) as CoreSave;
            first.dispose();

            const restored = new SquiffyCore({ story });
            expect(await restored.loadSave(save)).toEqual({ success: true });
            await vi.advanceTimersByTimeAsync(1000);
            expect(Object.values(restored.getSnapshot().blocks[0].every)[0].ticks).toHaveLength(2);
            restored.dispose();
            const count = Object.values(restored.getSnapshot().blocks[0].every)[0].ticks.length;
            await vi.advanceTimersByTimeAsync(3000);
            expect(Object.values(restored.getSnapshot().blocks[0].every)[0].ticks).toHaveLength(count);
        }
        finally {
            vi.useRealTimers();
        }
    });

    test("{{#every}} ticks structurally, can append, stops and supports links", async () => {
        vi.useFakeTimers();
        try {
            const core = await initCore(`[[start]]:
Start. {{#every 1000 times=2 append=true}}Tick {{#if done}}done{{else}}{{/if}} [go]{{/every}}

[go]:
Went.`, true);
            const before = core.getSnapshot();
            const block = before.blocks[0];
            const every = Object.values(block.every)[0];
            expect(every).toBeTruthy();
            expect(every.ticks).toHaveLength(0);
            await vi.advanceTimersByTimeAsync(1000);
            let after = Object.values(core.getSnapshot().blocks[0].every)[0];
            expect(after.count).toBe(1);
            expect(after.ticks).toHaveLength(1);
            expect(after.ticks[0].markdown).toContain("Tick");
            expect(Object.values(after.ticks[0].actions)[0].target).toBe("go");
            await vi.advanceTimersByTimeAsync(1000);
            after = Object.values(core.getSnapshot().blocks[0].every)[0];
            expect(after.count).toBe(2);
            expect(after.ticks).toHaveLength(2);
            expect(after.stopped).toBe(true);
        }
        finally {
            vi.useRealTimers();
        }
    });
});
