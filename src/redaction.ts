// The only credential definitions. Masking uses them to hide values before
// they are posted or stored; memory import (`safeSourceText`) rejects any text
// that masking would change or that assigns any value to a secret-like key.
const slackToken = /\b(?:xoxe\.)?(?:xox[a-z]|xapp)-[\w.-]+/gi;
const bearer = /\bBearer[ \t]+[a-z\d._~+/=-]+/gi;
const apiKey = /\b(?:sk-[\w-]{15,}|gh[pousr]_[\w]{16,}|github_pat_[\w]+|AKIA[A-Z0-9]{16}|AIza[\w-]{32,})/g;
const secretKey = String.raw`(?:\b|_)(?:password|passwd|passphrase|secret|api[_ -]?key|(?:access[_ -]?)?token)["']?`;

/** A secret-like key with any value, code included. Memory import refuses these. */
export const credentialAssignment = new RegExp(String.raw`${secretKey}\s*[:=]\s*["']?[^\s"']+`, "i");

// Group 1 keeps the key and separator; group 3 is a quoted value, group 4 an
// unquoted one. `==`, `===` and `=>` are comparisons and arrows, not values, and
// an unquoted value followed by `(` or `.` is a call or member access.
const assignment = new RegExp(String.raw`(${secretKey}\s*(?:=(?![=>])|:)\s*)(?:(["'])([^"'\n]+)\2|([^\s"'(),;{}\[\]<>]+)(?![\w.(]))`, "gi");
// An unquoted secret value is masked whatever it looks like. Only values that are
// plainly code stay: type and literal keywords, `await`/`new` before an
// expression, shell or template variables, and environment lookups.
const codeValue = /^(?:string|number|boolean|undefined|null|true|false|any|unknown|never|await|new|typeof|this)$|^\$|^(?:process\.env|import\.meta\.env|Bun\.env)\./u;

export function redactCredentials(text: string): string {
  return text
    .replace(slackToken, "[REDACTED]")
    .replace(bearer, "Bearer [REDACTED]")
    .replace(apiKey, "[REDACTED]")
    .replace(assignment, (match, key: string, quote: string | undefined, quoted: string | undefined, bare: string | undefined) => {
      if (quoted !== undefined) return `${key}${quote}[REDACTED]${quote}`;
      return bare !== undefined && !codeValue.test(bare) ? `${key}[REDACTED]` : match;
    });
}
