import { describe, expect, test } from "bun:test";
import {
  buildReplyCompactInstructions,
  parseReplyCompactInstructions,
  resolveReplyCompactRetention,
} from "../src/core/reply-compact";

const messages = (replyCounts: number[]) => replyCounts.flatMap((count) => [
  { role: "user" }, ...Array.from({ length: count }, () => ({ role: "assistant" })),
]);

describe("reply compaction policy marker", () => {
  test("carries configured turns and the runtime threshold", () => {
    const instructions = buildReplyCompactInstructions(3, 99);
    expect(instructions).toBe("__pi_vcc__ keep:3 reply-threshold:99");
    expect(parseReplyCompactInstructions(`  ${instructions}  `)).toEqual({ keepUserTurns: 3, threshold: 99 });
  });

  test("preserves explicit zero and large safe integers", () => {
    expect(parseReplyCompactInstructions(buildReplyCompactInstructions(0, 100))).toEqual({ keepUserTurns: 0, threshold: 100 });
    expect(parseReplyCompactInstructions(buildReplyCompactInstructions(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)))
      .toEqual({ keepUserTurns: Number.MAX_SAFE_INTEGER, threshold: Number.MAX_SAFE_INTEGER });
  });

  test.each([
    undefined, "", "__pi_vcc__", "__pi_vcc__ keep:3", "keep:3 reply-threshold:100",
    "__pi_vcc__ keep:3 reply-threshold:0", "__pi_vcc__ keep:-1 reply-threshold:100",
    "__pi_vcc__ keep:1.5 reply-threshold:100", "__pi_vcc__ keep:3 reply-threshold:1.5",
    "__pi_vcc__ keep:9007199254740992 reply-threshold:100",
    "__pi_vcc__ keep:3 reply-threshold:9007199254740992",
    "__pi_vcc__ keep:3 reply-threshold:100 continue", "please __pi_vcc__ keep:3 reply-threshold:100",
  ])("does not activate policy for %p", (instructions) => {
    expect(parseReplyCompactInstructions(instructions)).toBeNull();
  });
});

describe("reply-count-bounded whole-turn retention", () => {
  test.each([
    [[10, 20, 20, 30], 3, 70],
    [[10, 70, 50, 30], 2, 80],
    [[10, 20, 90, 30], 1, 30],
    [[10, 1, 1, 101], 0, 0],
    [[101], 0, 0],
    [[80, 30], 1, 30],
  ])("reduces the tail for reply counts %p", (counts, keep, replies) => {
    expect(resolveReplyCompactRetention(messages(counts as number[]), 3, 100)).toEqual({
      requestedKeepTurns: 3, keepUserTurns: keep, keptAssistantReplies: replies, threshold: 100,
    });
  });

  test.each([
    [[10, 40, 30, 30], 3],
    [[10, 50, 60, 40], 2],
    [[10, 1, 1, 100], 1],
    [[100], 1],
  ])("allows a tail with exactly 100 replies: %p", (counts, keep) => {
    const result = resolveReplyCompactRetention(messages(counts as number[]), 3, 100);
    expect(result.keepUserTurns).toBe(keep);
    expect(result.keptAssistantReplies).toBe(100);
  });

  test("uses the supplied runtime threshold, not a hardcoded 100", () => {
    const result = resolveReplyCompactRetention(messages([10, 40, 30, 30]), 3, 99);
    expect(result.keepUserTurns).toBe(2);
    expect(result.keptAssistantReplies).toBe(60);
  });

  test("a configured threshold of 75 limits a three-turn tail to 60 replies", () => {
    const result = resolveReplyCompactRetention(messages([10, 40, 30, 30]), 3, 75);
    expect(result.keepUserTurns).toBe(2);
    expect(result.keptAssistantReplies).toBe(60);
    expect(result.threshold).toBe(75);
  });

  test("supports any configured maximum, including explicit zero", () => {
    expect(resolveReplyCompactRetention(messages([10, 10, 10]), 0, 100).keepUserTurns).toBe(0);
    expect(resolveReplyCompactRetention(messages(Array(25).fill(1)), 20, 100).keepUserTurns).toBe(20);
    expect(resolveReplyCompactRetention(messages([1, 1]), Number.MAX_SAFE_INTEGER, 100).keepUserTurns).toBe(2);
  });

  test("counts tool-calling assistants, not tool results, custom messages or system entries", () => {
    const live = [{ role: "user" }, ...Array.from({ length: 50 }, () => [
      { role: "assistant", content: [{ type: "toolCall" }] }, { role: "toolResult" },
      { role: "system" }, { role: "custom" }, { role: "branchSummary" },
    ]).flat()];
    expect(resolveReplyCompactRetention(live, 3, 50).keptAssistantReplies).toBe(50);
    expect(resolveReplyCompactRetention(live, 3, 49).keepUserTurns).toBe(0);
  });

  test("messages without a user anchor cannot form a retained turn", () => {
    expect(resolveReplyCompactRetention([{ role: "assistant" }, { role: "toolResult" }], 3, 100).keepUserTurns).toBe(0);
    expect(resolveReplyCompactRetention([], 3, 100).keepUserTurns).toBe(0);
  });

  test("always chooses the largest permissible tail", () => {
    for (const counts of [[0, 0, 0, 0], [1, 5, 7, 11], [10, 40, 80, 110]]) {
      for (const threshold of [1, 10, 99, 100]) {
        for (const maxKeep of [0, 1, 2, 3, 10]) {
          const result = resolveReplyCompactRetention(messages(counts), maxKeep, threshold);
          expect(result.keptAssistantReplies).toBeLessThanOrEqual(threshold);
          for (let k = result.keepUserTurns + 1; k <= Math.min(maxKeep, counts.length); k++) {
            expect(counts.slice(-k).reduce((a, b) => a + b, 0)).toBeGreaterThan(threshold);
          }
        }
      }
    }
  });
});
