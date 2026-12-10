// The only credential definition: memory import (`safeSourceText`) rejects any text
// that `redactCredentials` would change, so both paths stay in sync.
const slackToken = /\b(?:xoxe\.)?(?:xox[a-z]|xapp)-[\w.-]+/gi;
const bearer = /\bBearer[ \t]+[a-z\d._~+/=-]+/gi;
const apiKey = /\b(?:sk-[\w-]{15,}|gh[pousr]_[\w]{16,}|github_pat_[\w]+|AKIA[A-Z0-9]{16}|AIza[\w-]{32,})/g;
// Group 1 keeps the key name so only the value is masked.
const assignment = /((?:\b|_)(?:password|passwd|passphrase|secret|api[_ -]?key|(?:access[_ -]?)?token)["']?\s*[:=]\s*["']?)[^\s"']+/gi;

export function redactCredentials(text: string): string {
  return text
    .replace(slackToken, "[REDACTED]")
    .replace(bearer, "Bearer [REDACTED]")
    .replace(apiKey, "[REDACTED]")
    .replace(assignment, "$1[REDACTED]");
}
