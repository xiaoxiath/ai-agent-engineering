#!/usr/bin/env node
/**
 * Zero-dependency publication HTML + vector PDF builder for 《AI Agent 工程（第 2 版 / 2026）》.
 *
 * Outputs:
 *   - dist/ai-agent-engineering-v2.html  (standalone single-file offline HTML with 42 inline vector SVGs)
 *   - dist/ai-agent-engineering-v2.pdf   (vector PDF via local Chrome/Chromium headless)
 *
 * Usage:
 *   node scripts/build-book.mjs                # builds both HTML and PDF (when Chrome/Chromium is available)
 *   node scripts/build-book.mjs --html-only    # builds standalone HTML only
 *   node scripts/build-book.mjs --out-dir dist # custom output directory
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const BOOK_MANIFEST = [
  { kind: "front", part: null, file: "PREFACE.md" },
  { kind: "chapter", part: "第一部分：第一性原理与 Harness 范式", file: "chapters/part-01-foundations/ch01-model-plus-harness.md" },
  { kind: "chapter", part: "第一部分：第一性原理与 Harness 范式", file: "chapters/part-01-foundations/ch02-minimal-agent-loop.md" },
  { kind: "chapter", part: "第二部分：上下文、工具、记忆与执行沙箱", file: "chapters/part-02-context-tools-execution/ch03-context-and-kv-cache.md" },
  { kind: "chapter", part: "第二部分：上下文、工具、记忆与执行沙箱", file: "chapters/part-02-context-tools-execution/ch04-tools-aci-and-skills.md" },
  { kind: "chapter", part: "第二部分：上下文、工具、记忆与执行沙箱", file: "chapters/part-02-context-tools-execution/ch05-memory-and-filesystem.md" },
  { kind: "chapter", part: "第二部分：上下文、工具、记忆与执行沙箱", file: "chapters/part-02-context-tools-execution/ch06-sandbox-and-isolation.md" },
  { kind: "chapter", part: "第三部分：编排、控制面与持久执行", file: "chapters/part-03-orchestration-runtime/ch07-multi-agent-and-worktrees.md" },
  { kind: "chapter", part: "第三部分：编排、控制面与持久执行", file: "chapters/part-03-orchestration-runtime/ch08-control-plane-and-durability.md" },
  { kind: "chapter", part: "第四部分：安全、信任与最小代理权", file: "chapters/part-04-security-trust/ch09-security-and-least-agency.md" },
  { kind: "chapter", part: "第五部分：评估、观测与生产基础设施平台", file: "chapters/part-05-eval-observability/ch10-evals-and-benchmarks.md" },
  { kind: "chapter", part: "第五部分：评估、观测与生产基础设施平台", file: "chapters/part-05-eval-observability/ch11-observability-and-economics.md" },
  { kind: "chapter", part: "第五部分：评估、观测与生产基础设施平台", file: "chapters/part-05-eval-observability/ch12-production-platform.md" },
  { kind: "chapter", part: "第六部分：开放协议栈与实战案例", file: "chapters/part-06-protocols-cases/ch13-open-protocol-stack.md" },
  { kind: "chapter", part: "第六部分：开放协议栈与实战案例", file: "chapters/part-06-protocols-cases/ch14-case-coding-agent.md" },
  { kind: "chapter", part: "第六部分：开放协议栈与实战案例", file: "chapters/part-06-protocols-cases/ch15-case-browser-and-enterprise.md" },
  { kind: "appendix", part: "附录", file: "appendix/appendix-a-reference-harness.md" },
  { kind: "appendix", part: "附录", file: "appendix/appendix-b-references.md" },
  { kind: "appendix", part: "附录", file: "appendix/appendix-c-production-checklist.md" },
  { kind: "appendix", part: "附录", file: "appendix/appendix-d-glossary.md" },
];

function escapeHtml(str) {
  return str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function readBalancedBraces(src, startIdx) {
  if (src[startIdx] !== "{") return null;
  let depth = 0;
  for (let i = startIdx; i < src.length; i++) {
    if (src[i] === "\\" && i + 1 < src.length) {
      i++;
      continue;
    }
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) {
        return { content: src.slice(startIdx + 1, i), endIdx: i + 1 };
      }
    }
  }
  return null;
}

/**
 * Renders the book's finite LaTeX math subset cleanly into semantic HTML without external JS/CDN.
 */
function renderMath(tex) {
  let s = tex.trim();
  s = s.replaceAll("{,}", ",");
  s = s.replaceAll("\\bigl(", "(").replaceAll("\\bigr)", ")");
  s = s.replaceAll("\\{", "{").replaceAll("\\}", "}");
  s = s.replaceAll("\\%", "%");

  const convertExpr = (expr) => {
    let out = "";
    let i = 0;
    while (i < expr.length) {
      if (expr.startsWith("\\frac", i)) {
        const num = readBalancedBraces(expr, i + 5);
        const den = num ? readBalancedBraces(expr, num.endIdx) : null;
        if (num && den) {
          out += `<span class="m-frac"><span class="m-num">${convertExpr(num.content)}</span><span class="m-den">${convertExpr(den.content)}</span></span>`;
          i = den.endIdx;
          continue;
        }
      }
      if (expr.startsWith("\\binom", i)) {
        const top = readBalancedBraces(expr, i + 6);
        const bot = top ? readBalancedBraces(expr, top.endIdx) : null;
        if (top && bot) {
          out += `<span class="m-binom"><span class="m-paren">(</span><span class="m-binom-col"><span>${convertExpr(top.content)}</span><span>${convertExpr(bot.content)}</span></span><span class="m-paren">)</span></span>`;
          i = bot.endIdx;
          continue;
        }
      }
      if (expr.startsWith("\\text", i)) {
        const arg = readBalancedBraces(expr, i + 5);
        if (arg) {
          out += `<span class="m-text">${escapeHtml(arg.content)}</span>`;
          i = arg.endIdx;
          continue;
        }
      }
      if (expr.startsWith("\\mathbf", i)) {
        const arg = readBalancedBraces(expr, i + 7);
        if (arg) {
          out += `<strong class="m-bf">${convertExpr(arg.content)}</strong>`;
          i = arg.endIdx;
          continue;
        }
      }
      if (expr.startsWith("\\sum", i) || expr.startsWith("\\prod", i)) {
        const isSum = expr.startsWith("\\sum", i);
        const sym = isSum ? "∑" : "∏";
        let j = i + (isSum ? 4 : 5);
        let sub = "";
        let sup = "";
        while (j < expr.length && (expr[j] === "_" || expr[j] === "^")) {
          const op = expr[j];
          j++;
          let val = "";
          if (expr[j] === "{") {
            const b = readBalancedBraces(expr, j);
            if (b) {
              val = convertExpr(b.content);
              j = b.endIdx;
            }
          } else if (j < expr.length) {
            val = escapeHtml(expr[j]);
            j++;
          }
          if (op === "_") sub = val;
          else sup = val;
        }
        out += `<span class="m-bigop">${sup ? `<span class="m-sup">${sup}</span>` : ""}<span class="m-sym">${sym}</span>${sub ? `<span class="m-sub">${sub}</span>` : ""}</span>`;
        i = j;
        continue;
      }

      const cmdMap = [
        ["\\times", " × "],
        ["\\approx", " ≈ "],
        ["\\le", " ≤ "],
        ["\\ge", " ≥ "],
        ["\\cdot", " · "],
        ["\\Delta", "Δ"],
        ["\\dots", "…"],
        ["\\in", " ∈ "],
      ];
      let matchedCmd = false;
      for (const [cmd, rep] of cmdMap) {
        if (expr.startsWith(cmd, i) && !/[A-Za-z]/.test(expr[i + cmd.length] ?? "")) {
          out += rep;
          i += cmd.length;
          matchedCmd = true;
          break;
        }
      }
      if (matchedCmd) continue;

      if (expr[i] === "^" || expr[i] === "_") {
        const tag = expr[i] === "^" ? "sup" : "sub";
        let j = i + 1;
        let val = "";
        if (expr[j] === "{") {
          const b = readBalancedBraces(expr, j);
          if (b) {
            val = convertExpr(b.content);
            j = b.endIdx;
          }
        } else if (j < expr.length) {
          val = escapeHtml(expr[j]);
          j++;
        }
        out += `<${tag}>${val}</${tag}>`;
        i = j;
        continue;
      }

      out += escapeHtml(expr[i]);
      i++;
    }
    return out;
  };

  return convertExpr(s);
}

let svgCounter = 0;

/**
 * Inlines a local SVG file and namespaces every `id="..."` / `url(#...)` / `href="#..."`
 * so all 42 SVGs coexist cleanly in one single HTML document with zero marker/gradient collisions.
 */
function inlineSvgDiagram(mdAbsPath, relHref, altText) {
  const svgAbs = path.resolve(path.dirname(mdAbsPath), relHref);
  if (!existsSync(svgAbs)) {
    throw new Error(`Missing SVG diagram referenced from ${mdAbsPath}: ${relHref}`);
  }
  const idx = ++svgCounter;
  const prefix = `svg${idx}_`;
  let raw = readFileSync(svgAbs, "utf8").trim();
  raw = raw.replace(/^<\?xml[^>]*\?>\s*/i, "").replace(/^<!DOCTYPE[^>]*>\s*/i, "");

  // Collect all IDs declared in this SVG
  const ids = new Set();
  for (const m of raw.matchAll(/\bid="([^"]+)"/g)) {
    ids.add(m[1]);
  }
  for (const id of ids) {
    const escId = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    raw = raw
      .replace(new RegExp(`\\bid="${escId}"`, "g"), `id="${prefix}${id}"`)
      .replace(new RegExp(`url\\(#${escId}\\)`, "g"), `url(#${prefix}${id})`)
      .replace(new RegExp(`(xlink:)?href="#${escId}"`, "g"), `$1href="#${prefix}${id}"`);
  }

  // Ensure responsive print-width scaling while preserving aspect ratio via viewBox
  raw = raw.replace(/<svg\b([^>]*)>/i, (full, attrs) => {
    let cleanedAttrs = attrs
      .replace(/\s+width="[^"]*"/gi, "")
      .replace(/\s+height="[^"]*"/gi, "")
      .replace(/\s+style="[^"]*"/gi, "");
    return `<svg${cleanedAttrs} class="diagram-svg" preserveAspectRatio="xMidYMid meet">`;
  });

  return `<figure class="diagram">${raw}<figcaption>${escapeHtml(altText)}</figcaption></figure>`;
}

const GITHUB_BASE = "https://github.com/xiaoxiath/ai-agent-engineering/blob/main/";

function resolveHrefForBook(mdAbsPath, href, sectionAnchorByRelPath) {
  if (/^(https?:\/\/|mailto:|#)/.test(href)) return href;
  const [filePart, hashPart] = href.split("#");
  if (!filePart) return `#${hashPart ?? ""}`;
  const targetAbs = path.resolve(path.dirname(mdAbsPath), filePart);
  const relToRoot = path.relative(ROOT, targetAbs).replaceAll(path.sep, "/");
  if (sectionAnchorByRelPath.has(relToRoot)) {
    return `#${sectionAnchorByRelPath.get(relToRoot)}`;
  }
  return `${GITHUB_BASE}${relToRoot}${hashPart ? `#${hashPart}` : ""}`;
}

function renderInline(rawText, mdAbsPath, sectionAnchorByRelPath) {
  // 1. Protect inline code spans first
  const tokens = [];
  const stash = (html) => {
    const key = `\uE000T${tokens.length}\uE001`;
    tokens.push(html);
    return key;
  };

  let text = rawText.replace(/`([^`\n]+)`/g, (_, code) => stash(`<code>${escapeHtml(code)}</code>`));

  // 2. Inline images (rare inside prose; standalone images handled at block level)
  text = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, href) => {
    if (href.endsWith(".svg")) {
      return stash(inlineSvgDiagram(mdAbsPath, href.trim(), alt));
    }
    return stash(`<img src="${escapeHtml(href.trim())}" alt="${escapeHtml(alt)}" />`);
  });

  // 3. Inline LaTeX math `$...$` (carefully excluding currency prices like `$3.00 ... $0.30`)
  text = text.replace(/(?<!\$)\$(?!\$|\s)([^$\n]{1,140}?)(?<!\s)\$(?!\$)/g, (full, expr) => {
    const strippedTextCmd = expr.replace(/\\text\{[^}]*\}/g, "");
    if (/[\u4e00-\u9fff]/.test(strippedTextCmd) || /MTok|USD|\/月|\/天|美元/.test(strippedTextCmd)) {
      return full;
    }
    return stash(`<span class="math-inline">${renderMath(expr)}</span>`);
  });

  // 4. Links `[label](href)`
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) => {
    const resolved = resolveHrefForBook(mdAbsPath, href.trim(), sectionAnchorByRelPath);
    const inner = renderInline(label, mdAbsPath, sectionAnchorByRelPath);
    return stash(`<a href="${escapeHtml(resolved)}">${inner}</a>`);
  });

  // 4b. Auto-link bare http(s):// URLs outside already-stashed `<code>` / `<a>` spans
  text = text.replace(
    /(https?:\/\/[^\s<>"'`\uE000\uE001，。；、（）【】《》]+)/g,
    (rawUrl) => {
      let url = rawUrl;
      let trail = "";
      while (url.length > 0) {
        const last = url[url.length - 1];
        if (/[.,;:!?]/.test(last)) {
          trail = last + trail;
          url = url.slice(0, -1);
        } else if (
          last === ")" &&
          (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)
        ) {
          trail = last + trail;
          url = url.slice(0, -1);
        } else {
          break;
        }
      }
      return `${stash(`<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`)}${trail}`;
    }
  );

  // 5. Escape remaining plain text HTML chars
  text = escapeHtml(text);

  // 6. Bold & italic
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>");

  // 7. Restore stashed HTML tokens (iteratively for nested links containing code)
  let prev;
  do {
    prev = text;
    text = text.replace(/\uE000T(\d+)\uE001/g, (_, idx) => tokens[Number(idx)] ?? "");
  } while (text !== prev);

  return text;
}

function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "`") inCode = !inCode;
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparator(line) {
  const cells = splitTableRow(line);
  return cells.length >= 2 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function renderMarkdown(mdText, mdAbsPath, sectionAnchorByRelPath) {
  const lines = mdText.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (line.trim() === "") {
      i++;
      continue;
    }

    // Display math block `$$ ... $$`
    if (line.trim().startsWith("$$")) {
      let mathLines = [];
      const single = /^\$\$(.+)\$\$$/.exec(line.trim());
      if (single) {
        out.push(`<div class="math-display">${renderMath(single[1])}</div>`);
        i++;
        continue;
      }
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("$$")) {
        mathLines.push(lines[i]);
        i++;
      }
      i++;
      out.push(`<div class="math-display">${renderMath(mathLines.join(" "))}</div>`);
      continue;
    }

    // Fenced code block
    const fenceMatch = /^(`{3,})(\w*)/.exec(line.trim());
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const lang = fenceMatch[2] || "text";
      const codeLines = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) {
        codeLines.push(lines[i]);
        i++;
      }
      i++;
      out.push(
        `<pre class="code-block lang-${escapeHtml(lang)}"><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`
      );
      continue;
    }

    // Horizontal rule
    if (/^\s*[-*_]{3,}\s*$/.test(line)) {
      out.push("<hr />");
      i++;
      continue;
    }

    // Headings
    const hMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (hMatch) {
      const level = hMatch[1].length;
      const content = renderInline(hMatch[2].trim(), mdAbsPath, sectionAnchorByRelPath);
      out.push(`<h${level}>${content}</h${level}>`);
      i++;
      continue;
    }

    // Standalone SVG diagram line `![alt](path.svg)`
    const imgMatch = /^!\[([^\]]*)\]\(([^)]+)\)\s*$/.exec(line.trim());
    if (imgMatch && imgMatch[2].trim().endsWith(".svg")) {
      out.push(inlineSvgDiagram(mdAbsPath, imgMatch[2].trim(), imgMatch[1]));
      i++;
      continue;
    }

    // GFM Table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      const sepCells = splitTableRow(lines[i + 1]);
      const aligns = sepCells.map((c) => {
        if (c.startsWith(":") && c.endsWith(":")) return "center";
        if (c.endsWith(":")) return "right";
        return "left";
      });
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers
        .map(
          (h, idx) =>
            `<th style="text-align:${aligns[idx] ?? "left"}">${renderInline(h, mdAbsPath, sectionAnchorByRelPath)}</th>`
        )
        .join("")}</tr></thead>`;
      const tbody = `<tbody>${rows
        .map(
          (r) =>
            `<tr>${headers
              .map(
                (_, idx) =>
                  `<td style="text-align:${aligns[idx] ?? "left"}">${renderInline(r[idx] ?? "", mdAbsPath, sectionAnchorByRelPath)}</td>`
              )
              .join("")}</tr>`
        )
        .join("")}</tbody>`;
      out.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // Blockquote (supports nested lists & paragraphs inside callout boxes)
    if (line.trim().startsWith(">")) {
      const bqLines = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        bqLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      const rawBq = bqLines.join("\n");
      let cls = "callout";
      if (rawBq.includes("一线手记（Keith）")) cls += " callout-keith";
      else if (rawBq.includes("2026 生态版本快照")) cls += " callout-snapshot";
      const innerHtml = renderMarkdown(rawBq, mdAbsPath, sectionAnchorByRelPath);
      out.push(`<blockquote class="${cls}">${innerHtml}</blockquote>`);
      continue;
    }

    // Unordered or ordered list (supports simple 1-level nesting & preserves `<ol start="N">`)
    const listMatch = /^(\s*)([-*]|\d+\.)\s+(.+)$/.exec(line);
    if (listMatch) {
      const ordered = /\d+\./.test(listMatch[2]);
      const tag = ordered ? "ol" : "ul";
      const startNum = ordered ? parseInt(listMatch[2], 10) : 1;
      const baseIndent = listMatch[1].length;
      const items = [];
      while (i < lines.length) {
        const cur = lines[i];
        if (cur.trim() === "") break;
        const m = /^(\s*)([-*]|\d+\.)\s+(.+)$/.exec(cur);
        if (m && m[1].length === baseIndent && /\d+\./.test(m[2]) === ordered) {
          items.push({ text: m[3], subLines: [] });
          i++;
        } else if (items.length > 0 && /^\s{2,}/.test(cur)) {
          items[items.length - 1].subLines.push(cur.replace(/^\s{2}/, ""));
          i++;
        } else {
          break;
        }
      }
      const renderedItems = items
        .map((it) => {
          const main = renderInline(it.text, mdAbsPath, sectionAnchorByRelPath);
          const sub =
            it.subLines.length > 0
              ? renderMarkdown(it.subLines.join("\n"), mdAbsPath, sectionAnchorByRelPath)
              : "";
          return `<li>${main}${sub}</li>`;
        })
        .join("");
      const openTag = ordered && startNum !== 1 ? `<ol start="${startNum}">` : `<${tag}>`;
      out.push(`${openTag}${renderedItems}</${tag}>`);
      continue;
    }

    // Reference entry `[1] ...` (render nicely as hanging-indent paragraph)
    if (/^\[\d+\]\s+/.test(line.trim())) {
      const refHtml = renderInline(line.trim(), mdAbsPath, sectionAnchorByRelPath);
      out.push(`<p class="ref-item">${refHtml}</p>`);
      i++;
      continue;
    }

    // Plain paragraph (collect contiguous non-structural lines)
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^(#{1,4}\s|```|>\s?|\$\$|\s*[-*_]{3,}\s*$|!\[[^\]]*\]\([^)]+\.svg\)\s*$|\[\d+\]\s+)/.test(
        lines[i]
      ) &&
      !/^(\s*)([-*]|\d+\.)\s+/.test(lines[i]) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    if (paraLines.length > 0) {
      out.push(`<p>${renderInline(paraLines.join(" "), mdAbsPath, sectionAnchorByRelPath)}</p>`);
    } else {
      i++;
    }
  }

  return out.join("\n");
}

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function buildHtmlDocument() {
  const sectionAnchorByRelPath = new Map();
  const sections = BOOK_MANIFEST.map((item, idx) => {
    const absPath = path.join(ROOT, item.file);
    const md = readFileSync(absPath, "utf8");
    const titleMatch = /^#\s+(.+)$/m.exec(md);
    const title = titleMatch ? titleMatch[1].trim() : path.basename(item.file, ".md");
    const anchor = `sec-${String(idx + 1).padStart(2, "0")}`;
    sectionAnchorByRelPath.set(item.file, anchor);
    return { ...item, absPath, md, title, anchor };
  });

  // Build clickable TOC grouped by Part
  const tocChunks = [];
  let lastPart = null;
  for (const sec of sections) {
    if (sec.part && sec.part !== lastPart) {
      tocChunks.push(`<div class="toc-part">${escapeHtml(sec.part)}</div>`);
      lastPart = sec.part;
    }
    tocChunks.push(
      `<div class="toc-item toc-${sec.kind}"><a href="#${sec.anchor}">${escapeHtml(sec.title)}</a></div>`
    );
  }

  // Render every section
  const bodyChunks = [];
  let currentPart = null;
  for (const sec of sections) {
    let partHeader = "";
    if (sec.part && sec.part !== currentPart) {
      partHeader = `<div class="part-kicker">${escapeHtml(sec.part)}</div>`;
      currentPart = sec.part;
    }
    const html = renderMarkdown(sec.md, sec.absPath, sectionAnchorByRelPath);
    bodyChunks.push(
      `<section id="${sec.anchor}" class="book-section kind-${sec.kind}">${partHeader}${html}</section>`
    );
  }

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>AI Agent 工程（第 2 版 / 2026）— Keith</title>
<style>
  @page {
    size: A4;
    margin: 20mm 15mm 20mm 15mm;
    @top-left {
      content: "AI Agent 工程（第 2 版 / 2026）";
      font-family: "PingFang SC", "Noto Sans CJK SC", sans-serif;
      font-size: 7.8pt;
      color: #64748b;
    }
    @top-right {
      content: "Keith 著";
      font-family: "PingFang SC", "Noto Sans CJK SC", sans-serif;
      font-size: 7.8pt;
      color: #64748b;
    }
    @bottom-center {
      content: "— " counter(page) " —";
      font-family: "PingFang SC", "Noto Sans CJK SC", sans-serif;
      font-size: 8.2pt;
      color: #475569;
    }
  }
  @page :first {
    margin: 0;
    @top-left { content: none; }
    @top-right { content: none; }
    @bottom-center { content: none; }
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: #ffffff;
    color: #111827;
    font-family: "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 10pt;
    line-height: 1.66;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .book-shell {
    max-width: 190mm;
    margin: 0 auto;
  }
  @media print {
    .book-shell { max-width: none; margin: 0; }
  }
  /* Cover Page (full-bleed A4 editorial monograph cover — zero CSS gradients for 100% cross-viewer PDF fidelity) */
  .cover {
    position: relative;
    page-break-after: always;
    break-after: page;
    width: 210mm;
    height: 297mm;
    overflow: hidden;
    background-color: #0b1220;
    color: #f8fafc;
    display: flex;
    flex-direction: column;
    padding: 21mm 22mm 19mm 26mm;
    margin: 0;
  }
  .cover-bg-svg {
    position: absolute;
    inset: 0;
    width: 210mm;
    height: 297mm;
    z-index: 0;
    pointer-events: none;
  }
  @media screen {
    .cover {
      width: 100%;
      height: auto;
      min-height: 268mm;
      aspect-ratio: 210 / 297;
      margin: 14px auto 24px auto;
      border-radius: 6px;
      box-shadow: 0 18px 40px rgba(15, 23, 42, 0.18);
    }
    .cover-bg-svg {
      width: 100%;
      height: 100%;
    }
  }
  .cover-content {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    flex: 1;
    height: 100%;
  }
  .cover-eyebrow {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding-bottom: 10px;
    border-bottom: 1px solid #1e2d47;
    font-size: 7.8pt;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: #94a3b8;
    font-family: "SFMono-Regular", Menlo, Consolas, monospace;
  }
  .cover-eyebrow .badge-dot {
    display: inline-block;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background-color: #38bdf8;
    margin-right: 7px;
    vertical-align: middle;
  }
  .cover-hero {
    margin-top: 13mm;
  }
  .cover-en-kicker {
    font-size: 9.8pt;
    font-weight: 600;
    letter-spacing: 0.24em;
    text-transform: uppercase;
    color: #38bdf8;
    margin: 0 0 9px 0;
  }
  .cover h1 {
    font-size: 42pt;
    font-weight: 800;
    line-height: 1.1;
    margin: 0 0 11px 0;
    letter-spacing: -0.015em;
    color: #ffffff;
    border: none;
    padding: 0;
  }
  .cover-sub {
    font-size: 15pt;
    font-weight: 400;
    line-height: 1.45;
    color: #cbd5e1;
    margin: 0 0 16px 0;
  }
  .cover-formula {
    display: inline-block;
    padding: 7px 14px;
    background-color: #111c33;
    border: 1px solid #1e3a5f;
    border-left: 3px solid #38bdf8;
    border-radius: 3px;
    font-family: "SFMono-Regular", Menlo, Consolas, monospace;
    font-size: 9.2pt;
    color: #bae6fd;
    letter-spacing: 0.02em;
  }
  .cover-formula .op { color: #f59e0b; font-weight: 700; margin: 0 3px; }
  .cover-artwork {
    margin: 0;
    display: flex;
    justify-content: center;
    align-items: center;
  }
  .cover-artwork svg {
    width: 100%;
    height: auto;
    display: block;
  }
  .cover-bottom-block {
    margin-top: 0;
  }
  .cover-metrics {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 10px;
    padding: 13px 0 14px 0;
    border-top: 1px solid #1e2d47;
    border-bottom: 1px solid #1e2d47;
    margin-bottom: 15px;
  }
  .cover-metric {
    padding-right: 8px;
    border-right: 1px solid #172338;
  }
  .cover-metric:last-child { border-right: none; padding-right: 0; }
  .cover-metric-num {
    font-family: "SFMono-Regular", Menlo, Consolas, monospace;
    font-size: 16pt;
    font-weight: 700;
    color: #ffffff;
    line-height: 1.15;
    margin-bottom: 4px;
  }
  .cover-metric-num .unit {
    font-family: "PingFang SC", "Noto Sans CJK SC", sans-serif;
    font-size: 9pt;
    font-weight: 500;
    color: #38bdf8;
    margin-left: 4px;
  }
  .cover-metric-label {
    font-size: 7.7pt;
    line-height: 1.45;
    color: #94a3b8;
  }
  .cover-footer {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    font-size: 8.6pt;
    color: #94a3b8;
    line-height: 1.5;
  }
  .cover-author {
    font-size: 13.5pt;
    font-weight: 700;
    color: #f8fafc;
    letter-spacing: 0.04em;
    margin-bottom: 2px;
  }
  .cover-repo {
    font-family: "SFMono-Regular", Menlo, Consolas, monospace;
    font-size: 8.3pt;
    color: #cbd5e1;
  }
  .cover-license {
    font-size: 7.8pt;
    color: #64748b;
  }

  /* Table of Contents */
  .toc-page {
    page-break-after: always;
    break-after: page;
    padding: 4mm 0;
  }
  .toc-page h2 {
    font-size: 18pt;
    margin: 0 0 14px 0;
    padding-bottom: 8px;
    border-bottom: 2px solid #0f172a;
  }
  .toc-part {
    font-size: 10pt;
    font-weight: 700;
    color: #1e3a8a;
    margin: 14px 0 4px 0;
    letter-spacing: 0.02em;
  }
  .toc-item {
    font-size: 9.6pt;
    line-height: 1.55;
    padding-left: 12px;
  }
  .toc-item.toc-front { padding-left: 0; font-weight: 600; margin-bottom: 6px; }
  .toc-item a { color: #1f2937; text-decoration: none; }
  .toc-item a:hover { text-decoration: underline; }

  /* Sections & Typography */
  .book-section {
    page-break-before: always;
    break-before: page;
  }
  .part-kicker {
    font-size: 8.8pt;
    font-weight: 700;
    color: #1e3a8a;
    letter-spacing: 0.06em;
    margin-bottom: 6px;
  }
  h1 {
    font-size: 19pt;
    line-height: 1.28;
    margin: 0 0 14px 0;
    padding-bottom: 8px;
    border-bottom: 2px solid #0f172a;
    color: #0f172a;
    break-after: avoid;
    text-wrap: balance;
  }
  h2 {
    font-size: 13.5pt;
    line-height: 1.35;
    margin: 22px 0 9px 0;
    padding-bottom: 4px;
    border-bottom: 1px solid #e2e8f0;
    color: #0f172a;
    break-after: avoid;
  }
  h3 {
    font-size: 11.2pt;
    line-height: 1.4;
    margin: 16px 0 6px 0;
    color: #1e293b;
    break-after: avoid;
  }
  h4 {
    font-size: 10.2pt;
    margin: 12px 0 4px 0;
    color: #334155;
    break-after: avoid;
  }
  p { margin: 0 0 8.5px 0; text-align: justify; orphans: 3; widows: 3; }
  a { color: #1d4ed8; text-decoration: none; word-break: break-word; }
  ul, ol { margin: 4px 0 10px 0; padding-left: 20px; }
  li { margin: 3px 0; orphans: 3; widows: 3; }
  hr { border: none; border-top: 1px solid #cbd5e1; margin: 16px 0; }
  code {
    font-family: "JetBrains Mono", "SFMono-Regular", Menlo, Monaco, Consolas, monospace;
    font-size: 8.4pt;
    background: #f1f5f9;
    color: #0f172a;
    padding: 1px 4px;
    border-radius: 3px;
    overflow-wrap: break-word;
  }
  pre.code-block {
    background: #f8fafc;
    border: 1px solid #cbd5e1;
    border-left: 3px solid #334155;
    border-radius: 5px;
    padding: 9px 11px;
    margin: 10px 0 12px 0;
    overflow-x: hidden;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: "JetBrains Mono", "SFMono-Regular", Menlo, Monaco, Consolas, monospace;
    font-size: 8.1pt;
    line-height: 1.45;
    color: #0f172a;
    break-inside: avoid;
  }
  pre.code-block code {
    background: transparent;
    padding: 0;
    font-size: inherit;
    border-radius: 0;
  }

  /* Callouts */
  blockquote.callout {
    margin: 12px 0;
    padding: 10px 13px;
    border-left: 4px solid #64748b;
    background: #f8fafc;
    border-radius: 0 6px 6px 0;
    font-size: 9.6pt;
    break-inside: avoid;
  }
  blockquote.callout-keith {
    border-left-color: #1e3a8a;
    background: #eff6ff;
  }
  blockquote.callout-snapshot {
    border-left-color: #0f766e;
    background: #f0fdfa;
  }
  blockquote.callout p:last-child,
  blockquote.callout ul:last-child,
  blockquote.callout ol:last-child { margin-bottom: 0; }

  /* Tables */
  .table-wrap { margin: 10px 0 14px 0; }
  table {
    width: 100%;
    border-collapse: collapse;
    table-layout: auto;
    font-size: 8.4pt;
    line-height: 1.46;
  }
  thead { display: table-header-group; }
  tr { break-inside: avoid; }
  th {
    background: #f1f5f9;
    color: #0f172a;
    font-weight: 700;
    border: 1px solid #cbd5e1;
    padding: 5.5px 6.5px;
  }
  td {
    border: 1px solid #cbd5e1;
    padding: 5px 6.5px;
    vertical-align: top;
    overflow-wrap: break-word;
    word-break: normal;
  }
  td:first-child { min-width: 22mm; }
  td code { font-size: 7.7pt; overflow-wrap: anywhere; }
  td a { overflow-wrap: break-word; word-break: normal; }
  tbody tr:nth-child(even) { background: #fafafa; }

  /* Inline Vector SVG Diagrams */
  figure.diagram {
    margin: 12px 0 14px 0;
    padding: 4px;
    border: 1px solid #e2e8f0;
    border-radius: 6px;
    background: #ffffff;
    text-align: center;
    break-inside: avoid;
  }
  svg.diagram-svg {
    width: 100%;
    max-width: 100%;
    height: auto;
    display: block;
    margin: 0 auto;
  }
  figure.diagram figcaption {
    margin-top: 7px;
    font-size: 8.6pt;
    color: #475569;
    font-weight: 600;
  }

  /* References */
  p.ref-item {
    font-size: 8.6pt;
    line-height: 1.5;
    padding-left: 24px;
    text-indent: -24px;
    margin: 0 0 5px 0;
    text-align: left;
    break-inside: avoid;
    orphans: 2;
    widows: 2;
  }

  /* Offline HTML Math */
  .math-inline {
    font-family: "Times New Roman", "STIX Two Text", Georgia, serif;
    font-size: 10.2pt;
    white-space: nowrap;
  }
  .math-display {
    margin: 10px 0 12px 0;
    padding: 8px 12px;
    background: #f8fafc;
    border-radius: 5px;
    text-align: center;
    font-family: "Times New Roman", "STIX Two Text", Georgia, serif;
    font-size: 11pt;
    break-inside: avoid;
  }
  .m-text { font-family: "PingFang SC", "Noto Sans CJK SC", sans-serif; font-size: 0.92em; }
  .m-frac {
    display: inline-flex;
    flex-direction: column;
    vertical-align: middle;
    text-align: center;
    margin: 0 3px;
    font-size: 0.9em;
    line-height: 1.15;
  }
  .m-num { border-bottom: 1px solid #111827; padding: 0 3px 1px 3px; }
  .m-den { padding: 1px 3px 0 3px; }
  .m-binom { display: inline-flex; align-items: center; vertical-align: middle; margin: 0 2px; }
  .m-binom-col { display: inline-flex; flex-direction: column; text-align: center; font-size: 0.85em; line-height: 1.1; }
  .m-paren { font-size: 1.45em; font-weight: 300; line-height: 1; }
  .m-bigop { display: inline-flex; flex-direction: column; align-items: center; vertical-align: middle; margin: 0 3px; line-height: 1; }
  .m-bigop .m-sym { font-size: 1.35em; }
  .m-bigop .m-sup, .m-bigop .m-sub { font-size: 0.7em; }
</style>
</head>
<body>
<div class="book-shell">
  <section class="cover">
    <!-- Full-bleed crisp geometric spine & blueprint grid (pure solid vector primitives, zero CSS gradients) -->
    <svg class="cover-bg-svg" viewBox="0 0 794 1123" preserveAspectRatio="none" aria-hidden="true">
      <rect x="0" y="0" width="794" height="1123" fill="#0B1220" />
      <!-- Left precision publisher spine bar -->
      <rect x="0" y="0" width="16" height="1123" fill="#172554" />
      <rect x="0" y="0" width="16" height="340" fill="#2563EB" />
      <rect x="0" y="340" width="16" height="64" fill="#38BDF8" />
      <rect x="0" y="404" width="16" height="14" fill="#F59E0B" />
      <!-- Subtle architectural drafting grid aligned to content margins -->
      <g stroke="#15233E" stroke-width="0.75" stroke-opacity="0.6">
        <line x1="98" y1="0" x2="98" y2="1123" />
        <line x1="251" y1="0" x2="251" y2="1123" />
        <line x1="404" y1="0" x2="404" y2="1123" />
        <line x1="557" y1="0" x2="557" y2="1123" />
        <line x1="711" y1="0" x2="711" y2="1123" />
        <line x1="16" y1="154" x2="794" y2="154" />
        <line x1="16" y1="382" x2="794" y2="382" />
        <line x1="16" y1="610" x2="794" y2="610" />
        <line x1="16" y1="838" x2="794" y2="838" />
      </g>
      <!-- Corner registration crosshairs -->
      <g stroke="#2B4670" stroke-width="1">
        <line x1="701" y1="154" x2="721" y2="154" />
        <line x1="711" y1="144" x2="711" y2="164" />
        <line x1="88" y1="838" x2="108" y2="838" />
        <line x1="98" y1="828" x2="98" y2="848" />
      </g>
    </svg>

    <div class="cover-content">
      <div>
        <div class="cover-eyebrow">
          <span><span class="badge-dot"></span>SECOND EDITION &nbsp;·&nbsp; v2-2026-12</span>
          <span>OPEN-SOURCE ENGINEERING MONOGRAPH</span>
        </div>

        <div class="cover-hero">
          <p class="cover-en-kicker">AI Agent Engineering</p>
          <h1>AI Agent 工程</h1>
          <p class="cover-sub">从 Model + Harness 到生产级控制面</p>
          <div class="cover-formula">
            Production Agent System <span class="op">=</span> Model <span class="op">+</span> Harness <span class="op">+</span> Control Plane
          </div>
        </div>
      </div>

      <!-- Bespoke Swiss Geometric 3-Layer System Emblem (flush to Swiss content grid) -->
      <div class="cover-artwork">
        <svg viewBox="0 0 640 376" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Model + Harness + Control Plane 三层架构主视觉">
          <!-- Outer Control Plane Frame -->
          <rect x="2" y="8" width="636" height="360" rx="8" fill="#0F1A2E" stroke="#1E3A5F" stroke-width="1.4" />
          <!-- Precision corner brackets -->
          <g stroke="#38BDF8" stroke-width="2" fill="none">
            <path d="M2 30 L2 8 L24 8" />
            <path d="M616 8 L638 8 L638 30" />
            <path d="M2 346 L2 368 L24 368" />
            <path d="M616 368 L638 368 L638 346" />
          </g>
          <text x="22" y="38" fill="#38BDF8" font-family="SFMono-Regular, Menlo, Consolas, monospace" font-size="11.5" font-weight="700" letter-spacing="1.8">03 · CONTROL PLANE</text>
          <text x="618" y="38" text-anchor="end" fill="#94A3B8" font-family="PingFang SC, Noto Sans CJK SC, sans-serif" font-size="10.5">会话编排 · 事件溯源 · 持久执行 · 策略与预算治理 · 开放协议</text>

          <!-- Middle Deterministic Harness Ring -->
          <rect x="22" y="56" width="596" height="248" rx="7" fill="#12203A" stroke="#2563EB" stroke-width="1.4" />
          <text x="40" y="82" fill="#93C5FD" font-family="SFMono-Regular, Menlo, Consolas, monospace" font-size="11" font-weight="700" letter-spacing="1.8">02 · DETERMINISTIC HARNESS</text>
          <text x="600" y="82" text-anchor="end" fill="#94A3B8" font-family="PingFang SC, Noto Sans CJK SC, sans-serif" font-size="10.5">确定性循环与边界外壳</text>

          <!-- Left & Right Harness Pillars -->
          <g font-family="PingFang SC, Noto Sans CJK SC, sans-serif" font-size="11">
            <rect x="40" y="102" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
            <text x="53" y="119" fill="#F1F5F9" font-weight="600">上下文 &amp; KV Cache</text>
            <text x="53" y="133" fill="#94A3B8" font-size="9.2">稳定前缀 · 两级压缩</text>

            <rect x="40" y="153" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
            <text x="53" y="170" fill="#F1F5F9" font-weight="600">ACI 工具 &amp; Skills</text>
            <text x="53" y="184" fill="#94A3B8" font-size="9.2">窄契约 · Code Mode</text>

            <rect x="40" y="204" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
            <text x="53" y="221" fill="#F1F5F9" font-weight="600">文件优先记忆</text>
            <text x="53" y="235" fill="#94A3B8" font-size="9.2">混合检索 · 时序图谱</text>

            <rect x="434" y="102" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
            <text x="447" y="119" fill="#F1F5F9" font-weight="600">沙箱 &amp; Worktree</text>
            <text x="447" y="133" fill="#94A3B8" font-size="9.2">MicroVM · 零凭证代理</text>

            <rect x="434" y="153" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
            <text x="447" y="170" fill="#F1F5F9" font-weight="600">安全策略引擎</text>
            <text x="447" y="184" fill="#94A3B8" font-size="9.2">Fail-Closed · 污点阻断</text>

            <rect x="434" y="204" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
            <text x="447" y="221" fill="#F1F5F9" font-weight="600">终态评测 &amp; 成本</text>
            <text x="447" y="235" fill="#94A3B8" font-size="9.2">pass^k · 缓存账本</text>
          </g>

          <!-- Connector Lines into Core -->
          <g stroke="#38BDF8" stroke-width="1.2" stroke-dasharray="3 3" opacity="0.72">
            <line x1="206" y1="121" x2="255" y2="137" />
            <line x1="206" y1="172" x2="246" y2="172" />
            <line x1="206" y1="223" x2="255" y2="207" />
            <line x1="434" y1="121" x2="385" y2="137" />
            <line x1="434" y1="172" x2="394" y2="172" />
            <line x1="434" y1="223" x2="385" y2="207" />
          </g>
          <g fill="#38BDF8">
            <circle cx="255" cy="137" r="2.2" />
            <circle cx="246" cy="172" r="2.2" />
            <circle cx="255" cy="207" r="2.2" />
            <circle cx="385" cy="137" r="2.2" />
            <circle cx="394" cy="172" r="2.2" />
            <circle cx="385" cy="207" r="2.2" />
          </g>

          <!-- Inner Model Core (Geometric Concentric Precision Emblem — text comfortably inside hexagon) -->
          <circle cx="320" cy="172" r="74" fill="#0B1324" stroke="#38BDF8" stroke-width="1.5" />
          <circle cx="320" cy="172" r="63" fill="none" stroke="#1E3A8A" stroke-width="1" stroke-dasharray="4 4" />
          <polygon points="320,118 367,145 367,199 320,226 273,199 273,145" fill="#13264A" stroke="#38BDF8" stroke-width="1.25" />
          <circle cx="320" cy="118" r="3.5" fill="#F59E0B" />
          <circle cx="367" cy="199" r="3" fill="#38BDF8" />
          <circle cx="273" cy="199" r="3" fill="#38BDF8" />
          <text x="320" y="166" text-anchor="middle" fill="#FFFFFF" font-family="SFMono-Regular, Menlo, Consolas, monospace" font-size="10.5" font-weight="700" letter-spacing="0.8">01 · MODEL</text>
          <text x="320" y="186" text-anchor="middle" fill="#BAE6FD" font-family="PingFang SC, Noto Sans CJK SC, sans-serif" font-size="10.8">概率推理内核</text>

          <!-- Bottom invariant caption inside Harness -->
          <line x1="40" y1="264" x2="600" y2="264" stroke="#1D3357" stroke-width="1" />
          <text x="320" y="287" text-anchor="middle" fill="#CBD5E1" font-family="PingFang SC, Noto Sans CJK SC, sans-serif" font-size="11" letter-spacing="0.8">把概率模型的不确定性，关进确定性软件工程的笼子</text>

          <!-- Control Plane Protocol Satellites (aligned flush to x=22..618) -->
          <g font-family="SFMono-Regular, Menlo, Consolas, monospace" font-size="10.2">
            <rect x="22" y="322" width="84" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" />
            <text x="64" y="339" text-anchor="middle" fill="#BAE6FD">MCP 2026</text>

            <rect x="116" y="322" width="84" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" />
            <text x="158" y="339" text-anchor="middle" fill="#BAE6FD">A2A v1.0</text>

            <rect x="210" y="322" width="62" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" />
            <text x="241" y="339" text-anchor="middle" fill="#BAE6FD">ACP</text>

            <rect x="282" y="322" width="108" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" />
            <text x="336" y="339" text-anchor="middle" fill="#BAE6FD">AG-UI / A2UI</text>

            <rect x="400" y="322" width="102" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" />
            <text x="451" y="339" text-anchor="middle" fill="#BAE6FD">OTel GenAI</text>

            <rect x="512" y="322" width="106" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" />
            <text x="565" y="339" text-anchor="middle" fill="#FDE68A">HITL / Lease</text>
          </g>
        </svg>
      </div>

      <div class="cover-bottom-block">
        <div class="cover-metrics">
          <div class="cover-metric">
            <div class="cover-metric-num">15<span class="unit">章</span></div>
            <div class="cover-metric-label">6 大部分 · 4 篇附录<br />全栈工程与生产平台</div>
          </div>
          <div class="cover-metric">
            <div class="cover-metric-num">46<span class="unit">测试</span></div>
            <div class="cover-metric-label">12,000+ 行零依赖 TS<br />4 套端到端可运行实战</div>
          </div>
          <div class="cover-metric">
            <div class="cover-metric-num">42<span class="unit">矢量图</span></div>
            <div class="cover-metric-label">全书定制 SVG 架构图<br />XML 与可读字号门禁</div>
          </div>
          <div class="cover-metric">
            <div class="cover-metric-num">145<span class="unit">出处</span></div>
            <div class="cover-metric-label">一手论文 · 协议 · 源码<br />HTTP 200 1:1 溯源</div>
          </div>
        </div>

        <div class="cover-footer">
          <div>
            <div class="cover-author">Keith 著</div>
            <div>2026 年 12 月 · 第 2 版</div>
          </div>
          <div style="text-align:right">
            <div class="cover-repo">github.com/xiaoxiath/ai-agent-engineering</div>
            <div class="cover-license">正文 CC BY-NC-SA 4.0 &nbsp;·&nbsp; 配套代码 MIT License</div>
          </div>
        </div>
      </div>
    </div>
  </section>

  <section class="toc-page">
    <h2>目录</h2>
    ${tocChunks.join("\n    ")}
  </section>

  ${bodyChunks.join("\n  ")}
</div>
</body>
</html>
`;
}

// Parse CLI args
const args = process.argv.slice(2);
const htmlOnly = args.includes("--html-only");
const outDirIdx = args.indexOf("--out-dir");
const outDir = path.resolve(ROOT, outDirIdx >= 0 && args[outDirIdx + 1] ? args[outDirIdx + 1] : "dist");

mkdirSync(outDir, { recursive: true });
const htmlPath = path.join(outDir, "ai-agent-engineering-v2.html");
const pdfPath = path.join(outDir, "ai-agent-engineering-v2.pdf");

const html = buildHtmlDocument();
writeFileSync(htmlPath, html, "utf8");
const htmlKb = (statSync(htmlPath).size / 1024).toFixed(1);
console.log(`Built standalone HTML (${svgCounter} inline vector SVGs): ${htmlPath} (${htmlKb} KB)`);

if (htmlOnly) {
  process.exit(0);
}

const chrome = findChromeBinary();
if (!chrome) {
  console.warn(
    "Chrome/Chromium binary not found; skipped PDF export. Set CHROME_PATH or print the HTML file in any browser."
  );
  process.exit(0);
}

execFileSync(
  chrome,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--no-pdf-header-footer",
    `--print-to-pdf=${pdfPath}`,
    pathToFileURL(htmlPath).href,
  ],
  { stdio: "inherit" }
);

const pdfMb = (statSync(pdfPath).size / (1024 * 1024)).toFixed(2);
console.log(`Built vector PDF: ${pdfPath} (${pdfMb} MB)`);
