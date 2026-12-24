const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

/** GitHub's heading slug of the rendered text: link destinations and emphasis marks dropped, code text kept. */
function slug(heading) {
  const plain = heading
    .split(/(`[^`]*`)/)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(/\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/g, "$1")
            .replace(/\*+/g, "")
            .replace(/(^|[^\p{L}\p{N}])_+|_+(?=[^\p{L}\p{N}]|$)/gu, "$1"),
    )
    .join("");
  return plain
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .replace(/ /g, "-");
}

/** The text of `text` outside fenced code blocks; inline code spans are removed unless `keepSpans`. */
function withoutCode(text, keepSpans = false) {
  let fence = null; // The open fence's character and length. Any indentation: fences inside list items.
  return text
    .split("\n")
    .map((line) => {
      const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim())
          fence = null;
        return "";
      }
      if (mark) {
        fence = mark[1];
        return "";
      }
      return keepSpans ? line : line.replace(/`[^`]*`/g, "");
    })
    .join("\n");
}

/** The anchors (slugs, repeats numbered) of the headings in `text`. */
function anchors(text) {
  const seen = new Map();
  const found = new Set();
  for (const line of withoutCode(text, true).split("\n")) {
    const heading = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!heading) continue;
    const base = slug(heading[1]);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    found.add(n ? `${base}-${n}` : base);
  }
  return found;
}

/** The destinations of the inline and reference-definition links in `text`, outside code, without `<>`. */
function linkTargets(text) {
  const code = withoutCode(text);
  const inline = code.matchAll(
    /!?\[[^\]]*\]\((<[^>]+>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\)/g,
  );
  const defined = code.matchAll(/^ {0,3}\[(?!\^)[^\]]+\]:\s*(<[^>]+>|\S+)/gm);
  return [...inline, ...defined].map((match) => match[1].replace(/^<|>$/g, ""));
}

/** The repository `path` a link path `rel` in `file` names (the root is `.`) and whether it ended in `/`; a leading `/` starts at the root; null if it leaves the repository. */
function resolveLink(file, rel) {
  const base = rel.startsWith("/") ? "" : path.posix.dirname(file);
  const resolved = path.posix.normalize(path.posix.join(base, rel.replace(/^\/+|\/$/g, "")));
  if (resolved === ".." || resolved.startsWith("../")) return null;
  return { path: resolved, slash: rel.endsWith("/") };
}

/** The problems in relative markdown links across `docs` (every listed `*.md`), and how many links it checked. */
function checkLinks({ docs, exists }) {
  const problems = [];
  let links = 0;
  for (const [file, text] of docs) {
    for (const target of linkTargets(text)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      links++;
      const [rel, anchor] = target.split("#");
      const link = rel ? resolveLink(file, rel) : { path: file, slash: false };
      const resolved = link?.path;
      if (!link) problems.push(`${file}: link ${target} leaves the repository; fix or remove it.`);
      else if (resolved !== "." && !exists.has(resolved))
        problems.push(
          `${file}: link ${target} points at ${resolved}, which does not exist; fix or remove it.`,
        );
      else if (
        link.slash &&
        resolved !== "." &&
        ![...exists].some((e) => e.startsWith(`${resolved}/`))
      )
        problems.push(
          `${file}: link ${target} ends in / but ${resolved} is a file; drop the slash.`,
        );
      else if (anchor && docs.has(resolved) && !anchors(docs.get(resolved)).has(anchor))
        problems.push(
          `${file}: link ${target} has no heading "#${anchor}" in ${resolved}; fix the anchor.`,
        );
    }
  }
  return { problems, links };
}

/** Markdown and paths present in the working tree, excluding ignored files. */
function load(root) {
  const listed = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter((file) => file && fs.existsSync(path.join(root, file)));
  const exists = new Set(listed);
  for (const file of listed)
    for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir))
      exists.add(dir);
  const docs = new Map(
    listed
      .filter((file) => file.endsWith(".md"))
      .map((file) => [file, fs.readFileSync(path.join(root, file), "utf8")]),
  );
  return { docs, exists };
}

const { problems, links } = checkLinks(load(path.join(__dirname, "..")));
if (problems.length) {
  console.error(`Docs check failed:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`Docs check passed: ${links} links.`);
