import { constants } from "node:os";
import { relative } from "node:path";
import { ZodError } from "zod";
import { SetupError } from "./config";
import { StateError } from "./state-file";
import { SocketFailure } from "./slack/socket-session";

const errorCodes = new Set([...Object.keys(constants.errno), "SQLITE_BUSY", "SQLITE_READONLY", "SQLITE_CANTOPEN"]);

function errorType(error: Error): string {
  if (error instanceof SetupError) return "SetupError";
  if (error instanceof StateError) return "StateError";
  if (error instanceof SocketFailure) return "SocketFailure";
  if (error instanceof ZodError) return "ZodError";
  if (error instanceof SyntaxError) return "SyntaxError";
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof RangeError) return "RangeError";
  return "Error";
}

// Read native call sites. A formatted stack can begin with arbitrary multiline input.
function stackLocations(error: Error): string[] {
  const locations: string[] = [];
  const original = Error.prepareStackTrace;
  try {
    Error.prepareStackTrace = (_, frames) => {
      for (const frame of frames) {
        const path = frame.getFileName();
        if (!path) continue;
        const file = relative(import.meta.dir, path);
        if (!/^(?:[a-z-]+\/)*[a-z-]+\.ts$/.test(file) && path !== import.meta.path) continue;
        const line = frame.getLineNumber();
        const column = frame.getColumnNumber();
        if (line && column) locations.push(`  at ${path === import.meta.path ? "ein" : file}:${line}:${column}`);
      }
      return locations.join("\n");
    };
    void error.stack;
  } finally {
    Error.prepareStackTrace = original;
  }
  return locations;
}

export function debugTrace(thrown: unknown): string {
  const lines: string[] = [];
  const seen = new Set<Error>();
  let error = thrown;
  while (error instanceof Error && !seen.has(error) && seen.size < 8) {
    seen.add(error);
    const code = "code" in error && typeof error.code === "string" && errorCodes.has(error.code) ? ` (${error.code})` : "";
    lines.push(`[debug] ${seen.size === 1 ? "오류" : "원인"}: ${errorType(error)}${code}`, ...stackLocations(error));
    error = error.cause;
  }
  return lines.join("\n") || "[debug] 오류 유형을 확인할 수 없습니다.";
}
