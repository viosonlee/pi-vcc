import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** The public fork that publishes the pi-vcc releases used by this extension. */
export const PI_VCC_UPDATE_REPOSITORY = "https://github.com/viosonlee/pi-vcc.git";
export const PI_VCC_UPDATE_SOURCE = "git:github.com/viosonlee/pi-vcc";

const UPDATE_TIMEOUT_MS = 120_000;
const TAG_PATTERN = /^refs\/tags\/(v(\d+)\.(\d+)\.(\d+))$/;

type ExecResult = { stdout: string; stderr: string; code: number };

type ReleaseTag = {
  tag: string;
  major: number;
  minor: number;
  patch: number;
};

/** Parse only stable semver release tags; branch names and prereleases are never install targets. */
export const parseReleaseTags = (output: string): ReleaseTag[] => output
  .split(/\r?\n/)
  .map((line) => line.trim().split(/\s+/).at(-1) ?? "")
  .flatMap((ref) => {
    const match = ref.match(TAG_PATTERN);
    if (!match) return [];
    return [{ tag: match[1], major: Number(match[2]), minor: Number(match[3]), patch: Number(match[4]) }];
  });

export const compareReleaseTags = (left: ReleaseTag, right: ReleaseTag): number =>
  left.major - right.major || left.minor - right.minor || left.patch - right.patch;

export const latestReleaseTag = (output: string): ReleaseTag | undefined =>
  parseReleaseTags(output).sort(compareReleaseTags).at(-1);

const notify = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info") => {
  if (ctx.hasUI) ctx.ui.notify(message, level);
};

const failureText = (result: ExecResult): string => {
  const output = `${result.stderr}\n${result.stdout}`.trim().replace(/\s+/g, " ");
  return output ? ` (${output.slice(-500)})` : ` (exit code ${result.code})`;
};

/**
 * Register a self-update command. It resolves the newest stable tag first so an
 * installation pinned to an older tag can still update without editing a file.
 * Pi's installer replaces the existing package source by repository identity,
 * preserving pi-vcc-config.json and the user's other settings.
 */
export const registerPiVccUpdateCommand = (pi: ExtensionAPI) => {
  let updating = false;

  pi.registerCommand("pi-vcc-update", {
    description: "Update pi-vcc to the latest stable release",
    handler: async (args, ctx) => {
      if (args.trim()) {
        notify(ctx, "Usage: /pi-vcc-update", "warning");
        return;
      }
      if (!ctx.isIdle()) {
        notify(ctx, "VCC update waits until the current Pi run is finished", "warning");
        return;
      }
      if (updating) {
        notify(ctx, "VCC update is already in progress", "warning");
        return;
      }

      updating = true;
      try {
        notify(ctx, "VCC: checking for the latest release...", "info");
        const tags = await pi.exec("git", ["ls-remote", "--tags", "--refs", PI_VCC_UPDATE_REPOSITORY], {
          cwd: ctx.cwd,
          timeout: UPDATE_TIMEOUT_MS,
        });
        if (tags.code !== 0) {
          notify(ctx, `VCC update: could not read release tags${failureText(tags)}`, "error");
          return;
        }
        const release = latestReleaseTag(tags.stdout);
        if (!release) {
          notify(ctx, "VCC update: no stable vX.Y.Z release tag was found", "error");
          return;
        }

        const source = `${PI_VCC_UPDATE_SOURCE}@${release.tag}`;
        notify(ctx, `VCC: installing ${release.tag}...`, "info");
        const install = await pi.exec("pi", ["install", source], {
          cwd: ctx.cwd,
          timeout: UPDATE_TIMEOUT_MS,
        });
        if (install.code !== 0) {
          notify(ctx, `VCC update to ${release.tag} failed${failureText(install)}`, "error");
          return;
        }

        notify(ctx, `VCC updated to ${release.tag}; reloading extensions...`, "info");
        await ctx.reload();
        return;
      } catch (error) {
        notify(ctx, `VCC update failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      } finally {
        updating = false;
      }
    },
  });
};
