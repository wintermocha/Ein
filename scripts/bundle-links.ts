// Rewrites or checks the relative links of the documents that scripts/package.sh copies into a release bundle.
//   rewrite <bundle> <commit>: a link to a shipped file points at its path inside the bundle, and a link to a
//     source file that is not shipped points at that file in the released commit on GitHub.
//   check <bundle> <commit>: every local link resolves to a bundled file and anchor, and every repository
//     source link names the released commit.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";

const [mode, bundle, commit] = process.argv.slice(2);
if ((mode !== "rewrite" && mode !== "check") || !bundle || !commit || !/^[0-9a-f]{40}$/.test(commit))
  throw new Error("usage: bun scripts/bundle-links.ts rewrite|check <bundle> <40-hex commit>");
const repo = join(import.meta.dir, "..");
const sourceUrl = "https://github.com/wintermocha/Ein/blob/";
// package.sh ships these source folders under another path; every other document keeps its source path.
const moved = [["examples/herdr-voice/", "share/herdr-voice/"], ["sniffer/adapters/", "adapters/"]] as const;
const toBundle = (path: string) => {
  for (const [source, shipped] of moved) if (path.startsWith(source)) return shipped + path.slice(source.length);
  return path;
};
const toSource = (path: string) => {
  for (const [source, shipped] of moved) if (path.startsWith(shipped)) return source + path.slice(shipped.length);
  return path;
};

function documents(dir = ""): string[] {
  return readdirSync(join(bundle!, dir), { withFileTypes: true }).flatMap(entry => {
    const path = posix.join(dir, entry.name);
    if (entry.isDirectory()) return path === "licenses" ? [] : documents(path);
    return /\.(md|html)$/.test(entry.name) ? [path] : [];
  });
}

function outsideFences(text: string, visit: (line: string) => string): string {
  let fence: string | undefined;
  return text.split("\n").map(line => {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      return line;
    }
    if (marker) {
      fence = marker;
      return line;
    }
    return visit(line);
  }).join("\n");
}

// An HTML attribute value may be double-quoted, single-quoted or unquoted, with spaces around "=".
const htmlAttribute = (names: string) =>
  new RegExp(`(?<=\\s)((?:${names})\\s*=\\s*)(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, "gi");
const attribute = htmlAttribute("href|src");
function mapLinks(document: string, text: string, map: (target: string) => string): string {
  const replace = (_: string, lead: string, target: string) => lead + map(target);
  const replaceAttribute = (_: string, lead: string, double?: string, single?: string, bare?: string) =>
    double !== undefined ? `${lead}"${map(double)}"` : single !== undefined ? `${lead}'${map(single)}'` : lead + map(bare ?? "");
  if (document.endsWith(".html")) return text.replace(attribute, replaceAttribute);
  return outsideFences(text, line => line.replace(/^(\s{0,3}\[[^\]]+\]:\s*<?)([^\s>]+)/, replace)
    .split(/(`+[^`]*`+)/).map((part, index) => index % 2 ? part
      : part.replace(/(\]\(\s*<?)([^)\s>]+)/g, replace).replace(attribute, replaceAttribute)).join(""));
}

const isLocal = (target: string) => !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target);
const escapes = (path: string) => path === ".." || path.startsWith("../");
const splitAnchor = (target: string): [string, string] => {
  const index = target.indexOf("#");
  return index < 0 ? [target, ""] : [target.slice(0, index), target.slice(index)];
};

function rewrite(document: string, target: string): string {
  const [path, anchor] = splitAnchor(target);
  if (!isLocal(target) || !path) return target;
  const source = toSource(document);
  const linked = posix.normalize(posix.join(posix.dirname(source), decodeURI(path)));
  if (escapes(linked) || !existsSync(join(repo, linked))) throw new Error(`${source}: broken link ${target}`);
  const shipped = toBundle(linked);
  if (!existsSync(join(bundle!, shipped))) return `${sourceUrl}${commit}/${encodeURI(linked)}${anchor}`;
  const relative = posix.relative(posix.dirname(document), shipped) || posix.basename(shipped);
  return relative === decodeURI(path) ? target : encodeURI(relative) + anchor;
}

const anchorCache = new Map<string, Set<string>>();
function anchors(file: string): Set<string> {
  const cached = anchorCache.get(file);
  if (cached) return cached;
  const text = statSync(join(bundle!, file)).isFile() ? readFileSync(join(bundle!, file), "utf8") : "";
  const found = new Set([...text.matchAll(htmlAttribute("id|name"))]
    .map(match => match[2] ?? match[3] ?? match[4] ?? "").filter(Boolean));
  if (file.endsWith(".md")) {
    // GitHub heading slugs: rendered text, lowercased, punctuation dropped, spaces as hyphens, repeats numbered.
    const seen = new Map<string, number>();
    outsideFences(text, line => {
      const heading = /^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(line)?.[1];
      if (heading !== undefined) {
        const slug = heading.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/<[^>]+>/g, "").toLowerCase()
          .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replace(/ /g, "-");
        const count = seen.get(slug) ?? 0;
        seen.set(slug, count + 1);
        found.add(count ? `${slug}-${count}` : slug);
      }
      return line;
    });
  }
  anchorCache.set(file, found);
  return found;
}

function check(document: string, target: string, problems: string[]): string {
  if (!isLocal(target)) {
    const ref = /^https:\/\/github\.com\/wintermocha\/Ein\/blob\/([^/]+)\//.exec(target)?.[1];
    if (ref !== undefined && ref !== commit) problems.push(`${document}: ${target} is not the released commit`);
    return target;
  }
  const [path, anchor] = splitAnchor(target);
  const file = path ? posix.normalize(posix.join(posix.dirname(document), decodeURI(path))) : document;
  if (escapes(file) || !existsSync(join(bundle!, file))) problems.push(`${document}: missing ${target}`);
  else if (anchor && !anchors(file).has(decodeURIComponent(anchor.slice(1)))) problems.push(`${document}: missing anchor ${target}`);
  return target;
}

const problems: string[] = [];
for (const document of documents()) {
  const path = join(bundle, document);
  const text = readFileSync(path, "utf8");
  if (mode === "rewrite") {
    const next = mapLinks(document, text, target => rewrite(document, target));
    if (next !== text) writeFileSync(path, next);
  } else mapLinks(document, text, target => check(document, target, problems));
}
if (problems.length) throw new Error(`Broken bundle links:\n${problems.join("\n")}`);
