import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { DEFAULT_SETTINGS, loadSettings, loadSettingsForContext, scaffoldSettings } from "../src/core/settings";

let dir: string;
let project: string;
let config: string;
let agentSettings: string;
let projectSettings: string;
let previousConfigPath: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-vcc-settings-"));
  project = join(dir, "project");
  mkdirSync(join(project, CONFIG_DIR_NAME), { recursive: true });
  config = join(dir, "pi-vcc-config.json");
  agentSettings = join(dir, "settings.json");
  projectSettings = join(project, CONFIG_DIR_NAME, "settings.json");
  previousConfigPath = process.env.PI_VCC_CONFIG_PATH;
  process.env.PI_VCC_CONFIG_PATH = config;
});
afterEach(() => {
  if (previousConfigPath === undefined) delete process.env.PI_VCC_CONFIG_PATH;
  else process.env.PI_VCC_CONFIG_PATH = previousConfigPath;
  rmSync(dir, { recursive: true, force: true });
});
const writeJson = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data));

describe("reply compaction settings", () => {
  test("defaults to disabled, threshold 100, and one retained model reply", () => {
    const settings = loadSettings(project);
    expect(settings.replyCompactEnabled).toBe(false);
    expect(settings.replyCompactThreshold).toBe(100);
    expect(settings.replyCompactKeepReplies).toBe(1);
    expect(settings.defaultKeepTurns).toBe(1);
    expect(settings.smartKeepTail).toBe(true);
  });

  test("layers dedicated config, agent pi-vcc settings, then project pi-vcc settings", () => {
    writeJson(config, { replyCompactEnabled: false, replyCompactThreshold: 10, defaultKeepTurns: 2 });
    writeJson(agentSettings, { "pi-vcc": { replyCompactEnabled: true, replyCompactThreshold: 20, smartKeepTail: false } });
    writeJson(projectSettings, { "pi-vcc": { replyCompactThreshold: 50, replyCompactKeepReplies: 3 } });
    const settings = loadSettings(project);
    expect(settings.replyCompactEnabled).toBe(true);
    expect(settings.replyCompactThreshold).toBe(50);
    expect(settings.replyCompactKeepReplies).toBe(3);
    expect(settings.defaultKeepTurns).toBe(2);
    expect(settings.smartKeepTail).toBe(false);
    expect(loadSettings().replyCompactThreshold).toBe(20);
  });

  test("does not load untrusted project settings", () => {
    writeJson(agentSettings, { "pi-vcc": { replyCompactThreshold: 20 } });
    writeJson(projectSettings, { "pi-vcc": { replyCompactEnabled: true, replyCompactThreshold: 1 } });
    const settings = loadSettingsForContext({ cwd: project, isProjectTrusted: () => false });
    expect(settings.replyCompactEnabled).toBe(false);
    expect(settings.replyCompactThreshold).toBe(20);
    expect(loadSettingsForContext({ cwd: project, isProjectTrusted: () => true }).replyCompactThreshold).toBe(1);
  });

  test.each([false, "true", 1, {}, null])("does not coerce enabled=%p into ON", (enabled) => {
    writeJson(config, { replyCompactEnabled: enabled });
    expect(loadSettings().replyCompactEnabled).toBe(false);
  });

  test.each([0, -1, 1.5, "50", null, Number.MAX_SAFE_INTEGER + 1])("rejects threshold=%p", (threshold) => {
    writeJson(agentSettings, { "pi-vcc": { replyCompactThreshold: threshold } });
    expect(loadSettings().replyCompactThreshold).toBe(100);
  });

  test("validates nonnegative integer reply retention, preserving explicit zero", () => {
    writeJson(projectSettings, { "pi-vcc": { replyCompactKeepReplies: 0, defaultKeepTurns: 0 } });
    expect(loadSettings(project).replyCompactKeepReplies).toBe(0);
    expect(loadSettings(project).defaultKeepTurns).toBe(0);
    for (const value of [-1, 1.5, "2", null, Number.MAX_SAFE_INTEGER + 1]) {
      writeJson(config, { replyCompactKeepReplies: value, defaultKeepTurns: value });
      expect(loadSettings().replyCompactKeepReplies).toBe(1);
      expect(loadSettings().defaultKeepTurns).toBe(1);
    }
  });

  test("maps the deprecated keep-turns key to reply counts when no new key is set", () => {
    writeJson(agentSettings, { "pi-vcc": { replyCompactKeepTurns: 7 } });
    expect(loadSettings().replyCompactKeepReplies).toBe(7);
    writeJson(agentSettings, { "pi-vcc": { replyCompactKeepTurns: 7, replyCompactKeepReplies: 2 } });
    expect(loadSettings().replyCompactKeepReplies).toBe(2);
  });

  test("malformed JSON and non-object pi-vcc blocks do not break defaults", () => {
    writeFileSync(config, "{");
    writeFileSync(agentSettings, "{");
    for (const value of [null, [], true, "on"]) {
      writeJson(projectSettings, { "pi-vcc": value });
      expect(loadSettings(project).replyCompactEnabled).toBe(false);
      expect(loadSettings(project).replyCompactThreshold).toBe(100);
    }
  });

  test("keeps existing array sanitization when settings come from settings.json", () => {
    writeJson(agentSettings, { "pi-vcc": {
      skipForProviders: "xai", skipCustomTypes: ["hint", 2], trackCommands: [" ssh ", "ssh", "", 3],
    } });
    const settings = loadSettings();
    expect(settings.skipForProviders).toEqual([]);
    expect(settings.skipCustomTypes).toEqual(["hint"]);
    expect(settings.trackCommands).toEqual(["ssh"]);
  });

  test("scaffolds only dedicated config without touching existing Pi settings", () => {
    writeJson(agentSettings, { "pi-vcc": { replyCompactEnabled: true }, theme: "dark" });
    writeJson(projectSettings, { theme: "light" });
    const agentBefore = readFileSync(agentSettings, "utf8");
    const projectBefore = readFileSync(projectSettings, "utf8");
    scaffoldSettings();
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual(DEFAULT_SETTINGS);
    expect(readFileSync(agentSettings, "utf8")).toBe(agentBefore);
    expect(readFileSync(projectSettings, "utf8")).toBe(projectBefore);
    expect(loadSettings(project).replyCompactEnabled).toBe(true);
  });

  test("scaffolding migrates the old keep-turns value and fills new defaults", () => {
    writeJson(config, { replyCompactEnabled: true, replyCompactThreshold: 50, replyCompactKeepTurns: 3 });
    scaffoldSettings();
    const value = JSON.parse(readFileSync(config, "utf8"));
    expect(value.replyCompactEnabled).toBe(true);
    expect(value.replyCompactThreshold).toBe(50);
    expect(value.defaultKeepTurns).toBe(1);
    expect(value.replyCompactKeepReplies).toBe(3);
    expect(value.replyCompactKeepTurns).toBeUndefined();
    expect(existsSync(agentSettings)).toBe(false);
  });
});
