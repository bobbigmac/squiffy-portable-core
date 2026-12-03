# Squiffy portable-core fork

This repository is a compatibility-first fork of [textadventures/squiffy](https://github.com/textadventures/squiffy).

- Upstream base: `v7.0.0`
- Upstream commit: `ee25692452d44c4c4a7e6215b741ac8d13656433`
- Fork branch: `portable-core`
- License: MIT, inherited from upstream

## Purpose

The fork adds a renderer-neutral `SquiffyCore` runtime while preserving the existing browser runtime and compiler behavior. It exists so non-browser hosts can use Squiffy's parsing, logic, state, navigation, save, and helper semantics without copying the browser renderer or maintaining a second implementation of Squiffy.

The intended architecture is:

1. Squiffy compiles the Markdown-based story source.
2. `SquiffyCore` evaluates the story into semantic Markdown blocks, actions, state, history, and save data.
3. A host application projects those blocks into its own UI.
4. The existing browser runtime continues to render HTML through the browser output path.

This is not a WebView port, not a custom story format.

## AI/model provenance

The initial fork changes were implemented by **SWE-2.1 High through Cognition Devin**, at the user's direction. The reason for using the model was mechanical scale: the work required tracing a large DOM-coupled runtime, extracting shared setter/output/state behavior, adding regression coverage, and validating that the existing browser behavior remained intact.

The human repository owner has not yet completed a full manual review; the repository is public so others can inspect, use, or fork it, but treat the portable-core changes as unreviewed work in progress until this note is removed. No pull request has been opened upstream, and none should be opened without explicit human approval.

## Compatibility rules

- Do not break the existing browser runtime.
- Do not remove browser-only features merely because a non-browser host does not use them.
- Keep `TextProcessor` defaulting to browser HTML output.
- Keep native output semantic and DOM-free.
- Do not add host-platform dependencies to `squiffy-runtime`.
- Do not duplicate setter, helper, routing, save, or navigation semantics in host applications.
- Run the upstream unit matrix before changing the core contract.
- Treat compiler output shape as an internal compatibility boundary.

## Main additions

- `runtime/src/core.ts` — renderer-neutral story transcript/session runtime.
- `runtime/src/core.main.ts` — portable public exports.
- `runtime/src/textOutput.ts` — browser HTML and native Markdown output adapters.
- `runtime/src/setters.ts` — shared setter application extracted from the DOM runtime.
- `runtime/src/clone.ts` — portable cloning fallback for runtimes without `structuredClone`.
- `compiler/src/uuid.ts` — UUID fallback for JavaScript runtimes without `crypto.randomUUID()`.
- `runtime/vite.core.config.ts` — portable core bundle build.
- `squiffy-runtime/core` package export.
- `runtime/src/utils.ts` — `parseDelay` also accepts minutes and hours (`"30m"`, `"2h"`), so timed `{{goto}}`/`{{#every}}` can express long-message-pause stories; upstream only accepted milliseconds and seconds.

The browser runtime still supports browser presentation concerns such as DOM rendering, panels, inputs, audio playback, plugins, animation, and localStorage-owned persistence. Those features are not required to be implemented by non-browser hosts.

## Host integration contract

A host consumes semantic blocks and actions; it does not parse Squiffy source itself. Rendering, input widgets, audio playback, platform storage, accessibility presentation, and application navigation remain host concerns.

The portable core intentionally avoids browser-only assumptions. It does not require `window`, `document`, localStorage, or DOM elements for normal story evaluation.

## Validation recorded for the initial fork state

Validated on 2026-12-03 with heavyweight jobs run sequentially because the development machine had limited memory:

- Compiler: 20 test files / 977 tests passed.
- CLI: 12 test files / 112 tests passed.
- Runtime: 33 test files / 695 tests passed.
- Full unit matrix: `npx lerna run test --concurrency 1` passed all 12 projects.
- Compiler, runtime, packager, and CLI builds passed.
- Compiled-story browser Playwright lane: 34 passed, 1 skipped.

The editor, player, site, and desktop dev-server lanes were not run in that validation environment. Some passing tests still print intentional template-error output or jsdom `dialog.showModal` warnings.

## Updating from upstream

1. Fetch `upstream` and inspect the upstream diff before merging or rebasing.
2. Keep fork commits small and grouped by concern.
3. Re-run compiler, runtime, and CLI tests first.
4. Run the compiled-story browser e2e lane deliberately and shut down any test server afterward.
5. Rebuild `runtime` before using the portable-core artifacts in a consuming application.
6. Record any additional fork-local patches in this file or nearby package documentation.
