// Probe 0.2 host extension — records actual ctx.ui primitive results inside Pi.
import { appendFileSync } from "node:fs";

export default function (pi) {
  const logPath = process.env.UI_PROBE_OUT;
  const log = (step, extra = {}) => {
    appendFileSync(logPath, JSON.stringify({ step, ...extra }) + "\n");
  };

  async function runCustom(ui, label) {
    let handleCount = 0;
    let closed = false;
    const result = await ui.custom((tui, _theme, _kb, done) => {
      let changed = false;
      const keys = [];
      return {
        render() {
          return [
            `Probe custom ${label} — state=${changed ? "changed" : "initial"}`,
            `Keys observed: ${keys.length}`,
            "Press x to toggle, Enter or Esc to close",
          ];
        },
        handleInput(data) {
          handleCount++;
          keys.push(JSON.stringify(data));
          log("customInput", {
            label,
            count: handleCount,
            data: JSON.stringify(data),
            state: changed ? "changed" : "initial",
          });
          if (data === "x" || data === "X") {
            changed = !changed;
            tui.requestRender();
            return;
          }
          if (data === "\r" || data === "\n") {
            if (!closed) {
              closed = true;
              log("customDone", { label, via: "enter" });
              done(`${label}:enter`);
            }
            return;
          }
          if (data === "\u001b") {
            if (!closed) {
              closed = true;
              log("customDone", { label, via: "esc" });
              done(`${label}:esc`);
            }
          }
        },
        invalidate() {},
      };
    });
    log("customResolved", { label, result, handleCount });
    return result;
  }

  pi.registerCommand("ui-probe", {
    description: "Probe native Pi UI primitive return values and focus",
    handler: async (_args, ctx) => {
      try {
        const ui = ctx.ui;
        log("start", {
          cwd: ctx.cwd,
          methodTypes: Object.fromEntries(
            ["select", "input", "editor", "custom"].map((k) => [k, typeof ui[k]]),
          ),
        });

        const selectCancel = await ui.select("Probe select Esc", ["alpha", "beta"]);
        log("selectCancel", { value: selectCancel === undefined ? "<undefined>" : selectCancel });

        const selectPick = await ui.select("Probe select choose beta", ["alpha", "beta"]);
        log("selectPick", { value: selectPick === undefined ? "<undefined>" : selectPick });

        const inputCancel = await ui.input("Probe input Esc", "prefill");
        log("inputCancel", { value: inputCancel === undefined ? "<undefined>" : inputCancel });

        const inputValue = await ui.input("Probe input value", "prefill");
        log("inputValue", { value: inputValue === undefined ? "<undefined>" : inputValue });

        const editorCancel = await ui.editor("Probe editor Esc", "seed");
        log("editorCancel", { value: editorCancel === undefined ? "<undefined>" : editorCancel });

        const editorValue = await ui.editor("Probe editor submit", "seed");
        log("editorValue", { value: editorValue === undefined ? "<undefined>" : editorValue });

        const customEsc = await runCustom(ui, "esc");
        log("customEscResult", { value: customEsc });

        const customEnter = await runCustom(ui, "enter-repeat");
        log("customEnterResult", { value: customEnter });

        await new Promise((r) => setTimeout(r, 400));
        log("customClosedWaitDone");

        const focusSelect = await ui.select("Probe focus restored", ["focus-lost", "restored"]);
        log("focusSelect", { value: focusSelect === undefined ? "<undefined>" : focusSelect });

        ui.notify("UI probe complete", "info");
        log("complete");
      } catch (error) {
        log("error", { message: String(error), stack: error?.stack });
        throw error;
      }
    },
  });
}
