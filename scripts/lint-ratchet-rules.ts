import ts from "typescript";

export const rules = ["fixedWait", "hiddenFailure", "moduleMock", "disableComment"] as const;
export type Rule = (typeof rules)[number];
export type Counts = Readonly<Partial<Record<Rule, number>>>;

const disable = /^\s*(?:(?:eslint|oxlint|tslint|stylelint|deno-lint|lint-ratchet)[-:]\s*(?:disable|ignore)(?:-\w+)*\b|biome-ignore(?:-all|-start)?\b|@ts-(?:ignore|expect-error|nocheck)\b)/u;
const fixtureReason = /^\s*lint-ratchet: delay-fixture -- \S/u;
const failOpenReason = /^\s*lint-ratchet: fail-open -- \S/u;

function access(node: ts.Node): readonly [ts.Expression, string] | undefined {
  if (ts.isParenthesizedExpression(node)) return access(node.expression);
  if (ts.isPropertyAccessExpression(node)) return [node.expression, node.name.text];
  if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) {
    return [node.expression, node.argumentExpression.text];
  }
  return undefined;
}

function named(node: ts.Node | undefined, name: string): boolean {
  return node !== undefined && ts.isIdentifier(node) && node.text === name;
}

function member(node: ts.Node | undefined, object: string, key: string): boolean {
  const pair = node && access(node);
  return pair !== undefined && named(pair[0], object) && pair[1] === key;
}

function statements(node: ts.Statement): readonly ts.Statement[] {
  return ts.isBlock(node) ? node.statements : [node];
}

function nearbyReason(node: ts.Node, source: ts.SourceFile): boolean {
  const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
  return ts.getLeadingCommentRanges(source.text, node.getFullStart())?.some(range =>
    source.getLineAndCharacterOfPosition(range.end).line === line - 1 &&
    fixtureReason.test(source.text.slice(range.pos + 2, range.end)),
  ) ?? false;
}

function failOpenOn(line: number, source: ts.SourceFile): boolean {
  if (!source.fileName.startsWith("src/") || line < 0 || line >= source.getLineStarts().length) return false;
  return ts.getLeadingCommentRanges(source.text, Math.max((source.getLineStarts()[line] ?? 0) - 1, 0))?.some(range =>
    range.kind === ts.SyntaxKind.SingleLineCommentTrivia &&
    source.getLineAndCharacterOfPosition(range.pos).line === line &&
    failOpenReason.test(source.text.slice(range.pos + 2, range.end)),
  ) ?? false;
}

function clockRead(node: ts.Node): boolean {
  return ts.isCallExpression(node) && (member(node.expression, "Date", "now") ||
    member(node.expression, "performance", "now"));
}

function retryBound(node: ts.BinaryExpression, loop: ts.Node): boolean {
  const { left, right, operatorToken } = node;
  if (operatorToken.kind !== ts.SyntaxKind.LessThanToken) return false;
  if (clockRead(left) && (ts.isIdentifier(right) || ts.isPropertyAccessExpression(right))) return true;
  if (!ts.isForStatement(loop) || !ts.isIdentifier(left) || !ts.isNumericLiteral(right)) return false;
  const { initializer, incrementor } = loop;
  return initializer !== undefined && ts.isVariableDeclarationList(initializer) &&
    initializer.declarations.some(decl => named(decl.name, left.text) &&
      decl.initializer !== undefined && ts.isNumericLiteral(decl.initializer)) &&
    incrementor !== undefined && (ts.isPostfixUnaryExpression(incrementor) || ts.isPrefixUnaryExpression(incrementor)) &&
    incrementor.operator === ts.SyntaxKind.PlusPlusToken && named(incrementor.operand, left.text);
}

function usesClock(node: ts.Node): boolean {
  return clockRead(node) || ts.forEachChild(node, usesClock) === true;
}

function readiness(node: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node)) return readiness(node.expression);
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) return readiness(node.operand);
  if (ts.isBinaryExpression(node)) {
    const logical = node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken;
    // A clock comparison such as `Date.now() < deadline` is a bound, not a readiness check.
    return (logical || !usesClock(node)) && (readiness(node.left) || readiness(node.right));
  }
  return ts.isCallExpression(node) && !clockRead(node) || ts.isPropertyAccessExpression(node) ||
    ts.isIdentifier(node) && node.text !== "undefined";
}

function timedSignal(node: ts.Expression): boolean {
  if (!ts.isCallExpression(node)) return false;
  if (member(node.expression, "AbortSignal", "timeout")) return true;
  const [signals] = node.arguments;
  return member(node.expression, "AbortSignal", "any") && signals !== undefined &&
    ts.isArrayLiteralExpression(signals) && signals.elements.some(timedSignal);
}

// The aborted signal must be a const created with a timeout in the same function as the loop.
function timedAbort(statement: ts.Statement, loop: ts.Node): boolean {
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
  const pair = access(statement.expression.expression);
  if (pair?.[1] !== "throwIfAborted" || !ts.isIdentifier(pair[0])) return false;
  const name = pair[0].text;
  for (let node: ts.Node = loop.parent; ; node = node.parent) {
    if ((ts.isBlock(node) || ts.isSourceFile(node)) && node.statements.some(declared =>
      declared.pos < loop.pos && ts.isVariableStatement(declared) &&
      (declared.declarationList.flags & ts.NodeFlags.Const) !== 0 &&
      declared.declarationList.declarations.some(decl => named(decl.name, name) &&
        decl.initializer !== undefined && timedSignal(decl.initializer)))) return true;
    if (ts.isFunctionLike(node) || ts.isSourceFile(node)) return false;
  }
}

function boundedPolling(wait: ts.ExpressionStatement): boolean {
  const loop = ts.isBlock(wait.parent) ? wait.parent.parent : wait.parent;
  if (!ts.isWhileStatement(loop) && !ts.isDoStatement(loop) && !ts.isForStatement(loop)) return false;
  const condition = ts.isForStatement(loop) ? loop.condition : loop.expression;
  const guards = (node: ts.Expression): readonly ts.Expression[] => {
    if (ts.isParenthesizedExpression(node)) return guards(node.expression);
    return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      ? [...guards(node.left), ...guards(node.right)] : [node];
  };
  const terms = condition ? guards(condition) : [];
  const bound = terms.find(term => ts.isBinaryExpression(term) && retryBound(term, loop));
  const body = statements(loop.statement);
  const beforeWait = body.slice(0, body.indexOf(wait));
  const state = terms.some(term => term !== bound && readiness(term)) || beforeWait.some(statement =>
    ts.isIfStatement(statement) && readiness(statement.expression) &&
    statements(statement.thenStatement).some(exit => ts.isReturnStatement(exit) || ts.isBreakStatement(exit)),
  );
  return state && (bound !== undefined || beforeWait.some(statement => timedAbort(statement, loop)));
}

function delayFixture(wait: ts.ExpressionStatement, source: ts.SourceFile): boolean {
  if (!source.fileName.startsWith("test/") || !nearbyReason(wait, source) || !ts.isBlock(wait.parent)) return false;
  const callback = wait.parent.parent;
  return source.fileName.startsWith("test/fixtures/") ||
    (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) &&
    ts.isCallExpression(callback.parent) && named(callback.parent.expression, "server") &&
    wait.parent.statements.at(-1)?.kind === ts.SyntaxKind.ReturnStatement;
}

function emptyFallback(node: ts.Node): boolean {
  return named(node, "undefined") || node.kind === ts.SyntaxKind.NullKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword || ts.isStringLiteral(node) && node.text === "";
}

function swallowsFailure(block: ts.ConciseBody): boolean {
  if (!ts.isBlock(block)) return emptyFallback(block);
  const discards = (statement: ts.Statement): boolean =>
    ts.isContinueStatement(statement) || ts.isBlock(statement) && statement.statements.some(discards) ||
    ts.isReturnStatement(statement) && (statement.expression === undefined || emptyFallback(statement.expression));
  return block.statements.every(discards) || block.statements.some(statement =>
    ts.isIfStatement(statement) && (discards(statement.thenStatement) ||
      statement.elseStatement !== undefined && discards(statement.elseStatement)));
}

function promiseTimer(call: ts.CallExpression): boolean {
  const callback = call.arguments[0];
  for (let node: ts.Node = call.parent; node; node = node.parent) {
    if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) continue;
    return !!callback && ts.isNewExpression(node.parent) && named(node.parent.expression, "Promise") &&
      !!node.parameters[0] && ts.isIdentifier(node.parameters[0].name) && named(callback, node.parameters[0].name.text);
  }
  return false;
}

export function countViolations(path: string, text: string): Counts {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const counts: Partial<Record<Rule, number>> = {};
  const add = (rule: Rule) => { counts[rule] = (counts[rule] ?? 0) + 1; };
  const check = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node) && named(node.name, "argv") && ts.isArrayLiteralExpression(node.initializer)) {
      const [runtime, flag, program] = node.initializer.elements;
      if (member(runtime, "process", "execPath") && flag && ts.isStringLiteral(flag) && flag.text === "-e" &&
        program && ts.isStringLiteralLike(program) && /^\s*await\s+Bun\.sleep\(\s*[\d_]+\s*\)\s*;?\s*$/u.test(program.text) &&
        !(path.startsWith("test/") && nearbyReason(node, source))) add("fixedWait");
    }
    const pair = access(node);
    if (pair && (named(pair[0], "test") || named(pair[0], "it") || named(pair[0], "describe")) &&
      (pair[1] === "skip" || pair[1] === "only" || pair[1] === "todo")) add("hiddenFailure");
    if (ts.isCatchClause(node) && swallowsFailure(node.block) &&
      !failOpenOn(source.getLineAndCharacterOfPosition(node.block.getStart(source)).line + 1, source)) add("hiddenFailure");
    if (!ts.isCallExpression(node)) return;
    const callee = node.expression;
    if (member(callee, "mock", "module") || member(callee, "vi", "mock") || member(callee, "jest", "mock")) add("moduleMock");
    const callback = node.arguments[0];
    if (access(callee)?.[1] === "catch" && callback &&
      (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && swallowsFailure(callback.body) &&
      !failOpenOn(source.getLineAndCharacterOfPosition(callee.getEnd()).line - 1, source)) add("hiddenFailure");
    if ((named(callee, "test") || named(callee, "it") || named(callee, "describe") || named(access(callee)?.[0], "test")) &&
      node.arguments.some(arg => ts.isObjectLiteralExpression(arg) && arg.properties.some(prop =>
        ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
        prop.name.text === "retry" && !(ts.isNumericLiteral(prop.initializer) && Number(prop.initializer.text) === 0),
      ))) add("hiddenFailure");
    if (!member(callee, "Bun", "sleep") && !member(callee, "Bun", "sleepSync") &&
      !named(callee, "sleep") && !(named(callee, "setTimeout") &&
        (ts.isAwaitExpression(node.parent) || promiseTimer(node)))) return;
    const expression = ts.isAwaitExpression(node.parent) ? node.parent : node;
    const wait = expression.parent;
    const delay = node.arguments[0];
    if (ts.isExpressionStatement(wait) && delay && ts.isNumericLiteral(delay) &&
      (delayFixture(wait, source) || (Number(delay.text) <= 50 && boundedPolling(wait)))) return;
    add("fixedWait");
  };
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false);
  const visit = (node: ts.Node) => {
    if (ts.isJSDoc(node)) return;
    check(node);
    const children = node.getChildren(source);
    if (children.length > 0) {
      for (const child of children) visit(child);
      return;
    }
    const start = node.getFullStart();
    const width = node.getStart(source) - start;
    if (width <= 0) return;
    scanner.setText(text, start, width);
    for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
      if (kind === ts.SyntaxKind.SingleLineCommentTrivia || kind === ts.SyntaxKind.MultiLineCommentTrivia) {
        for (const line of scanner.getTokenText().slice(2).split(/\r?\n/u)) {
          if (disable.test(line.replace(/^\s*\*/u, ""))) add("disableComment");
        }
      }
    }
  };
  visit(source);
  return counts;
}
