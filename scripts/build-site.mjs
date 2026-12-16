#!/usr/bin/env node
/**
 * Zero-dependency static multi-page online book builder for GitHub Pages.
 *
 * Outputs `site-dist/` (guarded by `.aae-site-build` marker and atomic staging swap) with:
 *   - Landing page (`index.html`) with live build-time stats & 3-layer SVG visual
 *   - 22 zh routes (`preface/`, `ch01/`..`ch16/`, `appendix-a/`..`appendix-e/`) + 20 en routes (`en/`, `en/preface/`, `en/ch01/`..`en/ch16/`, `en/appendix-a/`, `en/appendix-c/`) + 2 labs (`labs/`, `en/labs/`) + `404.html`
 *   - Zero-FOUC Light / Dark mode toggle (head-initialized)
 *   - Responsive mobile topbar + drawer + right sticky scroll-spy outline
 *   - Section-level full-text search (`Cmd/Ctrl + K` or `/`) preserving `_` identifiers,
 *     entity-safe `<mark>` highlighting, race-safe query sequencing, and keyboard navigation
 *   - SEO & social sharing: inline SVG favicon, OpenGraph/Twitter meta, `robots.txt`, `sitemap.xml`
 *
 * Usage:
 *   node scripts/build-site.mjs
 *   node scripts/build-site.mjs --out-dir site-dist
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computeBookStats,
  computeEnBookStats,
  createRenderContext,
  escapeHtml,
  extractSectionSearchChunks,
  GITHUB_BASE,
  loadBookSections,
  loadEnBookSections,
  renderMarkdown,
  ROOT,
} from "./book-core.mjs";
import { renderInteractiveLabsBody } from "./site-labs.mjs";

const BOOK_VERSION = "v2.3.0";
const SITE_ORIGIN = "https://xiaoxiath.github.io/ai-agent-engineering";
const REPO_URL = "https://github.com/xiaoxiath/ai-agent-engineering";
const RELEASE_URL = `https://github.com/xiaoxiath/ai-agent-engineering/releases/tag/${BOOK_VERSION}`;
const OG_IMAGE_URL = `${SITE_ORIGIN}/assets/og-cover.png`;
const BUILD_MARKER = ".aae-site-build";

const FAVICON_DATA_URI =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
      '<rect width="64" height="64" rx="14" fill="#0B1220"/>' +
      '<rect x="0" y="0" width="8" height="64" rx="4" fill="#2563EB"/>' +
      '<polygon points="34,12 52,22 52,42 34,52 16,42 16,22" fill="#13264A" stroke="#38BDF8" stroke-width="3"/>' +
      '<circle cx="34" cy="32" r="5" fill="#F59E0B"/>' +
      "</svg>"
  );

// Synchronous head theme initializer — prevents white flash (FOUC) on dark-mode page transitions
const THEME_INIT_HEAD_SCRIPT = `<script>(function(){try{var s=localStorage.getItem("aae-theme");var d=window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches;document.documentElement.setAttribute("data-theme",s||(d?"dark":"light"));}catch(e){}})();</script>`;

const SITE_CSS = `
:root {
  --bg: #ffffff;
  --bg-soft: #f8fafc;
  --bg-elev: #ffffff;
  --border: #e2e8f0;
  --border-strong: #cbd5e1;
  --text: #0f172a;
  --text-muted: #475569;
  --text-subtle: #64748b;
  --accent: #2563eb;
  --accent-soft: #eff6ff;
  --accent-border: #bfdbfe;
  --code-bg: #f8fafc;
  --inline-code-bg: #f1f5f9;
  --keith-bg: #eff6ff;
  --keith-border: #1e3a8a;
  --snap-bg: #f0fdfa;
  --snap-border: #0f766e;
  --diagram-bg: #ffffff;
  --diagram-cap: #475569;
  --tok-kw: #1d4ed8;
  --tok-str: #0f766e;
  --tok-com: #64748b;
  --tok-num: #b45309;
  --tok-lit: #be123c;
  --tok-type: #6d28d9;
  --tok-prop: #0369a1;
  --shadow: 0 10px 30px rgba(15, 23, 42, 0.08);
  --header-h: 58px;
  --fg: var(--text);
  --surface: var(--bg-soft);
  --muted: var(--text-muted);
  --mono: "JetBrains Mono", "SFMono-Regular", Menlo, Monaco, Consolas, monospace;
}
[data-theme="dark"] {
  --bg: #0b1120;
  --bg-soft: #11192c;
  --bg-elev: #151f36;
  --border: #1e2d47;
  --border-strong: #334155;
  --text: #e2e8f0;
  --text-muted: #94a3b8;
  --text-subtle: #64748b;
  --accent: #38bdf8;
  --accent-soft: rgba(56, 189, 248, 0.12);
  --accent-border: rgba(56, 189, 248, 0.3);
  --code-bg: #0f172a;
  --inline-code-bg: #1e293b;
  --keith-bg: rgba(37, 99, 235, 0.14);
  --keith-border: #38bdf8;
  --snap-bg: rgba(20, 184, 166, 0.12);
  --snap-border: #2dd4bf;
  --diagram-bg: #f1f5f9;
  --diagram-cap: #334155;
  --tok-kw: #60a5fa;
  --tok-str: #34d399;
  --tok-com: #94a3b8;
  --tok-num: #fbbf24;
  --tok-lit: #fb7185;
  --tok-type: #c084fc;
  --tok-prop: #38bdf8;
  --shadow: 0 14px 36px rgba(0, 0, 0, 0.45);
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; scroll-padding-top: calc(var(--header-h) + 18px); }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, sans-serif;
  font-size: 16.5px;
  line-height: 1.78;
  -webkit-font-smoothing: antialiased;
}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }

/* Top Navbar */
.topbar {
  position: sticky;
  top: 0;
  z-index: 40;
  height: var(--header-h);
  background: var(--bg);
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 20px;
  gap: 10px;
}
.topbar-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
.brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 700;
  font-size: 15px;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.brand:hover { text-decoration: none; color: var(--accent); }
.brand-badge {
  font-family: "SFMono-Regular", Menlo, Consolas, monospace;
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
  border: 1px solid var(--accent-border);
}
.topbar-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.btn-icon, .search-trigger {
  height: 34px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-soft);
  color: var(--text-muted);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  padding: 0 11px;
  font-family: inherit;
  white-space: nowrap;
  transition: border-color 0.15s, color 0.15s;
}
.btn-icon:hover, .search-trigger:hover { border-color: var(--accent); color: var(--text); text-decoration: none; }
.search-trigger kbd {
  font-family: "SFMono-Regular", Menlo, Consolas, monospace;
  font-size: 11px;
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid var(--border-strong);
  background: var(--bg);
  color: var(--text-subtle);
}
.menu-btn { display: none; }

/* Main 3-Column Book Layout */
.layout {
  max-width: 1440px;
  margin: 0 auto;
  display: grid;
  grid-template-columns: 280px minmax(0, 1fr) 230px;
  gap: 0;
  min-height: calc(100vh - var(--header-h));
}
.sidebar {
  position: sticky;
  top: var(--header-h);
  height: calc(100vh - var(--header-h));
  overflow-y: auto;
  border-right: 1px solid var(--border);
  padding: 18px 14px 36px 18px;
  background: var(--bg-soft);
}
.nav-part {
  font-size: 11.5px;
  font-weight: 700;
  color: var(--text-subtle);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  margin: 18px 8px 6px 8px;
}
.nav-part:first-child { margin-top: 2px; }
.nav-link {
  display: block;
  padding: 6px 10px;
  border-radius: 7px;
  font-size: 13.5px;
  line-height: 1.42;
  color: var(--text-muted);
  margin-bottom: 2px;
}
.nav-link:hover { background: var(--bg-elev); color: var(--text); text-decoration: none; }
.nav-link.active {
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
.sidebar-ext {
  margin-top: 20px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding-left: 8px;
}
.labs-wrap { max-width: 1120px; margin: 0 auto; padding: 32px 24px 72px 24px; }
.home-feature-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 14px;
  margin: 0 0 32px 0;
}
.home-feature-card {
  display: block;
  padding: 16px 18px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-soft);
  color: var(--text);
  transition: border-color 0.15s, transform 0.15s;
}
.home-feature-card:hover { border-color: var(--accent); text-decoration: none; transform: translateY(-1px); }
.home-feature-card strong { display: block; font-size: 15px; color: var(--accent); margin-bottom: 5px; }
.home-feature-card span { display: block; font-size: 13.2px; color: var(--text-muted); line-height: 1.55; }
.chapter-actions {
  margin-top: 34px;
  padding: 14px 16px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-soft);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 13px;
  color: var(--text-muted);
}
.chapter-actions-btns { display: flex; flex-wrap: wrap; gap: 8px; }
.svg-lightbox {
  position: fixed;
  inset: 0;
  z-index: 95;
  background: rgba(11, 17, 32, 0.84);
  display: none;
  align-items: center;
  justify-content: center;
  padding: 24px;
}
.svg-lightbox.open { display: flex; }
.svg-lightbox-inner {
  position: relative;
  width: min(1220px, 96vw);
  max-height: 92vh;
  overflow: auto;
  background: #ffffff;
  color: #0f172a;
  border-radius: 12px;
  padding: 18px 20px 14px 20px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.5);
}
.svg-lightbox-inner svg { width: 100%; height: auto; display: block; }
.svg-lightbox-cap { margin-top: 10px; text-align: center; font-size: 13.5px; font-weight: 600; color: #334155; }
.svg-lightbox-close {
  position: sticky;
  top: 0;
  float: right;
  z-index: 2;
  border: 1px solid #cbd5e1;
  background: #f8fafc;
  color: #0f172a;
  border-radius: 7px;
  padding: 4px 10px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.svg-lightbox-close:hover { border-color: #2563eb; color: #2563eb; }

.content-wrap {
  min-width: 0;
  padding: 34px 44px 72px 44px;
  max-width: 880px;
  width: 100%;
  margin: 0 auto;
}
.part-kicker {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--accent);
  letter-spacing: 0.05em;
  margin-bottom: 6px;
}
article h1 {
  font-size: 28px;
  line-height: 1.28;
  margin: 0 0 18px 0;
  padding-bottom: 12px;
  border-bottom: 2px solid var(--border-strong);
  text-wrap: balance;
}
article h2 {
  font-size: 20.5px;
  line-height: 1.35;
  margin: 34px 0 12px 0;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--border);
}
article h3 { font-size: 17px; line-height: 1.4; margin: 24px 0 8px 0; }
article h4 { font-size: 15.5px; margin: 18px 0 6px 0; }
article p { margin: 0 0 14px 0; }
article ul, article ol { margin: 6px 0 16px 0; padding-left: 24px; }
article li { margin: 5px 0; }
article hr { border: none; border-top: 1px solid var(--border); margin: 26px 0; }
article code {
  font-family: "JetBrains Mono", "SFMono-Regular", Menlo, Monaco, Consolas, monospace;
  font-size: 0.87em;
  background: var(--inline-code-bg);
  padding: 2px 5px;
  border-radius: 4px;
  overflow-wrap: break-word;
}
.code-wrap { position: relative; margin: 14px 0 18px 0; }
pre.code-block {
  background: var(--code-bg);
  border: 1px solid var(--border);
  border-left: 3px solid var(--accent);
  border-radius: 8px;
  padding: 14px 16px;
  margin: 0;
  overflow-x: auto;
  font-family: "JetBrains Mono", "SFMono-Regular", Menlo, Monaco, Consolas, monospace;
  font-size: 13px;
  line-height: 1.55;
  color: var(--text);
}
pre.code-block code { background: transparent; padding: 0; font-size: inherit; }
.copy-btn {
  position: absolute;
  top: 8px;
  right: 8px;
  border: 1px solid var(--border);
  background: var(--bg-elev);
  color: var(--text-muted);
  font-size: 11.5px;
  padding: 3px 8px;
  border-radius: 6px;
  cursor: pointer;
  opacity: 0.78;
}
.copy-btn:hover { opacity: 1; border-color: var(--accent); color: var(--accent); }
.tok-kw   { color: var(--tok-kw); font-weight: 600; }
.tok-str  { color: var(--tok-str); }
.tok-com  { color: var(--tok-com); font-style: italic; }
.tok-num  { color: var(--tok-num); }
.tok-lit  { color: var(--tok-lit); font-weight: 600; }
.tok-type { color: var(--tok-type); }
.tok-prop { color: var(--tok-prop); }

/* Callouts */
blockquote.callout {
  margin: 18px 0;
  padding: 14px 18px;
  border-left: 4px solid var(--border-strong);
  background: var(--bg-soft);
  border-radius: 0 8px 8px 0;
  font-size: 14.8px;
}
blockquote.callout-keith { border-left-color: var(--keith-border); background: var(--keith-bg); }
blockquote.callout-snapshot { border-left-color: var(--snap-border); background: var(--snap-bg); }
blockquote.callout p:last-child, blockquote.callout ul:last-child, blockquote.callout ol:last-child { margin-bottom: 0; }

/* Tables */
.table-wrap { margin: 16px 0 20px 0; overflow-x: auto; border: 1px solid var(--border); border-radius: 8px; }
table { width: 100%; border-collapse: collapse; font-size: 13.8px; line-height: 1.55; }
th { background: var(--bg-soft); font-weight: 700; border-bottom: 1px solid var(--border-strong); padding: 9px 11px; text-align: left; }
td { border-top: 1px solid var(--border); padding: 8px 11px; vertical-align: top; }
tbody tr:nth-child(even) { background: rgba(148, 163, 184, 0.04); }

/* Diagrams (soft paper surface in dark mode avoids harsh glare while preserving full diagram readability) */
figure.diagram {
  margin: 20px 0 24px 0;
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--diagram-bg);
  text-align: center;
}
[data-theme="dark"] figure.diagram svg.diagram-svg { filter: brightness(0.95) contrast(1.02); }
svg.diagram-svg { width: 100%; height: auto; display: block; margin: 0 auto; cursor: zoom-in; }
figure.diagram figcaption { margin-top: 9px; font-size: 13px; color: var(--diagram-cap); font-weight: 600; }

/* References & Math */
p.ref-item { font-size: 13.8px; line-height: 1.6; padding-left: 28px; text-indent: -28px; margin: 0 0 8px 0; word-break: break-word; }
.math-inline { font-family: "Times New Roman", "STIX Two Text", Georgia, serif; font-size: 1.04em; white-space: nowrap; }
.math-display {
  margin: 14px 0 18px 0;
  padding: 12px 16px;
  background: var(--bg-soft);
  border: 1px solid var(--border);
  border-radius: 8px;
  text-align: center;
  font-family: "Times New Roman", "STIX Two Text", Georgia, serif;
  font-size: 17px;
  overflow-x: auto;
}
.m-text { font-family: inherit; font-size: 0.9em; }
.m-frac { display: inline-flex; flex-direction: column; vertical-align: middle; text-align: center; margin: 0 3px; font-size: 0.9em; line-height: 1.15; }
.m-num { border-bottom: 1px solid currentColor; padding: 0 4px 1px 4px; }
.m-den { padding: 1px 4px 0 4px; }
.m-binom { display: inline-flex; align-items: center; vertical-align: middle; margin: 0 2px; }
.m-binom-col { display: inline-flex; flex-direction: column; text-align: center; font-size: 0.85em; line-height: 1.1; }
.m-paren { font-size: 1.45em; font-weight: 300; line-height: 1; }
.m-bigop { display: inline-flex; flex-direction: column; align-items: center; vertical-align: middle; margin: 0 3px; line-height: 1; }
.m-bigop .m-sym { font-size: 1.35em; }
.m-bigop .m-sup, .m-bigop .m-sub { font-size: 0.7em; }

/* Right Rail On-This-Page */
.toc-rail {
  position: sticky;
  top: var(--header-h);
  height: calc(100vh - var(--header-h));
  overflow-y: auto;
  padding: 24px 16px 36px 12px;
  border-left: 1px solid var(--border);
}
.toc-rail-title {
  font-size: 11.5px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-subtle);
  margin: 0 0 10px 8px;
}
.toc-rail a {
  display: block;
  font-size: 12.6px;
  line-height: 1.45;
  color: var(--text-muted);
  padding: 4px 8px;
  border-left: 2px solid transparent;
  margin-bottom: 2px;
}
.toc-rail a.lvl-3 { padding-left: 18px; font-size: 12px; }
.toc-rail a:hover { color: var(--text); text-decoration: none; }
.toc-rail a.active { color: var(--accent); border-left-color: var(--accent); font-weight: 600; }

/* Prev / Next Pagination */
.pager {
  margin-top: 46px;
  padding-top: 22px;
  border-top: 1px solid var(--border);
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
}
.pager-card {
  display: block;
  padding: 14px 16px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-soft);
  transition: border-color 0.15s;
}
.pager-card:hover { border-color: var(--accent); text-decoration: none; }
.pager-card.next { text-align: right; }
.pager-label { font-size: 11.5px; color: var(--text-subtle); margin-bottom: 4px; }
.pager-title { font-size: 14px; font-weight: 600; color: var(--text); }

/* Landing Home */
.home-wrap { max-width: 1120px; margin: 0 auto; padding: 36px 24px 72px 24px; }
.hero-card {
  position: relative;
  overflow: hidden;
  border-radius: 16px;
  background: #0b1220;
  color: #f8fafc;
  padding: 40px 42px;
  border: 1px solid #1e2d47;
  display: grid;
  grid-template-columns: 1.15fr 1fr;
  gap: 32px;
  align-items: center;
  box-shadow: var(--shadow);
}
.hero-kicker {
  font-family: "SFMono-Regular", Menlo, Consolas, monospace;
  font-size: 12px;
  letter-spacing: 0.16em;
  color: #38bdf8;
  text-transform: uppercase;
  margin-bottom: 10px;
}
.hero-card h1 { font-size: 40px; line-height: 1.12; margin: 0 0 12px 0; color: #ffffff; border: none; padding: 0; }
.hero-sub { font-size: 17px; color: #cbd5e1; margin: 0 0 18px 0; }
.hero-formula {
  display: inline-block;
  padding: 8px 14px;
  background: #111c33;
  border: 1px solid #1e3a5f;
  border-left: 3px solid #38bdf8;
  border-radius: 4px;
  font-family: "SFMono-Regular", Menlo, Consolas, monospace;
  font-size: 13px;
  color: #bae6fd;
  margin-bottom: 24px;
}
.hero-formula .op { color: #f59e0b; font-weight: 700; margin: 0 3px; }
.hero-ctas { display: flex; flex-wrap: wrap; gap: 10px; }
.cta-primary, .cta-secondary {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 10px 18px;
  border-radius: 9px;
  font-size: 14px;
  font-weight: 600;
}
.cta-primary { background: #2563eb; color: #ffffff; }
.cta-primary:hover { background: #1d4ed8; text-decoration: none; }
.cta-secondary { background: #13223c; color: #e2e8f0; border: 1px solid #263e66; }
.cta-secondary:hover { border-color: #38bdf8; color: #ffffff; text-decoration: none; }
.metrics-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 14px;
  margin: 26px 0 36px 0;
}
.metric-box {
  padding: 18px 20px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-soft);
}
.metric-num { font-family: "SFMono-Regular", Menlo, Consolas, monospace; font-size: 24px; font-weight: 700; color: var(--text); }
.metric-num span { font-family: inherit; font-size: 13px; color: var(--accent); margin-left: 4px; font-weight: 600; }
.metric-desc { font-size: 13px; color: var(--text-muted); margin-top: 4px; }
.home-toc-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 16px;
  margin-top: 16px;
}
.home-part-card {
  padding: 18px 20px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-soft);
}
.home-part-card h3 { font-size: 15px; color: var(--accent); margin: 0 0 10px 0; }
.home-part-card ul { list-style: none; padding: 0; margin: 0; }
.home-part-card li { margin: 6px 0; font-size: 14px; }
.home-part-card a { color: var(--text); }
.home-part-card a:hover { color: var(--accent); }

/* Search Modal */
.search-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.56);
  z-index: 80;
  display: none;
  align-items: flex-start;
  justify-content: center;
  padding: 10vh 16px 16px 16px;
}
.search-backdrop.open { display: flex; }
.search-modal {
  width: 100%;
  max-width: 660px;
  background: var(--bg-elev);
  border: 1px solid var(--border-strong);
  border-radius: 14px;
  box-shadow: var(--shadow);
  overflow: hidden;
}
.search-input-row { display: flex; align-items: center; padding: 12px 16px; border-bottom: 1px solid var(--border); gap: 10px; }
.search-input-row input {
  flex: 1;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text);
  font-size: 15.5px;
  font-family: inherit;
}
.search-results { max-height: 60vh; overflow-y: auto; padding: 8px; }
.search-hit {
  display: block;
  padding: 10px 12px;
  border-radius: 8px;
  color: var(--text);
}
.search-hit:hover, .search-hit.selected { background: var(--accent-soft); text-decoration: none; }
.search-hit-chapter { font-size: 11.5px; color: var(--text-subtle); margin-bottom: 2px; }
.search-hit-title { font-weight: 600; font-size: 14px; color: var(--accent); }
.search-hit-snippet { font-size: 12.8px; color: var(--text-muted); margin-top: 3px; line-height: 1.5; }
.search-hit mark { background: rgba(245, 158, 11, 0.28); color: inherit; border-radius: 2px; padding: 0 2px; }
.search-empty { padding: 24px; text-align: center; font-size: 13.5px; color: var(--text-subtle); }

@media (max-width: 1200px) {
  .layout { grid-template-columns: 260px minmax(0, 1fr); }
  .toc-rail { display: none; }
}
@media (max-width: 900px) {
  .layout { grid-template-columns: 1fr; }
  .menu-btn { display: inline-flex; }
  .sidebar {
    position: fixed;
    left: 0;
    top: var(--header-h);
    width: 290px;
    z-index: 60;
    transform: translateX(-100%);
    transition: transform 0.2s ease;
    box-shadow: var(--shadow);
  }
  .sidebar.open { transform: translateX(0); }
  .content-wrap { padding: 24px 18px 56px 18px; }
  .hero-card { grid-template-columns: 1fr; padding: 26px 22px; }
  .metrics-grid { grid-template-columns: repeat(2, 1fr); }
  .home-feature-grid { grid-template-columns: 1fr; }
  .home-toc-grid { grid-template-columns: 1fr; }
  .pager { grid-template-columns: 1fr; }
}
@media (max-width: 640px) {
  .topbar { padding: 0 10px; gap: 6px; }
  .brand-badge, .hide-mobile, .search-trigger kbd, .star-label { display: none; }
  .btn-icon, .search-trigger { padding: 0 9px; font-size: 12.5px; height: 32px; }
}
`;

const SITE_JS = `
(function () {
  var root = document.documentElement;
  var themeBtn = document.getElementById("theme-toggle");
  var isEnDoc = (root.getAttribute("lang") || "").toLowerCase().indexOf("en") === 0;
  function syncThemeLabel() {
    if (!themeBtn) return;
    var isDark = root.getAttribute("data-theme") === "dark";
    themeBtn.textContent = isEnDoc ? (isDark ? "Light" : "Dark") : (isDark ? "浅色" : "深色");
  }
  syncThemeLabel();
  if (themeBtn) {
    themeBtn.addEventListener("click", function () {
      var next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
      root.setAttribute("data-theme", next);
      try { localStorage.setItem("aae-theme", next); } catch (e) {}
      syncThemeLabel();
    });
  }

  // Mobile sidebar drawer (with aria-expanded & Escape close)
  var menuBtn = document.getElementById("menu-toggle");
  var sidebar = document.getElementById("sidebar");
  function setDrawerOpen(open) {
    if (!sidebar) return;
    sidebar.classList.toggle("open", open);
    if (menuBtn) menuBtn.setAttribute("aria-expanded", open ? "true" : "false");
  }
  if (menuBtn && sidebar) {
    menuBtn.setAttribute("aria-expanded", "false");
    menuBtn.addEventListener("click", function () { setDrawerOpen(!sidebar.classList.contains("open")); });
    document.addEventListener("click", function (e) {
      if (sidebar.classList.contains("open") && !sidebar.contains(e.target) && !menuBtn.contains(e.target)) {
        setDrawerOpen(false);
      }
    });
  }

  // Click-to-zoom SVG Lightbox for all 46 inline vector diagrams
  var lightbox = null;
  function closeLightbox() {
    if (lightbox) lightbox.classList.remove("open");
  }
  function openLightbox(svgEl, captionText) {
    if (!lightbox) {
      lightbox = document.createElement("div");
      lightbox.className = "svg-lightbox";
      lightbox.setAttribute("role", "dialog");
      lightbox.setAttribute("aria-modal", "true");
      lightbox.setAttribute("aria-label", isEnDoc ? "Zoomed diagram view" : "架构图放大视图");
      lightbox.innerHTML = '<div class="svg-lightbox-inner"><button type="button" class="svg-lightbox-close" aria-label="' + (isEnDoc ? "Close zoomed view" : "关闭大图") + '">' + (isEnDoc ? "Close (Esc)" : "关闭 (Esc)") + '</button><div class="svg-lightbox-stage"></div><div class="svg-lightbox-cap"></div></div>';
      lightbox.addEventListener("click", function (e) { if (e.target === lightbox) closeLightbox(); });
      lightbox.querySelector(".svg-lightbox-close").addEventListener("click", closeLightbox);
      document.body.appendChild(lightbox);
    }
    var stage = lightbox.querySelector(".svg-lightbox-stage");
    var cap = lightbox.querySelector(".svg-lightbox-cap");
    stage.innerHTML = "";
    var clone = svgEl.cloneNode(true);
    clone.removeAttribute("style");
    stage.appendChild(clone);
    cap.textContent = captionText || "";
    lightbox.classList.add("open");
  }
  document.querySelectorAll("figure.diagram svg.diagram-svg").forEach(function (svgEl) {
    svgEl.setAttribute("title", isEnDoc ? "Click to zoom vector diagram" : "点击放大查看高清矢量图");
    svgEl.addEventListener("click", function () {
      var fig = svgEl.closest("figure");
      var cap = fig ? fig.querySelector("figcaption") : null;
      openLightbox(svgEl, cap ? cap.textContent : "");
    });
  });

  // Add 1-click copy buttons to all code blocks
  document.querySelectorAll("pre.code-block").forEach(function (pre) {
    var wrap = document.createElement("div");
    wrap.className = "code-wrap";
    pre.parentNode.insertBefore(wrap, pre);
    wrap.appendChild(pre);
    var btn = document.createElement("button");
    btn.className = "copy-btn";
    btn.type = "button";
    var copyLabel = isEnDoc ? "Copy" : "复制";
    var copiedLabel = isEnDoc ? "Copied" : "已复制";
    btn.textContent = copyLabel;
    btn.addEventListener("click", function () {
      navigator.clipboard.writeText(pre.innerText).then(function () {
        btn.textContent = copiedLabel;
        setTimeout(function () { btn.textContent = copyLabel; }, 1400);
      });
    });
    wrap.appendChild(btn);
  });

  // Scroll spy for right rail TOC
  var tocLinks = Array.from(document.querySelectorAll(".toc-rail a"));
  if (tocLinks.length > 0 && "IntersectionObserver" in window) {
    var byId = new Map(tocLinks.map(function (a) { return [a.getAttribute("href").slice(1), a]; }));
    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) {
          tocLinks.forEach(function (a) { a.classList.remove("active"); });
          var link = byId.get(en.target.id);
          if (link) link.classList.add("active");
        }
      });
    }, { rootMargin: "-15% 0px -72% 0px" });
    byId.forEach(function (_, id) {
      var el = document.getElementById(id);
      if (el) observer.observe(el);
    });
  }

  // Section-level Full-Text Search (entity-safe highlight, cached Promise, querySeq race guard, keyboard nav)
  var basePath = document.body.getAttribute("data-base") || "./";
  var backdrop = document.getElementById("search-backdrop");
  var input = document.getElementById("search-input");
  var results = document.getElementById("search-results");
  var searchBtn = document.getElementById("search-open");
  var indexPromise = null;
  var querySeq = 0;
  var selectedIdx = -1;

  function loadIndex() {
    if (!indexPromise) {
      var idxUrl = basePath + (isEnDoc ? "en/search-index.json" : "search-index.json");
      indexPromise = fetch(idxUrl).then(function (r) {
        if (!r.ok) throw new Error("Failed to load search index");
        return r.json();
      });
    }
    return indexPromise;
  }

  function escapeRe(s) { return s.replace(/[.*+?^$()|[\\]\\\\]/g, "\\\\$&"); }
  function escapeText(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  // Highlight raw text BEFORE escaping each segment so HTML entities (&amp;, &lt;, &gt;) are NEVER corrupted!
  function highlightPlain(raw, terms) {
    if (!terms.length) return escapeText(raw);
    var sorted = terms.slice().sort(function (a, b) { return b.length - a.length; });
    var re = new RegExp("(" + sorted.map(escapeRe).join("|") + ")", "gi");
    var parts = String(raw).split(re);
    var out = "";
    for (var i = 0; i < parts.length; i++) {
      if (i % 2 === 1) out += "<mark>" + escapeText(parts[i]) + "</mark>";
      else out += escapeText(parts[i]);
    }
    return out;
  }

  function updateSelection(nextIdx) {
    var items = results ? results.querySelectorAll(".search-hit") : [];
    if (!items.length) { selectedIdx = -1; return; }
    selectedIdx = ((nextIdx % items.length) + items.length) % items.length;
    items.forEach(function (el, idx) {
      el.classList.toggle("selected", idx === selectedIdx);
    });
    items[selectedIdx].scrollIntoView({ block: "nearest" });
  }

  var SEARCH_SYNONYMS = {
    "kv缓存": ["kv cache", "kv", "前缀缓存"],
    "致命三要素": ["lethal trifecta", "trifecta"],
    "混合检索": ["rrf", "bm25", "hybrid"],
    "模型选型": ["cost per solved task", "四档", "tier"],
    "权限": ["acl", "allowedprincipals", "pre-filter"],
    "网关": ["gateway", "中转", "magpie"],
    "引导": ["steering", "followup", "steer"],
    "幂等": ["idempotency", "effectively-once"],
    "租约": ["lease_epoch", "fencing"]
  };

  function expandTerm(t) {
    var set = [t];
    if (SEARCH_SYNONYMS[t]) {
      SEARCH_SYNONYMS[t].forEach(function (a) { if (set.indexOf(a) === -1) set.push(a); });
    }
    Object.keys(SEARCH_SYNONYMS).forEach(function (k) {
      if (SEARCH_SYNONYMS[k].indexOf(t) !== -1 && set.indexOf(k) === -1) set.push(k);
    });
    return set;
  }

  function runSearch(q) {
    var seq = ++querySeq;
    selectedIdx = -1;
    var trimmed = q.trim();
    if (!trimmed) {
      results.innerHTML = isEnDoc
        ? '<div class="search-empty">Search guides and labs by topic or identifier (e.g. <code>KV cache</code>, <code>ACL</code>, <code>INV-01</code>, <code>idempotency</code>; ↑↓ and Enter to jump).</div>'
        : '<div class="search-empty">输入关键词搜索全书小节（支持中英同义词如 <code>KV缓存</code>、<code>致命三要素</code>、<code>模型选型</code>、<code>lease_epoch</code>、<code>MCP</code>，↑↓ 回车跳转）</div>';
      return;
    }
    loadIndex().then(function (docs) {
      if (seq !== querySeq) return; // drop stale out-of-order response
      var terms = trimmed.toLowerCase().split(/\\s+/).filter(Boolean);
      var termGroups = terms.map(expandTerm);
      var highlightTerms = [];
      termGroups.forEach(function (g) { g.forEach(function (a) { if (highlightTerms.indexOf(a) === -1) highlightTerms.push(a); }); });
      var hits = [];
      for (var d = 0; d < docs.length; d++) {
        var doc = docs[d];
        var hayTitle = doc.sectionTitle.toLowerCase();
        var hayChap = doc.chapterTitle.toLowerCase();
        var hayBody = doc.body.toLowerCase();
        var hay = hayChap + " " + hayTitle + " " + hayBody;
        var ok = true;
        var score = 0;
        var firstIdx = -1;
        for (var i = 0; i < termGroups.length; i++) {
          var group = termGroups[i];
          var matchedAlias = null;
          for (var g = 0; g < group.length; g++) {
            if (hay.indexOf(group[g]) !== -1) { matchedAlias = group[g]; break; }
          }
          if (!matchedAlias) { ok = false; break; }
          if (hayTitle.indexOf(matchedAlias) !== -1) score += 10;
          if (hayChap.indexOf(matchedAlias) !== -1) score += 4;
          score += (matchedAlias === group[0] ? 2 : 1);
          if (firstIdx === -1) {
            var bi = hayBody.indexOf(matchedAlias);
            if (bi >= 0) firstIdx = bi;
          }
        }
        if (!ok) continue;
        var start = firstIdx >= 0 ? Math.max(0, firstIdx - 34) : 0;
        var snippet = doc.body.slice(start, start + 145);
        if (start > 0) snippet = "…" + snippet;
        if (start + 145 < doc.body.length) snippet += "…";
        hits.push({ doc: doc, score: score, snippet: snippet });
      }
      hits.sort(function (a, b) { return b.score - a.score; });
      if (hits.length === 0) {
        results.innerHTML = isEnDoc
          ? '<div class="search-empty">No results found.</div>'
          : '<div class="search-empty">未找到匹配内容</div>';
        return;
      }
      results.innerHTML = hits.slice(0, 14).map(function (h) {
        var href = basePath + h.doc.slug + "/" + (h.doc.hash || "");
        return '<a class="search-hit" href="' + escapeText(href) + '">' +
          '<div class="search-hit-chapter">' + highlightPlain(h.doc.chapterTitle, highlightTerms) + '</div>' +
          '<div class="search-hit-title">' + highlightPlain(h.doc.sectionTitle, highlightTerms) + '</div>' +
          '<div class="search-hit-snippet">' + highlightPlain(h.snippet, highlightTerms) + '</div></a>';
      }).join("");
      updateSelection(0);
    }).catch(function () {
      if (seq === querySeq) {
        results.innerHTML = isEnDoc
          ? '<div class="search-empty">Could not load the search index. Reload and try again.</div>'
          : '<div class="search-empty">搜索索引加载失败，请刷新页面重试</div>';
      }
    });
  }

  var lastFocusedEl = null;
  function openSearch() {
    if (!backdrop) return;
    lastFocusedEl = document.activeElement;
    backdrop.classList.add("open");
    input.focus();
    runSearch(input.value);
    loadIndex();
  }
  function closeSearch() {
    if (!backdrop || !backdrop.classList.contains("open")) return;
    backdrop.classList.remove("open");
    if (lastFocusedEl && typeof lastFocusedEl.focus === "function") lastFocusedEl.focus();
  }

  if (searchBtn) searchBtn.addEventListener("click", openSearch);
  if (backdrop) {
    backdrop.addEventListener("click", function (e) { if (e.target === backdrop) closeSearch(); });
    backdrop.addEventListener("keydown", function (e) {
      if (e.key !== "Tab") return;
      var focusables = Array.from(backdrop.querySelectorAll("input, a[href], button"));
      if (!focusables.length) return;
      var first = focusables[0];
      var last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
  }
  if (input) {
    input.addEventListener("input", function () { runSearch(input.value); });
    input.addEventListener("keydown", function (e) {
      if (e.key === "ArrowDown") { e.preventDefault(); updateSelection(selectedIdx + 1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); updateSelection(selectedIdx - 1); }
      else if (e.key === "Enter" && selectedIdx >= 0) {
        var items = results.querySelectorAll(".search-hit");
        if (items[selectedIdx]) {
          e.preventDefault();
          closeSearch();
          window.location.href = items[selectedIdx].getAttribute("href");
        }
      }
    });
  }
  document.addEventListener("keydown", function (e) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      openSearch();
    } else if (e.key === "/" && document.activeElement.tagName !== "INPUT" && document.activeElement.tagName !== "TEXTAREA") {
      e.preventDefault();
      openSearch();
    } else if (e.key === "Escape") {
      closeSearch();
      closeLightbox();
      setDrawerOpen(false);
    }
  });
})();
`;

function renderHeadMeta({ title, description, canonicalPath, base, noindex = false, alternates = [] }) {
  const canonicalUrl = canonicalPath ? `${SITE_ORIGIN}${canonicalPath}` : "";
  const altLinks = !noindex && alternates.length > 0
    ? "\n" + alternates.map((a) => `<link rel="alternate" hreflang="${escapeHtml(a.hreflang)}" href="${escapeHtml(a.href)}" />`).join("\n")
    : "";
  return `<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}" />
${noindex ? '<meta name="robots" content="noindex, nofollow" />' : `<link rel="canonical" href="${escapeHtml(canonicalUrl)}" />${altLinks}`}
<link rel="icon" type="image/svg+xml" href="${FAVICON_DATA_URI}" />
<meta property="og:type" content="website" />
<meta property="og:title" content="${escapeHtml(title)}" />
<meta property="og:description" content="${escapeHtml(description)}" />
${!noindex && canonicalUrl ? `<meta property="og:url" content="${escapeHtml(canonicalUrl)}" />\n` : ""}<meta property="og:image" content="${OG_IMAGE_URL}" />
<meta property="og:image:width" content="1280" />
<meta property="og:image:height" content="640" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${escapeHtml(title)}" />
<meta name="twitter:description" content="${escapeHtml(description)}" />
<meta name="twitter:image" content="${OG_IMAGE_URL}" />
${THEME_INIT_HEAD_SCRIPT}
<link rel="stylesheet" href="${base}assets/style.css" />`;
}

function extractChapterDescription(md, fallback) {
  const lines = md.split(/\r?\n/);
  const parts = [];
  let inFence = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed) continue;
    if (/^(#|!\[|\||---|>|\$\$)/.test(trimmed)) continue;
    const clean = trimmed
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[`*_~]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (clean.length >= 24) {
      parts.push(clean);
      if (parts.join(" ").length >= 120) break;
    }
  }
  const combined = parts.join(" ").trim();
  if (!combined) return fallback;
  return combined.length > 135 ? `${combined.slice(0, 134)}…` : combined;
}

const ZH_TO_EN_SLUG = {
  preface: "preface",
  ch01: "ch01",
  ch02: "ch02",
  ch03: "ch03",
  ch04: "ch04",
  ch05: "ch05",
  ch06: "ch06",
  ch07: "ch07",
  ch08: "ch08",
  ch09: "ch09",
  ch10: "ch10",
  ch11: "ch11",
  ch12: "ch12",
  ch13: "ch13",
  ch14: "ch14",
  ch15: "ch15",
  ch16: "ch16",
  "appendix-a": "appendix-a",
  "appendix-c": "appendix-c",
};
const EN_TO_ZH_SLUG = {
  "": "",
  ...ZH_TO_EN_SLUG,
};

function renderTopbar(base, showMenuBtn, opts = {}) {
  const isEn = opts.lang === "en";
  const switchHref = opts.switchHref ?? (isEn ? base : `${base}en/`);
  const switchLabel = isEn ? "中文" : "EN";
  const switchAria = opts.switchAria ?? (isEn ? "Switch to Chinese edition" : "Switch to English Edition");
  const brandHref = isEn ? `${base}en/` : base;
  const brandTitle = isEn ? "AI Agent Engineering" : "AI Agent 工程";
  const menuLabel = isEn ? "Menu" : "目录";
  const searchLabel = isEn ? "Search" : "搜索";
  const labsLabel = isEn ? "Labs" : "实验室";
  const labsHref = isEn ? `${base}en/labs/` : `${base}labs/`;
  const themeLabel = isEn ? "Dark" : "深色";
  const githubAria = isEn ? "GitHub repository" : "GitHub 仓库";
  return `<header class="topbar">
  <div class="topbar-left">
    ${showMenuBtn ? `<button id="menu-toggle" class="btn-icon menu-btn" type="button" aria-label="${isEn ? "Toggle navigation" : "展开目录"}" aria-controls="sidebar" aria-expanded="false">${menuLabel}</button>` : ""}
    <a class="brand" href="${brandHref}">
      <span>${brandTitle}</span>
      <span class="brand-badge">v2.3 · 2026</span>
    </a>
  </div>
  <div class="topbar-actions">
    <button id="search-open" class="search-trigger" type="button" aria-label="${isEn ? "Search chapters and labs" : "搜索全书"}">
      <span>${searchLabel}</span>
      <kbd>⌘K</kbd>
    </button>
    <a class="btn-icon hide-mobile" href="${labsHref}">${labsLabel}</a>
    <a class="btn-icon" data-lang-switch="1" href="${switchHref}" aria-label="${switchAria}" hreflang="${isEn ? "zh-CN" : "en"}">${switchLabel}</a>
    <a class="btn-icon hide-mobile" href="${RELEASE_URL}" target="_blank" rel="noopener noreferrer">PDF</a>
    <a class="btn-icon" href="${REPO_URL}" target="_blank" rel="noopener noreferrer" aria-label="${githubAria}"><span aria-hidden="true">★</span><span class="star-label"> GitHub</span></a>
    <button id="theme-toggle" class="btn-icon" type="button" aria-label="${isEn ? "Toggle theme" : "切换主题"}">${themeLabel}</button>
  </div>
</header>`;
}

function renderChapterActions(sec, base, isEn = false) {
  const labHash =
    sec.slug === "ch03" || sec.slug === "ch11" || sec.slug === "ch12"
      ? "#cost"
      : sec.slug === "ch05" || sec.slug === "ch09"
        ? "#acl"
        : "#trace";
  const issuePrefix = isEn ? "[EN Errata]" : "[勘误]";
  const issueUrl = `${REPO_URL}/issues/new?template=errata-and-feedback.yml&title=${encodeURIComponent(`${issuePrefix} ${sec.title}`)}`;
  const sourceUrl = `${GITHUB_BASE}${sec.file}`;
  if (isEn) {
    return `<div class="chapter-actions">
  <span>Found this chapter useful, or spotted a technical issue?</span>
  <div class="chapter-actions-btns">
    <a class="btn-icon" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">★ Star on GitHub</a>
    <a class="btn-icon" href="${escapeHtml(issueUrl)}" target="_blank" rel="noopener noreferrer">Report Errata</a>
    <a class="btn-icon" href="${base}en/labs/${labHash}">Interactive Labs</a>
    <a class="btn-icon" href="${escapeHtml(sourceUrl)}" target="_blank" rel="noopener noreferrer">View Source</a>
  </div>
</div>`;
  }
  return `<div class="chapter-actions">
  <span>觉得本章有启发，或发现了细节问题？</span>
  <div class="chapter-actions-btns">
    <a class="btn-icon" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">★ GitHub 点 Star</a>
    <a class="btn-icon" href="${escapeHtml(issueUrl)}" target="_blank" rel="noopener noreferrer">提交本章勘误</a>
    <a class="btn-icon" href="${base}labs/${labHash}">互动实验室</a>
    <a class="btn-icon" href="${escapeHtml(sourceUrl)}" target="_blank" rel="noopener noreferrer">查看源码</a>
  </div>
</div>`;
}

function renderSearchModal(isEn = false) {
  return `<div id="search-backdrop" class="search-backdrop" role="dialog" aria-modal="true" aria-label="${isEn ? "Search English edition and labs" : "全书搜索"}">
  <div class="search-modal">
    <div class="search-input-row">
      <input id="search-input" type="search" placeholder="${isEn ? "Search chapters, protocols, or code symbols (↑↓ to select, Enter to open, Esc to close)…" : "搜索小节、概念、协议或标识符（↑↓ 选择，Enter 跳转，Esc 关闭）…"}" autocomplete="off" />
    </div>
    <div id="search-results" class="search-results"></div>
  </div>
</div>`;
}

function renderSidebar(sections, activeSlug, base) {
  const chunks = [];
  let lastPart = null;
  for (const sec of sections) {
    if (sec.part && sec.part !== lastPart) {
      chunks.push(`<div class="nav-part">${escapeHtml(sec.part)}</div>`);
      lastPart = sec.part;
    } else if (!sec.part && lastPart === null) {
      chunks.push(`<div class="nav-part">序言</div>`);
      lastPart = "__front__";
    }
    const cls = sec.slug === activeSlug ? "nav-link active" : "nav-link";
    chunks.push(`<a class="${cls}" href="${base}${sec.slug}/">${escapeHtml(sec.title)}</a>`);
  }
  chunks.push(
    `<div class="sidebar-ext"><a class="btn-icon" href="${base}labs/">实验室</a><a class="btn-icon" href="${base}en/">EN</a><a class="btn-icon" href="${RELEASE_URL}" target="_blank" rel="noopener noreferrer">PDF</a><a class="btn-icon" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub</a></div>`
  );
  return `<aside id="sidebar" class="sidebar" aria-label="全书目录">${chunks.join("\n")}</aside>`;
}

function renderEnSidebar(enSections, activeSlug, base) {
  const chunks = [
    `<div class="nav-part">English Edition (${BOOK_VERSION})</div>`,
    `<a class="${activeSlug === "" ? "nav-link active" : "nav-link"}" href="${base}en/">Overview &amp; 30s Quickstart</a>`,
  ];
  let lastPart = null;
  for (const sec of enSections) {
    if (sec.part && sec.part !== lastPart) {
      chunks.push(`<div class="nav-part">${escapeHtml(sec.part)}</div>`);
      lastPart = sec.part;
    }
    const cls = sec.slug === activeSlug ? "nav-link active" : "nav-link";
    chunks.push(`<a class="${cls}" href="${base}en/${sec.slug}/">${escapeHtml(sec.title)}</a>`);
  }
  chunks.push(
    `<div class="nav-part">Resources</div>` +
      `<a class="nav-link" href="${base}en/labs/">Interactive Engineering Labs</a>` +
      `<a class="nav-link" href="${base}">Chinese Full Edition (16 Chapters)</a>` +
      `<div class="sidebar-ext"><a class="btn-icon" href="${base}en/labs/">Labs</a><a class="btn-icon" href="${base}">中文</a><a class="btn-icon" href="${RELEASE_URL}" target="_blank" rel="noopener noreferrer">PDF</a><a class="btn-icon" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub</a></div>`
  );
  return `<aside id="sidebar" class="sidebar" aria-label="English Edition Navigation">${chunks.join("\n")}</aside>`;
}

function renderEnHomeEmblemSvg() {
  return `<svg viewBox="0 0 640 376" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Three-Layer Architecture: Model + Harness + Control Plane" style="width:100%;height:auto;display:block">
  <rect x="2" y="8" width="636" height="360" rx="8" fill="#0F1A2E" stroke="#1E3A5F" stroke-width="1.4" />
  <g stroke="#38BDF8" stroke-width="2" fill="none">
    <path d="M2 30 L2 8 L24 8" /><path d="M616 8 L638 8 L638 30" />
    <path d="M2 346 L2 368 L24 368" /><path d="M616 368 L638 368 L638 346" />
  </g>
  <text x="22" y="38" fill="#38BDF8" font-family="SFMono-Regular, Menlo, Consolas, monospace" font-size="11.5" font-weight="700" letter-spacing="1.6">03 · CONTROL PLANE</text>
  <text x="618" y="38" text-anchor="end" fill="#94A3B8" font-family="Inter, -apple-system, Segoe UI, sans-serif" font-size="10">Sessions · Event Sourcing · Durability · Policy &amp; Budgets</text>
  <rect x="22" y="56" width="596" height="248" rx="7" fill="#12203A" stroke="#2563EB" stroke-width="1.4" />
  <text x="40" y="82" fill="#93C5FD" font-family="SFMono-Regular, Menlo, Consolas, monospace" font-size="11" font-weight="700" letter-spacing="1.6">02 · DETERMINISTIC HARNESS</text>
  <text x="600" y="82" text-anchor="end" fill="#94A3B8" font-family="Inter, -apple-system, Segoe UI, sans-serif" font-size="10.2">Deterministic Loop &amp; Boundary Shell</text>
  <g font-family="Inter, -apple-system, Segoe UI, sans-serif" font-size="11">
    <rect x="40" y="102" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
    <text x="53" y="119" fill="#F1F5F9" font-weight="600">Context &amp; KV Cache</text>
    <text x="53" y="133" fill="#94A3B8" font-size="9.2">Stable Prefix · 2-Stage Compact</text>
    <rect x="40" y="153" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
    <text x="53" y="170" fill="#F1F5F9" font-weight="600">ACI Tools &amp; Skills</text>
    <text x="53" y="184" fill="#94A3B8" font-size="9.2">Narrow Contracts · Code Mode</text>
    <rect x="40" y="204" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
    <text x="53" y="221" fill="#F1F5F9" font-weight="600">File-First Memory</text>
    <text x="53" y="235" fill="#94A3B8" font-size="9.2">Hybrid RRF · ACL Pre-Filter</text>
    <rect x="434" y="102" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
    <text x="447" y="119" fill="#F1F5F9" font-weight="600">Sandbox &amp; Worktree</text>
    <text x="447" y="133" fill="#94A3B8" font-size="9.2">MicroVM · Zero-Cred Proxy</text>
    <rect x="434" y="153" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
    <text x="447" y="170" fill="#F1F5F9" font-weight="600">Policy &amp; Security</text>
    <text x="447" y="184" fill="#94A3B8" font-size="9.2">Fail-Closed · Taint Guard</text>
    <rect x="434" y="204" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
    <text x="447" y="221" fill="#F1F5F9" font-weight="600">Evals &amp; Economics</text>
    <text x="447" y="235" fill="#94A3B8" font-size="9.2">pass^k · Cache Cost Ledger</text>
  </g>
  <g stroke="#38BDF8" stroke-width="1.2" stroke-dasharray="3 3" opacity="0.72">
    <line x1="206" y1="121" x2="255" y2="137" /><line x1="206" y1="172" x2="246" y2="172" /><line x1="206" y1="223" x2="255" y2="207" />
    <line x1="434" y1="121" x2="385" y2="137" /><line x1="434" y1="172" x2="394" y2="172" /><line x1="434" y1="223" x2="385" y2="207" />
  </g>
  <circle cx="320" cy="172" r="74" fill="#0B1324" stroke="#38BDF8" stroke-width="1.5" />
  <circle cx="320" cy="172" r="63" fill="none" stroke="#1E3A8A" stroke-width="1" stroke-dasharray="4 4" />
  <polygon points="320,118 367,145 367,199 320,226 273,199 273,145" fill="#13264A" stroke="#38BDF8" stroke-width="1.25" />
  <circle cx="320" cy="118" r="3.5" fill="#F59E0B" />
  <text x="320" y="166" text-anchor="middle" fill="#FFFFFF" font-family="SFMono-Regular, Menlo, Consolas, monospace" font-size="10.5" font-weight="700" letter-spacing="0.8">01 · MODEL</text>
  <text x="320" y="186" text-anchor="middle" fill="#BAE6FD" font-family="Inter, -apple-system, Segoe UI, sans-serif" font-size="9.8">Probabilistic Kernel</text>
  <line x1="40" y1="264" x2="600" y2="264" stroke="#1D3357" stroke-width="1" />
  <text x="320" y="287" text-anchor="middle" fill="#CBD5E1" font-family="Inter, -apple-system, Segoe UI, sans-serif" font-size="10.6" letter-spacing="0.2">Contain probabilistic model uncertainty inside deterministic software engineering</text>
  <g font-family="SFMono-Regular, Menlo, Consolas, monospace" font-size="10.2">
    <rect x="22" y="322" width="84" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" /><text x="64" y="339" text-anchor="middle" fill="#BAE6FD">MCP 2026</text>
    <rect x="116" y="322" width="84" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" /><text x="158" y="339" text-anchor="middle" fill="#BAE6FD">A2A v1.0</text>
    <rect x="210" y="322" width="62" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" /><text x="241" y="339" text-anchor="middle" fill="#BAE6FD">ACP</text>
    <rect x="282" y="322" width="108" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" /><text x="336" y="339" text-anchor="middle" fill="#BAE6FD">AG-UI / A2UI</text>
    <rect x="400" y="322" width="102" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" /><text x="451" y="339" text-anchor="middle" fill="#BAE6FD">OTel GenAI</text>
    <rect x="512" y="322" width="106" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" /><text x="565" y="339" text-anchor="middle" fill="#FDE68A">HITL / Lease</text>
  </g>
</svg>`;
}

function renderHomeEmblemSvg() {
  return `<svg viewBox="0 0 640 376" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Model + Harness + Control Plane 三层架构主视觉" style="width:100%;height:auto;display:block">
  <rect x="2" y="8" width="636" height="360" rx="8" fill="#0F1A2E" stroke="#1E3A5F" stroke-width="1.4" />
  <g stroke="#38BDF8" stroke-width="2" fill="none">
    <path d="M2 30 L2 8 L24 8" /><path d="M616 8 L638 8 L638 30" />
    <path d="M2 346 L2 368 L24 368" /><path d="M616 368 L638 368 L638 346" />
  </g>
  <text x="22" y="38" fill="#38BDF8" font-family="SFMono-Regular, Menlo, Consolas, monospace" font-size="11.5" font-weight="700" letter-spacing="1.6">03 · CONTROL PLANE</text>
  <text x="618" y="38" text-anchor="end" fill="#94A3B8" font-family="PingFang SC, Noto Sans CJK SC, sans-serif" font-size="10.5">会话编排 · 事件溯源 · 持久执行 · 策略与预算治理</text>
  <rect x="22" y="56" width="596" height="248" rx="7" fill="#12203A" stroke="#2563EB" stroke-width="1.4" />
  <text x="40" y="82" fill="#93C5FD" font-family="SFMono-Regular, Menlo, Consolas, monospace" font-size="11" font-weight="700" letter-spacing="1.6">02 · DETERMINISTIC HARNESS</text>
  <text x="600" y="82" text-anchor="end" fill="#94A3B8" font-family="PingFang SC, Noto Sans CJK SC, sans-serif" font-size="10.5">确定性循环与边界外壳</text>
  <g font-family="PingFang SC, Noto Sans CJK SC, sans-serif" font-size="11">
    <rect x="40" y="102" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
    <text x="53" y="119" fill="#F1F5F9" font-weight="600">上下文 &amp; KV Cache</text>
    <text x="53" y="133" fill="#94A3B8" font-size="9.2">稳定前缀 · 两级压缩</text>
    <rect x="40" y="153" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
    <text x="53" y="170" fill="#F1F5F9" font-weight="600">ACI 工具 &amp; Skills</text>
    <text x="53" y="184" fill="#94A3B8" font-size="9.2">窄契约 · Code Mode</text>
    <rect x="40" y="204" width="166" height="38" rx="5" fill="#0D172A" stroke="#1E3A5F" stroke-width="1" />
    <text x="53" y="221" fill="#F1F5F9" font-weight="600">文件优先记忆</text>
    <text x="53" y="235" fill="#94A3B8" font-size="9.2">混合检索 · ACL 隔离</text>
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
  <g stroke="#38BDF8" stroke-width="1.2" stroke-dasharray="3 3" opacity="0.72">
    <line x1="206" y1="121" x2="255" y2="137" /><line x1="206" y1="172" x2="246" y2="172" /><line x1="206" y1="223" x2="255" y2="207" />
    <line x1="434" y1="121" x2="385" y2="137" /><line x1="434" y1="172" x2="394" y2="172" /><line x1="434" y1="223" x2="385" y2="207" />
  </g>
  <circle cx="320" cy="172" r="74" fill="#0B1324" stroke="#38BDF8" stroke-width="1.5" />
  <circle cx="320" cy="172" r="63" fill="none" stroke="#1E3A8A" stroke-width="1" stroke-dasharray="4 4" />
  <polygon points="320,118 367,145 367,199 320,226 273,199 273,145" fill="#13264A" stroke="#38BDF8" stroke-width="1.25" />
  <circle cx="320" cy="118" r="3.5" fill="#F59E0B" />
  <text x="320" y="166" text-anchor="middle" fill="#FFFFFF" font-family="SFMono-Regular, Menlo, Consolas, monospace" font-size="10.5" font-weight="700" letter-spacing="0.8">01 · MODEL</text>
  <text x="320" y="186" text-anchor="middle" fill="#BAE6FD" font-family="PingFang SC, Noto Sans CJK SC, sans-serif" font-size="10.8">概率推理内核</text>
  <line x1="40" y1="264" x2="600" y2="264" stroke="#1D3357" stroke-width="1" />
  <text x="320" y="287" text-anchor="middle" fill="#CBD5E1" font-family="PingFang SC, Noto Sans CJK SC, sans-serif" font-size="11" letter-spacing="0.8">把概率模型的不确定性，关进确定性软件工程的笼子</text>
  <g font-family="SFMono-Regular, Menlo, Consolas, monospace" font-size="10.2">
    <rect x="22" y="322" width="84" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" /><text x="64" y="339" text-anchor="middle" fill="#BAE6FD">MCP 2026</text>
    <rect x="116" y="322" width="84" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" /><text x="158" y="339" text-anchor="middle" fill="#BAE6FD">A2A v1.0</text>
    <rect x="210" y="322" width="62" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" /><text x="241" y="339" text-anchor="middle" fill="#BAE6FD">ACP</text>
    <rect x="282" y="322" width="108" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" /><text x="336" y="339" text-anchor="middle" fill="#BAE6FD">AG-UI / A2UI</text>
    <rect x="400" y="322" width="102" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" /><text x="451" y="339" text-anchor="middle" fill="#BAE6FD">OTel GenAI</text>
    <rect x="512" y="322" width="106" height="26" rx="4" fill="#13223C" stroke="#233B63" stroke-width="1" /><text x="565" y="339" text-anchor="middle" fill="#FDE68A">HITL / Lease</text>
  </g>
</svg>`;
}

/**
 * Prevents `--out-dir` from wiping repository root, ancestor directories, home directory,
 * or any non-empty directory that lacks the `.aae-site-build` ownership marker.
 */
function assertSafeOutputDir(outDir) {
  const resolved = path.resolve(outDir);
  const parsed = path.parse(resolved);
  const home = path.resolve(os.homedir());

  if (resolved === parsed.root || resolved === home) {
    throw new Error(`Refusing unsafe --out-dir "${resolved}" (filesystem root or home directory).`);
  }
  const relFromTargetToRoot = path.relative(resolved, ROOT);
  if (relFromTargetToRoot === "" || (!relFromTargetToRoot.startsWith("..") && !path.isAbsolute(relFromTargetToRoot))) {
    throw new Error(`Refusing unsafe --out-dir "${resolved}" (equals or contains repository root "${ROOT}").`);
  }
  if (existsSync(resolved)) {
    const entries = readdirSync(resolved);
    const hasMarker = existsSync(path.join(resolved, BUILD_MARKER));
    if (entries.length > 0 && !hasMarker) {
      throw new Error(
        `Refusing to overwrite non-empty unmanaged directory "${resolved}" (missing "${BUILD_MARKER}" marker). ` +
          `Choose an empty/new directory or remove existing files manually.`
      );
    }
  }
}

function buildSite(outDir) {
  const resolvedOutDir = path.resolve(outDir);
  assertSafeOutputDir(resolvedOutDir);

  const parentDir = path.dirname(resolvedOutDir);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = mkdtempSync(path.join(parentDir, ".aae-site-stage-"));

  try {
    mkdirSync(path.join(stageDir, "assets"), { recursive: true });
    writeFileSync(path.join(stageDir, ".nojekyll"), "", "utf8");
    writeFileSync(path.join(stageDir, BUILD_MARKER), "ai-agent-engineering-site\n", "utf8");
    writeFileSync(path.join(stageDir, "assets", "style.css"), SITE_CSS.trim() + "\n", "utf8");
    writeFileSync(path.join(stageDir, "assets", "app.js"), SITE_JS.trim() + "\n", "utf8");
    const socialPreviewSrc = path.join(ROOT, "assets", "social-preview.png");
    if (!existsSync(socialPreviewSrc)) {
      throw new Error(`Missing social preview PNG asset: ${socialPreviewSrc}`);
    }
    copyFileSync(socialPreviewSrc, path.join(stageDir, "assets", "og-cover.png"));

    const stats = computeBookStats();
    const enStats = computeEnBookStats();
    const sections = loadBookSections();
    const enSections = loadEnBookSections();
    const slugByRelPath = new Map(sections.map((s) => [s.file, s.slug]));
    const enSlugByRelPath = new Map(enSections.map((s) => [s.file, s.slug]));
    const searchChunks = [];

    let totalSvgs = 0;
    for (let i = 0; i < sections.length; i++) {
      const sec = sections[i];
      const base = "../";
      const ctx = createRenderContext({
        preferPrintCidFonts: false,
        stripSvgFiltersForPrint: false,
        headingIdPrefix: "",
        resolveHref: (mdAbsPath, href) => {
          if (/^(https?:\/\/|mailto:|#)/.test(href)) return href;
          const [filePart, hashPart] = href.split("#");
          if (!filePart) return `#${hashPart ?? ""}`;
          const targetAbs = path.resolve(path.dirname(mdAbsPath), filePart);
          const relToRoot = path.relative(ROOT, targetAbs).replaceAll(path.sep, "/");
          if (slugByRelPath.has(relToRoot)) {
            return `${base}${slugByRelPath.get(relToRoot)}/${hashPart ? `#${hashPart}` : ""}`;
          }
          return `${GITHUB_BASE}${relToRoot}${hashPart ? `#${hashPart}` : ""}`;
        },
      });

      const articleHtml = renderMarkdown(sec.md, sec.absPath, ctx);
      totalSvgs += ctx.svgCounter;

      searchChunks.push(...extractSectionSearchChunks(sec));

      const prev = i > 0 ? sections[i - 1] : null;
      const next = i + 1 < sections.length ? sections[i + 1] : null;
      const pagerHtml = `<nav class="pager" aria-label="章节导航">
        ${prev ? `<a class="pager-card prev" href="${base}${prev.slug}/"><div class="pager-label">← 上一节</div><div class="pager-title">${escapeHtml(prev.title)}</div></a>` : "<div></div>"}
        ${next ? `<a class="pager-card next" href="${base}${next.slug}/"><div class="pager-label">下一节 →</div><div class="pager-title">${escapeHtml(next.title)}</div></a>` : "<div></div>"}
      </nav>`;

      const tocRailHtml =
        ctx.headings.length > 0
          ? `<aside class="toc-rail" aria-label="本页目录">
              <div class="toc-rail-title">本页目录</div>
              ${ctx.headings.map((h) => `<a class="lvl-${h.level}" href="#${h.id}">${escapeHtml(h.text)}</a>`).join("\n")}
            </aside>`
          : `<aside class="toc-rail"></aside>`;

      const pageDesc = extractChapterDescription(
        sec.md,
        `《AI Agent 工程（第 2 版 / 2026）》${sec.part ? `${sec.part} · ` : ""}${sec.title}`
      );

      const enTargetSlug = ZH_TO_EN_SLUG[sec.slug];
      const switchHref = enTargetSlug ? `${base}en/${enTargetSlug}/` : `${base}en/`;
      const zhAlternates = enTargetSlug
        ? [
            { hreflang: "zh-CN", href: `${SITE_ORIGIN}/${sec.slug}/` },
            { hreflang: "en", href: `${SITE_ORIGIN}/en/${enTargetSlug}/` },
          ]
        : [];

      const pageHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
${renderHeadMeta({
  title: `${sec.title} — AI Agent 工程（第 2 版 / 2026）`,
  description: pageDesc,
  canonicalPath: `/${sec.slug}/`,
  base,
  alternates: zhAlternates,
})}
</head>
<body data-base="${base}">
${renderTopbar(base, true, { lang: "zh", switchHref })}
<div class="layout">
  ${renderSidebar(sections, sec.slug, base)}
  <main class="content-wrap">
    <article>
      ${sec.part ? `<div class="part-kicker">${escapeHtml(sec.part)}</div>` : ""}
      ${articleHtml}
    </article>
    ${renderChapterActions(sec, base)}
    ${pagerHtml}
  </main>
  ${tocRailHtml}
</div>
${renderSearchModal()}
<script src="${base}assets/app.js"></script>
</body>
</html>
`;
      const secDir = path.join(stageDir, sec.slug);
      mkdirSync(secDir, { recursive: true });
      writeFileSync(path.join(secDir, "index.html"), pageHtml, "utf8");
    }

    writeFileSync(path.join(stageDir, "search-index.json"), JSON.stringify(searchChunks), "utf8");

    // Zero-backend Interactive Engineering Labs (`/labs/` zh + `/en/labs/` en)
    const labsAlternates = [
      { hreflang: "zh-CN", href: `${SITE_ORIGIN}/labs/` },
      { hreflang: "en", href: `${SITE_ORIGIN}/en/labs/` },
    ];
    const labsRoutes = [
      {
        lang: "zh",
        htmlLang: "zh-CN",
        outDir: path.join(stageDir, "labs"),
        base: "../",
        canonicalPath: "/labs/",
        switchHref: "../en/labs/",
        switchAria: "Switch to English labs",
        title: "互动工程实验室 — AI Agent 工程（v2.3）",
        description:
          "零后端浏览器内互动实验：KV Cache 与模型选型 Cost per Solved Task 模拟器、Hybrid RRF + 文档级 ACL 隔离实验室、Agent 执行轨迹回放器与 pass@k / pass^k 计算器。",
        crumbHtml: `<a href="../">← 返回《AI Agent 工程》首页</a> · <a href="../en/labs/" data-lang-switch="1">English Labs</a> · <a href="${REPO_URL}/tree/main/code-examples" target="_blank" rel="noopener noreferrer">配套 TypeScript 源码</a>`,
      },
      {
        lang: "en",
        htmlLang: "en",
        outDir: path.join(stageDir, "en", "labs"),
        base: "../../",
        canonicalPath: "/en/labs/",
        switchHref: "../../labs/",
        switchAria: "Switch to Chinese labs",
        title: "Interactive Engineering Labs — AI Agent Engineering (v2.3)",
        description:
          "Explore caching costs, document permissions, and repeated-run reliability. Zero-backend browser simulations aligned with the MIT TypeScript reference harness.",
        crumbHtml: `<a href="../">← English Edition home</a> · <a href="../../labs/" data-lang-switch="1">中文实验室</a> · <a href="${REPO_URL}/tree/main/code-examples" target="_blank" rel="noopener noreferrer">TypeScript source</a>`,
      },
    ];
    for (const r of labsRoutes) {
      const isEn = r.lang === "en";
      const labsHtml = `<!DOCTYPE html>
<html lang="${r.htmlLang}">
<head>
${renderHeadMeta({
  title: r.title,
  description: r.description,
  canonicalPath: r.canonicalPath,
  base: r.base,
  alternates: labsAlternates,
})}
</head>
<body data-base="${r.base}">
${renderTopbar(r.base, false, { lang: r.lang, switchHref: r.switchHref, switchAria: r.switchAria })}
<main class="labs-wrap">
  <div style="margin-bottom:14px;font-size:13.5px;color:var(--text-muted)">
    ${r.crumbHtml}
  </div>
  ${renderInteractiveLabsBody(r.lang)}
</main>
${renderSearchModal(isEn)}
<script src="${r.base}assets/app.js"></script>
</body>
</html>
`;
      mkdirSync(r.outDir, { recursive: true });
      writeFileSync(path.join(r.outDir, "index.html"), labsHtml, "utf8");
    }

    // Full 16-Chapter English Concise Edition (`/en/<slug>/`) + subsection search index
    const enSearchChunks = [];
    let enTotalSvgs = 0;
    for (let i = 0; i < enSections.length; i++) {
      const sec = enSections[i];
      const base = "../../";
      const ctx = createRenderContext({
        preferPrintCidFonts: false,
        stripSvgFiltersForPrint: false,
        headingIdPrefix: "",
        resolveHref: (mdAbsPath, href) => {
          if (/^(https?:\/\/|mailto:|#)/.test(href)) return href;
          const [filePart, hashPart] = href.split("#");
          if (!filePart) return `#${hashPart ?? ""}`;
          if (filePart === "../labs/" || filePart === "./labs/" || filePart === "labs/") {
            return `${base}en/labs/${hashPart ? `#${hashPart}` : ""}`;
          }
          const targetAbs = path.resolve(path.dirname(mdAbsPath), filePart);
          const relToRoot = path.relative(ROOT, targetAbs).replaceAll(path.sep, "/");
          if (relToRoot === "en/labs") {
            return `${base}en/labs/${hashPart ? `#${hashPart}` : ""}`;
          }
          if (relToRoot === "labs") {
            return `${base}labs/${hashPart ? `#${hashPart}` : ""}`;
          }
          if (enSlugByRelPath.has(relToRoot)) {
            return `${base}en/${enSlugByRelPath.get(relToRoot)}/${hashPart ? `#${hashPart}` : ""}`;
          }
          if (slugByRelPath.has(relToRoot)) {
            return `${base}${slugByRelPath.get(relToRoot)}/${hashPart ? `#${hashPart}` : ""}`;
          }
          return `${GITHUB_BASE}${relToRoot}${hashPart ? `#${hashPart}` : ""}`;
        },
      });

      const articleHtml = renderMarkdown(sec.md, sec.absPath, ctx);
      enTotalSvgs += ctx.svgCounter;

      for (const chunk of extractSectionSearchChunks(sec)) {
        enSearchChunks.push({
          ...chunk,
          slug: `en/${chunk.slug}`,
        });
      }

      const prev = i > 0 ? enSections[i - 1] : null;
      const next = i + 1 < enSections.length ? enSections[i + 1] : null;
      const enPager = `<nav class="pager" aria-label="Chapter pagination">
        ${
          prev
            ? `<a class="pager-card prev" href="${base}en/${prev.slug}/"><div class="pager-label">← Previous</div><div class="pager-title">${escapeHtml(prev.title)}</div></a>`
            : `<a class="pager-card prev" href="${base}en/"><div class="pager-label">← Overview</div><div class="pager-title">English Edition Home</div></a>`
        }
        ${next ? `<a class="pager-card next" href="${base}en/${next.slug}/"><div class="pager-label">Next →</div><div class="pager-title">${escapeHtml(next.title)}</div></a>` : "<div></div>"}
      </nav>`;

      const tocRailHtml =
        ctx.headings.length > 0
          ? `<aside class="toc-rail" aria-label="On this page">
              <div class="toc-rail-title">On this page</div>
              ${ctx.headings.map((h) => `<a class="lvl-${h.level}" href="#${h.id}">${escapeHtml(h.text)}</a>`).join("\n")}
            </aside>`
          : `<aside class="toc-rail"></aside>`;

      const pageDesc = extractChapterDescription(
        sec.md,
        `AI Agent Engineering (2nd Ed. / 2026) — ${sec.part ? `${sec.part} · ` : ""}${sec.title}`
      );
      const zhTargetSlug = EN_TO_ZH_SLUG[sec.slug] ?? "";
      const switchHref = zhTargetSlug ? `${base}${zhTargetSlug}/` : base;
      const enAlternates = [
        { hreflang: "zh-CN", href: `${SITE_ORIGIN}/${zhTargetSlug ? `${zhTargetSlug}/` : ""}` },
        { hreflang: "en", href: `${SITE_ORIGIN}/en/${sec.slug}/` },
      ];

      const enHtml = `<!DOCTYPE html>
<html lang="en">
<head>
${renderHeadMeta({
  title: `${sec.title} — AI Agent Engineering (2nd Ed. / 2026)`,
  description: pageDesc,
  canonicalPath: `/en/${sec.slug}/`,
  base,
  alternates: enAlternates,
})}
</head>
<body data-base="${base}">
${renderTopbar(base, true, { lang: "en", switchHref })}
<div class="layout">
  ${renderEnSidebar(enSections, sec.slug, base)}
  <main class="content-wrap">
    <article>
      ${sec.part ? `<div class="part-kicker">${escapeHtml(sec.part)}</div>` : ""}
      ${articleHtml}
    </article>
    ${renderChapterActions(sec, base, true)}
    ${enPager}
  </main>
  ${tocRailHtml}
</div>
${renderSearchModal(true)}
<script src="${base}assets/app.js"></script>
</body>
</html>
`;
      const enOutDir = path.join(stageDir, "en", sec.slug);
      mkdirSync(enOutDir, { recursive: true });
      writeFileSync(path.join(enOutDir, "index.html"), enHtml, "utf8");
    }

    // Append English Interactive Labs entries to `en/search-index.json`
    enSearchChunks.push(
      {
        slug: "en/labs",
        hash: "#cost",
        chapterTitle: "Interactive Labs",
        sectionTitle: "1. Cache Costs & Model Selection",
        body: "KV cache prefix caching cumulative session cost budget limit Cost per Solved Task pass@1 reasoning balanced budget model comparison.",
      },
      {
        slug: "en/labs",
        hash: "#acl",
        chapterTitle: "Interactive Labs",
        sectionTitle: "2. Hybrid Search & Document Permissions",
        body: "Hybrid RRF BM25 cosine similarity document ACL pre-filter vs post-filter top-5 crowding starvation role:eng role:hr anonymous fail-closed corpus N.",
      },
      {
        slug: "en/labs",
        hash: "#trace",
        chapterTitle: "Interactive Labs",
        sectionTitle: "3. Trace Replay & Reliability",
        body: "pass@k vs pass^k repeated run reliability calculator and illustrative execution traces for coding agent bug fix, HITL refund idempotency, INV-01 truncated write guard, and INV-02 doom-loop pairing.",
      }
    );
    mkdirSync(path.join(stageDir, "en"), { recursive: true });
    writeFileSync(path.join(stageDir, "en", "search-index.json"), JSON.stringify(enSearchChunks), "utf8");

    // Legacy `/en/checklist/` redirect stub -> `/en/appendix-c/`
    const checklistRedirectHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Moved to Appendix C: Production Launch Security and Reliability Checklist — AI Agent Engineering</title>
<meta name="robots" content="noindex, follow" />
<link rel="canonical" href="${SITE_ORIGIN}/en/appendix-c/" />
<meta http-equiv="refresh" content="0; url=../appendix-c/" />
</head>
<body style="font-family:system-ui,-apple-system,sans-serif;padding:48px 24px;text-align:center;">
  <p>The Production Launch Security and Reliability Checklist has moved to <a href="../appendix-c/">Appendix C: Production Launch Security and Reliability Checklist</a>.</p>
</body>
</html>
`;
    const checklistDir = path.join(stageDir, "en", "checklist");
    mkdirSync(checklistDir, { recursive: true });
    writeFileSync(path.join(checklistDir, "index.html"), checklistRedirectHtml, "utf8");

    // English Concise Edition Home Page (`/en/index.html`)
    const enPartGroups = [];
    for (const sec of enSections) {
      const groupName = sec.part ?? "Preface & Reader Guide";
      let group = enPartGroups.find((g) => g.name === groupName);
      if (!group) {
        group = { name: groupName, items: [] };
        enPartGroups.push(group);
      }
      group.items.push(sec);
    }
    const enHomeDesc = `Open-source AI Agent production engineering monograph (${BOOK_VERSION}, English Concise Edition). Verify locally in 30 seconds: npm run eval:offline reproduces NaiveLoop 20% vs GuardedHarness 100%, npm test runs ${stats.testCount} tests, test:conformance runs 12 Fail-Closed invariants. ${enStats.enChapterCount} chapters, ${enTotalSvgs} English vector SVGs, ${stats.tsLinesLabel} zero-dependency TypeScript lines, and free pure-vector PDF.`;
    const enHomeAlternates = [
      { hreflang: "zh-CN", href: `${SITE_ORIGIN}/` },
      { hreflang: "en", href: `${SITE_ORIGIN}/en/` },
    ];
    const enHomeHtml = `<!DOCTYPE html>
<html lang="en">
<head>
${renderHeadMeta({
  title: "AI Agent Engineering (2nd Ed. / 2026): From Model + Harness to Production Control Planes — Keith",
  description: enHomeDesc,
  canonicalPath: "/en/",
  base: "../",
  alternates: enHomeAlternates,
})}
</head>
<body data-base="../">
${renderTopbar("../", false, { lang: "en", switchHref: "../" })}
<main class="home-wrap">
  <section class="hero-card">
    <div>
      <div class="hero-kicker">SECOND EDITION · ${BOOK_VERSION} (2026) · ENGLISH EDITION · BY KEITH</div>
      <h1>AI Agent Engineering</h1>
      <p class="hero-sub">An open-source production systems monograph for engineers and architects. Do not take ${escapeHtml(enStats.enWordsLabel)} on faith — verify 3 engineering invariants locally in 30 seconds first.</p>
      <div class="hero-formula">
        Production Agent System <span class="op">=</span> Model <span class="op">+</span> Harness <span class="op">+</span> Control Plane
      </div>
      <div class="hero-ctas">
        <a class="cta-primary" href="#verify">Verify 3 Things First ↓</a>
        <a class="cta-secondary" href="./preface/">Start Reading (Preface)</a>
        <a class="cta-secondary" href="./labs/">Zero-Backend Labs</a>
        <a class="cta-secondary" href="${RELEASE_URL}" target="_blank" rel="noopener noreferrer">Free Vector PDF (EN)</a>
        <a class="cta-secondary" href="../" data-lang-switch="1">中文完整版</a>
        <a class="cta-secondary" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">★ GitHub</a>
      </div>
    </div>
    <div>${renderEnHomeEmblemSvg()}</div>
  </section>

  <section id="verify" aria-label="30-Second Local Verification" style="margin:0 0 30px 0;">
    <h2 style="margin:0 0 6px 0;font-size:22px;">Verify 3 Things First, Then Decide Whether to Read</h2>
    <p style="margin:0 0 14px 0;color:var(--text-muted);font-size:14.5px;">Requires Node.js &ge; 22, zero third-party runtime dependencies, and no API key.</p>
    <div class="home-feature-grid" style="margin-bottom:14px;">
      <div class="home-feature-card">
        <strong>① 20-Task Offline Suite: Naive vs Guarded</strong>
        <span><code>npm run eval:offline</code> → NaiveLoop <b>20.0%</b> vs GuardedHarness <b>100.0%</b> (<code>pass^5</code>, 20 tasks × 5 trials). Deterministic author-constructed fixtures testing harness boundaries rather than model intelligence.</span>
      </div>
      <div class="home-feature-card">
        <strong>② Every Guardrail Backed by Code &amp; Tests</strong>
        <span><code>npm test</code> → ${stats.testCount} passing tests (including 14 cloud production guard tests and 26 interaction invariants <code>H01</code>–<code>H26</code> across 13 tests); <code>npm run test:conformance</code> → 12/12 PASS (<code>INV-01</code>..<code>INV-12</code>).</span>
      </div>
      <a class="home-feature-card" href="./labs/">
        <strong>③ Try Directly in Your Browser (/en/labs/) →</strong>
        <span>Zero-backend interactive simulations: tune KV cache and model tiers (<code>Cost per Solved Task</code>), compare ACL pre-filter vs post-filter, and replay traces with <code>pass@k</code> vs <code>pass^k</code>.</span>
      </a>
    </div>
    <pre class="code-block" style="margin:0;"><code>git clone ${REPO_URL}.git
cd ai-agent-engineering/code-examples &amp;&amp; npm ci
npm run eval:offline &amp;&amp; npm test &amp;&amp; npm run test:conformance</code></pre>
    <p style="margin:12px 0 0 0;font-size:13.8px;color:var(--text-muted);line-height:1.65;">
      <strong>End-to-end verifiability contract:</strong> 30 verbatim code excerpts, relative links, and line anchors are verified in CI against <code>code-examples/</code>; all ${stats.refCount} primary sources are matched 1:1 with <a href="../appendix-b/">Appendix B</a>; headline metrics on this page are computed live from the repository at build time; and illustrative scenarios or heuristic thresholds are explicitly labeled as non-measured.
    </p>
  </section>

  <section class="metrics-grid" aria-label="English Edition Metrics">
    <div class="metric-box">
      <div class="metric-num">${enStats.enChapterCount}<span>Ch</span></div>
      <div class="metric-desc">6 Parts + ${enStats.enAppendixCount} Appendices · ${escapeHtml(enStats.enWordsLabel)} concise monograph</div>
    </div>
    <div class="metric-box">
      <div class="metric-num">${stats.testCount}<span>Tests</span></div>
      <div class="metric-desc">${escapeHtml(stats.tsLinesLabel)} zero-dep TS · 12 conformance · 100% vs 20% offline eval</div>
    </div>
    <div class="metric-box">
      <div class="metric-num">${enTotalSvgs}<span>SVGs</span></div>
      <div class="metric-desc">Bespoke English vector diagrams · Click to zoom · Light/Dark</div>
    </div>
    <div class="metric-box">
      <div class="metric-num">${stats.refCount}<span>Sources</span></div>
      <div class="metric-desc">Primary papers, protocol specs &amp; open-source repos indexed 1:1</div>
    </div>
  </section>

  <section class="home-feature-grid" aria-label="Featured Reading & Lab Entry Points">
    <a class="home-feature-card" href="./labs/">
      <strong>Interactive Engineering Labs (/en/labs/) →</strong>
      <span>Explore KV cache economics, document ACL pre-filtering vs post-filtering, and trace replay + <code>pass^k</code> reliability directly in your browser.</span>
    </a>
    <a class="home-feature-card" href="./appendix-a/">
      <strong>Reference Harness &amp; Conformance (/en/appendix-a/) →</strong>
      <span>${escapeHtml(stats.tsLinesLabel)} lines of zero-dependency TypeScript, ${stats.testCount} tests, 12 Fail-Closed conformance invariants, and 5 runnable end-to-end demos.</span>
    </a>
    <a class="home-feature-card" href="./appendix-c/">
      <strong>Production Launch Security &amp; Reliability Checklist (/en/appendix-c/) →</strong>
      <span>A concrete pre-production verification matrix separating conformance checks, unit tests, and operational deployment controls across context, sandboxes, durability, security, evals, and UI projections.</span>
    </a>
  </section>

  <section>
    <h2 style="margin:0 0 6px 0;font-size:22px;">Full Table of Contents</h2>
    <p style="margin:0 0 14px 0;color:var(--text-muted);font-size:14.5px;">Press <code>⌘K</code> / <code>Ctrl+K</code> or <code>/</code> at any time to search all subsections and code symbols. Text is licensed under CC BY-NC-SA 4.0; companion code is MIT licensed.</p>
    <div class="home-toc-grid">
      ${enPartGroups
        .map(
          (g) => `<div class="home-part-card">
            <h3>${escapeHtml(g.name)}</h3>
            <ul>
              ${g.items.map((it) => `<li><a href="./${it.slug}/">${escapeHtml(it.title)}</a></li>`).join("\n")}
            </ul>
          </div>`
        )
        .join("\n")}
    </div>
  </section>
</main>
${renderSearchModal(true)}
<script src="../assets/app.js"></script>
</body>
</html>
`;
    writeFileSync(path.join(stageDir, "en", "index.html"), enHomeHtml, "utf8");

    const partGroups = [];
    for (const sec of sections) {
      const groupName = sec.part ?? "序言与导读";
      let group = partGroups.find((g) => g.name === groupName);
      if (!group) {
        group = { name: groupName, items: [] };
        partGroups.push(group);
      }
      group.items.push(sec);
    }

    const homeDesc = `开源中文 AI Agent 生产工程书（${BOOK_VERSION}）。不必先信正文：clone 后运行 npm run eval:offline 可复现离线回归对照 NaiveLoop 20% vs GuardedHarness 100%，npm test 运行 ${stats.testCount} 项测试，test:conformance 运行 12 项 Fail-Closed 合规套件；/labs/ 与 /en/labs/ 可在浏览器零后端试验。共 ${stats.chapterCount} 章、${totalSvgs} 张原生 SVG、${stats.tsLinesLabel} 行零依赖 TypeScript、${stats.refCount} 篇一手出处。`;
    const homeAlternates = [
      { hreflang: "zh-CN", href: `${SITE_ORIGIN}/` },
      { hreflang: "en", href: `${SITE_ORIGIN}/en/` },
    ];
    const homeHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
${renderHeadMeta({
  title: "AI Agent 工程（第 2 版 / 2026）：从 Model + Harness 到生产级控制面 — Keith",
  description: homeDesc,
  canonicalPath: "/",
  base: "./",
  alternates: homeAlternates,
})}
</head>
<body data-base="./">
${renderTopbar("./", false)}
<main class="home-wrap">
  <section class="hero-card">
    <div>
      <div class="hero-kicker">SECOND EDITION · ${BOOK_VERSION} (2026) · KEITH 著</div>
      <h1>AI Agent 工程</h1>
      <p class="hero-sub">写给一线软件工程师与架构师的生产工程开源书。全书约 17 万字不必先信，先花几分钟验 3 件事。</p>
      <div class="hero-formula">
        Production Agent System <span class="op">=</span> Model <span class="op">+</span> Harness <span class="op">+</span> Control Plane
      </div>
      <div class="hero-ctas">
        <a class="cta-primary" href="#verify">先验 3 件事 ↓</a>
        <a class="cta-secondary" href="./labs/">打开零后端实验室</a>
        <a class="cta-secondary" href="./preface/">开始阅读（序言）</a>
        <a class="cta-secondary" href="./en/">English Edition (16 Ch)</a>
        <a class="cta-secondary" href="${RELEASE_URL}" target="_blank" rel="noopener noreferrer">免费下载矢量 PDF</a>
        <a class="cta-secondary" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">★ GitHub</a>
      </div>
    </div>
    <div>${renderHomeEmblemSvg()}</div>
  </section>

  <section id="verify" aria-label="30 秒本地验证" style="margin:0 0 30px 0;">
    <h2 style="margin:0 0 6px 0;font-size:22px;">先验 3 件事，再决定读不读</h2>
    <p style="margin:0 0 14px 0;color:var(--text-muted);font-size:14.5px;">Node.js &ge; 22，零第三方运行时依赖，无需 API Key。</p>
    <div class="home-feature-grid" style="margin-bottom:14px;">
      <div class="home-feature-card">
        <strong>① 20 题离线对照：裸循环 vs Harness</strong>
        <span><code>npm run eval:offline</code> → NaiveLoop <b>20.0%</b> vs GuardedHarness <b>100.0%</b>（<code>pass^5</code>，20 题 × 5 次）。题目为作者构造的确定性回归夹具，测的是 Harness 边界防线而非模型智力。</span>
      </div>
      <div class="home-feature-card">
        <strong>② 每条防线都有代码与测试兜底</strong>
        <span><code>npm test</code> → ${stats.testCount} 项通过（含 14 项云端生产守卫测试与 13 项交互测试，覆盖 <code>H01</code>–<code>H26</code> 共 26 项不变量）；<code>npm run test:conformance</code> → 12/12 PASS（<code>INV-01</code>..<code>INV-12</code>）。</span>
      </div>
      <a class="home-feature-card" href="./labs/">
        <strong>③ 浏览器直接试 (/labs/) →</strong>
        <span>零后端纯前端（支持中/英双语）：拖动轮次看缓存成本曲线、切换 ACL 前置 / 后置过滤、对比 <code>pass@k</code> 与 <code>pass^k</code> 并回放轨迹。</span>
      </a>
    </div>
    <pre class="code-block" style="margin:0;"><code>git clone ${REPO_URL}.git
cd ai-agent-engineering/code-examples &amp;&amp; npm ci
npm run eval:offline &amp;&amp; npm test &amp;&amp; npm run test:conformance</code></pre>
    <p style="margin:12px 0 0 0;font-size:13.8px;color:var(--text-muted);line-height:1.65;">
      <strong>全链路可验证承诺：</strong>正文 30 段代码摘录由 CI 逐字节比对源码与行号；${stats.refCount} 篇一手出处与章末引用逐条校验；本页所有统计数字由脚本从仓库实时计算；凡标注“工程经验 / 架构推断 / 教学合成场景”的段落均明示非实测内容。
    </p>
  </section>

  <section class="metrics-grid" aria-label="本书核心指标">
    <div class="metric-box">
      <div class="metric-num">${stats.chapterCount}<span>章</span></div>
      <div class="metric-desc">6 大部分 + ${stats.appendixCount} 篇附录 · ${escapeHtml(stats.hanziWanLabel)}全栈架构</div>
    </div>
    <div class="metric-box">
      <div class="metric-num">${stats.testCount}<span>测试</span></div>
      <div class="metric-desc">${escapeHtml(stats.tsLinesLabel)} 行零依赖 TS · 12 项合规 · 离线对照 100% vs 20%</div>
    </div>
    <div class="metric-box">
      <div class="metric-num">${totalSvgs}<span>矢量图</span></div>
      <div class="metric-desc">原生 SVG 架构图 · 点击放大 · 亮/暗主题适配</div>
    </div>
    <div class="metric-box">
      <div class="metric-num">${stats.refCount}<span>出处</span></div>
      <div class="metric-desc">一手论文、协议规范与开源源码 1:1 自动化溯源</div>
    </div>
  </section>

  <section class="home-feature-grid" aria-label="特色阅读与实验入口">
    <a class="home-feature-card" href="./labs/">
      <strong>零后端互动实验室 (/labs/ · /en/labs/) →</strong>
      <span>在浏览器里直接调参 KV Cache 与模型选型 Cost per Solved Task、验证 ACL 前置过滤与后置过滤差异、单步回放 Agent 执行轨迹。</span>
    </a>
    <a class="home-feature-card" href="./en/">
      <strong>English Concise Edition (/en/) →</strong>
      <span>全书 16 章 + 2 篇附录纯英文精编版（${escapeHtml(enStats.enWordsLabel)}），配备 ${enTotalSvgs} 张专属英文原生矢量图、免费英文纯矢量 PDF 与纯英文互动实验室。</span>
    </a>
    <a class="home-feature-card" href="./appendix-a/">
      <strong>配套参考工程与合规套件 (/appendix-a/) →</strong>
      <span>${escapeHtml(stats.tsLinesLabel)} 行零第三方依赖 TypeScript 参考工程、${stats.testCount} 项自动化测试、12 项 Fail-Closed 合规套件与 20 题离线回归对照，全部可直接运行。</span>
    </a>
  </section>

  <section>
    <h2 style="margin:0 0 6px 0;font-size:22px;">全书章节导航</h2>
    <p style="margin:0 0 14px 0;color:var(--text-muted);font-size:14.5px;">支持随时按 <code>⌘K</code> / <code>Ctrl+K</code> 或 <code>/</code> 搜索全书小节与代码标识符，正文采用 CC BY-NC-SA 4.0，配套代码采用 MIT 协议开源。</p>
    <div class="home-toc-grid">
      ${partGroups
        .map(
          (g) => `<div class="home-part-card">
            <h3>${escapeHtml(g.name)}</h3>
            <ul>
              ${g.items.map((it) => `<li><a href="./${it.slug}/">${escapeHtml(it.title)}</a></li>`).join("\n")}
            </ul>
          </div>`
        )
        .join("\n")}
    </div>
  </section>
</main>
${renderSearchModal()}
<script src="./assets/app.js"></script>
</body>
</html>
`;
    writeFileSync(path.join(stageDir, "index.html"), homeHtml, "utf8");

    // 404.html (uses absolute site paths and noindex, omitting canonical)
    const notFoundHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
${renderHeadMeta({
  title: "页面未找到 (404) — AI Agent 工程（第 2 版 / 2026）",
  description: "请求的页面不存在，请返回《AI Agent 工程》目录页。",
  canonicalPath: "",
  base: `${SITE_ORIGIN}/`,
  noindex: true,
})}
</head>
<body data-base="${SITE_ORIGIN}/">
${renderTopbar(`${SITE_ORIGIN}/`, false)}
<main class="home-wrap" style="text-align:center;padding-top:72px;">
  <h1 style="font-size:36px;margin-bottom:12px;">404 · 页面未找到</h1>
  <p style="color:var(--text-muted);margin-bottom:24px;">该链接可能已移动，请返回目录页或按 <code>⌘K</code> 搜索目标章节。</p>
  <a class="cta-primary" href="${SITE_ORIGIN}/">返回首页目录 →</a>
</main>
${renderSearchModal()}
<script src="${SITE_ORIGIN}/assets/app.js"></script>
</body>
</html>
`;
    writeFileSync(path.join(stageDir, "404.html"), notFoundHtml, "utf8");

    // robots.txt & sitemap.xml (with <lastmod>, labs, and full 16-chapter EN edition routes)
    writeFileSync(
      path.join(stageDir, "robots.txt"),
      `User-agent: *\nAllow: /\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`,
      "utf8"
    );
    const buildDate = new Date().toISOString().slice(0, 10);
    const urls = [
      `${SITE_ORIGIN}/`,
      ...sections.map((s) => `${SITE_ORIGIN}/${s.slug}/`),
      `${SITE_ORIGIN}/labs/`,
      `${SITE_ORIGIN}/en/`,
      ...enSections.map((s) => `${SITE_ORIGIN}/en/${s.slug}/`),
      `${SITE_ORIGIN}/en/labs/`,
    ];
    const sitemapXml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
      urls.map((u) => `  <url><loc>${escapeHtml(u)}</loc><lastmod>${buildDate}</lastmod></url>`).join("\n") +
      `\n</urlset>\n`;
    writeFileSync(path.join(stageDir, "sitemap.xml"), sitemapXml, "utf8");

    // Ensure world-readable permissions (mkdtempSync uses 0700) and perform rollback-safe swap
    chmodSync(stageDir, 0o755);
    const backupDir = existsSync(resolvedOutDir)
      ? `${resolvedOutDir}.bak-${process.pid}-${Date.now()}`
      : null;
    if (backupDir) renameSync(resolvedOutDir, backupDir);
    try {
      renameSync(stageDir, resolvedOutDir);
    } catch (swapErr) {
      if (backupDir && existsSync(backupDir)) renameSync(backupDir, resolvedOutDir);
      throw swapErr;
    }
    if (backupDir) rmSync(backupDir, { recursive: true, force: true });
    console.log(
      `Built multi-page online reading site (${sections.length} zh pages + ${enSections.length + 1} en pages + 2 labs, ${searchChunks.length} zh / ${enSearchChunks.length - 3} en doc + 3 labs = ${enSearchChunks.length} en searchable entries, ${totalSvgs} zh + ${enTotalSvgs} en inline SVGs, ${stats.hanziWanLabel} / ${enStats.enWordsLabel}): ${resolvedOutDir}`
    );
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

const args = process.argv.slice(2);
const outDirIdx = args.indexOf("--out-dir");
const outDir = path.resolve(ROOT, outDirIdx >= 0 && args[outDirIdx + 1] ? args[outDirIdx + 1] : "site-dist");
buildSite(outDir);
