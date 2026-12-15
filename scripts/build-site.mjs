#!/usr/bin/env node
/**
 * Zero-dependency static multi-page online book builder for GitHub Pages.
 *
 * Outputs `site-dist/` with:
 *   - Landing page (`index.html`) with 3-layer SVG visual & role-based reading paths
 *   - 20 clean routes (`preface/`, `ch01/`..`ch15/`, `appendix-a/`..`appendix-d/`)
 *   - Left sticky chapter navigation + mobile drawer
 *   - Right sticky "On This Page" scroll-spy outline
 *   - Client-side full-text instant search (`Cmd/Ctrl + K` or `/`) via `search-index.json`
 *   - Light / Dark mode toggle + 1-click code copy + 42 inline vector SVGs
 *
 * Usage:
 *   node scripts/build-site.mjs
 *   node scripts/build-site.mjs --out-dir site-dist
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createRenderContext,
  escapeHtml,
  GITHUB_BASE,
  loadBookSections,
  renderMarkdown,
  ROOT,
  stripMarkdownForSearch,
} from "./book-core.mjs";

const REPO_URL = "https://github.com/xiaoxiath/ai-agent-engineering";
const RELEASE_URL = "https://github.com/xiaoxiath/ai-agent-engineering/releases/tag/v2-2026-12";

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
  --tok-kw: #1d4ed8;
  --tok-str: #0f766e;
  --tok-com: #64748b;
  --tok-num: #b45309;
  --tok-lit: #be123c;
  --tok-type: #6d28d9;
  --tok-prop: #0369a1;
  --shadow: 0 10px 30px rgba(15, 23, 42, 0.08);
  --header-h: 58px;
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
  font-size: 15.5px;
  line-height: 1.75;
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
  gap: 14px;
}
.topbar-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
.brand {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  font-weight: 700;
  font-size: 15px;
  color: var(--text);
  white-space: nowrap;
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
.topbar-actions { display: flex; align-items: center; gap: 8px; }
.btn-icon, .search-trigger {
  height: 34px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-soft);
  color: var(--text-muted);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  padding: 0 11px;
  font-family: inherit;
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

/* Diagrams */
figure.diagram {
  margin: 20px 0 24px 0;
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: #ffffff;
  text-align: center;
}
svg.diagram-svg { width: 100%; height: auto; display: block; margin: 0 auto; }
figure.diagram figcaption { margin-top: 9px; font-size: 13px; color: #475569; font-weight: 600; }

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
.search-hit:hover { background: var(--accent-soft); text-decoration: none; }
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
  .home-toc-grid { grid-template-columns: 1fr; }
  .pager { grid-template-columns: 1fr; }
}
`;

const SITE_JS = `
(function () {
  var root = document.documentElement;
  var saved = localStorage.getItem("aae-theme");
  var prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  root.setAttribute("data-theme", saved || (prefersDark ? "dark" : "light"));

  var themeBtn = document.getElementById("theme-toggle");
  function syncThemeLabel() {
    if (!themeBtn) return;
    themeBtn.textContent = root.getAttribute("data-theme") === "dark" ? "浅色" : "深色";
  }
  syncThemeLabel();
  if (themeBtn) {
    themeBtn.addEventListener("click", function () {
      var next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
      root.setAttribute("data-theme", next);
      localStorage.setItem("aae-theme", next);
      syncThemeLabel();
    });
  }

  // Mobile sidebar drawer
  var menuBtn = document.getElementById("menu-toggle");
  var sidebar = document.getElementById("sidebar");
  if (menuBtn && sidebar) {
    menuBtn.addEventListener("click", function () { sidebar.classList.toggle("open"); });
    document.addEventListener("click", function (e) {
      if (sidebar.classList.contains("open") && !sidebar.contains(e.target) && !menuBtn.contains(e.target)) {
        sidebar.classList.remove("open");
      }
    });
  }

  // Add copy buttons to all code blocks
  document.querySelectorAll("pre.code-block").forEach(function (pre) {
    var wrap = document.createElement("div");
    wrap.className = "code-wrap";
    pre.parentNode.insertBefore(wrap, pre);
    wrap.appendChild(pre);
    var btn = document.createElement("button");
    btn.className = "copy-btn";
    btn.type = "button";
    btn.textContent = "复制";
    btn.addEventListener("click", function () {
      navigator.clipboard.writeText(pre.innerText).then(function () {
        btn.textContent = "已复制";
        setTimeout(function () { btn.textContent = "复制"; }, 1400);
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

  // Full-text Search Modal
  var basePath = document.body.getAttribute("data-base") || "./";
  var backdrop = document.getElementById("search-backdrop");
  var input = document.getElementById("search-input");
  var results = document.getElementById("search-results");
  var searchBtn = document.getElementById("search-open");
  var indexCache = null;

  function loadIndex() {
    if (indexCache) return Promise.resolve(indexCache);
    return fetch(basePath + "search-index.json")
      .then(function (r) { return r.json(); })
      .then(function (data) { indexCache = data; return data; });
  }

  function escapeRe(s) { return s.replace(/[.*+?^$()|[\\]\\\\]/g, "\\\\$&"); }
  function escapeText(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function runSearch(q) {
    var trimmed = q.trim();
    if (!trimmed) {
      results.innerHTML = '<div class="search-empty">输入关键词搜索全书 15 章与 4 篇附录（如 KV Cache、Worktree、MCP、模型网关、ACL）</div>';
      return;
    }
    loadIndex().then(function (docs) {
      var terms = trimmed.toLowerCase().split(/\\s+/).filter(Boolean);
      var hits = [];
      docs.forEach(function (doc) {
        var hay = (doc.title + " " + doc.headings + " " + doc.body).toLowerCase();
        var score = 0;
        for (var i = 0; i < terms.length; i++) {
          var t = terms[i];
          if (hay.indexOf(t) === -1) return;
          if (doc.title.toLowerCase().indexOf(t) !== -1) score += 8;
          if (doc.headings.toLowerCase().indexOf(t) !== -1) score += 4;
          score += 1;
        }
        var firstIdx = doc.body.toLowerCase().indexOf(terms[0]);
        var start = Math.max(0, firstIdx - 36);
        var snippet = doc.body.slice(start, start + 140);
        if (start > 0) snippet = "…" + snippet;
        if (start + 140 < doc.body.length) snippet += "…";
        hits.push({ doc: doc, score: score, snippet: snippet });
      });
      hits.sort(function (a, b) { return b.score - a.score; });
      if (hits.length === 0) {
        results.innerHTML = '<div class="search-empty">未找到匹配内容</div>';
        return;
      }
      var re = new RegExp("(" + terms.map(escapeRe).join("|") + ")", "gi");
      results.innerHTML = hits.slice(0, 12).map(function (h) {
        var safeTitle = escapeText(h.doc.title).replace(re, "<mark>$1</mark>");
        var safeSnip = escapeText(h.snippet).replace(re, "<mark>$1</mark>");
        return '<a class="search-hit" href="' + basePath + h.doc.slug + '/"><div class="search-hit-title">' +
          safeTitle + '</div><div class="search-hit-snippet">' + safeSnip + '</div></a>';
      }).join("");
    });
  }

  function openSearch() {
    if (!backdrop) return;
    backdrop.classList.add("open");
    input.focus();
    runSearch(input.value);
    loadIndex();
  }
  function closeSearch() {
    if (backdrop) backdrop.classList.remove("open");
  }

  if (searchBtn) searchBtn.addEventListener("click", openSearch);
  if (backdrop) {
    backdrop.addEventListener("click", function (e) { if (e.target === backdrop) closeSearch(); });
  }
  if (input) {
    input.addEventListener("input", function () { runSearch(input.value); });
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
    }
  });
})();
`;

function renderTopbar(base, showMenuBtn) {
  return `<header class="topbar">
  <div class="topbar-left">
    ${showMenuBtn ? '<button id="menu-toggle" class="btn-icon menu-btn" type="button" aria-label="展开目录">目录</button>' : ""}
    <a class="brand" href="${base}">
      <span>AI Agent 工程</span>
      <span class="brand-badge">v2 · 2026</span>
    </a>
  </div>
  <div class="topbar-actions">
    <button id="search-open" class="search-trigger" type="button">
      <span>搜索全书</span>
      <kbd>⌘K</kbd>
    </button>
    <a class="btn-icon" href="${RELEASE_URL}" target="_blank" rel="noopener noreferrer">PDF</a>
    <a class="btn-icon" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub</a>
    <button id="theme-toggle" class="btn-icon" type="button" aria-label="切换主题">深色</button>
  </div>
</header>`;
}

function renderSearchModal() {
  return `<div id="search-backdrop" class="search-backdrop" role="dialog" aria-modal="true" aria-label="全书搜索">
  <div class="search-modal">
    <div class="search-input-row">
      <input id="search-input" type="search" placeholder="搜索章节、概念、协议或源码模块（Esc 关闭）…" autocomplete="off" />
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
  return `<aside id="sidebar" class="sidebar" aria-label="全书目录">${chunks.join("\n")}</aside>`;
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

function buildSite(outDir) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(path.join(outDir, "assets"), { recursive: true });
  writeFileSync(path.join(outDir, ".nojekyll"), "", "utf8");
  writeFileSync(path.join(outDir, "assets", "style.css"), SITE_CSS.trim() + "\n", "utf8");
  writeFileSync(path.join(outDir, "assets", "app.js"), SITE_JS.trim() + "\n", "utf8");

  const sections = loadBookSections();
  const slugByRelPath = new Map(sections.map((s) => [s.file, s.slug]));
  const searchDocs = [];

  // Render each section page (`<outDir>/<slug>/index.html`)
  let totalSvgs = 0;
  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i];
    const base = "../";
    const ctx = createRenderContext({
      preferPrintCidFonts: false,
      sectionPrefix: sec.slug,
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

    searchDocs.push({
      slug: sec.slug,
      part: sec.part ?? "序言",
      title: sec.title,
      headings: ctx.headings.map((h) => h.text).join(" · "),
      body: stripMarkdownForSearch(sec.md),
    });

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

    const pageHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(sec.title)} — AI Agent 工程（第 2 版 / 2026）</title>
<link rel="stylesheet" href="${base}assets/style.css" />
</head>
<body data-base="${base}">
${renderTopbar(base, true)}
<div class="layout">
  ${renderSidebar(sections, sec.slug, base)}
  <main class="content-wrap">
    <article>
      ${sec.part ? `<div class="part-kicker">${escapeHtml(sec.part)}</div>` : ""}
      ${articleHtml}
    </article>
    ${pagerHtml}
  </main>
  ${tocRailHtml}
</div>
${renderSearchModal()}
<script src="${base}assets/app.js"></script>
</body>
</html>
`;
    const secDir = path.join(outDir, sec.slug);
    mkdirSync(secDir, { recursive: true });
    writeFileSync(path.join(secDir, "index.html"), pageHtml, "utf8");
  }

  writeFileSync(path.join(outDir, "search-index.json"), JSON.stringify(searchDocs), "utf8");

  // Group sections by part for Landing Page cards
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

  const homeHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>AI Agent 工程（第 2 版 / 2026）：从 Model + Harness 到生产级控制面 — Keith</title>
<meta name="description" content="开源中文 AI Agent 生产工程技术书：15 章、42 张原生矢量架构图、15,000+ 行零依赖 TypeScript 参考工程与 48 项自动化测试。" />
<link rel="stylesheet" href="./assets/style.css" />
</head>
<body data-base="./">
${renderTopbar("./", false)}
<main class="home-wrap">
  <section class="hero-card">
    <div>
      <div class="hero-kicker">SECOND EDITION · v2-2026-12 · KEITH 著</div>
      <h1>AI Agent 工程</h1>
      <p class="hero-sub">从 Model + Harness 到生产级控制面——写给一线软件工程师与架构师的开源工程专著</p>
      <div class="hero-formula">
        Production Agent System <span class="op">=</span> Model <span class="op">+</span> Harness <span class="op">+</span> Control Plane
      </div>
      <div class="hero-ctas">
        <a class="cta-primary" href="./preface/">开始阅读（序言） →</a>
        <a class="cta-secondary" href="./ch01/">直奔第 1 章</a>
        <a class="cta-secondary" href="${RELEASE_URL}" target="_blank" rel="noopener noreferrer">免费下载矢量 PDF</a>
        <a class="cta-secondary" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub 源码</a>
      </div>
    </div>
    <div>${renderHomeEmblemSvg()}</div>
  </section>

  <section class="metrics-grid" aria-label="本书核心指标">
    <div class="metric-box">
      <div class="metric-num">15<span>章</span></div>
      <div class="metric-desc">6 大部分 + 4 篇附录 · 约 38 万字全栈生产架构</div>
    </div>
    <div class="metric-box">
      <div class="metric-num">48<span>测试</span></div>
      <div class="metric-desc">15,000+ 行零依赖 TS 参考工程 · 4 套实战 + Live 接入</div>
    </div>
    <div class="metric-box">
      <div class="metric-num">${totalSvgs}<span>矢量图</span></div>
      <div class="metric-desc">全书定制原生 SVG 架构图 · 亮/暗主题清晰可读</div>
    </div>
    <div class="metric-box">
      <div class="metric-num">145<span>出处</span></div>
      <div class="metric-desc">一手论文、协议规范与开源源码 1:1 自动化溯源</div>
    </div>
  </section>

  <section>
    <h2 style="margin:0 0 6px 0;font-size:22px;">全书章节导航</h2>
    <p style="margin:0 0 14px 0;color:var(--text-muted);font-size:14.5px;">支持随时按 <code>⌘K</code> / <code>Ctrl+K</code> 或 <code>/</code> 全文检索，正文采用 CC BY-NC-SA 4.0，配套代码采用 MIT 协议开源。</p>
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
  writeFileSync(path.join(outDir, "index.html"), homeHtml, "utf8");
  console.log(
    `Built multi-page online reading site (${sections.length} pages, ${totalSvgs} inline SVGs, search index): ${outDir}`
  );
}

const args = process.argv.slice(2);
const outDirIdx = args.indexOf("--out-dir");
const outDir = path.resolve(ROOT, outDirIdx >= 0 && args[outDirIdx + 1] ? args[outDirIdx + 1] : "site-dist");
buildSite(outDir);
