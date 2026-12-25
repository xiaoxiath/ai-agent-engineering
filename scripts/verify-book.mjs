#!/usr/bin/env node
/**
 * Zero-dependency publication QA verifier for 《AI Agent 工程（第 2 版 / 2026）》.
 *
 * Enforces eight invariants in both local development and GitHub Actions CI:
 * 1. Exactly 30 verbatim TypeScript excerpts (`// ... (Lxx–Lyy)`) match source files byte-for-byte.
 * 2. Every relative Markdown link and image link resolves to an existing file on disk.
 * 3. Every inline prose line-range reference (`[file.ts](...) Lxx–Lyy`) stays within file bounds.
 * 4. All 46 bespoke SVG diagrams pass strict XML tag-stack well-formedness & >=10px legibility checks.
 * 5. Every chapter end-of-chapter reference URL is mirrored 1:1 in Appendix B.
 * 6. Rendered prose across all 20 book sections contains zero stray raw `**` emphasis artifacts.
 * 7. Cross-file test count metrics stay synchronized with live `code-examples/tests/*.test.ts`.
 * 8. Full-text search indexing preserves underscored technical identifiers (`allowed_principals`, etc.).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeBookStats,
  computeEnBookStats,
  createRenderContext,
  EN_BOOK_MANIFEST,
  extractSectionSearchChunks,
  loadBookSections,
  loadEnBookSections,
  renderInline,
  renderMarkdown,
} from "./book-core.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXPECTED_EXCERPT_COUNT = 30;

function walkFiles(dir, predicate, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
      walkFiles(abs, predicate, out);
    } else if (predicate(abs)) {
      out.push(abs);
    }
  }
  return out;
}

/**
 * Strict XML well-formedness tag-stack verifier for SVG files (zero external dependencies).
 * Catches mismatched closing tags, unclosed elements, stray `<` in text, or broken root envelopes.
 */
function validateSvgXml(raw, relPath) {
  const cleaned = raw
    .replace(/<\?xml[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE[\s\S]*?>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");

  const stack = [];
  const tagRe = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^<>]*?)?)(\/?)>/g;
  let rootSeen = false;
  let lastEnd = 0;

  for (const m of cleaned.matchAll(tagRe)) {
    const between = cleaned.slice(lastEnd, m.index);
    if (between.includes("<") || between.includes(">")) {
      return `Unescaped angle bracket outside tag in ${relPath}`;
    }
    if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(between)) {
      return `Unescaped '&' in XML text node in ${relPath}`;
    }
    lastEnd = m.index + m[0].length;

    const isClose = m[1] === "/";
    const tagName = m[2];
    const attrs = m[3] ?? "";
    const isSelfClose = m[4] === "/";
    if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(attrs)) {
      return `Unescaped '&' in XML attribute of <${tagName}> in ${relPath}`;
    }

    if (isClose && isSelfClose) {
      return `Malformed tag </${tagName}/> in ${relPath}`;
    }
    if (!isClose) {
      if (stack.length === 0) {
        if (rootSeen) return `Multiple root elements in ${relPath}`;
        if (tagName !== "svg") return `Root element must be <svg>, found <${tagName}> in ${relPath}`;
        rootSeen = true;
      }
      // Verify attribute quotes are balanced
      const dq = (attrs.match(/"/g) ?? []).length;
      if (dq % 2 !== 0) return `Unbalanced double-quotes in <${tagName}> in ${relPath}`;
      if (!isSelfClose) stack.push(tagName);
    } else {
      const top = stack.pop();
      if (top !== tagName) {
        return `Mismatched XML closing tag </${tagName}> (expected </${top ?? "EOF"}>) in ${relPath}`;
      }
    }
  }

  const trailing = cleaned.slice(lastEnd);
  if (trailing.includes("<") || trailing.includes(">")) {
    return `Unescaped trailing angle bracket in ${relPath}`;
  }
  if (!rootSeen) return `Missing <svg> root element in ${relPath}`;
  if (stack.length > 0) return `Unclosed XML tag(s) [${stack.join(", ")}] in ${relPath}`;
  return null;
}

const chapterFiles = walkFiles(path.join(ROOT, "chapters"), (p) => p.endsWith(".md")).sort();
const appendixFiles = walkFiles(path.join(ROOT, "appendix"), (p) => p.endsWith(".md")).sort();
const docFiles = [
  path.join(ROOT, "README.md"),
  path.join(ROOT, "PREFACE.md"),
  path.join(ROOT, "SUMMARY.md"),
  path.join(ROOT, "CONTRIBUTING.md"),
  path.join(ROOT, "code-examples/README.md"),
  ...chapterFiles,
  ...appendixFiles,
].filter((p) => existsSync(p));

const errors = [];

// 1. Verbatim TypeScript excerpts (exact count + exact lines + byte-for-byte body)
let excerptsTotal = 0;
let excerptsPassed = 0;
const tsFenceRe = /```ts\r?\n([\s\S]*?)\r?\n```/g;

for (const mdPath of docFiles) {
  const text = readFileSync(mdPath, "utf8");
  let match;
  while ((match = tsFenceRe.exec(text)) !== null) {
    const lines = match[1].split(/\r?\n/);
    const first = lines[0] ?? "";
    const hm = /([A-Za-z0-9_./-]+\.ts)\s*\(L(\d+)[–-]L(\d+)\)/.exec(first);
    if (!hm) continue;
    excerptsTotal++;
    const relSrc = hm[1];
    const start = Number(hm[2]);
    const end = Number(hm[3]);
    const absSrc = path.join(ROOT, relSrc);
    if (!existsSync(absSrc)) {
      errors.push(`[EXCERPT] Missing source file ${relSrc} cited in ${path.relative(ROOT, mdPath)}`);
      continue;
    }
    const srcLines = readFileSync(absSrc, "utf8").split(/\r?\n/);
    const actual = srcLines.slice(start - 1, end).join("\n");
    const expected = lines.slice(1).join("\n");
    if (actual === expected) {
      excerptsPassed++;
    } else {
      errors.push(
        `[EXCERPT] Mismatch in ${path.relative(ROOT, mdPath)} -> ${relSrc} (L${start}–L${end})`
      );
    }
  }
}

if (excerptsTotal !== EXPECTED_EXCERPT_COUNT) {
  errors.push(
    `[EXCERPT] Expected exactly ${EXPECTED_EXCERPT_COUNT} verbatim TS excerpts, found ${excerptsTotal}`
  );
}

// 2. Relative Markdown links & images
let linksChecked = 0;
const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;

for (const mdPath of docFiles) {
  const cleaned = readFileSync(mdPath, "utf8").replace(/```[\s\S]*?```/g, "");
  let match;
  while ((match = linkRe.exec(cleaned)) !== null) {
    const rawHref = match[1].trim();
    if (/^(https?:\/\/|mailto:|#)/.test(rawHref)) continue;
    const filePart = rawHref.split("#")[0];
    if (!filePart) continue;
    linksChecked++;
    const resolved = path.resolve(path.dirname(mdPath), filePart);
    if (!existsSync(resolved)) {
      errors.push(`[LINK] Broken link in ${path.relative(ROOT, mdPath)}: ${rawHref}`);
    }
  }
}

// 3. Inline prose Lxx–Lyy line-range bounds
let lineRefsChecked = 0;
const lineRefRe = /\[([A-Za-z0-9_.-]+\.(?:ts|sql|yml|sh))\]\(([^)]+)\)[^。\n]{0,25}?L(\d+)(?:[–-]L(\d+))?/g;

for (const mdPath of docFiles) {
  const text = readFileSync(mdPath, "utf8");
  let match;
  while ((match = lineRefRe.exec(text)) !== null) {
    const targetHref = match[2].split("#")[0];
    if (/^https?:\/\//.test(targetHref)) continue;
    const resolved = path.resolve(path.dirname(mdPath), targetHref);
    if (!existsSync(resolved) || statSync(resolved).isDirectory()) continue;
    const maxLine = readFileSync(resolved, "utf8").replace(/\r?\n$/, "").split(/\r?\n/).length;
    const start = Number(match[3]);
    const end = match[4] ? Number(match[4]) : start;
    lineRefsChecked++;
    if (start < 1 || end > maxLine || start > end) {
      errors.push(
        `[LINE_REF] Out of bounds in ${path.relative(ROOT, mdPath)}: ${match[1]} L${start}–L${end} (max ${maxLine})`
      );
    }
  }
}

// 4. SVG diagram strict XML well-formedness & legibility floor (all 46 bespoke SVGs)
const svgDir = path.join(ROOT, "assets/diagrams");
const svgFiles = walkFiles(svgDir, (p) => p.endsWith(".svg")).sort();
if (svgFiles.length !== 46) {
  errors.push(`[SVG] Expected 46 diagrams in assets/diagrams/, found ${svgFiles.length}`);
}
let svgMinFontObserved = Infinity;
for (const svgPath of svgFiles) {
  const relPath = path.relative(ROOT, svgPath);
  const raw = readFileSync(svgPath, "utf8").trim();
  if (!/viewBox="[^"]+"/.test(raw)) {
    errors.push(`[SVG] Missing viewBox in ${relPath}`);
  }
  const xmlErr = validateSvgXml(raw, relPath);
  if (xmlErr) {
    errors.push(`[SVG] ${xmlErr}`);
  }
  for (const m of raw.matchAll(/font-size="([\d.]+)"/g)) {
    const px = Number(m[1]);
    if (px < svgMinFontObserved) svgMinFontObserved = px;
    if (px < 10) {
      errors.push(`[SVG] Font size ${px}px below 10px readability floor in ${relPath}`);
    }
  }
}

// 5. Chapter references -> Appendix B 1:1 URL parity & continuous numbering
const appBPath = path.join(ROOT, "appendix/appendix-b-references.md");
const appBText = readFileSync(appBPath, "utf8");
const appBNums = [...appBText.matchAll(/^(\d+)\.\s+\*\*/gm)].map((m) => Number(m[1]));
for (let idx = 0; idx < appBNums.length; idx++) {
  if (appBNums[idx] !== idx + 1) {
    errors.push(
      `[REF] Appendix B numbering discontinuity at entry #${idx + 1}: found ${appBNums[idx]}`
    );
    break;
  }
}
const urlRe = /https?:\/\/[^\s)>`"'，。；]+/g;
const appBUrls = new Set([...appBText.matchAll(urlRe)].map((m) => m[0].replace(/[.,;]+$/, "")));

let chapterRefsChecked = 0;
for (const chPath of chapterFiles) {
  const text = readFileSync(chPath, "utf8");
  const parts = text.split("## 本章参考与出处");
  if (parts.length < 2) {
    errors.push(`[REF] Missing '## 本章参考与出处' in ${path.relative(ROOT, chPath)}`);
    continue;
  }
  const refSection = parts[parts.length - 1];
  for (const m of refSection.matchAll(urlRe)) {
    const url = m[0].replace(/[.,;]+$/, "");
    chapterRefsChecked++;
    if (!appBUrls.has(url)) {
      errors.push(`[REF] URL in ${path.relative(ROOT, chPath)} missing from Appendix B: ${url}`);
    }
  }
}

// 6. Rendered prose integrity: zero stray `**`, code-inside-link preservation, and search anchor parity
const sections = loadBookSections();
const allSearchChunks = [];
const probeCtx = createRenderContext({ preferPrintCidFonts: false });
const probeHtml = renderInline("[`name`](foo.md)", path.join(ROOT, "README.md"), probeCtx);
if (!probeHtml.includes("<code>name</code>")) {
  errors.push(`[RENDER] Code-inside-link regression: rendered "${probeHtml}"`);
}
for (const sec of sections) {
  const ctx = createRenderContext({ preferPrintCidFonts: false });
  const rendered = renderMarkdown(sec.md, sec.absPath, ctx);
  const proseOnly = rendered
    .replace(/<pre\b[\s\S]*?<\/pre>/g, "")
    .replace(/<code\b[\s\S]*?<\/code>/g, "")
    .replace(/<svg\b[\s\S]*?<\/svg>/g, "");
  if (proseOnly.includes("**")) {
    errors.push(`[RENDER] Stray raw '**' emphasis artifact found in rendered ${sec.file}`);
  }
  const prosePlain = proseOnly.replace(/<[^>]+>/g, " ");
  const rawLatexHits = prosePlain.match(/\\(?:[A-Za-z]+|[,;!:])/g);
  if (rawLatexHits) {
    errors.push(
      `[RENDER] Unrendered LaTeX command(s) ${[...new Set(rawLatexHits)].join(", ")} in rendered ${sec.file}`
    );
  }
  if (prosePlain.includes("$$")) {
    errors.push(`[RENDER] Stray raw '$$' math delimiter found in rendered ${sec.file}`);
  }
  const secChunks = extractSectionSearchChunks(sec);
  for (const ch of secChunks) {
    if (ch.hash && !rendered.includes(`id="${ch.hash.slice(1)}"`)) {
      errors.push(`[SEARCH] Search anchor ${ch.slug}/${ch.hash} missing from rendered HTML of ${sec.file}`);
    }
  }
  allSearchChunks.push(...secChunks);
}

const searchCorpus = allSearchChunks.map((c) => c.body).join(" ").toLowerCase();
for (const ident of ["allowedprincipals", "lease_epoch", "read_file", "openai_api_key"]) {
  if (!searchCorpus.includes(ident)) {
    errors.push(`[SEARCH] Expected technical identifier "${ident}" missing from search index`);
  }
}

// 7. Cross-file metric consistency: whenever a doc states an explicit `NN 项` test count, it must match live tests.
const stats = computeBookStats();
const metricDocs = [
  "README.md",
  "PREFACE.md",
  "SUMMARY.md",
  "code-examples/README.md",
  "appendix/appendix-a-reference-harness.md",
];
for (const rel of metricDocs) {
  const text = readFileSync(path.join(ROOT, rel), "utf8");
  const explicitCounts = [...text.matchAll(/\b(\d+)\s*项(?:自动化|单元|离线可复现|全量)?测试/g)];
  for (const m of explicitCounts) {
    if (Number(m[1]) !== stats.testCount) {
      errors.push(
        `[METRICS] ${rel} states "${m[0]}" but live code-examples/tests has ${stats.testCount} tests`
      );
    }
  }
  const ratioCounts = [...text.matchAll(/\b(\d+)\/\1\s*测试(?:通过)?/g)];
  for (const m of ratioCounts) {
    if (Number(m[1]) !== stats.testCount) {
      errors.push(
        `[METRICS] ${rel} states "${m[0]}" but live code-examples/tests has ${stats.testCount} tests`
      );
    }
  }
}

// 9. English Concise Edition QA (all 19 Markdown files + 12 bespoke English SVGs)
const enSections = loadEnBookSections();
let enLinksChecked = 0;
let enSearchChunkCount = 0;
const enSvgDir = path.join(ROOT, "assets/diagrams-en");
const enSvgFiles = walkFiles(enSvgDir, (p) => p.endsWith(".svg")).sort();
if (enSvgFiles.length !== 12) {
  errors.push(`[EN-SVG] Expected 12 English diagrams in assets/diagrams-en/, found ${enSvgFiles.length}`);
}
let enSvgMinFont = Infinity;
for (const svgPath of enSvgFiles) {
  const relPath = path.relative(ROOT, svgPath);
  const raw = readFileSync(svgPath, "utf8").trim();
  if (!/viewBox="[^"]+"/.test(raw)) {
    errors.push(`[EN-SVG] Missing viewBox in ${relPath}`);
  }
  const xmlErr = validateSvgXml(raw, relPath);
  if (xmlErr) {
    errors.push(`[EN-SVG] ${xmlErr}`);
  }
  if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(raw)) {
    errors.push(`[EN-SVG] Stray CJK character or punctuation found in ${relPath}`);
  }
  if (raw.includes("<feDropShadow") || raw.includes("<filter")) {
    errors.push(`[EN-SVG] Filter/feDropShadow found in ${relPath} (causes PDF rasterization)`);
  }
  for (const m of raw.matchAll(/font-size="([\d.]+)"/g)) {
    const px = Number(m[1]);
    if (px < enSvgMinFont) enSvgMinFont = px;
    if (px < 10) {
      errors.push(`[EN-SVG] Font size ${px}px below 10px floor in ${relPath}`);
    }
  }
}

const enDocPaths = [path.join(ROOT, "README.en.md"), ...EN_BOOK_MANIFEST.map((item) => path.join(ROOT, item.file))];
for (const mdPath of enDocPaths) {
  if (!existsSync(mdPath)) {
    errors.push(`[EN] Missing English file: ${path.relative(ROOT, mdPath)}`);
    continue;
  }
  const raw = readFileSync(mdPath, "utf8");
  const isReadmeEn = path.basename(mdPath) === "README.en.md";
  if (!isReadmeEn && /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(raw)) {
    errors.push(`[EN] Stray CJK character or punctuation found in ${path.relative(ROOT, mdPath)}`);
  }
  const cleaned = raw.replace(/```[\s\S]*?```/g, "");
  for (const match of cleaned.matchAll(linkRe)) {
    const rawHref = match[1].trim();
    if (/^(https?:\/\/|mailto:|#)/.test(rawHref)) continue;
    const filePart = rawHref.split("#")[0];
    if (!filePart) continue;
    enLinksChecked++;
    const resolved = path.resolve(path.dirname(mdPath), filePart);
    if (!existsSync(resolved)) {
      errors.push(`[EN-LINK] Broken link in ${path.relative(ROOT, mdPath)}: ${rawHref}`);
    }
  }
}

for (const sec of enSections) {
  const ctx = createRenderContext({ preferPrintCidFonts: false });
  const rendered = renderMarkdown(sec.md, sec.absPath, ctx);
  const proseOnly = rendered
    .replace(/<pre\b[\s\S]*?<\/pre>/g, "")
    .replace(/<code\b[\s\S]*?<\/code>/g, "")
    .replace(/<svg\b[\s\S]*?<\/svg>/g, "");
  if (proseOnly.includes("**")) {
    errors.push(`[EN-RENDER] Stray raw '**' emphasis artifact found in rendered ${sec.file}`);
  }
  const enProsePlain = proseOnly.replace(/<[^>]+>/g, " ");
  const enLatexHits = enProsePlain.match(/\\(?:[A-Za-z]+|[,;!:])/g);
  if (enLatexHits) {
    errors.push(
      `[EN-RENDER] Unrendered LaTeX command(s) ${[...new Set(enLatexHits)].join(", ")} in rendered ${sec.file}`
    );
  }
  if (enProsePlain.includes("$$")) {
    errors.push(`[EN-RENDER] Stray raw '$$' math delimiter found in rendered ${sec.file}`);
  }
  const secChunks = extractSectionSearchChunks(sec);
  for (const ch of secChunks) {
    if (ch.hash && !rendered.includes(`id="${ch.hash.slice(1)}"`)) {
      errors.push(`[EN-SEARCH] Search anchor en/${ch.slug}/${ch.hash} missing from rendered HTML of ${sec.file}`);
    }
  }
  enSearchChunkCount += secChunks.length;
}
const enStats = computeEnBookStats();

if (errors.length > 0) {
  console.error(`Book QA verification FAILED with ${errors.length} error(s):`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

console.log(
  [
    "Book QA verification PASSED:",
    `  - Verbatim TS excerpts: ${excerptsPassed}/${excerptsTotal}`,
    `  - Relative links: ${linksChecked} zh + ${enLinksChecked} en checked (0 broken)`,
    `  - Inline line anchors: ${lineRefsChecked} checked (0 out-of-bounds)`,
    `  - Bespoke SVG diagrams: ${svgFiles.length}/46 zh (min ${svgMinFontObserved}px) + ${enSvgFiles.length}/12 en (min ${enSvgMinFont}px) valid strict XML`,
    `  - Chapter -> Appendix B reference parity: ${chapterRefsChecked} URLs matched 1:1 (${appBNums.length} sequential entries)`,
    `  - Rendered prose emphasis & search index: 0 stray '**', ${allSearchChunks.length} zh + ${enSearchChunkCount} en doc subsections (+ 3 labs in site index)`,
    `  - Live book metrics synced: ${stats.chapterCount} chapters (${stats.hanziWanLabel} zh / ${enStats.enWordsLabel} en), ${stats.testCount} tests, ${stats.tsLines} TS LOC, ${stats.refCount} refs`,
  ].join("\n")
);
