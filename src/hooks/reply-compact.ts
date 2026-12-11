import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_SETTINGS, loadSettingsForContext, type PiVccSettings } from "../core/settings";
import type { PiVccCompactionDetails } from "../details";
import {
  buildReplyCompactInstructions,
  parseReplyCompactCommand,
  readReplyCompactControls,
  REPLY_COMPACT_STATE_TYPE,
  type ReplyCompactControls,
} from "../core/reply-compact";

export const REPLY_COMPACT_STATUS_KEY = "pi-vcc-auto";

interface ReplyCompactState extends ReplyCompactControls {
  replyCount: number;
  compacting: boolean;
  keepTurns: number;
}

const createState = (settings: PiVccSettings): ReplyCompactState => ({
  replyCompactEnabled: settings.replyCompactEnabled,
  replyCompactThreshold: settings.replyCompactThreshold,
  replyCount: 0,
  compacting: false,
  // This is a maximum; the compaction hook can reduce it for a reply-heavy tail.
  keepTurns: settings.replyCompactKeepTurns ?? 3,
});

/** Reply-count policy only; summary generation stays in session_before_compact. */
export const registerReplyCompact = (pi: ExtensionAPI) => {
  let state = createState(DEFAULT_SETTINGS);

  const updateStatus = (ctx: ExtensionContext) => {
    if (ctx.hasUI) {
      ctx.ui.setStatus(REPLY_COMPACT_STATUS_KEY, state.replyCompactEnabled
        ? `VCC-Auto: ${state.replyCount}/${state.replyCompactThreshold}` : undefined);
    }
  };

  const notify = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info") => {
    if (ctx.hasUI) ctx.ui.notify(message, level);
  };

  const restore = (_event: unknown, ctx: ExtensionContext) => {
    state = createState(loadSettingsForContext(ctx));
    // Active lineage only: controls on a sibling /tree branch must not leak here.
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== REPLY_COMPACT_STATE_TYPE) continue;
      const controls = readReplyCompactControls(entry.data);
      if (controls) Object.assign(state, controls);
    }
    updateStatus(ctx);
  };

  // Pi >= 1.0 has no session_switch event: new/resume/fork all start a new
  // extension runtime and emit session_start. /tree stays in the same runtime.
  pi.on("session_start", restore);
  pi.on("session_tree", restore);
  pi.on("session_shutdown", (_event, ctx) => {
    state = createState(DEFAULT_SETTINGS); // Invalidate callbacks from the old session.
    updateStatus(ctx);
  });

  pi.on("message_end", (event, ctx) => {
    if (event.message?.role !== "assistant" || !state.replyCompactEnabled || state.compacting) return;
    state.replyCount++;
    if (state.replyCount < state.replyCompactThreshold) {
      updateStatus(ctx);
      return;
    }

    // Reset before requesting compaction. A fresh snapshot also identifies this
    // request, so a late callback cannot release a newer request in the same session.
    // Ignore abort-generated/reentrant messages while busy.
    state = { ...state, replyCount: 0, compacting: true };
    updateStatus(ctx);
    const pending = state;
    const onError = (error: Error) => {
      if (state !== pending || !pending.compacting) return;
      pending.compacting = false;
      const nothing = error.message.startsWith("Nothing to compact") ||
        error.message === "Already compacted" || error.message === "Compaction cancelled";
      notify(ctx, nothing ? "VCC-Auto: nothing to compact yet" : `VCC-Auto: compaction failed: ${error.message}`,
        nothing ? "warning" : "error");
    };

    notify(ctx, `VCC-Auto: ${pending.replyCompactThreshold} replies; compacting with pi-vcc`);
    try {
      // The explicit VCC marker bypasses overrideDefaultCompaction/provider opt-outs,
      // exactly like /pi-vcc, so this path never requests Pi's model summary.
      ctx.compact({
        customInstructions: buildReplyCompactInstructions(pending.keepTurns, pending.replyCompactThreshold),
        onComplete: (result) => {
          if (state !== pending || !pending.compacting) return;
          pending.compacting = false;
          const details = result?.details as PiVccCompactionDetails | undefined;
          const retention = details?.compactor === "pi-vcc" ? details.replyRetention : undefined;
          notify(ctx, retention
            ? `VCC-Auto: compacted with pi-vcc; kept ${retention.keptUserTurns}/${retention.requestedKeepTurns} user turns`
            : "VCC-Auto: compacted with pi-vcc");
        },
        onError,
      });
    } catch (error) {
      onError(error instanceof Error ? error : new Error(String(error)));
    }
  });

  pi.registerCommand("pi-vcc-auto", {
    description: "Toggle reply-count compaction, set on/off or a positive threshold, or reset the count",
    handler: async (args, ctx) => {
      const command = parseReplyCompactCommand(args);
      if (!command) {
        notify(ctx, "Usage: /pi-vcc-auto [on|off|<positive integer>|reset]", "warning");
        return;
      }
      switch (command.action) {
        case "toggle": state.replyCompactEnabled = !state.replyCompactEnabled; break;
        case "enable": state.replyCompactEnabled = command.enabled; break;
        case "threshold":
          state.replyCompactThreshold = command.threshold;
          state.replyCompactEnabled = true;
          break;
        case "reset": state.replyCount = 0; break;
      }
      pi.appendEntry(REPLY_COMPACT_STATE_TYPE, {
        replyCompactEnabled: state.replyCompactEnabled,
        replyCompactThreshold: state.replyCompactThreshold,
      } satisfies ReplyCompactControls);
      updateStatus(ctx);
      notify(ctx, `VCC-Auto: ${state.replyCompactEnabled ? "ON" : "OFF"} (${state.replyCount}/${state.replyCompactThreshold})`);
    },
  });
};
