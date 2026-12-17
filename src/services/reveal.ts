import { spawn } from "node:child_process";
import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DownloadItem } from "../types/download.js";
import { resolveEpisodeFromPath } from "./episode-info.js";

/**
 * The last step of the journey: you downloaded a film, now watch it.
 *
 * Without this the app stops at "100 %" and leaves a person hunting through
 * their Downloads folder. Everything here is best-effort and never throws into
 * the UI — a missing file is a notice, not a crash.
 */

export interface RevealTarget {
  /** Absolute path to open: the video file, or the torrent's folder. */
  path: string;
  /** True when `path` is a directory (a multi-file torrent). */
  isDirectory: boolean;
}

/** Files a person can double-click to watch, best first. */
const PLAYABLE = [
  ".mp4",
  ".mkv",
  ".avi",
  ".m4v",
  ".mov",
  ".webm",
  ".mpg",
  ".mpeg",
  ".wmv",
  ".flv",
  ".ts",
  ".m2ts",
];

/**
 * Work out what to open for a finished download.
 *
 * A single-file torrent lives at `<downloadPath>/<torrentName>`; a multi-file
 * torrent is a folder at that same path. We cannot know which without touching
 * the filesystem, so this checks and falls back to the download folder.
 */
export function revealTargetFor(item: DownloadItem): RevealTarget {
  const root = item.downloadPath;
  const name = item.title?.trim();
  if (!name) return { path: root, isDirectory: true };

  const candidate = join(root, name);
  try {
    const stats = statSync(candidate);
    return { path: candidate, isDirectory: stats.isDirectory() };
  } catch {
    // Not there (or not finished) — the download folder is still useful.
    return { path: root, isDirectory: true };
  }
}

/** Folders inside packs that hold extras/samples rather than real episodes. */
const SKIP_DIR_RE =
  /^(?:samples?|extras?|featurettes?|bonus|behind[\s._-]*the[\s._-]*scenes|deleted[\s._-]*scenes|trailers?|interviews?|subs?|subtitles?)$/i;

/** Filenames that denote a preview sample clip rather than a full episode/film. */
const SKIP_FILE_RE = /(?:^|[\s._-])sample(?:[\s._-]|$)/i;

const MAX_SCAN_DEPTH = 5;

function isPlayableExtension(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return PLAYABLE.some((extension) => lower.endsWith(extension));
}

function collectPlayableFiles(dir: string, depth: number, out: string[]): void {
  if (depth > MAX_SCAN_DEPTH) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIR_RE.test(entry.name)) continue;
      collectPlayableFiles(join(dir, entry.name), depth + 1, out);
    } else if (entry.isFile()) {
      if (!isPlayableExtension(entry.name)) continue;
      const stem = entry.name.replace(/\.[^.]+$/, "");
      if (SKIP_FILE_RE.test(stem)) continue;
      out.push(join(dir, entry.name));
    }
  }
}

function comparePlayablePaths(a: string, b: string): number {
  const epA = resolveEpisodeFromPath(a);
  const epB = resolveEpisodeFromPath(b);
  const hasEpA = epA.episode !== undefined;
  const hasEpB = epB.episode !== undefined;

  if (hasEpA !== hasEpB) return hasEpA ? -1 : 1;
  if (hasEpA && hasEpB) {
    const seasonDiff = (epA.season ?? 0) - (epB.season ?? 0);
    if (seasonDiff !== 0) return seasonDiff;
    const epDiff = (epA.episode ?? 0) - (epB.episode ?? 0);
    if (epDiff !== 0) return epDiff;
    return a.localeCompare(b, undefined, { numeric: true });
  }

  return (
    basename(a).length - basename(b).length ||
    a.localeCompare(b, undefined, { numeric: true })
  );
}

/**
 * All playable video files inside a finished download (walking subfolders for
 * season/series packs and skipping sample/extra clips), ordered by episode or
 * filename length.
 */
export function playableFilesFor(item: DownloadItem): string[] {
  const target = revealTargetFor(item);
  if (!target.isDirectory) {
    return isPlayableExtension(target.path) ? [target.path] : [];
  }
  const found: string[] = [];
  collectPlayableFiles(target.path, 0, found);
  found.sort(comparePlayablePaths);
  return found;
}

/** The primary playable video inside a finished download, when one can be found. */
export function playableFileFor(item: DownloadItem): string | undefined {
  return playableFilesFor(item)[0];
}

/** True when the download is finished enough to be worth opening. */
export function isWatchable(item: DownloadItem): boolean {
  return item.status === "completed" || item.status === "seeding";
}

/**
 * Platform command that opens a path in the default application.
 *
 * Windows goes through `explorer.exe` rather than `cmd /c start`: cmd
 * re-parses its command line, so a title containing `&` or `^` would be split
 * into extra commands.
 */
export function openPathCommand(
  path: string,
  platform: NodeJS.Platform = process.platform,
  termux = Boolean(process.env.TERMUX_VERSION),
): [string, string[]] {
  if (platform === "win32") return ["explorer.exe", [path]];
  if (platform === "darwin") return ["open", [path]];
  if (termux) return ["termux-open", [path]];
  return ["xdg-open", [path]];
}

/** Platform command that reveals a path in the file manager. */
export function revealPathCommand(
  path: string,
  platform: NodeJS.Platform = process.platform,
): [string, string[]] {
  if (platform === "win32") return ["explorer.exe", [`/select,${path}`]];
  if (platform === "darwin") return ["open", ["-R", path]];
  return ["xdg-open", [dirname(path)]];
}

/**
 * Play the finished download, or reveal it when there is no video inside
 * (a folder of subtitles, a game repack, an archive).
 */
export async function openDownload(
  item: DownloadItem,
  platform: NodeJS.Platform = process.platform,
): Promise<{ opened: string; played: boolean }> {
  if (!isWatchable(item)) {
    throw new Error("That download has not finished yet.");
  }

  const video = playableFileFor(item);
  const target = video ?? revealTargetFor(item).path;
  try {
    accessSync(target, constants.F_OK);
  } catch {
    throw new Error(`Not found on disk: ${target}`);
  }

  const [command, args] = video
    ? openPathCommand(video, platform)
    : revealPathCommand(target, platform);
  await spawnDetached(command, args);
  return { opened: target, played: Boolean(video) };
}

function spawnDetached(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: process.platform !== "win32",
      stdio: "ignore",
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
