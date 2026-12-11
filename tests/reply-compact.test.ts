import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReplyCompactCommand, REPLY_COMPACT_STATE_TYPE } from "../src/core/reply-compact";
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
    reply: (role: string | undefined = "assistant") => emit("message_end", { message: role ? { role } : undefined }),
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

function runSummary(h: ReturnType<typeof harness>) {
  registerBeforeCompactHook(h.pi);
  return h.handlers.get("session_before_compact")![0]({
    branchEntries: h.ctx.sessionManager.getBranch(),
    customInstructions: h.compactCalls[0].customInstructions,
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
    expect(h.status()).toBe("VCC-Auto: 0/100");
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

  test("resets before compact() and starts a new cycle after completion", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 2 });
    const compact = h.ctx.compact;
    h.ctx.compact = (options) => {
      expect(h.status()).toBe("VCC-Auto: 0/2");
      h.reply(); // Reentrant assistant event must not start another request.
      compact(options);
    };
    h.reply();
    h.reply();
    expect(h.compactCalls).toHaveLength(1);
    expect(h.compactCalls[0].customInstructions).toBe(`${PI_VCC_COMPACT_INSTRUCTION} keep:3`);
    h.reply();
    expect(h.compactCalls).toHaveLength(1);
    h.compactCalls[0].onComplete();
    h.reply();
    expect(h.status()).toBe("VCC-Auto: 1/2");
    h.reply();
    expect(h.compactCalls).toHaveLength(2);
    expect(h.notices.some((n) => n.message.includes("compacting with pi-vcc"))).toBe(true);
    expect(h.notices.some((n) => n.message.includes("compacted with pi-vcc"))).toBe(true);
  });

  test("OFF stops counting and clears status, ON resumes the current counter", async () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 3 });
    h.reply();
    await h.command("off");
    h.reply();
    expect(h.status()).toBeUndefined();
    await h.command("on");
    expect(h.status()).toBe("VCC-Auto: 1/3");
  });

  test.each(["new", "resume", "fork", "reload"])("session_start (%s) resets count and restores branch controls", (reason) => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 10 });
    h.reply();
    h.switchTo([controls(true, 50)], reason);
    expect(h.status()).toBe("VCC-Auto: 0/50");
    h.reply();
    expect(h.status()).toBe("VCC-Auto: 1/50");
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
    expect(h.status()).toBe("VCC-Auto: 0/7");
  });

  test("late success/error callbacks cannot change a switched session", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 1 });
    h.reply();
    const old = h.compactCalls[0];
    h.switchTo([controls(true, 2)]);
    const noticeCount = h.notices.length;
    old.onComplete();
    old.onError(new Error("old session error"));
    expect(h.notices).toHaveLength(noticeCount);
    h.reply();
    expect(h.status()).toBe("VCC-Auto: 1/2");
    h.reply();
    expect(h.compactCalls).toHaveLength(2);
  });

  test("late callbacks from an earlier request cannot release a newer request in the same session", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 2 });
    h.reply(); h.reply();
    const old = h.compactCalls[0];
    old.onComplete();
    h.reply(); h.reply();
    const noticeCount = h.notices.length;
    old.onError(new Error("late old request failure"));
    old.onComplete();
    expect(h.notices).toHaveLength(noticeCount);
    h.reply();
    expect(h.status()).toBe("VCC-Auto: 0/2");
    h.compactCalls[1].onComplete();
    h.reply();
    expect(h.status()).toBe("VCC-Auto: 1/2");
  });

  test("shutdown clears status and invalidates callbacks", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 1 });
    h.reply();
    h.emit("session_shutdown");
    expect(h.status()).toBeUndefined();
    const noticeCount = h.notices.length;
    h.compactCalls[0].onComplete();
    expect(h.notices).toHaveLength(noticeCount);
  });

  test.each(["Nothing to compact (session too small)", "Already compacted", "Compaction cancelled", "network error"])(
    "recovers after %s without counting from the old threshold", (message) => {
      const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 2 });
      h.reply(); h.reply();
      h.compactCalls[0].onError(new Error(message));
      expect(h.status()).toBe("VCC-Auto: 0/2");
      expect(h.notices.at(-1)?.level).toBe(message === "network error" ? "error" : "warning");
      h.reply();
      expect(h.status()).toBe("VCC-Auto: 1/2");
    },
  );

  test("synchronous compact failure releases the in-flight guard", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 1 });
    h.ctx.compact = () => { throw new Error("sync error"); };
    expect(() => h.reply()).not.toThrow();
    expect(h.status()).toBe("VCC-Auto: 0/1");
    h.ctx.compact = (options) => { h.compactCalls.push(options); };
    h.reply();
    expect(h.compactCalls).toHaveLength(1);
  });

  test("headless mode still compacts without touching UI", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 1 });
    h.ctx.hasUI = false;
    h.ctx.ui.notify = () => { throw new Error("UI unavailable"); };
    h.ctx.ui.setStatus = () => { throw new Error("UI unavailable"); };
    h.emit("session_start");
    h.reply();
    h.compactCalls[0].onComplete();
    expect(h.compactCalls).toHaveLength(1);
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

  test("reset clears count without changing enabled/threshold", async () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 5 });
    h.reply(); h.reply();
    await h.command("reset");
    expect(h.status()).toBe("VCC-Auto: 0/5");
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
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 1, overrideDefaultCompaction: false,
      skipForProviders: ["xai"], defaultKeepTurns: 3, smartKeepTail: false }, turns(5));
    Object.assign(h.ctx, { model: { provider: "xai" } });
    h.reply();
    const result = runSummary(h);
    expect(result.compaction.details.compactor).toBe("pi-vcc");
    expect(result.compaction.summary).toContain("[User Messages]");
    expect(result.compaction.firstKeptEntryId).toBe("u3");
  });

  test.each([false, true])("default reply keep is exactly three turns with smartKeepTail=%s", (smartKeepTail) => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 1,
      defaultKeepTurns: 4, smartKeepTail }, turns(5));
    h.reply();
    expect(h.compactCalls[0].customInstructions).toBe(`${PI_VCC_COMPACT_INSTRUCTION} keep:3`);
    expect(runSummary(h).compaction.firstKeptEntryId).toBe("u3");
  });

  test("an explicit twenty-turn reply keep still overrides the new default", () => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 1,
      replyCompactKeepTurns: 20, smartKeepTail: true }, turns(25));
    h.reply();
    expect(h.compactCalls[0].customInstructions).toBe(`${PI_VCC_COMPACT_INSTRUCTION} keep:20`);
    expect(runSummary(h).compaction.firstKeptEntryId).toBe("u6");
  });

  test.each([[0, ""], [2, "u4"]])("explicit replyCompactKeepTurns=%s overrides default and smart keep", (keep, keptId) => {
    const h = harness({ replyCompactEnabled: true, replyCompactThreshold: 1,
      replyCompactKeepTurns: keep, defaultKeepTurns: 3, smartKeepTail: true }, turns(5));
    h.reply();
    expect(h.compactCalls[0].customInstructions).toBe(`${PI_VCC_COMPACT_INSTRUCTION} keep:${keep}`);
    expect(runSummary(h).compaction.firstKeptEntryId).toBe(keptId);
  });
});
