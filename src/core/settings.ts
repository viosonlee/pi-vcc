import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";

export const SETTINGS_PATH_DEFAULT = join(getAgentDir(), "pi-vcc-config.json");
const settingsPath = (): string => process.env.PI_VCC_CONFIG_PATH ?? SETTINGS_PATH_DEFAULT;
/** Backwards-compat export. Resolves at access time, not import time. */
export const SETTINGS_PATH = settingsPath();

export interface PiVccSettings {
  /**
   * When true (default), pi-vcc handles ALL compactions:
   *   - /compact (no args)
   *   - /compact <text>
   *   - auto threshold / overflow
   *   - /pi-vcc (always handled regardless)
   *
   * When false, pi-vcc only handles /pi-vcc; everything else falls back to
   * pi core's default LLM-based compaction. Existing config files keep their
   * stored value; the new default applies to fresh installs only.
   */
  overrideDefaultCompaction: boolean;
  /** Use VCC for plain /tree summaries when the user chooses Summarize. */
  summarizeBranches: boolean;
  /**
   * When true (default), pi-vcc boosts the default keep-tail when the current
   * defaultKeepTurns tail is small enough. Specifically: if that estimated tail
   * is <= MIN_SMART_TAIL_TOKENS (5k), increase keep up to the largest N whose
   * tail stays <= MAX_SMART_TAIL_TOKENS (25k). Explicit `keep:N` from the user
   * is always respected and never adjusted.
   */
  smartKeepTail: boolean;
  /** Base kept user turns when no explicit keep:N is supplied. */
  defaultKeepTurns: number;
  /** Opt-in compaction after a number of completed assistant replies. */
  replyCompactEnabled: boolean;
  /** Positive safe integer; defaults to 100 assistant replies. */
  replyCompactThreshold: number;
  /** Maximum kept assistant replies for reply compaction; defaults to 1 and is capped by the trigger threshold. */
  replyCompactKeepReplies: number;
  /** @deprecated Use replyCompactKeepReplies. Legacy values are migrated with the same number. */
  replyCompactKeepTurns?: number;
  /** Write debug snapshot to /tmp/pi-vcc-debug.json on each compaction. */
  debug: boolean;
  /**
   * Providers for which pi-vcc defers compaction entirely (issue #27), e.g.
   * providers that ship their own remote compaction via another extension.
   * Matched case-insensitively against ctx.model.provider (Pi's provider id —
   * check /model; Grok is "xai", not "grok"). Explicit /pi-vcc bypasses the
   * skip. Unknown/undefined model never skips.
   */
  skipForProviders: string[];
  /**
   * customType values whose custom_message entries are excluded from the
   * summarizer input. Opt-in (default []). Intended for per-turn boilerplate
   * injected by other extensions that is regenerated every turn.
   * Exact match on customType. Filtering happens right before summarization:
   * cut selection, token calibration, firstKeptEntryId and kept-user-turn
   * counting are all unaffected.
   */
  skipCustomTypes: string[];
  /**
   * Commands whose bash invocations are kept in a "[Tracked Commands]" section,
   * e.g. `["ssh", "kubectl"]`, `["psql"]`, or a prefix like `"gh pr"`. Each
   * entry is the command as written up to the next unquoted separator
   * (`;`/`&`/`|`/newline) -- no per-command argument parsing. Also scans an
   * `ssh host "<remote command>"` string for the other tracked names.
   * Empty by default (feature off).
   */
  trackCommands: string[];
}

export const DEFAULT_SETTINGS: PiVccSettings = {
  overrideDefaultCompaction: true,
  summarizeBranches: true,
  smartKeepTail: true,
  defaultKeepTurns: 1,
  replyCompactEnabled: false,
  replyCompactThreshold: 100,
  replyCompactKeepReplies: 1,
  debug: false,
  skipForProviders: [],
  skipCustomTypes: [],
  trackCommands: [],
};

const readJson = (path: string): Record<string, unknown> | null => {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
};

/** Coerce a config value to string[], failing closed to []. */
const coerceStringArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const isKeepTurns = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const migrateReplyKeepAlias = (value: Record<string, unknown>): Record<string, unknown> => {
  if (!("replyCompactKeepReplies" in value) && isKeepTurns(value.replyCompactKeepTurns)) {
    return { ...value, replyCompactKeepReplies: value.replyCompactKeepTurns };
  }
  return value;
};

const readPiVccSettings = (path: string): Record<string, unknown> => {
  const value = readJson(path)?.["pi-vcc"];
  return isRecord(value) ? migrateReplyKeepAlias(value) : {};
};

/** Dedicated config < agent settings.json < project settings.json. Never writes settings.json. */
export function loadSettings(cwd?: string): PiVccSettings {
  const path = settingsPath();
  // PI_VCC_CONFIG_PATH also isolates agent settings in tests/custom config directories.
  const dedicated = readJson(path);
  const parsed = {
    ...(isRecord(dedicated) ? migrateReplyKeepAlias(dedicated) : {}),
    ...readPiVccSettings(join(dirname(path), "settings.json")),
    ...(cwd ? readPiVccSettings(join(cwd, CONFIG_DIR_NAME, "settings.json")) : {}),
  };
  const merged = { ...DEFAULT_SETTINGS, ...(parsed as Partial<PiVccSettings>) };
  merged.replyCompactEnabled = typeof parsed.replyCompactEnabled === "boolean"
    ? parsed.replyCompactEnabled : DEFAULT_SETTINGS.replyCompactEnabled;
  merged.replyCompactThreshold = isPositiveInteger(parsed.replyCompactThreshold)
    ? parsed.replyCompactThreshold : DEFAULT_SETTINGS.replyCompactThreshold;
  merged.defaultKeepTurns = isKeepTurns(parsed.defaultKeepTurns)
    ? parsed.defaultKeepTurns : DEFAULT_SETTINGS.defaultKeepTurns;
  merged.replyCompactKeepReplies = isKeepTurns(parsed.replyCompactKeepReplies)
    ? parsed.replyCompactKeepReplies : DEFAULT_SETTINGS.replyCompactKeepReplies;
  // A blind spread would leak a malformed array value (e.g. a bare string,
  // where .includes becomes substring matching) into the provider check.
  merged.skipForProviders = coerceStringArray(parsed.skipForProviders);
  merged.skipCustomTypes = coerceStringArray(parsed.skipCustomTypes);
  // Blank names would match every command; duplicates would repeat lines.
  merged.trackCommands = [
    ...new Set(coerceStringArray(parsed.trackCommands).map((s) => s.trim()).filter(Boolean)),
  ];
  return merged;
}

/** Honor Pi's project trust; minimal contexts without a trust accessor use agent config only. */
export const loadSettingsForContext = (ctx: { cwd?: string; isProjectTrusted?: () => boolean }): PiVccSettings =>
  loadSettings(ctx.isProjectTrusted?.() === true ? ctx.cwd : undefined);

/**
 * Ensure the config file (Pi's agent dir, or PI_VCC_CONFIG_PATH) exists with default keys.
 * - File missing → create with full default block.
 * - File exists but invalid JSON → no-op (don't clobber user file).
 * - File exists and valid → fill in missing default keys, preserve existing values.
 */
export function scaffoldSettings(): void {
  try {
    const path = settingsPath();
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    if (!existsSync(path)) {
      writeFileSync(path, `${JSON.stringify(DEFAULT_SETTINGS, null, 2)}\n`);
      return;
    }

    const parsed = readJson(path);
    if (!parsed || typeof parsed !== "object") return; // don't clobber

    let changed = false;
    const next: Record<string, unknown> = { ...parsed };
    if (!("replyCompactKeepReplies" in next) && isKeepTurns(next.replyCompactKeepTurns)) {
      next.replyCompactKeepReplies = next.replyCompactKeepTurns;
      delete next.replyCompactKeepTurns;
      changed = true;
    }
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      if (!(key in next)) {
        next[key] = value;
        changed = true;
      }
    }
    if (changed) writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
  } catch {
    // best-effort; never crash extension load
  }
}
