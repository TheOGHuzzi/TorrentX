import type { MediaType } from "../types/search.js";

/**
 * A small, deliberately conservative content policy.
 *
 * TorrentX is meant to be usable by anyone in a household — "so easy a kid can
 * do it" only holds if a search for a family film cannot return pornography.
 * The check is applied to result titles, which is where these releases
 * advertise themselves.
 *
 * It is a denylist of explicit markers, not a classifier: it errs towards
 * letting ambiguous titles through rather than blocking a real film.
 */
const ADULT_PATTERNS: readonly RegExp[] = [
  /\bxxx\b/,
  /\bporn(?:o|ography)?\b/,
  /\bhentai\b/,
  /\bnsfw\b/,
  /\bonlyfans\b/,
  /\b(?:brazzers|reality\s*kings|bang\s*bros|mofos|digital\s*playground|naughty\s*america)\b/,
  /\b(?:blacked|tushy|vixen|legalporno|passion\s*hd|x\s*art|x-art)\b/,
  /\b(?:milf|creampie|gangbang|threesome|orgy|squirt(?:ing)?)\b/,
  /\b(?:stepmom|stepsister|stepsis|stepbro)\b/,
  /\bpornhub\b|\bxvideos\b|\bxnxx\b/,
  // "adult" is allowed when it is the Adult Swim television brand.
  /\badult\b(?!\s*swim)/,
];

/** True when a release title advertises explicit adult content. */
export function isAdultTitle(title: string): boolean {
  const lower = title.toLowerCase();
  return ADULT_PATTERNS.some((pattern) => pattern.test(lower));
}

/**
 * Titles that are not what they claim: fake "downloaders", survey scams and
 * executable payloads disguised as video releases.
 */
const DECEPTIVE_PATTERNS: readonly RegExp[] = [
  /\b(?:free\s*v-?bucks|free\s*robux|paypal\s+generator|gift\s*card\s*generator)\b/,
  /\b(?:survey|verify\s*your\s*account)\b.*\b(?:download|watch)\b/,
];

/** An executable file name. */
const EXECUTABLE = /\.(?:exe|scr|bat|cmd|vbs|vbe|ps1|psm1|msi|lnk|pif|com|hta|wsf|wsh|reg|jar|cpl|msc)\b/;
/** Executable file extension at end of filename (or disguised double extension like `.exe.mkv`). */
const DANGEROUS_PAYLOAD_FILE =
  /\.(?:exe|scr|bat|cmd|vbs|vbe|ps1|psm1|msi|lnk|pif|com|hta|wsf|wsh|reg|jar|cpl|msc)(?:$|\.(?:mkv|mp4|avi|m4v|mov|webm|mpg|mpeg|wmv|flv|ts|m2ts)$)/i;
/** Video file extensions inside a torrent manifest. */
const VIDEO_FILE_EXT =
  /\.(?:mkv|mp4|avi|m4v|mov|webm|mpg|mpeg|wmv|flv|ts|m2ts)$/i;
/** Release-title tokens strongly indicating a video rather than software/game. */
const VIDEO_TITLE_HINT =
  /\b(?:2160p|1080p|720p|480p|4k|uhd|web-?dl|webrip|bluray|blu-?ray|brrip|bdrip|camrip|cam|hdcam|telecine|telesync|\bts\b|hdtv|dvdrip|x264|x265|h\.?264|h\.?265|hevc|s\d{1,2}e\d{1,3})\b/i;
/** Media types that should never contain executable payloads. */
const VIDEO_MEDIA_TYPES = new Set<MediaType>(["movie", "tv", "anime", "documentary"]);
/** Source adapter ids that legitimately distribute software or game executables. */
const SOFTWARE_SOURCE_IDS = new Set(["fitgirl"]);
/**
 * ...which is completely normal for a game or application release. Only an
 * executable that appears where a *video* should be is suspicious.
 */
const SOFTWARE_RELEASE_HINT =
  /\b(?:repack|setup|installer|fitgirl|dodi|elamigos|portable|codex|plaza|skidrow|rune|crackfix|update|patch|iso)\b/;

export function isDeceptiveTitle(title: string): boolean {
  const lower = title.toLowerCase();
  if (DECEPTIVE_PATTERNS.some((pattern) => pattern.test(lower))) return true;
  return EXECUTABLE.test(lower) && !SOFTWARE_RELEASE_HINT.test(lower);
}

/**
 * True when a download is expected to contain executables (games, software,
 * repacks, installers, or explicit software sources).
 */
export function shouldAllowExecutables(
  title: string,
  mediaType?: MediaType,
  source?: string,
): boolean {
  if (mediaType === "game" || mediaType === "software") return true;
  if (source && SOFTWARE_SOURCE_IDS.has(source.toLowerCase())) return true;
  return SOFTWARE_RELEASE_HINT.test(title.toLowerCase());
}

/**
 * Inspect a torrent's file manifest once metadata arrives and return the first
 * offending executable filename when a video/media torrent hides an executable
 * payload (a common bait tactic on newly released films).
 *
 * Legitimate game and software downloads are explicitly exempted.
 */
export function findUnsafeExecutableInTorrent(
  filePaths: readonly string[],
  options: {
    title?: string;
    mediaType?: MediaType;
    source?: string;
    allowExecutables?: boolean;
  } = {},
): string | undefined {
  if (options.allowExecutables === true || filePaths.length === 0) return undefined;

  const title = options.title ?? "";
  if (shouldAllowExecutables(title, options.mediaType, options.source)) {
    return undefined;
  }

  const isVideoContext =
    (options.mediaType !== undefined && VIDEO_MEDIA_TYPES.has(options.mediaType)) ||
    VIDEO_TITLE_HINT.test(title) ||
    filePaths.some((file) => VIDEO_FILE_EXT.test(file) || VIDEO_TITLE_HINT.test(file));

  if (!isVideoContext) return undefined;

  for (const filePath of filePaths) {
    const fileName = filePath.split(/[\\/]/).pop() ?? filePath;
    if (DANGEROUS_PAYLOAD_FILE.test(fileName)) {
      return fileName;
    }
  }
  return undefined;
}

/** The single gate the search engine applies to every candidate result. */
export function isBlockedTitle(
  title: string,
  options: { blockAdult?: boolean | undefined } = {},
): boolean {
  if (options.blockAdult !== false && isAdultTitle(title)) return true;
  return isDeceptiveTitle(title);
}
