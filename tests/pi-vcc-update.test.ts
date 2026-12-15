import { describe, expect, test } from "bun:test";
import {
  compareReleaseTags,
  latestReleaseTag,
  parseReleaseTags,
  PI_VCC_UPDATE_REPOSITORY,
  registerPiVccUpdateCommand,
} from "../src/commands/pi-vcc-update";

type ExecResult = { stdout: string; stderr: string; code: number };

function createHarness(execResults: ExecResult[], idle = true) {
  let handler: ((args: string, ctx: any) => Promise<void>) | undefined;
  const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];
  const notices: Array<{ message: string; level: string }> = [];
  let reloads = 0;
  const pi = {
    registerCommand: (name: string, command: { handler: typeof handler }) => {
      expect(name).toBe("pi-vcc-update");
      handler = command.handler;
    },
    exec: async (command: string, args: string[], options: Record<string, unknown>) => {
      calls.push({ command, args, options });
      return execResults.shift() ?? { stdout: "", stderr: "", code: 0 };
    },
  } as any;
  const ctx = {
    cwd: "/tmp/project",
    hasUI: true,
    isIdle: () => idle,
    ui: { notify: (message: string, level: string) => notices.push({ message, level }) },
    reload: async () => { reloads++; },
  } as any;
  registerPiVccUpdateCommand(pi);
  return { invoke: (args = "") => handler!(args, ctx), calls, notices, get reloads() { return reloads; } };
}

describe("pi-vcc update tag discovery", () => {
  test("accepts stable vX.Y.Z tags and ignores branches, peeled tags, and prereleases", () => {
    const tags = parseReleaseTags([
      "111 refs/tags/v0.14.3",
      "222 refs/tags/v1.0.0-rc.1",
      "333 refs/tags/v0.14.2^{}",
      "444 refs/heads/master",
      "555 refs/tags/v0.15.0",
    ].join("\n"));
    expect(tags.map(tag => tag.tag)).toEqual(["v0.14.3", "v0.15.0"]);
    expect(latestReleaseTag(tags.map(tag => `hash refs/tags/${tag.tag}`).join("\n"))?.tag).toBe("v0.15.0");
    expect(compareReleaseTags(tags[1], tags[0])).toBeGreaterThan(0);
  });

  test("returns no release when the remote has no stable tags", () => {
    expect(latestReleaseTag("abc refs/heads/master\ndef refs/tags/v1.0.0-beta")).toBeUndefined();
  });
});

describe("/pi-vcc-update", () => {
  test("installs the newest stable tag and reloads", async () => {
    const h = createHarness([
      { stdout: "111 refs/tags/v0.14.3\n222 refs/tags/v0.14.4\n", stderr: "", code: 0 },
      { stdout: "Installed", stderr: "", code: 0 },
    ]);
    await h.invoke();
    expect(h.calls[0].command).toBe("git");
    expect(h.calls[0].args).toEqual(["ls-remote", "--tags", "--refs", PI_VCC_UPDATE_REPOSITORY]);
    expect(h.calls[1].command).toBe("pi");
    expect(h.calls[1].args).toEqual(["install", "git:github.com/viosonlee/pi-vcc@v0.14.4"]);
    expect(h.reloads).toBe(1);
    expect(h.notices.at(-1)).toEqual({ message: "VCC updated to v0.14.4; reloading extensions...", level: "info" });
  });

  test("does not install when tag lookup fails", async () => {
    const h = createHarness([{ stdout: "", stderr: "network down", code: 128 }]);
    await h.invoke();
    expect(h.calls).toHaveLength(1);
    expect(h.reloads).toBe(0);
    expect(h.notices.at(-1)?.level).toBe("error");
    expect(h.notices.at(-1)?.message).toContain("could not read release tags");
  });

  test("does not run during an active agent turn", async () => {
    const h = createHarness([], false);
    await h.invoke();
    expect(h.calls).toHaveLength(0);
    expect(h.notices).toEqual([{ message: "VCC update waits until the current Pi run is finished", level: "warning" }]);
  });

  test("rejects arguments", async () => {
    const h = createHarness([]);
    await h.invoke("now");
    expect(h.calls).toHaveLength(0);
    expect(h.notices).toEqual([{ message: "Usage: /pi-vcc-update", level: "warning" }]);
  });
});
