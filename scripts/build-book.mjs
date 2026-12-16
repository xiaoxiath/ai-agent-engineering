#!/usr/bin/env node
/**
 * Zero-dependency publication HTML + vector PDF builder for 《AI Agent 工程（第 2 版 / 2026）》.
 *
 * Key publishing features:
 *   - 46 inline vector SVGs (in print PDF mode, `<feDropShadow>` SVG filters are stripped so
 *     Chromium/Skia emits 100% pure vector geometry + selectable text instead of raster bitmaps)
 *   - Offline semantic math & zero-dependency syntax highlighting
 *   - CID-embeddable CJK TrueType font stack for compact PDFs (reduces Type 3 subsets from 1,300+ down to residual symbol/emoji glyphs)
 *   - Native Chrome DevTools Protocol (CDP) `generateDocumentOutline: true` sidebar bookmarks (`/Outlines`) with unified timeout & close safety
 *   - Two-pass exact printed page numbers with dotted leaders on Page 2 TOC + Pass-2 verification
 *
 * Usage:
 *   node scripts/build-book.mjs                     # builds ZH HTML and PDF (when Chrome/Chromium is available)
 *   node scripts/build-book.mjs --lang en           # builds EN HTML and PDF (`ai-agent-engineering-v2-en.*`)
 *   node scripts/build-book.mjs --html-only         # builds standalone HTML only
 *   node scripts/build-book.mjs --out-dir dist      # custom output directory
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  computeBookStats,
  computeEnBookStats,
  createRenderContext,
  escapeHtml,
  GITHUB_BASE,
  loadBookSections,
  loadEnBookSections,
  renderMarkdown,
  ROOT,
} from "./book-core.mjs";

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

const SITE_ORIGIN = "https://xiaoxiath.github.io/ai-agent-engineering";

function buildHtmlDocument({ lang = "zh", pageNumbers = null, preferPrintCidFonts = false } = {}) {
  const isEn = lang === "en";
  const stats = isEn ? computeEnBookStats() : computeBookStats();
  const sections = isEn ? loadEnBookSections() : loadBookSections();
  const sectionAnchorByRelPath = new Map(sections.map((s) => [s.file, s.anchor]));

  const resolveHrefForBook = (mdAbsPath, href) => {
    if (/^(https?:\/\/|mailto:|#)/.test(href)) return href;
    const [filePart, hashPart] = href.split("#");
    if (!filePart) return `#${hashPart ?? ""}`;
    if (filePart === "../labs/" || filePart === "./labs/" || filePart === "labs/") {
      return `${SITE_ORIGIN}/${isEn ? "en/labs/" : "labs/"}${hashPart ? `#${hashPart}` : ""}`;
    }
    const targetAbs = path.resolve(path.dirname(mdAbsPath), filePart);
    const relToRoot = path.relative(ROOT, targetAbs).replaceAll(path.sep, "/");
    if (relToRoot === "en/labs" || relToRoot === "labs") {
      return `${SITE_ORIGIN}/${relToRoot}/${hashPart ? `#${hashPart}` : ""}`;
    }
    if (sectionAnchorByRelPath.has(relToRoot)) {
      return `#${sectionAnchorByRelPath.get(relToRoot)}`;
    }
    return `${GITHUB_BASE}${relToRoot}${hashPart ? `#${hashPart}` : ""}`;
  };

  const ctx = createRenderContext({
    preferPrintCidFonts,
    stripSvgFiltersForPrint: preferPrintCidFonts,
    resolveHref: resolveHrefForBook,
  });

  const tocChunks = [];
  let lastPart = null;
  for (const sec of sections) {
    if (sec.part && sec.part !== lastPart) {
      tocChunks.push(`<div class="toc-part">${escapeHtml(sec.part)}</div>`);
      lastPart = sec.part;
    }
    const pnum = pageNumbers?.get(sec.anchor);
    const pnumHtml =
      pnum !== undefined
        ? `<span class="toc-dots" aria-hidden="true"></span><span class="toc-pnum">${pnum}</span>`
        : "";
    tocChunks.push(
      `<div class="toc-item toc-${sec.kind}"><a href="#${sec.anchor}"><span class="toc-title">${escapeHtml(sec.title)}</span>${pnumHtml}</a></div>`
    );
  }

  const bodyChunks = [];
  let currentPart = null;
  for (const sec of sections) {
    let partHeader = "";
    if (sec.part && sec.part !== currentPart) {
      partHeader = `<div class="part-kicker">${escapeHtml(sec.part)}</div>`;
      currentPart = sec.part;
    }
    ctx.headingIdPrefix = sec.slug;
    const html = renderMarkdown(sec.md, sec.absPath, ctx);
    bodyChunks.push(
      `<section id="${sec.anchor}" class="book-section kind-${sec.kind}">${partHeader}${html}</section>`
    );
  }

  // Print PDF prefers CID-embeddable CJK TrueType (`Noto Sans CJK SC`, `STHeiti`) for ZH to reduce
  // macOS AAT `.ttc` Type 3 font bloat; EN uses clean Latin sans-serif for compact vector PDFs.
  const sansFont = isEn
    ? '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif'
    : preferPrintCidFonts
      ? '"Noto Sans CJK SC", "Noto Sans SC", "STHeiti", "Heiti SC", "Microsoft YaHei", -apple-system, sans-serif'
      : '"PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "STHeiti", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, sans-serif';
  const monoFont = isEn
    ? '"JetBrains Mono", "SFMono-Regular", Menlo, Monaco, Consolas, "Liberation Mono", monospace'
    : preferPrintCidFonts
      ? '"JetBrains Mono", "SFMono-Regular", Menlo, Monaco, Consolas, "Noto Sans CJK SC", "STHeiti", monospace'
      : '"JetBrains Mono", "SFMono-Regular", Menlo, Monaco, Consolas, monospace';
  const svgSansFont = isEn
    ? "Inter, -apple-system, Segoe UI, Helvetica Neue, Arial, sans-serif"
    : preferPrintCidFonts
      ? "Noto Sans CJK SC, Noto Sans SC, STHeiti, Heiti SC, Microsoft YaHei, sans-serif"
      : "PingFang SC, Noto Sans CJK SC, STHeiti, sans-serif";

  const docTitle = isEn
    ? "AI Agent Engineering (2nd Ed. / 2026) — English Edition — Keith"
    : "AI Agent 工程（第 2 版 / 2026）— Keith";
  const runningLeft = isEn
    ? "AI Agent Engineering (2nd Ed. / 2026)"
    : "AI Agent 工程（第 2 版 / 2026）";
  const runningRight = isEn ? "Keith" : "Keith 著";
  const coverTitleFontSize = isEn ? "35pt" : "42pt";

  const html = `<!DOCTYPE html>
<html lang="${isEn ? "en" : "zh-CN"}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(docTitle)}</title>
<style>
  @page {
    size: A4;
    margin: 20mm 15mm 20mm 15mm;
    @top-left {
      content: "${runningLeft}";
      font-family: ${sansFont};
      font-size: 7.8pt;
      color: #64748b;
    }
    @top-right {
      content: "${runningRight}";
      font-family: ${sansFont};
      font-size: 7.8pt;
      color: #64748b;
    }
    @bottom-center {
      content: "— " counter(page) " —";
      font-family: ${sansFont};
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
    font-family: ${sansFont};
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
  .cover-title {
    font-size: ${coverTitleFontSize};
    font-weight: 700;
    line-height: 1.1;
    margin: 0 0 11px 0;
    letter-spacing: -0.015em;
    color: #ffffff;
    -webkit-text-stroke: 0.6px #ffffff;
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
    font-family: ${sansFont};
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
    padding: 3mm 0;
  }
  .toc-page h1 {
    font-size: 18pt;
    margin: 0 0 12px 0;
    padding-bottom: 8px;
    border-bottom: 2px solid #0f172a;
    color: #0f172a;
  }
  .toc-part {
    font-size: 9.6pt;
    font-weight: 700;
    color: #1e3a8a;
    margin: 10px 0 2.5px 0;
    letter-spacing: 0.02em;
  }
  .toc-item {
    font-size: 9.2pt;
    line-height: 1.5;
    padding-left: 12px;
  }
  .toc-item.toc-front { padding-left: 0; font-weight: 600; margin-bottom: 4px; }
  .toc-item a {
    color: #1f2937;
    text-decoration: none;
    display: flex;
    align-items: baseline;
    gap: 6px;
  }
  .toc-item a:hover { color: #1d4ed8; }
  .toc-title { flex: 0 1 auto; }
  .toc-dots {
    flex: 1 1 auto;
    border-bottom: 1px dotted #cbd5e1;
    transform: translateY(-3px);
    min-width: 14px;
  }
  .toc-pnum {
    flex: 0 0 auto;
    font-family: "SFMono-Regular", Menlo, Consolas, monospace;
    font-size: 8.6pt;
    color: #475569;
    min-width: 24px;
    text-align: right;
  }

  /* Sections & Typography */
  .book-section {
    page-break-before: always;
    break-before: page;
  }
  .kind-front h2 { margin: 13px 0 6px 0; }
  .kind-front p { margin-bottom: 5.5px; }
  .kind-front ul, .kind-front ol { margin: 2px 0 6px 0; }
  .kind-front li { margin: 1.5px 0; }
  .kind-front hr { margin: 8px 0; }
  .kind-front table { margin: 7px 0 9px 0; }
  .kind-front table th, .kind-front table td { padding: 4.5px 7px; }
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
    font-family: ${monoFont};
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
    border-left: 3px solid #2563eb;
    border-radius: 5px;
    padding: 9px 11px;
    margin: 10px 0 12px 0;
    overflow-x: hidden;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: ${monoFont};
    font-size: 7.75pt;
    line-height: 1.46;
    color: #0f172a;
    break-inside: avoid;
  }
  pre.code-block code {
    background: transparent;
    padding: 0;
    font-size: inherit;
    border-radius: 0;
  }
  .tok-kw   { color: #1d4ed8; font-weight: 600; }
  .tok-str  { color: #0f766e; }
  .tok-com  { color: #64748b; font-style: italic; }
  .tok-num  { color: #b45309; }
  .tok-lit  { color: #be123c; font-weight: 600; }
  .tok-type { color: #6d28d9; }
  .tok-prop { color: #0369a1; }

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
  td code { font-size: 7.6pt; overflow-wrap: break-word; }
  td:first-child code { white-space: nowrap; }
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
  .m-text { font-family: ${sansFont}; font-size: 0.92em; }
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
    <svg class="cover-bg-svg" viewBox="0 0 794 1123" preserveAspectRatio="none" aria-hidden="true">
      <rect x="0" y="0" width="794" height="1123" fill="#0B1220" />
      <rect x="0" y="0" width="16" height="1123" fill="#172554" />
      <rect x="0" y="0" width="16" height="340" fill="#2563EB" />
      <rect x="0" y="340" width="16" height="64" fill="#38BDF8" />
      <rect x="0" y="404" width="16" height="14" fill="#F59E0B" />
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
          <span><span class="badge-dot"></span>SECOND EDITION &nbsp;·&nbsp; v2.3 (2026)</span>
          <span>${isEn ? "ENGLISH EDITION · OPEN-SOURCE MONOGRAPH" : "OPEN-SOURCE ENGINEERING MONOGRAPH"}</span>
        </div>

        <div class="cover-hero">
          <p class="cover-en-kicker">${isEn ? "SECOND EDITION · ENGLISH CONCISE MONOGRAPH" : "AI Agent Engineering"}</p>
          <div class="cover-title">${isEn ? "AI Agent Engineering" : "AI Agent 工程"}</div>
          <p class="cover-sub">${isEn ? "From Model + Harness to Production Control Planes" : "从 Model + Harness 到生产级控制面"}</p>
          <div class="cover-formula">
            Production Agent System <span class="op">=</span> Model <span class="op">+</span> Harness <span class="op">+</span> Control Plane
          </div>
        </div>
      </div>

      <div class="cover-artwork">
        <svg viewBox="0 0 640 376" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${isEn ? "Three-Layer Architecture: Model + Harness + Control Plane" : "Model + Harness + Control Plane 三层架构主视觉"}">
          <rect x="2" y="8" width="636" height="360" rx="8" fill="#0F1A2E" stroke="#1E3A5F" stroke-width="1.4" />
          <g stroke="#38BDF8" stroke-width="2" fill="none">
            <path d="M2 30 L2 8 L24 8" />
            <path d="M616 8 L638 8 L638 30" />
            <path d="M2 346 L2 368 L24 368" />
            <path d="M616 368 L638 368 L638 346" />
          </g>
          <text x="22" y="38" fill="#38BDF8" font-family="SFMono-Regular, Menlo, Consolas, monospace" font-size="11.5" font-weight="700" letter-spacing="1.8">03 · CONTROL PLANE</text>
          <text x="618" y="38" text-anchor="end" fill="#94A3B8" font-family="${svgSansFont}" font-size="${isEn ? "10" : "10.5"}">${isEn ? "Sessions · Event Sourcing · Durability · Policy &amp; Budgets · Protocols" : "会话编排 · 事件溯源 · 持久执行 · 策略与预算治理 · 开放协议"}</text>

          <rect x="22" y="56" width="596" height="248" rx="7" fill="#12203A" stroke="#2563EB" stroke-width="1.4" />
          <text x="40" y="82" fill="#93C5FD" font-family="SFMono-Regular, Menlo, Consolas, monospace" font-size="11" font-weight="700" letter-spacing="1.8">02 · DETERMINISTIC HARNESS</text>
          <text x="600" y="82" text-anchor="end" fill="#94A3B8" font-family="${svgSansFont}" font-size="10.5">${isEn ? "Deterministic Loop &amp; Boundary Shell" : "确定性循环与边界外壳"}</text>

          <g font-family="${svgSansFont}" font-size="11">
            <rect x="40" y="102" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
            <text x="53" y="119" fill="#F1F5F9" font-weight="600">${isEn ? "Context &amp; KV Cache" : "上下文 &amp; KV Cache"}</text>
            <text x="53" y="133" fill="#94A3B8" font-size="9.2">${isEn ? "Stable Prefix · 2-Stage Compact" : "稳定前缀 · 两级压缩"}</text>

            <rect x="40" y="153" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
            <text x="53" y="170" fill="#F1F5F9" font-weight="600">${isEn ? "ACI Tools &amp; Skills" : "ACI 工具 &amp; Skills"}</text>
            <text x="53" y="184" fill="#94A3B8" font-size="9.2">${isEn ? "Narrow Contracts · Code Mode" : "窄契约 · Code Mode"}</text>

            <rect x="40" y="204" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
            <text x="53" y="221" fill="#F1F5F9" font-weight="600">${isEn ? "File-First Memory" : "文件优先记忆"}</text>
            <text x="53" y="235" fill="#94A3B8" font-size="9.2">${isEn ? "Hybrid RRF · ACL Pre-Filter" : "混合检索 · ACL 隔离"}</text>

            <rect x="434" y="102" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
            <text x="447" y="119" fill="#F1F5F9" font-weight="600">${isEn ? "Sandbox &amp; Worktree" : "沙箱 &amp; Worktree"}</text>
            <text x="447" y="133" fill="#94A3B8" font-size="9.2">${isEn ? "MicroVM · Zero-Cred Proxy" : "MicroVM · 零凭证代理"}</text>

            <rect x="434" y="153" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
            <text x="447" y="170" fill="#F1F5F9" font-weight="600">${isEn ? "Policy &amp; Security" : "安全策略引擎"}</text>
            <text x="447" y="184" fill="#94A3B8" font-size="9.2">${isEn ? "Fail-Closed · Taint Guard" : "Fail-Closed · 污点阻断"}</text>

            <rect x="434" y="204" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
            <text x="447" y="221" fill="#F1F5F9" font-weight="600">${isEn ? "Evals &amp; Economics" : "终态评测 &amp; 成本"}</text>
            <text x="447" y="235" fill="#94A3B8" font-size="9.2">${isEn ? "pass^k · Cache Cost Ledger" : "pass^k · 缓存账本"}</text>
          </g>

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

          <circle cx="320" cy="172" r="74" fill="#0B1324" stroke="#38BDF8" stroke-width="1.5" />
          <circle cx="320" cy="172" r="63" fill="none" stroke="#1E3A8A" stroke-width="1" stroke-dasharray="4 4" />
          <polygon points="320,118 367,145 367,199 320,226 273,199 273,145" fill="#13264A" stroke="#38BDF8" stroke-width="1.25" />
          <circle cx="320" cy="118" r="3.5" fill="#F59E0B" />
          <circle cx="367" cy="199" r="3" fill="#38BDF8" />
          <circle cx="273" cy="199" r="3" fill="#38BDF8" />
          <text x="320" y="166" text-anchor="middle" fill="#FFFFFF" font-family="SFMono-Regular, Menlo, Consolas, monospace" font-size="10.5" font-weight="700" letter-spacing="0.8">01 · MODEL</text>
          <text x="320" y="186" text-anchor="middle" fill="#BAE6FD" font-family="${svgSansFont}" font-size="${isEn ? "9.8" : "10.8"}">${isEn ? "Probabilistic Kernel" : "概率推理内核"}</text>

          <line x1="40" y1="264" x2="600" y2="264" stroke="#1D3357" stroke-width="1" />
          <text x="320" y="287" text-anchor="middle" fill="#CBD5E1" font-family="${svgSansFont}" font-size="${isEn ? "10.6" : "11"}" letter-spacing="${isEn ? "0.2" : "0.8"}">${isEn ? "Contain probabilistic model uncertainty inside deterministic software engineering" : "把概率模型的不确定性，关进确定性软件工程的笼子"}</text>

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
          ${
            isEn
              ? `<div class="cover-metric">
            <div class="cover-metric-num">${stats.enChapterCount}<span class="unit">Ch</span></div>
            <div class="cover-metric-label">6 Parts · ${stats.enAppendixCount} Appendices<br />${escapeHtml(stats.enWordsLabel)} concise edition</div>
          </div>
          <div class="cover-metric">
            <div class="cover-metric-num">${stats.testCount}<span class="unit">Tests</span></div>
            <div class="cover-metric-label">${escapeHtml(stats.tsLinesLabel)} zero-dep TS<br />12 conformance + 20 evals</div>
          </div>
          <div class="cover-metric">
            <div class="cover-metric-num">${stats.enSvgCount}<span class="unit">SVGs</span></div>
            <div class="cover-metric-label">Bespoke English diagrams<br />100% pure vector geometry</div>
          </div>
          <div class="cover-metric">
            <div class="cover-metric-num">${stats.refCount}<span class="unit">Sources</span></div>
            <div class="cover-metric-label">Primary papers &amp; specs<br />Verified source traceability</div>
          </div>`
              : `<div class="cover-metric">
            <div class="cover-metric-num">${stats.chapterCount}<span class="unit">章</span></div>
            <div class="cover-metric-label">6 大部分 · ${stats.appendixCount} 篇附录<br />${escapeHtml(stats.hanziWanLabel)}全栈体系</div>
          </div>
          <div class="cover-metric">
            <div class="cover-metric-num">${stats.testCount}<span class="unit">测试</span></div>
            <div class="cover-metric-label">${escapeHtml(stats.tsLinesLabel)} 行零依赖 TS<br />12 项合规 + 20 题评测</div>
          </div>
          <div class="cover-metric">
            <div class="cover-metric-num">${stats.svgCount}<span class="unit">矢量图</span></div>
            <div class="cover-metric-label">全书定制 SVG 架构图<br />纯矢量无限清晰缩放</div>
          </div>
          <div class="cover-metric">
            <div class="cover-metric-num">${stats.refCount}<span class="unit">出处</span></div>
            <div class="cover-metric-label">一手论文 · 规范 · 源码<br />完整溯源索引与快照</div>
          </div>`
          }
        </div>

        <div class="cover-footer">
          <div>
            <div class="cover-author">${isEn ? "Keith" : "Keith 著"}</div>
            <div>${isEn ? "December 2026 · v2.3 (English Edition)" : "2026 年 12 月 · v2.3"}</div>
          </div>
          <div style="text-align:right">
            <div class="cover-repo">github.com/xiaoxiath/ai-agent-engineering</div>
            <div class="cover-license">${isEn ? "Text CC BY-NC-SA 4.0 &nbsp;·&nbsp; Code MIT License" : "正文 CC BY-NC-SA 4.0 &nbsp;·&nbsp; 配套代码 MIT License"}</div>
          </div>
        </div>
      </div>
    </div>
  </section>

  <section class="toc-page">
    <h1>${isEn ? "Table of Contents" : "目录"}</h1>
    ${tocChunks.join("\n    ")}
  </section>

  ${bodyChunks.join("\n  ")}
</div>
</body>
</html>
`;
  return { html, sections, svgCount: ctx.svgCounter };
}

/**
 * Prints an HTML file to PDF via Chromium DevTools Protocol (`Page.printToPDF`)
 * with unified hard timeout and immediate rejection on WebSocket close or Chrome exit.
 */
async function printPdfWithOutline(chromeBin, htmlAbsPath, pdfAbsPath, timeoutMs = 120000) {
  const profileDir = mkdtempSync(path.join(os.tmpdir(), "book-chrome-cdp-"));
  const proc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  let ws = null;
  let aborted = false;
  const pending = new Map();
  const abortCallbacks = new Set();

  const failAll = (err) => {
    if (aborted) return;
    aborted = true;
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
    for (const cb of abortCallbacks) cb(err);
    abortCallbacks.clear();
  };

  const deadlineTimer = setTimeout(() => {
    failAll(new Error(`Chrome CDP PDF print timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  let stderrBuf = "";
  proc.stderr.on("data", (chunk) => {
    stderrBuf += chunk.toString("utf8");
  });
  proc.on("exit", (code, signal) => {
    failAll(
      new Error(`Chrome exited unexpectedly (code=${code}, signal=${signal}):\n${stderrBuf.slice(-400)}`)
    );
  });

  try {
    const browserWsUrl = await new Promise((resolve, reject) => {
      const onAbort = (err) => reject(err);
      abortCallbacks.add(onAbort);
      const check = () => {
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
        if (m) {
          abortCallbacks.delete(onAbort);
          resolve(m[1]);
        }
      };
      proc.stderr.on("data", check);
      check();
    });

    const port = new URL(browserWsUrl).port;
    const targetsRes = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(15000),
    });
    const targets = await targetsRes.json();
    const pageTarget = targets.find((t) => t.type === "page");
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error("Could not locate Chrome CDP page target");
    }

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const onAbort = (err) => reject(err);
      abortCallbacks.add(onAbort);
      ws.onopen = () => {
        abortCallbacks.delete(onAbort);
        resolve();
      };
      ws.onerror = (ev) => {
        abortCallbacks.delete(onAbort);
        reject(new Error(`CDP WebSocket open error: ${ev.type}`));
      };
    });

    let msgId = 0;
    const listeners = [];
    ws.onclose = (ev) => {
      failAll(new Error(`CDP WebSocket closed prematurely (code=${ev.code})`));
    };
    ws.onerror = (ev) => {
      failAll(new Error(`CDP WebSocket error: ${ev.type}`));
    };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of listeners) fn(msg);
      }
    };

    const cdp = (method, params = {}) =>
      new Promise((resolve, reject) => {
        if (aborted) {
          reject(new Error(`CDP session already aborted before ${method}`));
          return;
        }
        const id = ++msgId;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });

    await cdp("Page.enable");
    const loaded = new Promise((resolve, reject) => {
      const onAbort = (err) => reject(err);
      abortCallbacks.add(onAbort);
      listeners.push((m) => {
        if (m.method === "Page.loadEventFired") {
          abortCallbacks.delete(onAbort);
          resolve();
        }
      });
    });
    await cdp("Page.navigate", { url: pathToFileURL(htmlAbsPath).href });
    await loaded;
    await cdp("Emulation.setEmulatedMedia", { media: "print" });
    await cdp("Runtime.evaluate", {
      expression: "document.fonts ? document.fonts.ready : Promise.resolve()",
      awaitPromise: true,
    });

    const result = await cdp("Page.printToPDF", {
      printBackground: true,
      preferCSSPageSize: true,
      generateDocumentOutline: true,
      generateTaggedPDF: true,
    });
    writeFileSync(pdfAbsPath, Buffer.from(result.data, "base64"));
  } finally {
    clearTimeout(deadlineTimer);
    try {
      ws?.close();
    } catch {
      // ignore close error
    }
    if (proc.exitCode === null && proc.signalCode === null) {
      await new Promise((resolve) => {
        const forceTimer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 3000);
        proc.once("exit", () => {
          clearTimeout(forceTimer);
          resolve();
        });
        try {
          proc.kill("SIGTERM");
        } catch {
          clearTimeout(forceTimer);
          resolve();
        }
      });
    }
    try {
      rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // best-effort temp cleanup
    }
  }
}

/**
 * Extracts exact 1-based start page numbers for every book section using `pdftotext`.
 * Matches against the leading heading lines of each page (after stripping running headers
 * and optional part-kicker) so mentioning another chapter's title inside prose never mis-matches!
 */
function extractSectionPageNumbers(pdfAbsPath, sections) {
  let rawText;
  try {
    rawText = execFileSync("pdftotext", [pdfAbsPath, "-"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    console.warn(
      "[build-book] WARNING: `pdftotext` not found in PATH — TOC printed page numbers skipped."
    );
    return null;
  }

  const pages = rawText.split("\x0c");
  if (pages.length > 0 && pages[pages.length - 1] === "") pages.pop();

  const normalize = (s) => s.replace(/[\s\u00ad\-–—]+/g, "").toLowerCase();
  const runningHeaders = new Set([
    normalize("AI Agent 工程（第 2 版 / 2026）"),
    normalize("Keith 著"),
    normalize("AI Agent Engineering (2nd Ed. / 2026)"),
    normalize("Keith"),
  ]);

  const pageMap = new Map();
  let searchFromIdx = 2; // 0-based page index 2 = printed Page 3 (after Cover & TOC)

  for (const sec of sections) {
    const targetFull = normalize(sec.title);
    const partNorm = sec.part ? normalize(sec.part) : null;
    for (let p = searchFromIdx; p < pages.length; p++) {
      // Strip running header lines and part kicker, then concatenate the first few heading lines
      const lines = pages[p]
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !runningHeaders.has(normalize(l)));
      if (partNorm && lines.length > 0 && normalize(lines[0]) === partNorm) {
        lines.shift();
      }
      const leadingHeading = normalize(lines.slice(0, 3).join(""));
      if (leadingHeading.startsWith(targetFull)) {
        pageMap.set(sec.anchor, p + 1);
        searchFromIdx = p + 1;
        break;
      }
    }
  }

  if (pageMap.size !== sections.length) {
    console.warn(
      `[build-book] WARNING: Matched ${pageMap.size}/${sections.length} section start pages; skipping TOC page numbers.`
    );
    return null;
  }
  return { pageMap, totalPages: pages.length };
}

// Parse CLI args
const args = process.argv.slice(2);
const htmlOnly = args.includes("--html-only");
const strictMode = args.includes("--strict");
const langIdx = args.indexOf("--lang");
const lang = langIdx >= 0 && args[langIdx + 1] ? args[langIdx + 1].toLowerCase() : "zh";
if (lang !== "zh" && lang !== "en") {
  throw new Error(`Unsupported --lang "${lang}". Expected "zh" or "en".`);
}
const outDirIdx = args.indexOf("--out-dir");
const outDir = path.resolve(ROOT, outDirIdx >= 0 && args[outDirIdx + 1] ? args[outDirIdx + 1] : "dist");

mkdirSync(outDir, { recursive: true });
const fileBase = lang === "en" ? "ai-agent-engineering-v2-en" : "ai-agent-engineering-v2";
const htmlPath = path.join(outDir, `${fileBase}.html`);
const pdfPath = path.join(outDir, `${fileBase}.pdf`);

const chromeBin = htmlOnly ? null : findChromeBinary();

if (htmlOnly || !chromeBin) {
  if (!htmlOnly && !chromeBin && strictMode) {
    throw new Error("Strict PDF build failed: Chrome/Chromium binary not found. Set CHROME_PATH.");
  }
  const { html, svgCount } = buildHtmlDocument({ lang, pageNumbers: null, preferPrintCidFonts: false });
  writeFileSync(htmlPath, html, "utf8");
  const htmlKb = (statSync(htmlPath).size / 1024).toFixed(1);
  console.log(`Built [${lang}] standalone HTML (${svgCount} inline vector SVGs): ${htmlPath} (${htmlKb} KB)`);
  if (!htmlOnly && !chromeBin) {
    console.warn("Chrome/Chromium binary not found; skipped PDF export. Set CHROME_PATH to build PDF.");
  }
} else {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "book-pdf-pass-"));
  const pass1HtmlPath = path.join(tmpDir, "pass1.html");
  const pass1PdfPath = path.join(tmpDir, "pass1.pdf");
  const pass2HtmlPath = path.join(tmpDir, "pass2.html");

  try {
    // Pass 1: Print with vector-only SVGs to measure exact printed page numbers
    const pass1 = buildHtmlDocument({ lang, pageNumbers: null, preferPrintCidFonts: true });
    writeFileSync(pass1HtmlPath, pass1.html, "utf8");
    await printPdfWithOutline(chromeBin, pass1HtmlPath, pass1PdfPath);

    const extracted = extractSectionPageNumbers(pass1PdfPath, pass1.sections);
    if (!extracted && strictMode) {
      throw new Error("Strict PDF build failed: pdftotext missing or failed to match all section start pages.");
    }
    const pageNumbers = extracted?.pageMap ?? null;

    // Pass 2: Build final PDF (pure vector SVGs + exact TOC page numbers + /Outlines)
    const finalPdfDoc = buildHtmlDocument({ lang, pageNumbers, preferPrintCidFonts: true });
    writeFileSync(pass2HtmlPath, finalPdfDoc.html, "utf8");
    await printPdfWithOutline(chromeBin, pass2HtmlPath, pdfPath);

    // Re-verify Pass 2 page numbers match TOC (guards against TOC spilling onto Page 3!)
    if (pageNumbers) {
      const verified = extractSectionPageNumbers(pdfPath, finalPdfDoc.sections);
      if (!verified) {
        throw new Error("Pass-2 PDF page-number verification failed unexpectedly");
      }
      for (const sec of finalPdfDoc.sections) {
        const expected = pageNumbers.get(sec.anchor);
        const actual = verified.pageMap.get(sec.anchor);
        if (expected !== actual) {
          throw new Error(
            `TOC page-number drift detected for "${sec.title}": TOC=${expected}, actual=${actual} (did TOC overflow Page 2?)`
          );
        }
      }
    }

    // Standalone screen offline HTML omits printed page numbers for clean screen reading
    const finalHtmlDoc = buildHtmlDocument({ lang, pageNumbers: null, preferPrintCidFonts: false });
    writeFileSync(htmlPath, finalHtmlDoc.html, "utf8");

    const htmlKb = (statSync(htmlPath).size / 1024).toFixed(1);
    const pdfMb = (statSync(pdfPath).size / (1024 * 1024)).toFixed(2);
    console.log(
      `Built [${lang}] standalone HTML (${finalHtmlDoc.svgCount} inline vector SVGs): ${htmlPath} (${htmlKb} KB)`
    );
    console.log(
      `Built [${lang}] vector PDF (${extracted ? `${extracted.totalPages} pages, verified TOC page numbers + /Outlines bookmarks` : "/Outlines bookmarks"}): ${pdfPath} (${pdfMb} MB)`
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
