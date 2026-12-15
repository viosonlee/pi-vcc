import { buildPiVccCustomInstructions, PI_VCC_COMPACT_INSTRUCTION } from "./compact-args";
import { isPositiveInteger } from "./settings";

/** Custom (not custom_message): runtime controls never enter the model context or #N space. */
export const REPLY_COMPACT_STATE_TYPE = "pi-vcc-reply-compact";

export interface ReplyCompactControls {
  replyCompactEnabled: boolean;
  replyCompactThreshold: number;
}

export interface ReplyCompactRequest {
  keepReplies: number;
  threshold: number;
}

/** Carry the configured reply tail and runtime threshold to the hook. */
export const buildReplyCompactInstructions = (keepReplies: number, threshold: number): string =>
  `${buildPiVccCustomInstructions(null)} keep-replies:${keepReplies} reply-threshold:${threshold}`;

export const parseReplyCompactInstructions = (instructions?: string): ReplyCompactRequest | null => {
  const match = instructions?.trim().match(new RegExp(`^${PI_VCC_COMPACT_INSTRUCTION} keep-replies:(\\d+) reply-threshold:(\\d+)$`));
  if (!match) return null;
  const keepReplies = Number(match[1]);
  const threshold = Number(match[2]);
  if (!Number.isSafeInteger(keepReplies) || keepReplies < 0 || !isPositiveInteger(threshold)) return null;
  return { keepReplies, threshold };
};

export interface ReplyCompactRetention {
  requestedKeepReplies: number;
  /** Index of the oldest retained assistant reply in the live message projection. */
  keepFromMessageIndex: number;
  keptAssistantReplies: number;
  totalAssistantReplies: number;
  threshold: number;
}

export const isCountedAssistantReply = (message: { role?: string; stopReason?: string }): boolean =>
  message.role === "assistant" && !["aborted", "error", "length"].includes(message.stopReason ?? "");

/**
 * Pick a live-context cut retaining the configured number of completed assistant replies,
 * capped at the trigger threshold. The selected boundary is an assistant-message boundary;
 * the prefix (including its user prompts) is summarized before the raw reply tail is retained.
 */
export const resolveReplyCompactRetention = (
  messages: readonly { role?: string; stopReason?: string }[],
  requestedKeepReplies: number,
  threshold: number,
): ReplyCompactRetention => {
  const replyIndexes: number[] = [];
  messages.forEach((message, index) => {
    if (isCountedAssistantReply(message)) replyIndexes.push(index);
  });
  const boundedKeepReplies = Math.min(requestedKeepReplies, threshold);
  const keepFromMessageIndex = boundedKeepReplies === 0
    ? messages.length
    : replyIndexes[Math.max(0, replyIndexes.length - boundedKeepReplies)] ?? 0;
  const keptAssistantReplies = replyIndexes.filter((index) => index >= keepFromMessageIndex).length;
  return {
    requestedKeepReplies,
    keepFromMessageIndex,
    keptAssistantReplies,
    totalAssistantReplies: replyIndexes.length,
    threshold,
  };
};

export type ReplyCompactCommand =
  | { action: "toggle" }
  | { action: "enable"; enabled: boolean }
  | { action: "threshold"; threshold: number }
  | { action: "reset" };

export const parseReplyCompactCommand = (args: string): ReplyCompactCommand | null => {
  const value = args.trim().toLowerCase();
  if (!value) return { action: "toggle" };
  if (value === "on" || value === "off") return { action: "enable", enabled: value === "on" };
  if (value === "reset") return { action: "reset" };
  if (/^\d+$/.test(value) && isPositiveInteger(Number(value))) {
    return { action: "threshold", threshold: Number(value) };
  }
  return null;
};

export const readReplyCompactControls = (data: unknown): ReplyCompactControls | null => {
  if (!data || typeof data !== "object") return null;
  const value = data as Partial<ReplyCompactControls>;
  if (typeof value.replyCompactEnabled !== "boolean" || !isPositiveInteger(value.replyCompactThreshold)) {
    return null;
  }
  return {
    replyCompactEnabled: value.replyCompactEnabled,
    replyCompactThreshold: value.replyCompactThreshold,
  };
};
