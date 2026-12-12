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
// unquoted one. `==`, `===` and `=>` are comparisons and arrows, not assignments.
const valuePattern = String.raw`(?:(["'])([^"'\n]+)\2|(\$\{[A-Za-z_]\w*\}|[^\s"',;{}\[\]<>]+))`;
const assignment = new RegExp(String.raw`(${secretKey}\s*(?:=(?![=>])|\??:)\s*)${valuePattern}`, "gi");
// `password: string = "..."`: the type stays, the initializer is checked like any assigned value.
const typedInitializer = new RegExp(String.raw`(${secretKey}\s*\??:\s*[^=;\n"'(){}]+?\s*=(?![=>])\s*)${valuePattern}`, "gi");

// An unquoted secret value is masked by default. It stays only when the
// surrounding text shows it is code, never because of its shape alone.
const declaration = /\b(?:const|let|var|readonly|private|public|protected|static)\s+[\w$]*$/;
const listOpening = /[({,;<]\s*[\w$]*$/;
const expression = /^(?:(?:await|new|typeof)$|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\(.*)?$)/;
const typeName = /^(?:string|number|boolean|bigint|symbol|object|undefined|null|any|unknown|never|typeof)$/;
const reference = /^(?:\$[A-Z_][A-Z0-9_]*|\$\{[A-Za-z_]\w*\}|(?:process\.env|import\.meta\.env|Bun\.env)\.[A-Za-z_]\w*)$/;

function isCode(separator: string, value: string, before: string, after: string): boolean {
  if (reference.test(value)) return true;
  const declared = declaration.test(before);
  if (separator.trimEnd().endsWith(":")) {
    // A type annotation: ended by `;`, `|` or an initializer, or inside a declaration or parameter/type list.
    if (!typeName.test(value)) return false;
    return /^\s*(?:[;|]|=(?![=>]))/.test(after) || declared ||
      (listOpening.test(before) && /^\s*[,)}>\]]/.test(after));
  }
  // `const token = readToken();` binds an expression; a literal secret in code would be quoted.
  return declared && expression.test(value);
}

function maskValue(match: string, key: string, quote: string | undefined, quoted: string | undefined,
  bare: string | undefined, offset: number, input: string): string {
  if (quoted !== undefined) return `${key}${quote}[REDACTED]${quote}`;
  if (bare === undefined) return match;
  const after = input.slice(offset + match.length);
  return isCode(key, bare, input.slice(Math.max(0, offset - 64), offset), after) ? match : `${key}[REDACTED]`;
}

export function redactCredentials(text: string): string {
  return text
    .replace(slackToken, "[REDACTED]")
    .replace(bearer, "Bearer [REDACTED]")
    .replace(apiKey, "[REDACTED]")
    .replace(typedInitializer, maskValue)
    .replace(assignment, maskValue);
}
