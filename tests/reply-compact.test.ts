import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReplyCompactInstructions, parseReplyCompactCommand, REPLY_COMPACT_STATE_TYPE } from "../src/core/reply-compact";
import { PI_VCC_COMPACT_INSTRUCTION } from "../src/core/compact-args";
import { registerBeforeCompactHook } from "../src/hooks/before-compact";
import { registerReplyCompact, REPLY_COMPACT_STATUS_KEY } from "../src/hooks/reply-compact";

let dir: string;
let previousConfigPath: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-vcc-replies-"));
  previousConfigPath = process.env.PI_VCC_CONFIG_PATH;
  process.env.PI_VCC_CONFIG_PATH = join(dir, "pi-vcc-config.json");
});
afterEach(() => {
  if (previousConfigPath === undefined) delete process.env.PI_VCC_CONFIG_PATH;
  else process.env.PI_VCC_CONFIG_PATH = previousConfigPath;
  rmSync(dir, { recursive: true, force: true });
});

function harness(settings: Record<string, unknown> = {}, initialBranch: any[] = []) {
  writeFileSync(process.env.PI_VCC_CONFIG_PATH!, JSON.stringify(settings));
  let branch = initialBranch;
  let command: any;
  const handlers = new Map<string, any[]>();
  const compactCalls: any[] = [];
  const notices: Array<{ message: string; level: string }> = [];
  const statuses: Array<{ key: string; value: string | undefined }> = [];
  const appended: any[] = [];
  const pi = {
    on: (name: string, handler: any) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand: (name: string, value: any) => {
      expect(name).toBe("pi-vcc-auto");
      command = value.handler;
    },
    appendEntry: (customType: string, data: unknown) => {
      const entry = { type: "custom", customType, data };
      appended.push(entry);
      branch.push(entry);
    },
  } as any;
  const ctx = {
    cwd: dir,
    hasUI: true,
    isProjectTrusted: () => true,
    getContextUsage: () => ({ tokens: 1000 }),
    compact: (options: any) => { compactCalls.push(options); },
    sessionManager: { getBranch: () => branch, getEntries: () => branch },
    ui: {
      notify: (message: string, level: string) => { notices.push({ message, level }); },
      setStatus: (key: string, value?: string) => { statuses.push({ key, value }); },
    },
  };
  registerReplyCompact(pi);
  const emit = (name: string, event: any = {}) => {
    for (const handler of handlers.get(name) ?? []) handler(event, ctx);
  };
  emit("session_start", { reason: "startup" });
  return {
    ctx, pi, handlers, emit, compactCalls, notices, statuses, appended,
    persist: (entry: any) => { branch.push(entry); },
    finish: (overrides = {}) => handlers.get("turn_end")![0]({
      outcome: "completed", message: { role: "assistant", stopReason: "stop" }, entries: [], ...overrides,
    }, ctx),
    reply: (role: string | undefined = "assistant") => {
      const message = role ? { role, content: `reply-${appended.length}-${branch.length}` } : undefined;
      if (message?.role === "assistant") branch.push({ id: `reply-${branch.length}`, type: "message", message });
      emit("message_end", { message });
    },
    command: (args = "") => command(args, ctx),
    switchTo: (next: any[] = [], reason = "resume") => {
      branch = next;
      emit("session_start", { reason });
    },
    status: () => statuses.at(-1)?.value,
  };
}

const controls = (enabled: boolean, threshold: number) => ({
  type: "custom", customType: REPLY_COMPACT_STATE_TYPE,
  data: { replyCompactEnabled: enabled, replyCompactThreshold: threshold },
});

const turns = (count: number) => Array.from({ length: count }, (_, i) => [
  { id: `u${i + 1}`, type: "message", message: { role: "user", content: `request ${i + 1}` } },
  { id: `a${i + 1}`, type: "message", message: { role: "assistant", content: `answer ${i + 1}` } },
]).flat();

const turnsWithReplies = (counts: number[], prefix = "") => counts.flatMap((count, i) => [
  { id: `${prefix}u${i + 1}`, type: "message", message: { role: "user", content: `request ${i + 1}` } },
  ...Array.from({ length: count }, (_, j) => ({ id: `${prefix}a${i + 1}-${j + 1}`, type: "message",
    message: { role: "assistant", content: `reply ${i + 1}-${j + 1}` } })),
]);

function runSummary(h: ReturnType<typeof harness>, customInstructions: string,
  branchEntries = h.ctx.sessionManager.getBranch()) {
  registerBeforeCompactHook(h.pi);
  return h.handlers.get("session_before_compact")![0]({
    branchEntries,
    customInstructions,
    preparation: { previousSummary: undefined, tokensBefore: 1000, fileOps: { read: [], written: [], edited: [] } },
    signal: new AbortController().signal,
  }, h.ctx);
}

describe("reply compaction command parsing", () => {
  test.each([
    ["", { action: "toggle" }],
    ["  ", { action: "toggle" }],
    ["on", { action: "enable", enabled: true }],
    [" OFF ", { action: "enable", enabled: false }],
    ["100", { action: "threshold", threshold: 100 }],
    [" 50 ", { action: "threshold", threshold: 50 }],
    ["reset", { action: "reset" }],
  ])("parses %p", (args, result) => expect(parseReplyCompactCommand(args as string)).toEqual(result));

  test.each(["0", "-1", "1.5", "Infinity", "NaN", "1e2", "+2", "on 50", "reset now", "9007199254740992"])(
    "rejects %p", (args) => expect(parseReplyCompactCommand(args)).toBeNull(),
  );
});

describe("reply compaction lifecycle and status", () => {
  test("defaults OFF and does not count until enabled", async () => {
    const h = harness();
    h.reply();
    expect(h.compactCalls).toHaveLength(0);
    expect(h.status()).toBeUndefined();
    await h.command("on");
    expect(h.status()).toBe("VCC-Auto: 1/100");
  });

  test("counts assistant messages only (including tool-calling assistant messages)", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 3 });
    for (const role of ["user", "toolResult", "custom", "system"]) h.reply(role);
    h.emit("message_end", {});
    h.reply();
    h.emit("message_end", { message: { role: "assistant", content: [{ type: "toolCall" }] } });
    expect(h.status()).toBe("VCC-Auto: 2/3");
    expect(h.compactCalls).toHaveLength(0);
    expect(h.statuses.at(-1)?.key).toBe(REPLY_COMPACT_STATUS_KEY);
  });

  test("waits for turn_end and preserves other proposals without forcing continuation", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 7 }, turns(5));
    h.reply();
    expect(h.finish()).toBeUndefined();
    h.reply();
    expect(h.status()).toBe("VCC-Auto: 7/7");
    expect(h.compactCalls).toHaveLength(0);
    const custom = { type: "custom", customType: "other", data: {} };
    const result = h.finish({ entries: [custom], continue: true });
    expect(result.continue).toBeUndefined();
    expect(result.entries[0]).toEqual(custom);
    expect(result.entries[1]).toMatchObject({ type: "compaction", firstKeptEntryId: "u3" });
    expect(h.status()).toBe("VCC-Auto: 5/7");
    expect(h.finish()).toBeUndefined();
    h.reply();
    expect(h.status()).toBe("VCC-Auto: 6/7");
    expect(h.compactCalls).toHaveLength(0);
  });

  test("OFF stops counting and clears status, ON resumes the current counter", async () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 3 });
    h.reply();
    h.persist({ id: "persisted", type: "message", message: { role: "assistant", content: "answer" } });
    await h.command("off");
    h.reply();
    expect(h.status()).toBeUndefined();
    await h.command("on");
    expect(h.status()).toBe("VCC-Auto: 3/3");
  });

  test.each(["new", "resume", "fork", "reload"])("session_start (%s) recounts the live branch and restores controls", (reason) => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 10 });
    h.reply();
    h.switchTo([controls(true, 50), { id: "u", type: "message", message: { role: "user", content: "request" } },
      { id: "a", type: "message", message: { role: "assistant", content: "answer" } }], reason);
    expect(h.status()).toBe("VCC-Auto: 1/50");
    h.reply();
    expect(h.status()).toBe("VCC-Auto: 2/50");
    h.switchTo();
    expect(h.status()).toBe("VCC-Auto: 0/10");
  });

  test("tree navigation restores only active branch state, ignoring malformed entries", () => {
    const branch = [controls(false, 20), controls(true, 7), controls(true, 0)];
    const h = harness({}, branch);
    expect(h.status()).toBe("VCC-Auto: 0/7");
    h.reply();
    h.switchTo([controls(false, 30)]);
    expect(h.status()).toBeUndefined();
    h.switchTo(branch);
    h.reply();
    h.emit("session_tree");
    expect(h.status()).toBe("VCC-Auto: 2/7");
  });

  test.each(["session_shutdown", "session_tree", "session_start"])("%s restores the current branch reply count", (name) => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 10 }, turns(5));
    h.reply();
    h.emit(name);
    expect(h.finish()).toBeUndefined();
    expect(h.status()).toBe(name === "session_shutdown" ? undefined : "VCC-Auto: 6/10");
  });

  test.each(["aborted", "error", "length"])("leaves %s to host recovery", (stopReason) => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 10 }, turns(5));
    const message = { role: "assistant", stopReason };
    h.emit("message_end", { message });
    expect(h.status()).toBe("VCC-Auto: 5/10");
    h.reply();
    expect(h.finish({ message, outcome: stopReason === "length" ? "completed" : stopReason })).toBeUndefined();
    expect(h.compactCalls).toHaveLength(0);
  });

  test("does not restart after the user cancels during tool execution", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 10 }, turns(5));
    h.reply();
    Object.assign(h.ctx, { signal: AbortSignal.abort() });
    expect(h.finish()).toBeUndefined();
    expect(h.compactCalls).toHaveLength(0);
  });

  test.each(["off", "reset", "5"])("honors %s while waiting for tools", async (args) => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 10 }, turns(5));
    h.reply();
    await h.command(args);
    const result = h.finish();
    expect(args === "5" ? result?.entries[0]?.type : result).toBe(args === "5" ? "compaction" : undefined);
  });

  test.each(["custom_message", "context_edit"])("defers while another extension proposes %s", (type) => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 1 }, turns(5));
    h.reply();
    expect(h.finish({ entries: [{ type }] })).toBeUndefined();
    h.reply();
    expect(h.finish().entries[0].type).toBe("compaction");
  });

  test("respects another extension's compaction and recounts its projected context", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 1 }, turns(5));
    h.reply();
    expect(h.finish({ entries: [{ type: "compaction" }], context: { contextMessages: [] } })).toBeUndefined();
    expect(h.status()).toBe("VCC-Auto: 0/1");
  });

  test("skips a protected tail without interrupting the run", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 3 }, [
      { id: "u", type: "message", message: { role: "user", content: "request" } },
      { id: "a", type: "message", message: { role: "assistant", content: "prior reply" } },
    ]);
    h.reply();
    expect(h.finish()).toBeUndefined();
    expect(h.compactCalls).toHaveLength(0);
    expect(h.status()).toBe("VCC-Auto: 2/3");
  });

  test("summary failure leaves the turn alone and counting recovers", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 1 }, turns(5));
    const usage = h.ctx.getContextUsage;
    h.ctx.getContextUsage = () => { throw new Error("usage unavailable"); };
    h.reply();
    expect(h.finish()).toBeUndefined();
    expect(h.notices.at(-1)?.level).toBe("error");
    h.ctx.getContextUsage = usage;
    h.reply();
    expect(h.finish().entries[0].type).toBe("compaction");
  });

  test("headless mode retains previous summary and uses runtime threshold", async () => {
    const h = harness({}, [{ type: "compaction", id: "prior", firstKeptEntryId: "prior", summary: "Earlier work" }, ...turns(5)]);
    h.ctx.hasUI = false;
    h.ctx.ui.notify = () => { throw new Error("UI unavailable"); };
    h.ctx.ui.setStatus = () => { throw new Error("UI unavailable"); };
    await h.command("1");
    h.reply();
    const draft = h.finish().entries[0];
    expect(draft.details.previousSummaryUsed).toBe(true);
    expect(draft.details.replyRetention.threshold).toBe(1);
    expect(draft.firstKeptEntryId).toBeNull();
  });
});

describe("reply compaction runtime controls", () => {
  test("toggle/on/off/threshold changes persist without persisting the counter", async () => {
    const h = harness();
    await h.command();
    expect(h.status()).toBe("VCC-Auto: 0/100");
    await h.command();
    expect(h.status()).toBeUndefined();
    await h.command("50");
    h.reply();
    expect(h.status()).toBe("VCC-Auto: 1/50");
    await h.command("off");
    expect(h.appended.at(-1)).toEqual(controls(false, 50));
    expect(h.appended.at(-1).data.replyCount).toBeUndefined();
    const restored = harness({}, h.appended);
    expect(restored.status()).toBeUndefined();
    await restored.command("on");
    expect(restored.status()).toBe("VCC-Auto: 0/50");
  });

  test("restore counts replies that survived an earlier compaction", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 70 }, [
      { id: "comp", type: "compaction", firstKeptEntryId: "u", summary: "earlier" },
      { id: "u", type: "message", message: { role: "user", content: "request" } },
      ...Array.from({ length: 41 }, (_, i) => ({ id: `a${i}`, type: "message",
        message: { role: "assistant", content: `answer ${i}` } })),
    ]);
    expect(h.status()).toBe("VCC-Auto: 41/70");
    for (let i = 0; i < 29; i++) h.reply();
    expect(h.status()).toBe("VCC-Auto: 70/70");
  });

  test("reset recounts live replies without changing enabled/threshold", async () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 5 });
    h.reply(); h.reply();
    h.persist({ id: "persisted", type: "message", message: { role: "assistant", content: "answer" } });
    await h.command("reset");
    expect(h.status()).toBe("VCC-Auto: 3/5");
    expect(h.appended.at(-1)).toEqual(controls(true, 5));
  });

  test("invalid input leaves state and persisted entries unchanged", async () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 5 });
    h.reply();
    await h.command("0");
    expect(h.status()).toBe("VCC-Auto: 1/5");
    expect(h.appended).toHaveLength(0);
    expect(h.notices.at(-1)?.level).toBe("warning");
  });
});

describe("reuse of deterministic VCC summary and keep-tail", () => {
  test("marker uses VCC even with override disabled and provider skipped", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 100, overrideDefaultCompaction: false,
      skipForProviders: ["xai"], defaultKeepTurns: 3, smartKeepTail: false }, turns(5));
    Object.assign(h.ctx, { model: { provider: "xai" } });
    const result = runSummary(h, buildReplyCompactInstructions(3, 100));
    expect(result.compaction.details.compactor).toBe("pi-vcc");
    expect(result.compaction.summary).toContain("[User Messages]");
    expect(result.compaction.firstKeptEntryId).toBe("u3");
  });

  test.each([false, true])("within-budget reply tail stays at three turns with smartKeepTail=%s", (smartKeepTail) => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 100,
      defaultKeepTurns: 4, smartKeepTail }, turns(5));
    expect(runSummary(h, buildReplyCompactInstructions(3, 100)).compaction.firstKeptEntryId).toBe("u3");
  });

  test("a within-budget twenty-turn reply maximum overrides the default", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 100,
      replyCompactKeepTurns: 20, smartKeepTail: true }, turns(25));
    expect(runSummary(h, buildReplyCompactInstructions(20, 100)).compaction.firstKeptEntryId).toBe("u6");
  });

  test.each([[0, ""], [2, "u4"]])("within-budget replyCompactKeepTurns=%s overrides default and smart keep", (keep, keptId) => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 100,
      replyCompactKeepTurns: keep, defaultKeepTurns: 3, smartKeepTail: true }, turns(5));
    expect(runSummary(h, buildReplyCompactInstructions(keep as number, 100)).compaction.firstKeptEntryId).toBe(keptId);
  });
});

describe("progressive reply-tail reduction in the compaction hook", () => {
  test.each([
    [[10, 20, 20, 30], 3, "u2"],
    [[10, 70, 50, 30], 2, "u3"],
    [[10, 20, 90, 30], 1, "u4"],
    [[10, 1, 1, 101], 0, ""],
    [[101], 0, ""],
    [[10, 40, 30, 30], 3, "u2"],
    [[80, 30], 1, "u2"],
  ])("keeps the bounded tail for per-turn replies %p", (counts, keep, keptId) => {
    const h = harness({ smartKeepTail: true }, turnsWithReplies(counts as number[]));
    const result = runSummary(h, buildReplyCompactInstructions(3, 100));
    expect(result.compaction.firstKeptEntryId).toBe(keptId);
    const keptReplies = keep === 0 ? 0 : (counts as number[]).slice(-(keep as number)).reduce((a, b) => a + b, 0);
    expect(result.compaction.details.replyRetention).toEqual({
      requestedKeepTurns: 3, keptUserTurns: keep, keptAssistantReplies: keptReplies, threshold: 100,
    });
    expect(result.compaction.details.replyRetention.keptAssistantReplies).toBeLessThanOrEqual(100);
  });

  test("uses runtime threshold 99 even though file config is 100", () => {
    const h = harness({ replyCompactThreshold: 100 }, turnsWithReplies([10, 40, 30, 30]));
    const result = runSummary(h, buildReplyCompactInstructions(3, 99));
    expect(result.compaction.firstKeptEntryId).toBe("u3");
    expect(result.compaction.details.replyRetention.threshold).toBe(99);
  });

  test("a persisted triggering reply changes the latest turn from exactly 100 to 101", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 100 }, turnsWithReplies([10, 1, 1, 1]));
    for (let i = 0; i < 99; i++) {
      h.reply();
      h.persist({ id: `new${i}`, type: "message", message: { role: "assistant", content: "new reply" } });
    }
    h.reply(); // The latest turn still has exactly 100 persisted replies in message_end.
    expect(h.compactCalls).toHaveLength(0);
    h.persist({ id: "trigger", type: "message", message: { role: "assistant", content: "triggering reply" } });
    const draft = h.finish().entries[0];
    expect(draft.firstKeptEntryId).toBeNull();
    expect(draft.summary).toContain("triggering reply");
    expect(draft.details.replyRetention.keptUserTurns).toBe(0);
  });

  test.each([[[100]], [[1, 1, 1]]])("does not drop an under-budget tail with no older prefix: %p", (counts) => {
    const h = harness({}, turnsWithReplies(counts));
    expect(runSummary(h, buildReplyCompactInstructions(3, 100))).toEqual({ cancel: true });
    expect(h.notices.at(-1)?.message).toContain("nothing to compact outside");
  });

  test("old compacted history does not create a prefix or inflate the retained reply count", () => {
    const h = harness({}, [
      ...turnsWithReplies([200], "old"),
      { id: "comp", type: "compaction", firstKeptEntryId: "", summary: "previous summary" },
      ...turnsWithReplies([20, 30], "new"),
    ]);
    expect(runSummary(h, buildReplyCompactInstructions(3, 100))).toEqual({ cancel: true });
  });

  test("context-edited replies and user anchors are counted from the live projection", () => {
    const session = SessionManager.inMemory(dir);
    const userIds: string[] = [];
    for (const count of [10, 40, 30, 31]) {
      userIds.push(session.appendMessage({ role: "user", content: [{ type: "text", text: "request" }], timestamp: 0 }));
      for (let i = 0; i < count; i++) {
        session.appendMessage({ role: "assistant", content: [{ type: "text", text: "reply" }], timestamp: 0,
          api: "openai-completions", provider: "test", model: "test", stopReason: "stop",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        } as any);
      }
    }
    session.appendContextEdit(session.getLeafId()!, null);
    const h = harness({}, session.getBranch());
    const result = runSummary(h, buildReplyCompactInstructions(3, 100));
    expect(result.compaction.firstKeptEntryId).toBe(userIds[1]);
    expect(result.compaction.details.replyRetention.keptAssistantReplies).toBe(100);
    session.appendContextEdit(userIds[3], null); // Surviving replies now belong to the preceding user turn.
    h.switchTo(session.getBranch());
    const regrouped = runSummary(h, buildReplyCompactInstructions(3, 100));
    expect(regrouped.compaction.firstKeptEntryId).toBe(userIds[1]);
    expect(regrouped.compaction.details.replyRetention.keptUserTurns).toBe(2);
    expect(regrouped.compaction.details.replyRetention.keptAssistantReplies).toBe(100);
  });

  test("replies retained by a previous compaction still consume the tail budget", () => {
    const h = harness({}, [
      ...turnsWithReplies([200, 80], "old"),
      { id: "comp", type: "compaction", firstKeptEntryId: "oldu2", summary: "previous summary" },
      ...turnsWithReplies([20, 30], "new"),
    ]);
    const result = runSummary(h, buildReplyCompactInstructions(3, 100));
    expect(result.compaction.firstKeptEntryId).toBe("newu1");
    expect(result.compaction.details.replyRetention.keptUserTurns).toBe(2);
    expect(result.compaction.details.replyRetention.keptAssistantReplies).toBe(50);
    expect(result.compaction.details.sourceMessageCount).toBe(81);
  });

  test("retention uses event.branchEntries rather than a different context snapshot", () => {
    const h = harness({}, turnsWithReplies([10, 20, 20, 30]));
    const result = runSummary(h, buildReplyCompactInstructions(3, 100), turnsWithReplies([10, 1, 1, 101]));
    expect(result.compaction.firstKeptEntryId).toBe("");
    expect(result.compaction.details.replyRetention.keptUserTurns).toBe(0);
  });

  test("system-only or skipped-custom-only prefixes cannot force compact-all", () => {
    for (const prefix of [
      { id: "sys", type: "message", message: { role: "system", content: "system prompt" } },
      { id: "hint", type: "custom_message", customType: "guidance", content: "repeated hint", display: false },
    ]) {
      const h = harness({ skipCustomTypes: ["guidance"] }, [prefix, ...turnsWithReplies([2])]);
      expect(runSummary(h, buildReplyCompactInstructions(1, 100))).toEqual({ cancel: true });
    }
  });

  test("tool results do not consume the reply budget", () => {
    const branch: any[] = turnsWithReplies([10, 30, 30, 30]);
    branch.push(...Array.from({ length: 100 }, (_, i) => ({ id: `tool${i}`, type: "message",
      message: { role: "toolResult", content: "tool output" } })));
    const h = harness({}, branch);
    const result = runSummary(h, buildReplyCompactInstructions(3, 100));
    expect(result.compaction.firstKeptEntryId).toBe("u2");
    expect(result.compaction.details.replyRetention.keptAssistantReplies).toBe(90);
  });

  test("manual explicit keep is not subjected to the reply threshold", () => {
    const h = harness({}, turnsWithReplies([10, 1, 1, 101]));
    const result = runSummary(h, `${PI_VCC_COMPACT_INSTRUCTION} keep:3`);
    expect(result.compaction.firstKeptEntryId).toBe("u2");
    expect(result.compaction.details.replyRetention).toBeUndefined();
  });

  test("success notification reports the actual retained turns", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 1 }, turnsWithReplies([3, 2]));
    h.reply();
    expect(h.finish().entries[0].firstKeptEntryId).toBeNull();
    expect(h.notices.at(-1)?.message).toBe("VCC-Auto: keeping 0/3 user turns");
  });
});
