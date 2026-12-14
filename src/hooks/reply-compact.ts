import { getLatestCompactionEntry, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_SETTINGS, loadSettingsForContext, type PiVccSettings } from "../core/settings";
import { buildVccCompaction, collectLiveMessages } from "./before-compact";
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
  keepTurns: number;
}

const createState = (settings: PiVccSettings): ReplyCompactState => ({
  replyCompactEnabled: settings.replyCompactEnabled,
  replyCompactThreshold: settings.replyCompactThreshold,
  replyCount: 0,
  // This is a maximum; the compaction hook can reduce it for a reply-heavy tail.
  keepTurns: settings.replyCompactKeepTurns ?? 3,
});

const isCountedReply = (message: { role?: string; stopReason?: string }): boolean =>
  message.role === "assistant" && !["aborted", "error", "length"].includes(message.stopReason ?? "");

const countReplies = (messages: readonly { role?: string; stopReason?: string }[]): number =>
  messages.reduce((count, message) => count + Number(isCountedReply(message)), 0);

const countLiveReplies = (branchEntries: any[]): number =>
  countReplies(collectLiveMessages(branchEntries).map(({ message }) => message));

/**
 * Only propose compaction at a completed turn boundary, after tools have finished.
 * The counter mirrors the live assistant messages Pi will send, including the
 * retained tail after a prior compaction. This keeps it aligned with gateways
 * that count assistant generations across the current request context.
 */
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
    state.replyCount = countLiveReplies(ctx.sessionManager.getBranch());
    updateStatus(ctx);
  };

  // Pi >= 1.0 has no session_switch event: new/resume/fork all start a new
  // extension runtime and emit session_start. /tree stays in the same runtime.
  pi.on("session_start", restore);
  pi.on("session_tree", restore);
  pi.on("session_compact", (_event, ctx) => {
    if (!state.replyCompactEnabled) return;
    state.replyCount = countLiveReplies(ctx.sessionManager.getBranch());
    updateStatus(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    state = createState(DEFAULT_SETTINGS);
    updateStatus(ctx);
  });

  pi.on("message_end", (event, ctx) => {
    const message = event.message;
    if (!state.replyCompactEnabled || message?.role !== "assistant" ||
        message.stopReason === "aborted" || message.stopReason === "error" || message.stopReason === "length") return;
    state.replyCount++;
    updateStatus(ctx);
  });

  pi.on("turn_end", (event, ctx) => {
    if (!state.replyCompactEnabled || state.replyCount < state.replyCompactThreshold ||
        event.outcome !== "completed" || ctx.signal?.aborted || event.message.role !== "assistant" ||
        event.message.stopReason === "length") return;

    // Pi chains proposals. Defer on uncommitted edits or injected messages, which
    // aren't in getBranch() yet and could be lost by a compact-all. A compaction
    // already proposed by another handler satisfies this cycle.
    if (event.entries.some(entry => entry.type === "compaction")) {
      state.replyCount = countReplies(event.context?.contextMessages ?? collectLiveMessages(ctx.sessionManager.getBranch()).map(({ message }) => message));
      updateStatus(ctx);
      return;
    }
    if (event.entries.some(entry => entry.type !== "custom")) return;

    try {
      const branchEntries = ctx.sessionManager.getBranch();
      const result = buildVccCompaction({
        branchEntries,
        customInstructions: buildReplyCompactInstructions(state.keepTurns, state.replyCompactThreshold),
        preparation: {
          previousSummary: getLatestCompactionEntry(branchEntries)?.summary,
          tokensBefore: ctx.getContextUsage()?.tokens ?? 0,
        },
      }, ctx);
      if (!result?.compaction) return;
      const { summary, firstKeptEntryId, details } = result.compaction;
      const retention = details.replyRetention;
      state.replyCount = retention?.keptAssistantReplies ?? state.replyCount;
      updateStatus(ctx);
      if (retention) notify(ctx, `VCC-Auto: keeping ${retention.keptUserTurns}/${retention.requestedKeepTurns} user turns`);
      // Never call ctx.compact() here: it aborts the run. Omit 'continue' so
      // natural tool follow-ups proceed and final answers stay final.
      return { entries: [...event.entries, {
        type: "compaction" as const, summary, firstKeptEntryId: firstKeptEntryId || null, details,
      }] };
    } catch (error) {
      notify(ctx, `VCC-Auto: compaction failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  });

  pi.registerCommand("pi-vcc-auto", {
    description: "Toggle reply-count compaction, set on/off or a positive threshold, or recount live replies",
    handler: async (args, ctx) => {
      const command = parseReplyCompactCommand(args);
      if (!command) {
        notify(ctx, "Usage: /pi-vcc-auto [on|off|<positive integer>|reset]", "warning");
        return;
      }
      switch (command.action) {
        case "toggle":
          state.replyCompactEnabled = !state.replyCompactEnabled;
          if (state.replyCompactEnabled) state.replyCount = countLiveReplies(ctx.sessionManager.getBranch());
          break;
        case "enable":
          state.replyCompactEnabled = command.enabled;
          if (command.enabled) state.replyCount = countLiveReplies(ctx.sessionManager.getBranch());
          break;
        case "threshold":
          state.replyCompactThreshold = command.threshold;
          state.replyCompactEnabled = true;
          state.replyCount = countLiveReplies(ctx.sessionManager.getBranch());
          break;
        case "reset": state.replyCount = countLiveReplies(ctx.sessionManager.getBranch()); break;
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
