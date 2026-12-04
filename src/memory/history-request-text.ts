import { userText } from "./sources";

export function requestText(value: unknown) {
  if (typeof value === "string" && userText(value)) return value;
}

export function requestParts(parts: readonly string[]) {
  // Some clients split a single text span across blocks. Apply the input
  // filter to both spellings before emitting any part of that request.
  if (parts.length > 1 && !userText(parts.join(""))) return;
  return requestText(parts.join("\n"));
}
