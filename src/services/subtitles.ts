import { gunzipSync } from "node:zlib";
import { access, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { HttpClient } from "./http-client.js";
import { parseEpisode } from "./episode-info.js";

/**
 * Subtitles, without an API key.
 *
 * OpenSubtitles' legacy REST endpoint still answers key-less and hands back a
 * direct (gzipped) subtitle file, which is what makes this feature possible
 * with nothing to configure. A film in a language you do not speak is
 * unwatchable without one, so "find every movie" is not finished until this
 * works.
 */
const SUBTITLE_API = "https://rest.opensubtitles.org/search";

/** User-facing language codes mapped to OpenSubtitles' three-letter ids. */
const LANGUAGE_IDS: Record<string, string> = {
  en: "eng",
  english: "eng",
  eng: "eng",
  es: "spa",
  spanish: "spa",
  spa: "spa",
  fr: "fre",
  french: "fre",
  fre: "fre",
  de: "ger",
  german: "ger",
  ger: "ger",
  it: "ita",
  italian: "ita",
  ita: "ita",
  pt: "por",
  portuguese: "por",
  por: "por",
  ru: "rus",
  russian: "rus",
  rus: "rus",
  ja: "jpn",
  japanese: "jpn",
  jpn: "jpn",
  ko: "kor",
  korean: "kor",
  kor: "kor",
  zh: "chi",
  chinese: "chi",
  chi: "chi",
  hi: "hin",
  hindi: "hin",
  hin: "hin",
  ta: "tam",
  tamil: "tam",
  te: "tel",
  telugu: "tel",
  ar: "ara",
  arabic: "ara",
  nl: "dut",
  dutch: "dut",
  pl: "pol",
  polish: "pol",
  tr: "tur",
  turkish: "tur",
  sv: "swe",
  swedish: "swe",
  id: "ind",
  indonesian: "ind",
  th: "tha",
  thai: "tha",
  vi: "vie",
  vietnamese: "vie",
};

export function languageId(input: string | undefined): string {
  if (!input) return "eng";
  return LANGUAGE_IDS[input.trim().toLowerCase()] ?? "eng";
}

/** One subtitle file as the API describes it. */
export interface SubtitleCandidate {
  /** File name, e.g. "Dune.2021.1080p.WEB-DL.srt". */
  fileName: string;
  /** Release this subtitle was timed for. */
  releaseName: string;
  language: string;
  format: string;
  downloads: number;
  /** Direct (gzipped) download URL. */
  downloadUrl: string;
  /** Matched by the API on the IMDb id rather than by text. */
  matchedById: boolean;
}

interface RawSubtitle {
  SubFileName?: string;
  SubFormat?: string;
  SubLanguageID?: string;
  SubDownloadsCnt?: string;
  SubDownloadLink?: string;
  MovieReleaseName?: string;
  MatchedBy?: string;
}

/**
 * Rank subtitle candidates: an IMDb-id match first, then how many people
 * downloaded it (a proxy for "this one is correct and in sync").
 */
export function rankSubtitles(candidates: SubtitleCandidate[]): SubtitleCandidate[] {
  return [...candidates].sort(
    (a, b) =>
      Number(b.matchedById) - Number(a.matchedById) || b.downloads - a.downloads,
  );
}

/** Parse the legacy API payload into candidates. Exported for tests. */
export function mapSubtitlePayload(payload: unknown): SubtitleCandidate[] {
  if (!Array.isArray(payload)) return [];
  const out: SubtitleCandidate[] = [];
  for (const entry of payload as RawSubtitle[]) {
    const downloadUrl = entry.SubDownloadLink;
    if (!downloadUrl) continue;
    out.push({
      fileName: entry.SubFileName ?? "subtitle.srt",
      releaseName: entry.MovieReleaseName ?? "",
      language: entry.SubLanguageID ?? "eng",
      format: entry.SubFormat ?? "srt",
      downloads: Number(entry.SubDownloadsCnt) || 0,
      downloadUrl,
      matchedById: entry.MatchedBy === "imdbid" || entry.MatchedBy === "moviehash",
    });
  }
  return rankSubtitles(out);
}

/**
 * Turn a torrent name into something the subtitle search understands:
 * "Dune.2021.2160p.HMAX.WEB-DL.DDP5.1.HDR.HEVC-EVO[TGx]" becomes
 * "Dune 2021 HMAX WEB-DL".
 *
 * Codec/quality tokens are stripped *before* the dots become spaces: doing it
 * the other way round splits "DDP5.1" into "DDP5 1" and leaves a stray "1".
 */
export function subtitleQuery(title: string): string {
  return title
    .replace(/\[[^\]]*\]/g, " ")
    .replace(
      /\b(?:x265|x264|h265|h264|hevc|av1|10bit|8bit|aac\d?|ac3|eac3|dts|ddp\d?(?:\.\d)?|dd\d?(?:\.\d)?|atmos|truehd|hdr10\+?|hdr|dv|dovi|remux|bluray|blu-?ray|brrip|bdrip|webrip|web-?dl|web|hdtv|dvdrip|2160p|1080p|1080i|720p|480p|4k|uhd)\b/gi,
      " ",
    )
    .replace(/[._]+/g, " ")
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    // A trailing "-GROUP" tag is noise to a subtitle search. The trailing
    // \s* matters: removing "[TGx]" earlier leaves a space after the group.
    .replace(/\s*-\s*\S+\s*$/, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
}

/**
 * Verify that a subtitle candidate matches the requested TV season and episode
 * so OpenSubtitles search noise never saves the wrong episode's subtitle.
 */
export function matchesEpisodeCandidate(
  candidate: SubtitleCandidate,
  season: number,
  episode: number,
): boolean {
  const text = `${candidate.fileName} ${candidate.releaseName}`.trim();
  const info = parseEpisode(text);
  if (info.episode !== undefined) {
    if (info.season !== undefined && info.season !== season) return false;
    const end = info.episodeEnd ?? info.episode;
    return episode >= info.episode && episode <= end;
  }
  return candidate.matchedById && info.season === undefined;
}

export class SubtitleService {
  constructor(private readonly http: HttpClient) {}

  /**
   * Find subtitles for a work or a specific TV episode. An IMDb id is exact;
   * a text query (with optional `/episode-E/.../season-S`) is the fallback.
   */
  async find(
    options: {
      imdbId?: string | undefined;
      title: string;
      season?: number | undefined;
      episode?: number | undefined;
      language?: string | undefined;
      signal?: AbortSignal;
    },
  ): Promise<SubtitleCandidate[]> {
    const lang = languageId(options.language);
    const digits = options.imdbId?.match(/^tt(\d+)$/)?.[1];
    const query = subtitleQuery(options.title);
    const hasEpisode =
      options.season !== undefined &&
      options.episode !== undefined &&
      Number.isInteger(options.season) &&
      Number.isInteger(options.episode);

    const searchKeys = [
      digits ? `imdbid-${digits}` : undefined,
      query ? `query-${encodeURIComponent(query)}` : undefined,
    ].filter((value): value is string => Boolean(value));

    const paths = searchKeys.map((key) =>
      hasEpisode
        ? `episode-${options.episode}/${key}/season-${options.season}`
        : key,
    );

    for (const path of paths) {
      const candidates = await this.searchOne(path, lang, options.signal);
      const filtered = hasEpisode
        ? candidates.filter((c) => matchesEpisodeCandidate(c, options.season!, options.episode!))
        : candidates;
      if (filtered.length > 0) return filtered;
    }
    return [];
  }

  /** Download and unpack one subtitle, returning its text. */
  async fetchText(candidate: SubtitleCandidate, signal?: AbortSignal): Promise<string> {
    const buffer = await this.http.buffer(candidate.downloadUrl, {
      ...(signal ? { signal } : {}),
      headers: {
        "user-agent": "TemporaryUserAgent",
        accept: "*/*",
      },
    });
    // The endpoint serves gzip; a plain file is passed through untouched.
    const text =
      buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b
        ? gunzipSync(buffer).toString("utf8")
        : buffer.toString("utf8");
    // A leading BOM makes some players show a stray character on cue 1.
    return text.replace(/^\uFEFF/, "");
  }

  /**
   * Save subtitles next to a video file, using the name every player looks for:
   * `<video basename>.<lang>.srt`.
   */
  async saveBesideVideo(
    videoPath: string,
    content: string,
    language = "en",
  ): Promise<string> {
    const target = join(
      dirname(videoPath),
      `${basename(videoPath, extnameOf(videoPath))}.${language.slice(0, 3)}.srt`,
    );
    await writeFile(target, content, "utf8");
    return target;
  }

  private async searchOne(
    path: string,
    language: string,
    signal?: AbortSignal,
  ): Promise<SubtitleCandidate[]> {
    try {
      const payload = await this.http.json<unknown>(
        `${SUBTITLE_API}/${path}/sublanguageid-${language}`,
        signal,
      );
      return mapSubtitlePayload(payload);
    } catch {
      // A missing title simply has no subtitles; that is not an error.
      return [];
    }
  }
}

/** Whether a file already has a sidecar subtitle next to it. */
export async function hasSubtitleBeside(videoPath: string, language?: string): Promise<boolean> {
  const stem = basename(videoPath, extnameOf(videoPath));
  const suffixes = new Set(["en.srt", "eng.srt", "srt"]);
  if (language) {
    const clean = language.trim().toLowerCase();
    if (clean) suffixes.add(`${clean.slice(0, 3)}.srt`);
    suffixes.add(`${languageId(clean)}.srt`);
  }
  for (const suffix of suffixes) {
    try {
      await access(join(dirname(videoPath), `${stem}.${suffix}`));
      return true;
    } catch {
      // keep looking
    }
  }
  return false;
}

function extnameOf(path: string): string {
  const index = path.lastIndexOf(".");
  return index > 0 ? path.slice(index) : "";
}
