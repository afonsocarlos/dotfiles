import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { commit } from "./commit.ts";
import { blocksGit } from "./guard.ts";

export default function piGit(pi: ExtensionAPI) {
  let pending: AbortController | undefined;
  pi.on("session_shutdown", () => pending?.abort());

  pi.on("tool_call", (event) => {
    const { toolName, input } = event;
    const shell = toolName === "bash" || toolName === "powershell";
    const writesMetadata = (toolName === "write" || toolName === "edit")
      && typeof input.path === "string" && /(^|[\\/])\.git([\\/]|$)/i.test(input.path);
    if (writesMetadata || (shell && typeof input.command === "string" && blocksGit(input.command))) {
      return { block: true, reason: "Git is read-only for Pi. Only the user can start /commit or /amend." };
    }
  });

  for (const command of ["commit", "amend"] as const) {
    const action = command === "amend" ? "Amend the last commit with staged changes" : "Commit staged changes";
    pi.registerCommand(command, {
      description: `${action}; --all includes new files, --update stages tracked changes only`,
      getArgumentCompletions: prefix => ["--all", "--update"].filter(value => value.startsWith(prefix))
        .map(value => ({ value, label: value })),
      async handler(args, ctx) {
        if (!ctx.hasUI) throw new Error(`/${command} requires interactive mode.`);
        if (pending) return ctx.ui.notify("A commit is already in progress.", "warning");
        const controller = new AbortController();
        pending = controller;
        const stop = ctx.mode === "tui" ? ctx.ui.onTerminalInput(data => {
          if (matchesKey(data, "escape")) {
            controller.abort();
            return { consume: true };
          }
        }) : undefined;
        try {
          ctx.ui.setStatus("pi-git", `Preparing ${command}…`);
          await commit(pi, ctx, args, controller.signal, command);
        } catch (error) {
          if (controller.signal.aborted) ctx.ui.notify("Commit interrupted. Check git status.", "warning");
          else ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        } finally {
          pending = undefined;
          stop?.();
          ctx.ui.setStatus("pi-git", undefined);
        }
      },
    });
  }
}
