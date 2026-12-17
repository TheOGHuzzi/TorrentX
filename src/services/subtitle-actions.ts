import { basename } from "node:path";
import { createConfig } from "../core/config.js";
import type { TorrentXConfig } from "../types/config.js";
import type { DownloadItem } from "../types/download.js";
import { resolveEpisodeFromPath } from "./episode-info.js";
import { HttpClient } from "./http-client.js";
import { playableFilesFor } from "./reveal.js";
import { SubtitleService, hasSubtitleBeside, subtitleQuery } from "./subtitles.js";

const DEFAULT_BATCH_DELAY_MS = 350;

export interface FetchSubtitleOptions {
  language?: string;
  overwrite?: boolean;
  season?: number;
  episode?: number;
  imdbId?: string;
  config?: TorrentXConfig;
  http?: HttpClient;
}

export interface BatchSubtitleOptions extends Omit<FetchSubtitleOptions, "season" | "episode"> {
  delayMs?: number;
  onProgress?: (completed: number, total: number) => void;
}

export interface BatchSubtitleResult {
  total: number;
  saved: string[];
  skipped: number;
  failed: number;
}

/**
 * Strip season/episode/pack markers from a release or folder name so
 * OpenSubtitles receives the show name cleanly alongside `/season-S/episode-E`.
 */
export function episodeSubtitleTitle(rawTitle: string): string {
  const cleaned = subtitleQuery(rawTitle)
    .replace(/\b(?:complete(?:\s+(?:series|season|collection))?|all\s+seasons)\b/gi, " ")
    .replace(/\bS\d{1,2}(?:[ ._-]?E\d{1,3}(?:[ ._-]?-?[ ._-]?E?\d{1,3})?|[ ._-]?(?:-|to)[ ._-]?S\d{1,2})?\b/gi, " ")
    .replace(/\bseasons?\s+\d{1,2}(?:\s*(?:-|to)\s*\d{1,2})?\b/gi, " ")
    .replace(/\b\d{1,2}x\d{1,3}\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned;
}

export { resolveEpisodeFromPath as resolveEpisodeForVideo };

/**
 * Fetch subtitles for a downloaded video and drop them beside it.
 *
 * Returns the saved path, or undefined when no subtitle could be found or one
 * already exists next to the file.
 */
export async function fetchSubtitleFor(
  videoPath: string,
  torrentTitle: string,
  options: FetchSubtitleOptions = {},
): Promise<string | undefined> {
  const language = options.language ?? "en";
  if (options.overwrite !== true && (await hasSubtitleBeside(videoPath, language))) {
    return undefined;
  }

  const detected = resolveEpisodeFromPath(videoPath, torrentTitle);
  const season = options.season ?? detected.season;
  const episode = options.episode ?? detected.episode;

  const searchTitle =
    episode !== undefined
      ? episodeSubtitleTitle(torrentTitle) ||
        episodeSubtitleTitle(basename(videoPath).replace(/\.[^.]+$/, ""))
      : subtitleQuery(torrentTitle);

  if (!searchTitle && !options.imdbId) return undefined;

  const ownsClient = !options.http;
  const http = options.http ?? new HttpClient(options.config ?? createConfig());
  try {
    const service = new SubtitleService(http);
    const candidates = await service.find({
      ...(options.imdbId ? { imdbId: options.imdbId } : {}),
      title: searchTitle,
      ...(season !== undefined ? { season } : {}),
      ...(episode !== undefined ? { episode } : {}),
      language,
    });
    const best = candidates[0];
    if (!best) return undefined;

    const text = await service.fetchText(best);
    if (text.trim().length === 0) return undefined;
    return await service.saveBesideVideo(videoPath, text, language);
  } finally {
    if (ownsClient) {
      await http.destroy().catch(() => undefined);
    }
  }
}

/**
 * Fetch subtitles for every video inside a finished download (single film,
 * single episode, or full TV season/series pack with nested folders).
 */
export async function fetchSubtitlesForDownload(
  item: DownloadItem,
  options: BatchSubtitleOptions = {},
): Promise<BatchSubtitleResult> {
  const videos = playableFilesFor(item);
  if (videos.length === 0) {
    return { total: 0, saved: [], skipped: 0, failed: 0 };
  }

  const language = options.language ?? "en";
  const delayMs = options.delayMs ?? DEFAULT_BATCH_DELAY_MS;
  const ownsClient = !options.http;
  const http = options.http ?? new HttpClient(options.config ?? createConfig());
  const saved: string[] = [];
  let skipped = 0;
  let failed = 0;
  let madeNetworkCall = false;

  try {
    for (let index = 0; index < videos.length; index += 1) {
      const videoPath = videos[index]!;
      options.onProgress?.(index + 1, videos.length);

      if (options.overwrite !== true && (await hasSubtitleBeside(videoPath, language))) {
        skipped += 1;
        continue;
      }

      if (madeNetworkCall && delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      madeNetworkCall = true;

      try {
        const written = await fetchSubtitleFor(videoPath, item.title, {
          ...options,
          http,
        });
        if (written) saved.push(written);
        else failed += 1;
      } catch {
        failed += 1;
      }
    }
    return { total: videos.length, saved, skipped, failed };
  } finally {
    if (ownsClient) {
      await http.destroy().catch(() => undefined);
    }
  }
}
