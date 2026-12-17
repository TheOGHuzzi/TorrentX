import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path, { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import envPaths from "env-paths";
import type { HttpClient } from "./http-client.js";

export type InstallMethod = "source" | "npx" | "homebrew" | "npm";

export interface UpdateCheckState {
  lastCheckedAt: string;
  latestVersion?: string;
  dismissedVersion?: string;
}

export interface UpdateCommand {
  command: string;
  args: string[];
  display: string;
  shell: boolean;
}

const REGISTRY_LATEST_URL = "https://registry.npmjs.org/torrentx/latest";
const CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 4_000;

function defaultStateDir(): string {
  return process.env.TORRENTX_STATE_DIR ?? envPaths("torrentx", { suffix: "" }).data;
}

export function updateStatePath(stateDir = defaultStateDir()): string {
  return join(stateDir, "update-check.json");
}

function parseSemver(raw: string): [number, number, number] | undefined {
  const cleaned = raw.trim().replace(/^v/i, "");
  // Never auto-prompt on prerelease or build-tagged versions.
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * True when `candidate` is a strict stable semver newer than `current`.
 */
export function isNewerVersion(candidate: string | undefined, current: string): boolean {
  if (!candidate) return false;
  const a = parseSemver(candidate);
  const b = parseSemver(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! > b[i]!) return true;
    if (a[i]! < b[i]!) return false;
  }
  return false;
}

/**
 * Infer how TorrentX was installed from its script path so upgrades use the
 * matching package manager (`npm -g`, `brew`, or `npx`) and never overwrite
 * a local source checkout.
 */
export function detectInstallMethod(
  entryPath: string = fileURLToPath(import.meta.url),
  hasGitDir: (dir: string) => boolean = (dir) => existsSync(join(dir, ".git")),
): InstallMethod {
  let cursor = dirname(path.resolve(entryPath));
  for (let depth = 0; depth < 4; depth += 1) {
    if (hasGitDir(cursor)) return "source";
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  const normalized = entryPath.replace(/\\/g, "/").toLowerCase();
  if (normalized.includes("/_npx/") || normalized.includes("/npx-cache/")) {
    return "npx";
  }
  if (
    normalized.includes("/cellar/torrentx/") ||
    normalized.includes("/opt/homebrew/") ||
    normalized.includes("/linuxbrew/")
  ) {
    return "homebrew";
  }
  return "npm";
}

/** Build the safe platform command to upgrade TorrentX for a given install method. */
export function updateCommandFor(
  method: InstallMethod,
  platform: NodeJS.Platform = process.platform,
  extraArgs: readonly string[] = [],
): UpdateCommand | undefined {
  if (method === "source") return undefined;

  if (method === "homebrew") {
    return {
      command: "brew",
      args: ["upgrade", "torrentx"],
      display: "brew upgrade torrentx",
      shell: false,
    };
  }

  if (method === "npx") {
    const cmd = platform === "win32" ? "npx.cmd" : "npx";
    return {
      command: cmd,
      args: ["--yes", "torrentx@latest", ...extraArgs],
      display: "npx --yes torrentx@latest",
      shell: platform === "win32",
    };
  }

  const cmd = platform === "win32" ? "npm.cmd" : "npm";
  return {
    command: cmd,
    args: ["install", "-g", "torrentx@latest", "--ignore-scripts"],
    display: "npm install -g torrentx@latest --ignore-scripts",
    shell: platform === "win32",
  };
}

export async function loadUpdateState(stateDir = defaultStateDir()): Promise<UpdateCheckState | null> {
  try {
    const raw = await readFile(updateStatePath(stateDir), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.lastCheckedAt !== "string") return null;
    return {
      lastCheckedAt: rec.lastCheckedAt,
      ...(typeof rec.latestVersion === "string" ? { latestVersion: rec.latestVersion } : {}),
      ...(typeof rec.dismissedVersion === "string" ? { dismissedVersion: rec.dismissedVersion } : {}),
    };
  } catch {
    return null;
  }
}

export async function saveUpdateState(
  state: UpdateCheckState,
  stateDir = defaultStateDir(),
): Promise<void> {
  try {
    await mkdir(stateDir, { recursive: true });
    await writeFile(updateStatePath(stateDir), JSON.stringify(state, null, 2), "utf8");
  } catch {
    // Non-critical cache write: never fail app startup.
  }
}

/**
 * Return a newer cached version if one was found on an earlier background check
 * and hasn't been dismissed by the user.
 */
export async function readPendingUpdate(
  currentVersion: string,
  stateDir = defaultStateDir(),
): Promise<string | undefined> {
  const state = await loadUpdateState(stateDir);
  if (!state?.latestVersion) return undefined;
  if (!isNewerVersion(state.latestVersion, currentVersion)) return undefined;
  if (state.dismissedVersion === state.latestVersion) return undefined;
  return state.latestVersion;
}

export async function dismissUpdateVersion(
  version: string,
  stateDir = defaultStateDir(),
): Promise<void> {
  const current = await loadUpdateState(stateDir);
  await saveUpdateState(
    {
      lastCheckedAt: current?.lastCheckedAt ?? new Date().toISOString(),
      ...(current?.latestVersion ? { latestVersion: current.latestVersion } : {}),
      dismissedVersion: version,
    },
    stateDir,
  );
}

/**
 * Query npm in the background (through TorrentX's HttpClient so Tor/proxy
 * settings are respected) at most once every 12 hours, updating the cache for
 * the next interactive launch.
 */
export async function refreshUpdateCache(
  http: Pick<HttpClient, "json">,
  options: { stateDir?: string; nowMs?: number } = {},
): Promise<void> {
  const stateDir = options.stateDir ?? defaultStateDir();
  const nowMs = options.nowMs ?? Date.now();
  const existing = await loadUpdateState(stateDir);

  if (existing?.lastCheckedAt) {
    const lastMs = Date.parse(existing.lastCheckedAt);
    if (Number.isFinite(lastMs) && nowMs - lastMs < CHECK_INTERVAL_MS) {
      return;
    }
  }

  try {
    const payload = await http.json<{ version?: unknown }>(
      REGISTRY_LATEST_URL,
      AbortSignal.timeout(FETCH_TIMEOUT_MS),
    );
    const latest = typeof payload?.version === "string" ? payload.version.trim() : undefined;
    const isValid = latest ? parseSemver(latest) !== undefined : false;

    await saveUpdateState(
      {
        lastCheckedAt: new Date(nowMs).toISOString(),
        ...(isValid && latest ? { latestVersion: latest } : existing?.latestVersion ? { latestVersion: existing.latestVersion } : {}),
        ...(existing?.dismissedVersion && (!latest || existing.dismissedVersion === latest)
          ? { dismissedVersion: existing.dismissedVersion }
          : {}),
      },
      stateDir,
    );
  } catch {
    // Offline or blocked: keep existing state so the next online run checks promptly.
  }
}

export function isUpdatePromptDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.TORRENTX_NO_UPDATE_CHECK === "1" || env.TORRENTX_NO_UPDATE_CHECK === "true") {
    return true;
  }
  if (env.CI) return true;
  return !process.stdin.isTTY || !process.stdout.isTTY;
}

async function defaultAskYesNo(promptText: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(promptText);
    const trimmed = answer.trim().toLowerCase();
    return trimmed === "" || trimmed === "y" || trimmed === "yes";
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

function defaultRunCommand(cmd: UpdateCommand, env?: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd.command, cmd.args, {
      stdio: "inherit",
      shell: cmd.shell,
      ...(env ? { env } : {}),
    });
    child.once("error", () => resolve(1));
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

export interface SelfUpdatePromptDeps {
  stateDir?: string;
  method?: InstallMethod;
  extraArgs?: readonly string[];
  ask?: (promptText: string) => Promise<boolean>;
  run?: (cmd: UpdateCommand) => Promise<number>;
  relaunch?: (extraArgs: readonly string[]) => Promise<number>;
  write?: (text: string) => void;
}

/**
 * Option A pre-TUI update prompt:
 * If a previous background check found a newer release, ask before launching
 * the TUI (`Update now? [Y/n]`). Returns `{ relaunched: true, exitCode }` when
 * the user updated and the replacement binary ran, or `{ relaunched: false }`
 * to continue into the interactive TUI normally.
 */
export async function maybePromptAndUpdate(
  currentVersion: string,
  deps: SelfUpdatePromptDeps = {},
): Promise<{ relaunched: boolean; exitCode?: number }> {
  const method = deps.method ?? detectInstallMethod();
  if (method === "source") return { relaunched: false };

  const stateDir = deps.stateDir ?? defaultStateDir();
  const pending = await readPendingUpdate(currentVersion, stateDir);
  if (!pending) return { relaunched: false };

  const extraArgs = deps.extraArgs ?? process.argv.slice(2);
  const cmd = updateCommandFor(method, process.platform, extraArgs);
  if (!cmd) return { relaunched: false };

  const write = deps.write ?? ((text: string) => process.stderr.write(text));
  const ask = deps.ask ?? defaultAskYesNo;
  const run = deps.run ?? defaultRunCommand;

  const accepted = await ask(
    `TorrentX ${pending} is available (you have ${currentVersion}). Update now? [Y/n] `,
  );

  if (!accepted) {
    await dismissUpdateVersion(pending, stateDir);
    return { relaunched: false };
  }

  // Clear cached pending version so an immediate relaunch never re-prompts
  // before metadata catches up.
  await saveUpdateState(
    { lastCheckedAt: new Date().toISOString(), latestVersion: pending },
    stateDir,
  );

  const relaunchEnv: NodeJS.ProcessEnv = {
    ...process.env,
    TORRENTX_NO_UPDATE_CHECK: "1",
  };

  if (method === "npx") {
    write(`Launching ${cmd.display}...\n`);
    const code = await (deps.run ? deps.run(cmd) : defaultRunCommand(cmd, relaunchEnv));
    return { relaunched: true, exitCode: code };
  }

  write(`Updating TorrentX via ${cmd.display}...\n`);
  const code = await run(cmd);
  if (code !== 0) {
    write(`Update failed. You can run manually later: ${cmd.display}\n`);
    return { relaunched: false };
  }

  await saveUpdateState(
    { lastCheckedAt: new Date().toISOString(), latestVersion: pending },
    stateDir,
  );

  const relaunch =
    deps.relaunch ??
    ((args: readonly string[]) =>
      defaultRunCommand(
        {
          command: "torrentx",
          args: [...args],
          display: "torrentx",
          shell: process.platform === "win32",
        },
        relaunchEnv,
      ));

  write(`Updated to ${pending}. Starting TorrentX...\n`);
  const appCode = await relaunch(extraArgs);
  return { relaunched: true, exitCode: appCode };
}
