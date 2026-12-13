// The only credential definitions. Masking uses them to hide values before
// they are posted or stored; memory import (`safeSourceText`) rejects any text
// that masking would change or that assigns any value to a secret-like key.
const slackToken = /\b(?:xoxe\.)?(?:xox[a-z]|xapp)-[\w.-]+/gi;
const bearer = /\bBearer[ \t]+[a-z\d._~+/=-]+/gi;
const apiKey = /\b(?:sk-[\w-]{15,}|gh[pousr]_[\w]{16,}|github_pat_[\w]+|AKIA[A-Z0-9]{16}|AIza[\w-]{32,})/g;
const secretKey = String.raw`(?:\b|_)(?:password|passwd|passphrase|secret|api[_ -]?key|(?:access[_ -]?)?token)["']?`;

/** A secret-like key with any value, code included. Memory import refuses these. */
export const credentialAssignment = new RegExp(String.raw`${secretKey}\s*[:=]\s*["']?[^\s"']+`, "i");

const declarationPrefix = String.raw`\b(?:const|let|var|readonly|private|public|protected|static)\s+[\w$]*`;
const declaration = new RegExp(`${declarationPrefix}$`);
const typeKeyword = "string|number|boolean|bigint|symbol|object|undefined|null|any|unknown|never";
const typeAtom = String.raw`(?:typeof[ \t]+)?[$\w]+(?:\.[$\w]+)*(?:<[^=;:\r\n"'(){}]+>)?(?:\[\])*`;
const typeExpression = String.raw`[ \t]*${typeAtom}(?:[ \t]*[|&][ \t]*${typeAtom})*`;
const typedInitializer = String.raw`${typeExpression}[ \t]*=(?![=>])`;
const typedKey = String.raw`${secretKey}[ \t]*:`;
const declaredInitializer = String.raw`${typedKey}(?<=${declarationPrefix}${typedKey})${typedInitializer}`;
// A bare field or parameter has no declaration keyword. Require a separated
// equals or a quoted initializer so "password: abc=def" stays one secret.
const fieldInitializer = String.raw`${typeExpression}(?:[ \t]+=(?![=>])|=(?=[ \t]*["']))`;
const colonAssignment = String.raw`\?:(?:${typedInitializer})?|:(?:${fieldInitializer})?`;
// `==`, `===` and `=>` are comparisons and arrows, not assignments.
const assignmentPrefix = String.raw`(?:${declaredInitializer}|${secretKey}\s*(?:=(?![=>])|${colonAssignment}))`;
// After group 1 (the prefix), capture the opener, body and optional closer.
// A missing closer consumes through the line end, including a dangling backslash.
const valuePattern = String.raw`(?:(["'])((?:\\[^\r\n]|(?!\2)[^\\\r\n])*\\?)(?:(\2)|(?=[\r\n]|$))|(\$\{[A-Za-z_]\w*\}|[^\s"',;{}\[\]<>]+))`;
const assignment = new RegExp(String.raw`(${assignmentPrefix}\s*)${valuePattern}`, "gi");

// An unquoted secret value is masked by default. It stays only when the
// surrounding text shows it is code, never because of its shape alone.
const listOpening = /[({,;<]\s*[\w$]*$/;
const expression = /^(?:(?:await|new|typeof)$|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\(.*)?$)/;
const typeName = new RegExp(`^(?:${typeKeyword}|typeof)$`);
const reference = /^(?:\$[A-Z_][A-Z0-9_]*|\$\{[A-Za-z_]\w*\}|(?:process\.env|import\.meta\.env|Bun\.env)\.[A-Za-z_]\w*)$/;

function isCode(separator: string, value: string, before: string, after: string): boolean {
  if (reference.test(value)) return true;
  const declared = declaration.test(before);
  if (separator.trimEnd().endsWith(":")) {
    // A type annotation: ended by `;` or `|`, or inside a declaration or parameter/type list.
    if (!typeName.test(value)) return false;
    return /^\s*[;|]/.test(after) || declared ||
      (listOpening.test(before) && /^\s*[,)}>\]]/.test(after));
  }
  // `const token = readToken();` binds an expression; a literal secret in code would be quoted.
  return declared && expression.test(value);
}

function maskValue(match: string, key: string, quote: string | undefined, quoted: string | undefined,
  closer: string | undefined, bare: string | undefined, offset: number, input: string): string {
  if (quote !== undefined) return quoted ? `${key}${quote}[REDACTED]${closer ?? ""}` : match;
  if (bare === undefined) return match;
  const after = input.slice(offset + match.length);
  return isCode(key, bare, input.slice(Math.max(0, offset - 64), offset), after) ? match : `${key}[REDACTED]`;
}

export function redactCredentials(text: string): string {
  return text
    .replace(slackToken, "[REDACTED]")
    .replace(bearer, "Bearer [REDACTED]")
    .replace(apiKey, "[REDACTED]")
    .replace(assignment, maskValue);
}
