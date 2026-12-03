type Command = { jobId: number; text: string } | { jobId: null; text: "" };

export function jobCorrectionCommand(message: string, botUser: string): Command | undefined {
  let text = message.trim();
  const mention = /^<@([UW][A-Z0-9]+)(?:\|[^<>]+)?>\s*/u.exec(text);
  if (mention) {
    if (mention[1] !== botUser) return;
    text = text.slice(mention[0].length);
  }
  // Leave ordinary Korean sentences beginning with 정정 in the normal queue.
  if (!/^정정(?:$|\s+[#\d])/u.test(text)) return;
  const parts = /^정정\s+#?(\d+)\s+([\s\S]+)$/u.exec(text);
  const jobId = Number(parts?.[1]);
  if (!Number.isSafeInteger(jobId) || jobId < 1 || !parts?.[2]) return { jobId: null, text: "" };
  return { jobId, text: parts[2] };
}
