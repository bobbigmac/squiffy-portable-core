import { toNumber } from "./numbers.js";
import { checkSegment, readTarget, type Target } from "./paths.js";
import type { State } from "./state.js";
import type { Story } from "./types.js";
import type { TextProcessor } from "./textProcessor.js";

export interface SetterContext {
    story: Pick<Story, "expressions">;
    state: State;
    textProcessor: TextProcessor;
    // Browser rendering historically expands := text through process(..., true, false). Native
    // rendering passes processNativeValue instead, so no HTML conversion is introduced there.
    processText: (text: string) => string;
    onError: (expression: string, message: string) => void;
}

// Runs a setter from @set or a link, e.g. gold += 5. An error leaves the attribute as it was;
// the caller decides how that error is rendered.
export function applySetter(expr: string, context: SetterContext) {
    try {
        if (context.story.expressions) {
            setWithExpression(expr, context);
        }
        else {
            setWithoutExpression(expr, context);
        }
    }
    catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        context.onError(expr, message);
    }
}

// +=, -=, *= and /=, which only work on numbers (#374)
function operate(context: SetterContext, lhs: string | string[], op: string, amountValue: unknown) {
    const what = op + "=";
    const amount = toNumber(what, amountValue);
    const path = typeof lhs == "string" ? [lhs] : lhs;
    let value = toNumber(what, context.state.getAt(path));
    if (op == "+") value += amount;
    if (op == "-") value -= amount;
    if (op == "*") value *= amount;
    if (op == "/") value /= amount;
    context.state.setAt(path, value);
}

// The path a setter's target names, with any [index] in it worked out, e.g. ["inventory", "2",
// "name"] for inventory[i].name when i is 2 (#442)
function targetPath(context: SetterContext, target: Target): string[] {
    return [target.attribute, ...target.segments.map(segment => {
        if ("name" in segment) return segment.name;
        const index = context.textProcessor.evaluate(segment.index);
        if (typeof index != "string" && typeof index != "number") {
            throw new Error(`[${segment.index.trim()}] should be a number or text, to say which value to set`);
        }
        const name = String(index);
        checkSegment(name);
        return name;
    })];
}

// A story with a squiffy.json (#373): the right-hand side is an expression, with the same rules
// as {{#if}}, e.g. weapon = "sword", gold = gold + price * 2, rich = gold > 100. The left-hand
// side can be a value inside an object, e.g. hero.hp = 10 or inventory[i].name = "lamp" (#442).
function setWithExpression(expr: string, context: SetterContext) {
    const target = readTarget(expr);
    const textMatch = target && /^\s*:=(.*)$/.exec(target.rest);
    if (target && textMatch) {
        context.state.setAt(targetPath(context, target), context.processText(textMatch[1]));
        return;
    }
    const match = target && /^\s*([+\-*/]?)=(?!=)(.*)$/.exec(target.rest);
    if (target && match) {
        const [, op, rhs] = match;
        const path = targetPath(context, target);
        const value = context.textProcessor.evaluate(rhs);
        if (op) {
            operate(context, path, op, value);
        }
        else {
            context.state.setAt(path, value);
        }
        return;
    }
    const not = /^\s*not\s+/.exec(expr);
    const flag = readTarget(not ? expr.substring(not[0].length) : expr);
    if (!flag || flag.rest.trim()) {
        throw new Error("expected an attribute name, e.g. gold = 10, gold += 5, has_key or not has_key");
    }
    context.state.setAt(targetPath(context, flag), !not);
}

// A story without a squiffy.json, as in Squiffy 6: the right-hand side is a number, true,
// false, @attribute, or else text
function setWithoutExpression(expr: string, context: SetterContext) {
    expr = expr.replace(/^([\p{L}\p{N}_]*\s*):=(.*)$/u, (_, name, value) => (name + "=" + context.processText(value)));
    const setRegex = /^([\p{L}\p{N}_]*)\s*=\s*(.*)$/u;
    const setMatch = setRegex.exec(expr);
    if (setMatch) {
        const lhs = setMatch[1];
        let rhs: any = setMatch[2];
        if (rhs === "true") {
            context.state.set(lhs, true);
        }
        else if (rhs === "false") {
            context.state.set(lhs, false);
        }
        else if (isNaN(rhs as any)) {
            if (rhs.startsWith("@")) rhs = context.state.get(rhs.substring(1));
            context.state.set(lhs, rhs);
        }
        else {
            context.state.set(lhs, parseFloat(rhs));
        }
    }
    else {
        const incDecRegex = /^([\p{L}\p{N}_]*)\s*([+\-*/])=\s*(.*)$/u;
        const incDecMatch = incDecRegex.exec(expr);
        if (incDecMatch) {
            const lhs = incDecMatch[1];
            const op = incDecMatch[2];
            const rhsText = incDecMatch[3].trim();
            operate(context, lhs, op, rhsText.startsWith("@") ? context.state.get(rhsText.substring(1)) : rhsText);
        }
        else {
            let value = true;
            if (expr.startsWith("not ")) {
                expr = expr.substring(4);
                value = false;
            }
            context.state.set(expr, value);
        }
    }
}
