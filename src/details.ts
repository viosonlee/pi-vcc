import type { CompactionReason } from "./types";

export interface PiVccCompactionDetails {
  compactor: "pi-vcc";
  version: number;
  sections: string[];
  sourceMessageCount: number;
  previousSummaryUsed: boolean;
  reason?: CompactionReason;
  willRetry?: boolean;
  /** Present only for reply-count compaction; reflects the persisted live snapshot. */
  replyRetention?: {
    requestedKeepTurns: number;
    keptUserTurns: number;
    keptAssistantReplies: number;
    threshold: number;
  };
}
