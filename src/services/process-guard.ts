const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "ENETRESET",
  "EPIPE",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EAI_AGAIN",
  "ENOTFOUND",
  "ERR_SOCKET_DGRAM_NOT_RUNNING",
  "ERR_STREAM_PREMATURE_CLOSE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/**
 * Determine whether an uncaught error or rejection came from a transient
 * network / socket condition (e.g. OS suspend/wake or Wi-Fi drop).
 */
export function isTransientNetworkError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && !seen.has(current); depth++) {
    seen.add(current);
    if (typeof current === "object") {
      const record = current as { code?: unknown; name?: unknown; cause?: unknown };
      if (typeof record.code === "string" && TRANSIENT_NETWORK_CODES.has(record.code)) {
        return true;
      }
      if (record.name === "AbortError") {
        return true;
      }
      current = record.cause;
      continue;
    }
    break;
  }
  return false;
}

/**
 * Restore cursor visibility and leave the alternate terminal buffer if stdout is a TTY.
 */
export function restoreTerminalScreen(): void {
  if (process.stdout.isTTY) {
    process.stdout.write("\x1b[?25h\x1b[?1049l");
  }
}

export interface ProcessErrorGuardOptions {
  onTransientError?: (error: unknown) => void;
  onFatalError?: (error: unknown) => void;
}

/**
 * Guard long-running interactive and serve sessions against dying on transient
 * socket/DHT errors (e.g. during OS sleep/wake) while restoring the terminal
 * cleanly if a genuine fatal error escapes.
 */
export function installProcessErrorGuards(options: ProcessErrorGuardOptions = {}): () => void {
  const onUnhandledRejection = (reason: unknown) => {
    if (isTransientNetworkError(reason)) {
      options.onTransientError?.(reason);
      return;
    }
    restoreTerminalScreen();
    console.error(
      `torrentx: unhandled error: ${reason instanceof Error ? reason.message : String(reason)}`,
    );
    options.onFatalError?.(reason);
    process.exitCode = 1;
  };

  const onUncaughtException = (error: Error) => {
    if (isTransientNetworkError(error)) {
      options.onTransientError?.(error);
      return;
    }
    restoreTerminalScreen();
    console.error(`torrentx: fatal error: ${error.stack ?? error.message}`);
    options.onFatalError?.(error);
    process.exit(1);
  };

  process.on("unhandledRejection", onUnhandledRejection);
  process.on("uncaughtException", onUncaughtException);

  return () => {
    process.off("unhandledRejection", onUnhandledRejection);
    process.off("uncaughtException", onUncaughtException);
  };
}
