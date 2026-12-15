import { describe, expect, test } from "bun:test";
import {
  buildReplyCompactInstructions,
  parseReplyCompactInstructions,
  resolveReplyCompactRetention,
} from "../src/core/reply-compact";

const messages = (replyCounts: number[]) => replyCounts.flatMap((count) => [
  { role: "user" }, ...Array.from({ length: count }, () => ({ role: "assistant" })),
]);

const countRepliesFrom = (items: readonly { role?: string; stopReason?: string }[], start: number) =>
  items.slice(start).filter((message) => message.role === "assistant" &&
    !["aborted", "error", "length"].includes(message.stopReason ?? "")).length;

describe("reply compaction policy marker", () => {
  test("carries configured reply count and runtime threshold", () => {
    const instructions = buildReplyCompactInstructions(3, 99);
    expect(instructions).toBe("__pi_vcc__ keep-replies:3 reply-threshold:99");
    expect(parseReplyCompactInstructions(`  ${instructions}  `)).toEqual({ keepReplies: 3, threshold: 99 });
  });

  test("preserves explicit zero and large safe integers", () => {
    expect(parseReplyCompactInstructions(buildReplyCompactInstructions(0, 100))).toEqual({ keepReplies: 0, threshold: 100 });
    expect(parseReplyCompactInstructions(buildReplyCompactInstructions(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)))
      .toEqual({ keepReplies: Number.MAX_SAFE_INTEGER, threshold: Number.MAX_SAFE_INTEGER });
  });

  test.each([
    undefined, "", "__pi_vcc__", "__pi_vcc__ keep:3 reply-threshold:99", "keep-replies:3 reply-threshold:100",
    "__pi_vcc__ keep-replies:3", "__pi_vcc__ keep-replies:3 reply-threshold:0",
    "__pi_vcc__ keep-replies:-1 reply-threshold:100", "__pi_vcc__ keep-replies:1.5 reply-threshold:100",
    "__pi_vcc__ keep-replies:3 reply-threshold:1.5", "__pi_vcc__ keep-replies:9007199254740992 reply-threshold:100",
    "__pi_vcc__ keep-replies:3 reply-threshold:9007199254740992",
    "__pi_vcc__ keep-replies:3 reply-threshold:100 continue", "please __pi_vcc__ keep-replies:3 reply-threshold:100",
  ])("does not activate policy for %p", (instructions) => {
    expect(parseReplyCompactInstructions(instructions)).toBeNull();
  });
});

describe("reply-count-bounded assistant-reply retention", () => {
  test.each([
    [[10, 20, 20, 30], 3, 3],
    [[10, 70, 50, 30], 2, 2],
    [[10, 20, 90, 30], 1, 1],
    [[10, 1, 1, 101], 0, 0],
    [[101], 0, 0],
    [[80, 30], 1, 1],
  ])("selects exactly the configured recent reply count for %p", (counts, keepReplies, keptReplies) => {
    const items = messages(counts as number[]);
    const result = resolveReplyCompactRetention(items, keepReplies as number, 100);
    expect(result.requestedKeepReplies).toBe(keepReplies);
    expect(result.keptAssistantReplies).toBe(keptReplies);
    expect(countRepliesFrom(items, result.keepFromMessageIndex)).toBe(keptReplies);
    expect(result.threshold).toBe(100);
  });

  test("caps the retained reply count at the configured trigger threshold", () => {
    const items = messages([10, 40, 30, 30]);
    const result = resolveReplyCompactRetention(items, 100, 75);
    expect(result.requestedKeepReplies).toBe(100);
    expect(result.keptAssistantReplies).toBe(75);
    expect(result.keepFromMessageIndex).toBe(items.map((message, index) => message.role === "assistant" ? index : -1)
      .filter((index) => index >= 0).at(-75));
    expect(result.threshold).toBe(75);
  });

  test("retains the latest replies, not entire user turns", () => {
    const items = messages([10, 40, 30, 30]);
    const result = resolveReplyCompactRetention(items, 3, 75);
    expect(result.keepFromMessageIndex).toBe(items.length - 3);
    expect(items.slice(result.keepFromMessageIndex).filter((message) => message.role === "assistant")).toHaveLength(3);
  });

  test("zero keeps no raw replies and requests above available history keep all replies", () => {
    const items = messages([1, 1]);
    const none = resolveReplyCompactRetention(items, 0, 100);
    expect(none.keepFromMessageIndex).toBe(items.length);
    expect(none.keptAssistantReplies).toBe(0);
    const all = resolveReplyCompactRetention(items, 10, 100);
    expect(all.keepFromMessageIndex).toBe(items.indexOf(items.find((message) => message.role === "assistant")!));
    expect(all.keptAssistantReplies).toBe(2);
  });

  test("counts model assistant messages, including tool calls, but not tool results or failures", () => {
    const live = [{ role: "user" }, ...Array.from({ length: 3 }, () => [
      { role: "assistant", content: [{ type: "toolCall" }] }, { role: "toolResult" },
      { role: "system" }, { role: "custom" }, { role: "branchSummary" },
    ]).flat(),
    { role: "assistant", stopReason: "error" }, { role: "assistant", stopReason: "length" }];
    const result = resolveReplyCompactRetention(live, 3, 3);
    expect(result.totalAssistantReplies).toBe(3);
    expect(result.keptAssistantReplies).toBe(3);
    expect(live.slice(result.keepFromMessageIndex).filter((message) => message.role === "toolResult")).toHaveLength(3);
  });

  test("preserves an assistant-call and its following tool result at the cut", () => {
    const live = [
      { role: "user" }, { role: "assistant" }, { role: "toolResult" },
      { role: "assistant", content: [{ type: "toolCall" }] }, { role: "toolResult" },
      { role: "assistant" },
    ];
    const result = resolveReplyCompactRetention(live, 2, 10);
    expect(result.keepFromMessageIndex).toBe(3);
    expect(live.slice(result.keepFromMessageIndex).map((message) => message.role))
      .toEqual(["assistant", "toolResult", "assistant"]);
  });

  test("supports histories with no assistant replies", () => {
    const result = resolveReplyCompactRetention([{ role: "user" }, { role: "toolResult" }], 1, 100);
    expect(result.keepFromMessageIndex).toBe(0);
    expect(result.keptAssistantReplies).toBe(0);
  });

  test("never retains more replies than the threshold", () => {
    for (const counts of [[0, 0, 0, 0], [1, 5, 7, 11], [10, 40, 80, 110]]) {
      for (const threshold of [1, 10, 99, 100]) {
        for (const requested of [0, 1, 2, 3, 10]) {
          const items = messages(counts);
          const result = resolveReplyCompactRetention(items, requested, threshold);
          expect(result.keptAssistantReplies).toBeLessThanOrEqual(threshold);
          expect(result.keptAssistantReplies).toBe(countRepliesFrom(items, result.keepFromMessageIndex));
          expect(result.keptAssistantReplies).toBe(Math.min(requested, threshold, result.totalAssistantReplies));
        }
      }
    }
  });
});
