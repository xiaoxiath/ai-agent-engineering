/**
 * Shared zero-dependency Markdown, offline math, syntax highlighting, inline SVG,
 * dynamic book statistics, and search-chunk engine for `scripts/build-book.mjs`
 * and `scripts/build-site.mjs`.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const BOOK_GIT_REF = (process.env.BOOK_GIT_REF || "main").trim() || "main";
export const GITHUB_BASE = `https://github.com/xiaoxiath/ai-agent-engineering/blob/${BOOK_GIT_REF}/`;

export const BOOK_MANIFEST = [
  { slug: "preface", kind: "front", part: null, file: "PREFACE.md" },
  { slug: "ch01", kind: "chapter", part: "第一部分：第一性原理与 Harness 范式", file: "chapters/part-01-foundations/ch01-model-plus-harness.md" },
  { slug: "ch02", kind: "chapter", part: "第一部分：第一性原理与 Harness 范式", file: "chapters/part-01-foundations/ch02-minimal-agent-loop.md" },
  { slug: "ch03", kind: "chapter", part: "第二部分：上下文、工具、记忆与执行沙箱", file: "chapters/part-02-context-tools-execution/ch03-context-and-kv-cache.md" },
  { slug: "ch04", kind: "chapter", part: "第二部分：上下文、工具、记忆与执行沙箱", file: "chapters/part-02-context-tools-execution/ch04-tools-aci-and-skills.md" },
  { slug: "ch05", kind: "chapter", part: "第二部分：上下文、工具、记忆与执行沙箱", file: "chapters/part-02-context-tools-execution/ch05-memory-and-filesystem.md" },
  { slug: "ch06", kind: "chapter", part: "第二部分：上下文、工具、记忆与执行沙箱", file: "chapters/part-02-context-tools-execution/ch06-sandbox-and-isolation.md" },
  { slug: "ch07", kind: "chapter", part: "第三部分：编排、控制面与持久执行", file: "chapters/part-03-orchestration-runtime/ch07-multi-agent-and-worktrees.md" },
  { slug: "ch08", kind: "chapter", part: "第三部分：编排、控制面与持久执行", file: "chapters/part-03-orchestration-runtime/ch08-control-plane-and-durability.md" },
  { slug: "ch09", kind: "chapter", part: "第四部分：安全、信任与最小代理权", file: "chapters/part-04-security-trust/ch09-security-and-least-agency.md" },
  { slug: "ch10", kind: "chapter", part: "第五部分：评估、观测与生产基础设施平台", file: "chapters/part-05-eval-observability/ch10-evals-and-benchmarks.md" },
  { slug: "ch11", kind: "chapter", part: "第五部分：评估、观测与生产基础设施平台", file: "chapters/part-05-eval-observability/ch11-observability-and-economics.md" },
  { slug: "ch12", kind: "chapter", part: "第五部分：评估、观测与生产基础设施平台", file: "chapters/part-05-eval-observability/ch12-production-platform.md" },
  { slug: "ch13", kind: "chapter", part: "第六部分：开放协议、交互工程与实战案例", file: "chapters/part-06-protocols-cases/ch13-open-protocol-stack.md" },
  { slug: "ch14", kind: "chapter", part: "第六部分：开放协议、交互工程与实战案例", file: "chapters/part-06-protocols-cases/ch14-agent-interaction-engineering.md" },
  { slug: "ch15", kind: "chapter", part: "第六部分：开放协议、交互工程与实战案例", file: "chapters/part-06-protocols-cases/ch15-case-coding-agent.md" },
  { slug: "ch16", kind: "chapter", part: "第六部分：开放协议、交互工程与实战案例", file: "chapters/part-06-protocols-cases/ch16-case-browser-and-enterprise.md" },
  { slug: "appendix-a", kind: "appendix", part: "附录", file: "appendix/appendix-a-reference-harness.md" },
  { slug: "appendix-b", kind: "appendix", part: "附录", file: "appendix/appendix-b-references.md" },
  { slug: "appendix-c", kind: "appendix", part: "附录", file: "appendix/appendix-c-production-checklist.md" },
  { slug: "appendix-d", kind: "appendix", part: "附录", file: "appendix/appendix-d-glossary.md" },
  { slug: "appendix-e", kind: "appendix", part: "附录", file: "appendix/appendix-e-snapshots-and-triad.md" },
];

export const EN_BOOK_MANIFEST = [
  { slug: "preface", kind: "front", part: null, file: "en/preface.md" },
  { slug: "ch01", kind: "chapter", part: "Part 1: First Principles and the Harness Paradigm", file: "en/chapters/ch01-model-plus-harness.md" },
  { slug: "ch02", kind: "chapter", part: "Part 1: First Principles and the Harness Paradigm", file: "en/chapters/ch02-minimal-agent-loop.md" },
  { slug: "ch03", kind: "chapter", part: "Part 2: Context, Tools, Memory, and Sandboxes", file: "en/chapters/ch03-context-and-kv-cache.md" },
  { slug: "ch04", kind: "chapter", part: "Part 2: Context, Tools, Memory, and Sandboxes", file: "en/chapters/ch04-tools-aci-and-skills.md" },
  { slug: "ch05", kind: "chapter", part: "Part 2: Context, Tools, Memory, and Sandboxes", file: "en/chapters/ch05-memory-and-filesystem.md" },
  { slug: "ch06", kind: "chapter", part: "Part 2: Context, Tools, Memory, and Sandboxes", file: "en/chapters/ch06-sandbox-and-isolation.md" },
  { slug: "ch07", kind: "chapter", part: "Part 3: Orchestration, Control Planes, and Durability", file: "en/chapters/ch07-multi-agent-and-worktrees.md" },
  { slug: "ch08", kind: "chapter", part: "Part 3: Orchestration, Control Planes, and Durability", file: "en/chapters/ch08-control-plane-and-durability.md" },
  { slug: "ch09", kind: "chapter", part: "Part 4: Security, Trust, and Least Agency", file: "en/chapters/ch09-security-and-least-agency.md" },
  { slug: "ch10", kind: "chapter", part: "Part 5: Evaluations, Observability, and Production Platforms", file: "en/chapters/ch10-evals-and-benchmarks.md" },
  { slug: "ch11", kind: "chapter", part: "Part 5: Evaluations, Observability, and Production Platforms", file: "en/chapters/ch11-observability-and-economics.md" },
  { slug: "ch12", kind: "chapter", part: "Part 5: Evaluations, Observability, and Production Platforms", file: "en/chapters/ch12-production-platform.md" },
  { slug: "ch13", kind: "chapter", part: "Part 6: Open Protocols, Interaction Engineering, and Case Studies", file: "en/chapters/ch13-open-protocol-stack.md" },
  { slug: "ch14", kind: "chapter", part: "Part 6: Open Protocols, Interaction Engineering, and Case Studies", file: "en/chapters/ch14-agent-interaction-engineering.md" },
  { slug: "ch15", kind: "chapter", part: "Part 6: Open Protocols, Interaction Engineering, and Case Studies", file: "en/chapters/ch15-case-coding-agent.md" },
  { slug: "ch16", kind: "chapter", part: "Part 6: Open Protocols, Interaction Engineering, and Case Studies", file: "en/chapters/ch16-case-browser-and-enterprise.md" },
  { slug: "appendix-a", kind: "appendix", part: "Appendices", file: "en/appendix/appendix-a-reference-harness.md" },
  { slug: "appendix-c", kind: "appendix", part: "Appendices", file: "en/appendix/appendix-c-production-checklist.md" },
];

export function escapeHtml(str) {
  return String(str)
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
export function renderMath(tex) {
  let s = tex.trim();
  s = s.replaceAll("{,}", ",");
  s = s.replace(/\\(?:left|right)\./g, "");
  s = s.replace(/\\(?:left|right|Bigl|Bigr|bigl|bigr|Big|big)(?=[^A-Za-z])/g, "");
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
      if (expr.startsWith("\\text", i) && !/[A-Za-z]/.test(expr[i + 5] ?? "")) {
        const arg = readBalancedBraces(expr, i + 5);
        if (arg) {
          out += `<span class="m-text">${escapeHtml(arg.content)}</span>`;
          i = arg.endIdx;
          continue;
        }
      }
      if (expr.startsWith("\\operatorname", i) && !/[A-Za-z]/.test(expr[i + 13] ?? "")) {
        const arg = readBalancedBraces(expr, i + 13);
        if (arg) {
          out += `<span class="m-text">${escapeHtml(arg.content)}</span>`;
          i = arg.endIdx;
          continue;
        }
      }
      if (expr.startsWith("\\mathbf", i) && !/[A-Za-z]/.test(expr[i + 7] ?? "")) {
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

      const spaceCmdMap = [
        ["\\;", "&#8201;"],
        ["\\,", "&#8201;"],
        ["\\:", "&#8201;"],
        ["\\!", ""],
      ];
      let matchedSpace = false;
      for (const [cmd, rep] of spaceCmdMap) {
        if (expr.startsWith(cmd, i)) {
          out += rep;
          i += cmd.length;
          matchedSpace = true;
          break;
        }
      }
      if (matchedSpace) continue;

      const cmdMap = [
        ["\\leftrightarrow", " ↔ "],
        ["\\rightarrow", " → "],
        ["\\leftarrow", " ← "],
        ["\\qquad", "&emsp;&emsp;"],
        ["\\quad", "&emsp;"],
        ["\\approx", " ≈ "],
        ["\\times", " × "],
        ["\\lceil", "⌈"],
        ["\\rceil", "⌉"],
        ["\\lfloor", "⌊"],
        ["\\rfloor", "⌋"],
        ["\\ldots", "…"],
        ["\\cdots", "⋯"],
        ["\\infty", "∞"],
        ["\\Delta", "Δ"],
        ["\\cdot", " · "],
        ["\\dots", "…"],
        ["\\leq", " ≤ "],
        ["\\geq", " ≥ "],
        ["\\neq", " ≠ "],
        ["\\max", '<span class="m-text">max</span>'],
        ["\\min", '<span class="m-text">min</span>'],
        ["\\log", '<span class="m-text">log</span>'],
        ["\\exp", '<span class="m-text">exp</span>'],
        ["\\arg", '<span class="m-text">arg</span>'],
        ["\\lim", '<span class="m-text">lim</span>'],
        ["\\sup", '<span class="m-text">sup</span>'],
        ["\\inf", '<span class="m-text">inf</span>'],
        ["\\ln", '<span class="m-text">ln</span>'],
        ["\\le", " ≤ "],
        ["\\ge", " ≥ "],
        ["\\ne", " ≠ "],
        ["\\to", " → "],
        ["\\pm", " ± "],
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

/**
 * Zero-dependency single-pass lexical syntax highlighter for publication HTML/PDF code blocks.
 */
const TS_KEYWORDS = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
  "default", "delete", "do", "else", "enum", "export", "extends", "finally", "for",
  "from", "function", "if", "implements", "import", "in", "instanceof", "interface",
  "let", "new", "of", "private", "protected", "public", "readonly", "return", "static",
  "switch", "this", "throw", "try", "type", "typeof", "var", "void", "while", "yield",
]);

const TS_LITERALS = new Set(["true", "false", "null", "undefined", "NaN", "Infinity"]);

const SQL_KEYWORDS = new Set([
  "ADD", "ALTER", "AND", "AS", "ASC", "BEGIN", "BIGINT", "BOOLEAN", "BY", "CASCADE",
  "CHECK", "COALESCE", "COLUMN", "COMMIT", "CONFLICT", "CONSTRAINT", "CREATE", "CURRENT_TIMESTAMP",
  "DEFAULT", "DELETE", "DESC", "DISTINCT", "DO", "DROP", "ELSE", "END", "EXISTS",
  "FALSE", "FOREIGN", "FROM", "GRANT", "GROUP", "HAVING", "IF", "IN", "INDEX", "INSERT",
  "INT", "INTEGER", "INTO", "IS", "JOIN", "JSONB", "KEY", "LEFT", "LIMIT", "NOT",
  "NOTHING", "NULL", "ON", "OR", "ORDER", "PRIMARY", "REFERENCES", "RETURNING", "REVOKE",
  "ROLE", "SELECT", "SET", "TABLE", "TEXT", "THEN", "TIMESTAMPTZ", "TRUE", "UNIQUE",
  "UPDATE", "USAGE", "VALUES", "WHEN", "WHERE", "WITH",
]);

const BASH_KEYWORDS = new Set([
  "cd", "curl", "docker", "echo", "export", "fi", "for", "git", "if", "node", "npm",
  "npx", "psql", "set", "then", "true", "false", "while", "done", "do",
]);

export function highlightCode(rawCode, rawLang) {
  const lang = (rawLang || "text").toLowerCase();
  const code = String(rawCode);

  if (lang === "json" || lang === "jsonc") {
    const re = /("(?:\\.|[^"\\])*")(\s*:)?|(\b-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|\b(true|false|null)\b|(\/\/[^\n]*)/g;
    let out = "";
    let last = 0;
    for (const m of code.matchAll(re)) {
      if (m.index > last) out += escapeHtml(code.slice(last, m.index));
      if (m[1] !== undefined) {
        if (m[2]) {
          out += `<span class="tok-prop">${escapeHtml(m[1])}</span>${escapeHtml(m[2])}`;
        } else {
          out += `<span class="tok-str">${escapeHtml(m[1])}</span>`;
        }
      } else if (m[3] !== undefined) {
        out += `<span class="tok-num">${escapeHtml(m[3])}</span>`;
      } else if (m[4] !== undefined) {
        out += `<span class="tok-lit">${escapeHtml(m[4])}</span>`;
      } else if (m[5] !== undefined) {
        out += `<span class="tok-com">${escapeHtml(m[5])}</span>`;
      }
      last = m.index + m[0].length;
    }
    if (last < code.length) out += escapeHtml(code.slice(last));
    return out;
  }

  if (lang === "ts" || lang === "typescript" || lang === "js" || lang === "javascript" || lang === "mjs") {
    const re = /(\/\*[\s\S]*?\*\/|\/\/[^\n]*)|(`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\b0x[0-9a-fA-F]+\b|\b\d+(?:_\d+)*(?:\.\d+)?\b)|(\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g;
    let out = "";
    let last = 0;
    for (const m of code.matchAll(re)) {
      if (m.index > last) out += escapeHtml(code.slice(last, m.index));
      if (m[1] !== undefined) {
        out += `<span class="tok-com">${escapeHtml(m[1])}</span>`;
      } else if (m[2] !== undefined) {
        out += `<span class="tok-str">${escapeHtml(m[2])}</span>`;
      } else if (m[3] !== undefined) {
        out += `<span class="tok-num">${escapeHtml(m[3])}</span>`;
      } else if (m[4] !== undefined) {
        const w = m[4];
        if (TS_KEYWORDS.has(w)) {
          out += `<span class="tok-kw">${escapeHtml(w)}</span>`;
        } else if (TS_LITERALS.has(w)) {
          out += `<span class="tok-lit">${escapeHtml(w)}</span>`;
        } else if (/^[A-Z][A-Za-z0-9_]*$/.test(w) && !/^[A-Z0-9_]+$/.test(w)) {
          out += `<span class="tok-type">${escapeHtml(w)}</span>`;
        } else {
          out += escapeHtml(w);
        }
      }
      last = m.index + m[0].length;
    }
    if (last < code.length) out += escapeHtml(code.slice(last));
    return out;
  }

  if (lang === "sql") {
    const re = /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:''|[^'])*')|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
    let out = "";
    let last = 0;
    for (const m of code.matchAll(re)) {
      if (m.index > last) out += escapeHtml(code.slice(last, m.index));
      if (m[1] !== undefined) {
        out += `<span class="tok-com">${escapeHtml(m[1])}</span>`;
      } else if (m[2] !== undefined) {
        out += `<span class="tok-str">${escapeHtml(m[2])}</span>`;
      } else if (m[3] !== undefined) {
        out += `<span class="tok-num">${escapeHtml(m[3])}</span>`;
      } else if (m[4] !== undefined) {
        if (SQL_KEYWORDS.has(m[4].toUpperCase())) {
          out += `<span class="tok-kw">${escapeHtml(m[4])}</span>`;
        } else {
          out += escapeHtml(m[4]);
        }
      }
      last = m.index + m[0].length;
    }
    if (last < code.length) out += escapeHtml(code.slice(last));
    return out;
  }

  if (lang === "bash" || lang === "sh" || lang === "shell" || lang === "zsh") {
    const re = /(#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:[^'])*')|(\$\{?[A-Za-z_][A-Za-z0-9_]*\}?)|(\s--?[A-Za-z0-9_-]+)|(\b[A-Za-z_][A-Za-z0-9_-]*\b)/g;
    let out = "";
    let last = 0;
    for (const m of code.matchAll(re)) {
      if (m.index > last) out += escapeHtml(code.slice(last, m.index));
      if (m[1] !== undefined) {
        out += `<span class="tok-com">${escapeHtml(m[1])}</span>`;
      } else if (m[2] !== undefined) {
        out += `<span class="tok-str">${escapeHtml(m[2])}</span>`;
      } else if (m[3] !== undefined) {
        out += `<span class="tok-type">${escapeHtml(m[3])}</span>`;
      } else if (m[4] !== undefined) {
        out += `<span class="tok-num">${escapeHtml(m[4])}</span>`;
      } else if (m[5] !== undefined) {
        if (BASH_KEYWORDS.has(m[5])) {
          out += `<span class="tok-kw">${escapeHtml(m[5])}</span>`;
        } else {
          out += escapeHtml(m[5]);
        }
      }
      last = m.index + m[0].length;
    }
    if (last < code.length) out += escapeHtml(code.slice(last));
    return out;
  }

  if (lang === "yaml" || lang === "yml") {
    return code
      .split("\n")
      .map((line) => {
        if (/^\s*#/.test(line)) return `<span class="tok-com">${escapeHtml(line)}</span>`;
        const kv = /^(\s*)([A-Za-z0-9_.-]+)(:)(\s*)(.*)$/.exec(line);
        if (kv) {
          const val = kv[5];
          const hlVal =
            /^(true|false|null)$/i.test(val)
              ? `<span class="tok-lit">${escapeHtml(val)}</span>`
              : /^-?\d+(?:\.\d+)?$/.test(val)
                ? `<span class="tok-num">${escapeHtml(val)}</span>`
                : /^["'].*["']$/.test(val)
                  ? `<span class="tok-str">${escapeHtml(val)}</span>`
                  : escapeHtml(val);
          return `${escapeHtml(kv[1])}<span class="tok-prop">${escapeHtml(kv[2])}</span>:${escapeHtml(kv[4])}${hlVal}`;
        }
        return escapeHtml(line);
      })
      .join("\n");
  }

  if (lang === "http") {
    return code
      .split("\n")
      .map((line, idx) => {
        if (idx === 0 && /^(GET|POST|PUT|DELETE|PATCH|HTTP\/)/.test(line)) {
          return `<span class="tok-kw">${escapeHtml(line)}</span>`;
        }
        const hdr = /^([A-Za-z0-9-]+)(:\s*)(.*)$/.exec(line);
        if (hdr) {
          return `<span class="tok-prop">${escapeHtml(hdr[1])}</span>${escapeHtml(hdr[2])}<span class="tok-str">${escapeHtml(hdr[3])}</span>`;
        }
        return escapeHtml(line);
      })
      .join("\n");
  }

  return escapeHtml(code);
}

/**
 * Generates deterministic, position-independent heading IDs so inserting a new heading
 * never invalidates existing deep links or external bookmarks.
 */
export function makeStableHeadingId(rawTitle, usedIds, prefix = "") {
  const plain = rawTitle
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .trim();

  let base;
  const numbered = /^([A-Za-z]?\d+(?:\.\d+)+)\b/.exec(plain);
  if (numbered) {
    base = `s-${numbered[1].toLowerCase().replaceAll(".", "-")}`;
  } else {
    const slug = plain
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_-]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
    base = slug ? `s-${slug}` : "s-section";
  }

  if (prefix) {
    base = `${prefix}-${base}`;
  }

  let id = base;
  let n = 2;
  while (usedIds.has(id)) {
    id = `${base}-${n++}`;
  }
  usedIds.add(id);
  return id;
}

export function createRenderContext(options = {}) {
  return {
    svgCounter: 0,
    usedHeadingIds: new Set(),
    headings: [],
    preferPrintCidFonts: Boolean(options.preferPrintCidFonts),
    stripSvgFiltersForPrint: Boolean(options.stripSvgFiltersForPrint ?? options.preferPrintCidFonts),
    resolveHref: options.resolveHref ?? ((_mdAbsPath, href) => href),
    headingIdPrefix: options.headingIdPrefix ?? "",
  };
}

/**
 * Inlines a local SVG file and namespaces every `id="..."` / `url(#...)` / `href="#..."`
 * so all 46 SVGs coexist cleanly in one HTML document with zero collisions.
 */
export function inlineSvgDiagram(mdAbsPath, relHref, altText, ctx) {
  const svgAbs = path.resolve(path.dirname(mdAbsPath), relHref);
  if (!existsSync(svgAbs)) {
    throw new Error(`Missing SVG diagram referenced from ${mdAbsPath}: ${relHref}`);
  }
  const idx = ++ctx.svgCounter;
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

  // For print-to-PDF builds:
  // 1. Prefer CID-embeddable CJK TrueType fonts over macOS AAT `.ttc` fonts (`PingFang SC` / `Hiragino Sans GB`).
  // 2. Strip `<feDropShadow>` filter references (`filter="url(#...)"`), which otherwise cause Chromium/Skia
  //    to rasterize every shadowed SVG card + its text into hundreds of 300-DPI bitmaps inside the PDF!
  if (ctx.preferPrintCidFonts) {
    raw = raw.replace(
      /font-family="([^"]*(?:PingFang SC|Hiragino Sans GB)[^"]*)"/g,
      `font-family="'Noto Sans CJK SC', 'Noto Sans SC', 'STHeiti', 'Heiti SC', 'Microsoft YaHei', sans-serif"`
    );
    raw = raw.replace(
      /font-family="([^"]*monospace[^"]*)"/g,
      (full, inner) =>
        inner.includes("STHeiti")
          ? full
          : `font-family="'SF Mono', Menlo, Consolas, 'Noto Sans CJK SC', 'STHeiti', monospace"`
    );
  }
  if (ctx.stripSvgFiltersForPrint) {
    raw = raw.replace(/\s+filter="url\(#[^"]+\)"/g, "");
    raw = raw.replace(/<filter\b[^>]*>[\s\S]*?<\/filter>/g, "");
  }

  raw = raw.replace(/<svg\b([^>]*)>/i, (_full, attrs) => {
    const cleanedAttrs = attrs
      .replace(/\s+width="[^"]*"/gi, "")
      .replace(/\s+height="[^"]*"/gi, "")
      .replace(/\s+style="[^"]*"/gi, "");
    return `<svg${cleanedAttrs} class="diagram-svg" preserveAspectRatio="xMidYMid meet">`;
  });

  return `<figure class="diagram">${raw}<figcaption>${escapeHtml(altText)}</figcaption></figure>`;
}

export function renderInline(rawText, mdAbsPath, ctx, sharedTokens = null) {
  const tokens = sharedTokens ?? [];
  const stash = (html) => {
    const key = `\uE000T${tokens.length}\uE001`;
    tokens.push(html);
    return key;
  };

  let text = rawText.replace(/`([^`\n]+)`/g, (_, code) => stash(`<code>${escapeHtml(code)}</code>`));

  text = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, href) => {
    if (href.endsWith(".svg")) {
      return stash(inlineSvgDiagram(mdAbsPath, href.trim(), alt, ctx));
    }
    return stash(`<img src="${escapeHtml(href.trim())}" alt="${escapeHtml(alt)}" />`);
  });

  text = text.replace(/(?<!\$)\$(?!\$|\s)([^$\n]{1,140}?)(?<!\s)\$(?!\$)/g, (full, expr) => {
    const strippedTextCmd = expr.replace(/\\text\{[^}]*\}/g, "");
    if (/[\u4e00-\u9fff]/.test(strippedTextCmd) || /MTok|USD|\/月|\/天|美元/.test(strippedTextCmd)) {
      return full;
    }
    return stash(`<span class="math-inline">${renderMath(expr)}</span>`);
  });

  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) => {
    const resolved = ctx.resolveHref(mdAbsPath, href.trim());
    // Share the parent `tokens` array so inline code inside links (e.g., `[`name`](foo.md)`)
    // preserves its stashed placeholder instead of resolving against an empty child array.
    const inner = renderInline(label, mdAbsPath, ctx, tokens);
    const isExt = /^https?:\/\//.test(resolved);
    const attrs = isExt ? ' target="_blank" rel="noopener noreferrer"' : "";
    return stash(`<a href="${escapeHtml(resolved)}"${attrs}>${inner}</a>`);
  });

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
      return `${stash(`<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a>`)}${trail}`;
    }
  );

  text = escapeHtml(text);

  // Support nested italic inside bold (e.g., `**...（*Lost in the Middle*）**`) cleanly without stray `**`
  text = text.replace(/\*\*((?:(?!\*\*).)+?)\*\*/g, (_, inner) => {
    const renderedInner = inner.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>");
    return `<strong>${renderedInner}</strong>`;
  });
  text = text.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>");

  if (sharedTokens !== null) {
    return text;
  }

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

export function renderMarkdown(mdText, mdAbsPath, ctx) {
  const lines = mdText.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === "") {
      i++;
      continue;
    }

    if (line.trim().startsWith("$$")) {
      const mathLines = [];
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
      const highlighted = highlightCode(codeLines.join("\n"), lang);
      out.push(
        `<pre class="code-block lang-${escapeHtml(lang)}"><code>${highlighted}</code></pre>`
      );
      continue;
    }

    if (/^\s*[-*_]{3,}\s*$/.test(line)) {
      out.push("<hr />");
      i++;
      continue;
    }

    const hMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (hMatch) {
      const level = hMatch[1].length;
      const rawTitle = hMatch[2].trim();
      const content = renderInline(rawTitle, mdAbsPath, ctx);
      const hid = makeStableHeadingId(rawTitle, ctx.usedHeadingIds, ctx.headingIdPrefix);
      if (level >= 2 && level <= 3) {
        const plainText = rawTitle
          .replace(/`([^`]+)`/g, "$1")
          .replace(/\*\*([^*]+)\*\*/g, "$1")
          .replace(/\*([^*]+)\*/g, "$1")
          .replace(/\$([^$]+)\$/g, (_, m) => m.replace(/\^2\b/g, "²").replace(/\^k\b/g, "ᵏ"));
        ctx.headings.push({ level, id: hid, text: plainText });
      }
      out.push(`<h${level} id="${hid}">${content}</h${level}>`);
      i++;
      continue;
    }

    const imgMatch = /^!\[([^\]]*)\]\(([^)]+)\)\s*$/.exec(line.trim());
    if (imgMatch && imgMatch[2].trim().endsWith(".svg")) {
      out.push(inlineSvgDiagram(mdAbsPath, imgMatch[2].trim(), imgMatch[1], ctx));
      i++;
      continue;
    }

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
            `<th style="text-align:${aligns[idx] ?? "left"}">${renderInline(h, mdAbsPath, ctx)}</th>`
        )
        .join("")}</tr></thead>`;
      const tbody = `<tbody>${rows
        .map(
          (r) =>
            `<tr>${headers
              .map(
                (_, idx) =>
                  `<td style="text-align:${aligns[idx] ?? "left"}">${renderInline(r[idx] ?? "", mdAbsPath, ctx)}</td>`
              )
              .join("")}</tr>`
        )
        .join("")}</tbody>`;
      out.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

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
      const innerHtml = renderMarkdown(rawBq, mdAbsPath, ctx);
      out.push(`<blockquote class="${cls}">${innerHtml}</blockquote>`);
      continue;
    }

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
          const main = renderInline(it.text, mdAbsPath, ctx);
          const sub =
            it.subLines.length > 0
              ? renderMarkdown(it.subLines.join("\n"), mdAbsPath, ctx)
              : "";
          return `<li>${main}${sub}</li>`;
        })
        .join("");
      const openTag = ordered && startNum !== 1 ? `<ol start="${startNum}">` : `<${tag}>`;
      out.push(`${openTag}${renderedItems}</${tag}>`);
      continue;
    }

    if (/^\[\d+\]\s+/.test(line.trim())) {
      const refHtml = renderInline(line.trim(), mdAbsPath, ctx);
      out.push(`<p class="ref-item">${refHtml}</p>`);
      i++;
      continue;
    }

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
      out.push(`<p>${renderInline(paraLines.join(" "), mdAbsPath, ctx)}</p>`);
    } else {
      i++;
    }
  }

  return out.join("\n");
}

export function loadBookSections() {
  return BOOK_MANIFEST.map((item, idx) => {
    const absPath = path.join(ROOT, item.file);
    const md = readFileSync(absPath, "utf8");
    const titleMatch = /^#\s+(.+)$/m.exec(md);
    const title = titleMatch ? titleMatch[1].trim() : path.basename(item.file, ".md");
    const anchor = `sec-${String(idx + 1).padStart(2, "0")}`;
    return { ...item, absPath, md, title, anchor, index: idx };
  });
}

export function loadEnBookSections() {
  return EN_BOOK_MANIFEST.map((item, idx) => {
    const absPath = path.join(ROOT, item.file);
    const md = readFileSync(absPath, "utf8");
    const titleMatch = /^#\s+(.+)$/m.exec(md);
    const title = titleMatch ? titleMatch[1].trim() : path.basename(item.file, ".md");
    const anchor = `sec-${String(idx + 1).padStart(2, "0")}`;
    return { ...item, absPath, md, title, anchor, index: idx };
  });
}

/**
 * Strips Markdown formatting for full-text search while PRESERVING underscores (`_`)
 * so technical identifiers (`allowed_principals`, `lease_epoch`, `OPENAI_API_KEY`) stay searchable.
 */
export function stripMarkdownForSearch(md) {
  return md
    .replace(/```[\s\S]*?```/g, (block) =>
      block.replace(/^```[^\n]*\n?/, "").replace(/```$/, " ")
    )
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, " $1 ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, " $1 ")
    .replace(/[#>*`|~]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Splits a section's Markdown into subsection search entries (`h1` intro + each `h2`/`h3`)
 * with deterministic stable anchor IDs matching `renderMarkdown`.
 */
export function extractSectionSearchChunks(sec) {
  const usedIds = new Set();
  const lines = sec.md.replace(/\r\n/g, "\n").split("\n");
  const chunks = [];
  let current = {
    slug: sec.slug,
    hash: "",
    chapterTitle: sec.title,
    sectionTitle: sec.title,
    lines: [],
  };
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    const openFence = /^(`{3,})/.exec(trimmed);
    if (fenceLen === 0 && openFence) {
      fenceLen = openFence[1].length;
      current.lines.push(line);
      continue;
    }
    if (fenceLen > 0) {
      const closeFence = /^(`{3,})\s*$/.exec(trimmed);
      if (closeFence && closeFence[1].length >= fenceLen) {
        fenceLen = 0;
      }
      current.lines.push(line);
      continue;
    }
    const hm = /^(#{1,4})\s+(.+)$/.exec(line);
    if (hm) {
      const level = hm[1].length;
      const rawTitle = hm[2].trim();
      const hid = makeStableHeadingId(rawTitle, usedIds, "");
      if (level === 2 || level === 3) {
        const bodyText = stripMarkdownForSearch(current.lines.join("\n"));
        if (bodyText) {
          chunks.push({
            slug: current.slug,
            hash: current.hash,
            chapterTitle: current.chapterTitle,
            sectionTitle: current.sectionTitle,
            body: bodyText,
          });
        }
        const cleanHeading = rawTitle
          .replace(/`([^`]+)`/g, "$1")
          .replace(/\*\*([^*]+)\*\*/g, "$1")
          .replace(/\*([^*]+)\*/g, "$1");
        current = {
          slug: sec.slug,
          hash: `#${hid}`,
          chapterTitle: sec.title,
          sectionTitle: cleanHeading,
          lines: [],
        };
        continue;
      }
    }
    current.lines.push(line);
  }
  const tailBody = stripMarkdownForSearch(current.lines.join("\n"));
  if (tailBody) {
    chunks.push({
      slug: current.slug,
      hash: current.hash,
      chapterTitle: current.chapterTitle,
      sectionTitle: current.sectionTitle,
      body: tailBody,
    });
  }
  return chunks;
}

function collectFilesRecursive(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === ".git") continue;
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) collectFilesRecursive(full, predicate, out);
    else if (predicate(full)) out.push(full);
  }
  return out;
}

/**
 * Computes exact live build-time repository metrics so landing pages, covers, and QA gates
 * never rely on stale hand-typed numbers.
 */
export function computeBookStats() {
  const sections = loadBookSections();
  let hanziCount = 0;
  let proseWordCount = 0;

  for (const sec of sections) {
    // Strip fenced code blocks and URLs before counting editorial prose volume
    const proseOnly = sec.md
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/https?:\/\/\S+/g, " ");
    const hanzi = proseOnly.match(/[\u4e00-\u9fff]/g);
    const words = proseOnly.match(/[\u4e00-\u9fff]|[A-Za-z0-9_]+/g);
    hanziCount += hanzi ? hanzi.length : 0;
    proseWordCount += words ? words.length : 0;
  }

  const chapterCount = sections.filter((s) => s.kind === "chapter").length;
  const appendixCount = sections.filter((s) => s.kind === "appendix").length;

  const svgFiles = collectFilesRecursive(path.join(ROOT, "assets", "diagrams"), (p) =>
    p.endsWith(".svg")
  );
  const tsFiles = collectFilesRecursive(path.join(ROOT, "code-examples"), (p) =>
    p.endsWith(".ts")
  );
  const tsLines = tsFiles.reduce((sum, f) => {
    const content = readFileSync(f, "utf8");
    if (!content) return sum;
    return sum + content.replace(/\r?\n$/, "").split("\n").length;
  }, 0);
  const testFiles = collectFilesRecursive(path.join(ROOT, "code-examples", "tests"), (p) =>
    p.endsWith(".test.ts")
  );
  const testCount = testFiles.reduce((sum, f) => {
    const matches = readFileSync(f, "utf8").match(/^\s*test\(/gm);
    return sum + (matches ? matches.length : 0);
  }, 0);

  const appB = readFileSync(path.join(ROOT, "appendix", "appendix-b-references.md"), "utf8");
  const refCount = (appB.match(/^\d+\.\s+\*\*/gm) ?? []).length;

  const roundedHanziWan = Math.round(hanziCount / 10000);
  const roundedTsThousands = Math.floor(tsLines / 1000) * 1000;

  return {
    chapterCount,
    appendixCount,
    svgCount: svgFiles.length,
    tsLines,
    tsLinesLabel: `${roundedTsThousands.toLocaleString("en-US")}+`,
    testCount,
    refCount,
    hanziCount,
    proseWordCount,
    hanziWanLabel: `约 ${roundedHanziWan} 万汉字`,
  };
}

export function computeEnBookStats() {
  const base = computeBookStats();
  const sections = loadEnBookSections();
  let enWordCount = 0;
  for (const sec of sections) {
    const proseOnly = sec.md
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/https?:\/\/\S+/g, " ");
    const words = proseOnly.match(/[A-Za-z0-9_'-]+/g);
    enWordCount += words ? words.length : 0;
  }
  const enChapterCount = sections.filter((s) => s.kind === "chapter").length;
  const enAppendixCount = sections.filter((s) => s.kind === "appendix").length;
  const enSvgFiles = collectFilesRecursive(path.join(ROOT, "assets", "diagrams-en"), (p) =>
    p.endsWith(".svg")
  );
  const roundedWordsK = Math.round(enWordCount / 1000);
  return {
    ...base,
    enChapterCount,
    enAppendixCount,
    enSvgCount: enSvgFiles.length,
    enWordCount,
    enWordsLabel: `~${roundedWordsK.toLocaleString("en-US")}k words`,
  };
}
