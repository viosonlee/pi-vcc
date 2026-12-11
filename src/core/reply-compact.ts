import { isPositiveInteger } from "./settings";

/** Custom (not custom_message): runtime controls never enter the model context or #N space. */
export const REPLY_COMPACT_STATE_TYPE = "pi-vcc-reply-compact";

export interface ReplyCompactControls {
  replyCompactEnabled: boolean;
  replyCompactThreshold: number;
}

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
