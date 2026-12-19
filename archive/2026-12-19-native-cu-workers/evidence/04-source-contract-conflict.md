# native-computer-use 1.4 blocker: cannot verify direct user input on Pi 1.10.0

Date: 2026-12-19. Probe: `probes/input-probe.mjs`; raw evidence: `evidence/03-input-provenance.json`.
Host/SDK: Pi 1.10.0, isolated HOME/user/project/session/Forge dirs, offline script provider, network guard.

## Observed facts

| Scenario | source | mode | streamingBehavior | isIdle | text seen by input handler | provider calls |
| --- | --- | --- | --- | --- | --- | --- |
| RPC prompt | rpc | rpc | null | true | exact sentence | 1 |
| RPC after prior ext transform | rpc | rpc | null | true | rewritten sentence | 1 |
| TUI startup positional arg | interactive | tui | null | true | exact sentence | 1 |
| TUI typed at prompt | interactive | tui | null | true | exact sentence | 1 |
| TUI typed, prior ext transform | interactive | tui | null | true | rewritten sentence | 1 |
| TUI typed during streaming (steer) | interactive | tui | steer | false | exact sentence | 2 |

All TUI events have identical fields (source=interactive, mode=tui, hasUI=true, streamingBehavior=null, isIdle=true, textLength=17) for startup-arg, direct typing, and prior-extension rewrite. Network events 0 in every scenario.

## Source confirmation

- `dist/core/agent-session.js:1795`: `options?.source ?? "interactive"`.
- `dist/modes/interactive/interactive-mode.js:998-1000` (startup `initialMessage` -> `this.session.prompt(initialMessage, ...)`) and `:1020-1022` (main loop `this.session.prompt(userInput)`) call the same function with no distinguishing option/source.
- `dist/core/extensions/runner.js` emits `input` handlers in a chain; a prior handler can `transform` the text before later handlers see it, with no provenance marker.
- `dist/core/extensions/types.d.ts:951-962` InputEvent has source/text/images/streamingBehavior only; no direct-typing flag.
- `ctx.ui.getEditorText()` is not usable: pi-tui `components/editor.js:1124-1135` resets editor state before invoking `onSubmit`; RPC mode returns `""` (`rpc-mode.js:174`); raw `ctx.ui.onTerminalInput` is a terminal key stream, not a reliable/secure provenance proof (requires an editor/IME model and would act as a key logger).

## Contract conflict

`tasks.md` 1.4: "证明能辨别用户直输才可授予会话许可，否则不授权、照常逐动作询问……若无法实现批准的来源合同，停下说明，不改成关键词放行。"

`design.md` D3 and `specs/desktop-use/spec.md` require that a user-submitted exact sentence grants session-wide preauthorization (7 actions with 0 action dialogs; 9/4/7/0 matrix in 3.3/5.4/5.5) while excluding startup args, RPC forwarding, queued prompts, and prior-extension rewrites. Since none of those can be distinguished via Pi 1.10.0 extension API, no implementation can satisfy both the source contract and the preauthorization requirements without keyword/tag fallback.

Status: stopped per 1.4; no source/test changes; awaiting user decision.
