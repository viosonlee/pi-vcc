import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import {
  type AgentSession, createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerReplyCompact } from "../src/hooks/reply-compact";

let root: string;
let previousConfig: string | undefined;
let session: AgentSession;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-vcc-agent-"));
  previousConfig = process.env.PI_VCC_CONFIG_PATH;
  process.env.PI_VCC_CONFIG_PATH = join(root, "pi-vcc-config.json");
});

afterEach(() => {
  session?.dispose();
  if (previousConfig === undefined) delete process.env.PI_VCC_CONFIG_PATH;
  else process.env.PI_VCC_CONFIG_PATH = previousConfig;
  rmSync(root, { recursive: true, force: true });
});

async function setup(threshold: number, onTool?: (signal: AbortSignal) => Promise<void>, keepReplies = 0) {
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  mkdirSync(cwd);
  mkdirSync(agentDir);
  writeFileSync(process.env.PI_VCC_CONFIG_PATH!, JSON.stringify({
    replyCompactEnabled: true, replyCompactThreshold: threshold, replyCompactKeepReplies: keepReplies,
  }));
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"),
    allowModelNetwork: false, refreshOnCreate: false,
  });
  const faux = fauxProvider();
  const drafts: Array<{ firstKeptEntryId: string | null; continued: boolean; results: string[] }> = [];
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [pi => {
      pi.registerProvider(faux.provider);
      registerReplyCompact(pi);
      // Observe the previous handler's proposal before Pi commits it.
      pi.on("turn_end", event => {
        for (const draft of event.entries) {
          if (draft.type === "compaction") drafts.push({
            firstKeptEntryId: draft.firstKeptEntryId, continued: event.continue,
            results: event.toolResults.map(result => result.toolCallId).sort(),
          });
        }
      });
      pi.registerTool({
        name: "probe", label: "Probe", description: "Return a synthetic observation", parameters: Type.Object({}),
        async execute(id, _params, signal) {
          await onTool?.(signal!);
          return { content: [{ type: "text", text: `observation-${id}` }], details: {} };
        },
      });
    }],
  });
  await resourceLoader.reload();
  const sessionManager = SessionManager.inMemory(cwd);
  ({ session } = await createAgentSession({
    cwd, agentDir, modelRuntime, resourceLoader, sessionManager, settingsManager,
    model: faux.getModel(), tools: ["probe"], thinkingLevel: "off",
  }));
  const errors: string[] = [];
  await session.bindExtensions({ onError: error => errors.push(error.error) });
  const compactions = () => sessionManager.getBranch().filter(entry => entry.type === "compaction");
  const replies = () => sessionManager.getBranch().flatMap(entry =>
    entry.type === "message" && entry.message.role === "assistant" ? [entry.message.stopReason] : []);
  return { faux, sessionManager, compactions, replies, errors, drafts };
}

const probe = (...ids: string[]) => fauxAssistantMessage(
  ids.map(id => fauxToolCall("probe", {}, { id })), { stopReason: "toolUse" },
);

test("the threshold tool batch completes before compact-all and the next request gets the full summary", async () => {
  const { faux, sessionManager, compactions, replies, errors, drafts } = await setup(2);
  let next: Message[] = [];
  faux.setResponses([
    probe("first"), probe("second", "third"),
    context => {
      next = context.messages.filter(message => message.role !== "system");
      return fauxAssistantMessage("Done");
    },
  ]);
  await session.prompt("Collect all three observations");

  expect(errors).toEqual([]);
  expect(replies()).toEqual(["toolUse", "toolUse", "stop"]);
  expect(faux.state.callCount).toBe(3);
  expect(drafts).toEqual([{ firstKeptEntryId: null, continued: false, results: ["second", "third"] }]);
  expect(compactions()).toHaveLength(1);
  const [compact] = compactions();
  // Pi persists a null (retain-none) draft boundary as the new entry's own ID.
  expect(compact.firstKeptEntryId).toBe(compact.id);
  expect(compact.details).toMatchObject({ compactor: "pi-vcc" });
  const branch = sessionManager.getBranch();
  const results = branch.slice(0, branch.findIndex(entry => entry.id === compact.id)).flatMap(entry =>
    entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []);
  expect(results.map(result => result.toolCallId).sort()).toEqual(["first", "second", "third"]);
  for (const result of results) {
    expect(result.isError).toBe(false);
    expect(result.content).toEqual([{ type: "text", text: `observation-${result.toolCallId}` }]);
  }
  expect(compact.summary).toContain("probe");
  expect(compact.summary).toContain("Collect all three observations");
  expect(next).toHaveLength(1);
  expect(next).toMatchObject([{ role: "user", content: [{ type: "text", text: expect.stringContaining(compact.summary) }] }]);
});

test("the live-context reply count includes replies carried across prompts", async () => {
  const { faux, compactions, errors } = await setup(4, undefined, 2);
  let next: Message[] = [];
  faux.setResponses([
    fauxAssistantMessage("First answer"), probe("kept"),
    context => {
      next = context.messages;
      return fauxAssistantMessage("Done");
    },
  ]);
  await session.prompt("Earlier request");
  await session.prompt("Use the probe");
  // The fourth assistant reply reaches the limit. Compaction records a
  // live-context baseline; the next model request continues from that retained tail.
  expect(compactions()).toHaveLength(0);
  faux.setResponses([probe("latest"), context => { next = context.messages; return fauxAssistantMessage("Done"); }]);
  await session.prompt("Another request");
  expect(errors).toEqual([]);
  expect(compactions()).toHaveLength(1);
  expect(compactions()[0].details).toMatchObject({ replyRetention: { requestedKeepReplies: 2, keptAssistantReplies: 2 } });
  expect(next.some(m => m.role === "toolResult" && m.toolCallId === "latest")).toBe(true);
  expect(next.some(m => m.role === "toolResult" && m.toolCallId === "kept")).toBe(false);
});

test("a final answer at threshold compacts and stops without another provider call", async () => {
  const { faux, compactions, replies, errors } = await setup(1);
  faux.setResponses([fauxAssistantMessage("All done")]);
  await session.prompt("Finish now");
  expect(errors).toEqual([]);
  expect(compactions()).toHaveLength(1);
  expect(replies()).toEqual(["stop"]);
  expect(faux.state.callCount).toBe(1);
});

test("user abort during the threshold tool prevents compaction and restart", async () => {
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  let cancelled = false;
  const { faux, compactions, sessionManager, errors } = await setup(1, async signal => {
    if (signal.aborted) throw new Error("Tool already aborted");
    started();
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    cancelled = true;
  });
  faux.setResponses([probe("cancel")]);
  const prompt = session.prompt("Start a cancellable probe");
  await Promise.race([running, prompt]);
  await session.abort();
  await prompt;
  expect(errors).toEqual([]);
  expect(compactions()).toHaveLength(0);
  expect(cancelled).toBe(true);
  // Pi 1.0 records an abort as an error placeholder instead of stopReason=aborted.
  const assistants = sessionManager.getBranch().flatMap(entry =>
    entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []);
  expect(assistants[0].stopReason).toBe("toolUse");
  for (const message of assistants.slice(1)) {
    if (message.stopReason === "error") expect(message.errorMessage).toMatch(/aborted/i);
    else expect(message.stopReason).toBe("aborted");
  }
  expect(faux.state.callCount).toBe(1);
});
