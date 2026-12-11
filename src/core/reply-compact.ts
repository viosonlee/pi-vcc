import { buildPiVccCustomInstructions, PI_VCC_COMPACT_INSTRUCTION } from "./compact-args";
import { isPositiveInteger } from "./settings";

/** Custom (not custom_message): runtime controls never enter the model context or #N space. */
export const REPLY_COMPACT_STATE_TYPE = "pi-vcc-reply-compact";

export interface ReplyCompactControls {
  replyCompactEnabled: boolean;
  replyCompactThreshold: number;
}

export interface ReplyCompactRequest {
  keepUserTurns: number;
  threshold: number;
}

/** Carry the runtime threshold to the hook, where the triggering message is persisted. */
export const buildReplyCompactInstructions = (keepUserTurns: number, threshold: number): string =>
  `${buildPiVccCustomInstructions(keepUserTurns)} reply-threshold:${threshold}`;

export const parseReplyCompactInstructions = (instructions?: string): ReplyCompactRequest | null => {
  const match = instructions?.trim().match(new RegExp(`^${PI_VCC_COMPACT_INSTRUCTION} keep:(\\d+) reply-threshold:(\\d+)$`));
  if (!match) return null;
  const keepUserTurns = Number(match[1]);
  const threshold = Number(match[2]);
  if (!Number.isSafeInteger(keepUserTurns) || keepUserTurns < 0 || !isPositiveInteger(threshold)) return null;
  return { keepUserTurns, threshold };
};

export interface ReplyCompactRetention {
  requestedKeepTurns: number;
  keepUserTurns: number;
  keptAssistantReplies: number;
  threshold: number;
}

/** Largest whole-user-turn tail whose assistant reply count does not exceed the threshold.
 * Messages must be the current live projection, not the complete raw session history. */
export const resolveReplyCompactRetention = (
  messages: readonly { role: string }[],
  requestedKeepTurns: number,
  threshold: number,
): ReplyCompactRetention => {
  const repliesByTail = [0];
  let replies = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") replies++;
    if (messages[i].role === "user") repliesByTail.push(replies);
  }
  let keepUserTurns = Math.min(requestedKeepTurns, repliesByTail.length - 1);
  while (keepUserTurns > 0 && repliesByTail[keepUserTurns] > threshold) keepUserTurns--;
  return {
    requestedKeepTurns,
    keepUserTurns,
    keptAssistantReplies: repliesByTail[keepUserTurns],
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
