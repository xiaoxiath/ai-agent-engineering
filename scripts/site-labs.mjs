/**
 * Zero-backend client-side Interactive Engineering Labs generator for `/labs/`
 * (KV Cache & Model Selection Cost Simulator, Hybrid RRF + Document ACL Lab,
 *  and Agent Trajectory Replayer + pass@k / pass^k Calculator).
 */

export function renderInteractiveLabsBody() {
  return `
<style>
  .labs-hero { margin-bottom: 24px; }
  .labs-hero p { color: var(--muted); font-size: 15px; max-width: 78ch; }
  .lab-tabs { display: flex; gap: 8px; flex-wrap: wrap; border-bottom: 1px solid var(--border); padding-bottom: 12px; margin-bottom: 22px; }
  .lab-tab {
    border: 1px solid var(--border); background: var(--surface); color: var(--fg);
    border-radius: 8px; padding: 8px 14px; font-size: 14px; font-weight: 600; cursor: pointer;
  }
  .lab-tab.active { background: var(--accent); color: #fff; border-color: var(--accent); }
  .lab-panel { display: none; }
  .lab-panel.active { display: block; }
  .lab-grid { display: grid; grid-template-columns: 320px 1fr; gap: 20px; align-items: start; }
  .lab-card {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 16px 18px;
  }
  .lab-card h3 { margin: 0 0 12px 0; font-size: 15px; }
  .ctrl { margin-bottom: 12px; }
  .ctrl label { display: flex; justify-content: space-between; font-size: 13px; color: var(--muted); margin-bottom: 4px; }
  .ctrl label strong { color: var(--fg); font-family: var(--mono); }
  .ctrl input[type="range"] { width: 100%; accent-color: var(--accent); }
  .ctrl select, .ctrl input[type="text"] {
    width: 100%; padding: 7px 10px; border: 1px solid var(--border); border-radius: 7px;
    background: var(--bg); color: var(--fg); font-size: 13.5px;
  }
  .kpi-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 14px; }
  .kpi { background: var(--bg); border: 1px solid var(--border); border-radius: 9px; padding: 10px 12px; }
  .kpi-label { font-size: 12px; color: var(--muted); }
  .kpi-val { font-size: 20px; font-weight: 700; font-family: var(--mono); color: var(--fg); margin-top: 2px; }
  .kpi-val.good { color: #059669; }
  .kpi-val.warn { color: #d97706; }
  .kpi-val.bad { color: #e11d48; }
  .lab-chart { width: 100%; height: auto; background: var(--bg); border: 1px solid var(--border); border-radius: 9px; display: block; }
  .lab-table { width: 100%; border-collapse: collapse; font-size: 13.5px; margin-top: 10px; }
  .lab-table th, .lab-table td { border: 1px solid var(--border); padding: 7px 9px; text-align: left; }
  .lab-table th { background: var(--bg); }
  .pill { display: inline-block; padding: 2px 7px; border-radius: 999px; font-size: 11.5px; font-family: var(--mono); font-weight: 600; }
  .pill-ok { background: #d1fae5; color: #065f46; }
  .pill-deny { background: #ffe4e6; color: #9f1239; }
  .pill-wait { background: #fef3c7; color: #92400e; }
  .trace-controls { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 12px; }
  .trace-btn {
    border: 1px solid var(--border); background: var(--bg); color: var(--fg);
    border-radius: 7px; padding: 6px 12px; font-size: 13px; cursor: pointer; font-weight: 600;
  }
  .trace-btn:hover { border-color: var(--accent); color: var(--accent); }
  .trace-list { display: flex; flex-direction: column; gap: 6px; max-height: 360px; overflow-y: auto; }
  .trace-step {
    border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; cursor: pointer;
    background: var(--bg); font-size: 13px; display: flex; justify-content: space-between; gap: 10px;
  }
  .trace-step.active { border-color: var(--accent); background: var(--accent-soft); }
  .trace-json {
    background: var(--code-bg); border: 1px solid var(--border); border-radius: 8px; padding: 12px;
    font-family: var(--mono); font-size: 12.5px; white-space: pre-wrap; overflow-x: auto; margin-top: 10px;
  }
  @media (max-width: 860px) { .lab-grid { grid-template-columns: 1fr; } }
</style>

<div class="labs-hero">
  <h1>互动工程实验室（Zero-Backend Interactive Labs）</h1>
  <p>纯浏览器端运行、零后端、算法与 <code>code-examples/src/</code> 源码 1:1 对齐。动手拖动参数，亲眼验证 KV Cache 成本剪刀差、模型选型的「每成功任务总成本」、文档级 ACL 预过滤与 BM25 IDF 隔离，以及 <code>pass^k</code> 连续可靠度与真实 Harness 执行轨迹。</p>
</div>

<div class="lab-tabs" role="tablist">
  <button class="lab-tab active" data-tab="cost" role="tab" aria-selected="true">1. KV Cache 与模型选型成本模拟器</button>
  <button class="lab-tab" data-tab="acl" role="tab" aria-selected="false">2. Hybrid RRF + 文档级 ACL 检索实验室</button>
  <button class="lab-tab" data-tab="trace" role="tab" aria-selected="false">3. 轨迹回放器 &amp; pass^k 可靠性计算器</button>
</div>

<!-- LAB 1: KV Cache & Model Selection Cost Simulator -->
<section id="lab-cost" class="lab-panel active">
  <div class="lab-grid">
    <div class="lab-card">
      <h3>会话与计费参数（Ch03 / Ch11）</h3>
      <div class="ctrl"><label>会话总轮次 T <strong id="v-turns">20</strong></label><input id="in-turns" type="range" min="2" max="40" value="20" /></div>
      <div class="ctrl"><label>静态前缀 Token <strong id="v-prefix">10,000</strong></label><input id="in-prefix" type="range" min="1000" max="50000" step="1000" value="10000" /></div>
      <div class="ctrl"><label>每轮新增上下文 <strong id="v-delta">1,000</strong></label><input id="in-delta" type="range" min="200" max="4000" step="100" value="1000" /></div>
      <div class="ctrl"><label>每轮输出/思考 Token <strong id="v-out">400</strong></label><input id="in-out" type="range" min="100" max="3000" step="50" value="400" /></div>
      <div class="ctrl"><label>输入单价 ($/MTok) <strong id="v-price">$3.00</strong></label><input id="in-price" type="range" min="0.15" max="15" step="0.15" value="3" /></div>
      <div class="ctrl"><label>缓存写入 TTL 档位</label>
        <select id="in-ttl"><option value="1.25">5 分钟 TTL（1.25× 写入 / 0.1× 读取）</option><option value="2.0">1 小时 TTL（2.0× 写入 / 0.1× 读取）</option></select>
      </div>
      <div class="ctrl"><label>预算熔断线 (USD) <strong id="v-budget">$1.00</strong></label><input id="in-budget" type="range" min="0.1" max="5" step="0.05" value="1.0" /></div>
    </div>
    <div class="lab-card">
      <h3>O(T²) 冷重算 vs Prompt Caching 账单剪刀差</h3>
      <div class="kpi-row">
        <div class="kpi"><div class="kpi-label">无缓存总成本 O(T²)</div><div id="k-uncached" class="kpi-val bad">$0.00</div></div>
        <div class="kpi"><div class="kpi-label">开启前缀缓存总成本</div><div id="k-cached" class="kpi-val good">$0.00</div></div>
        <div class="kpi"><div class="kpi-label">节省比例</div><div id="k-save" class="kpi-val good">0%</div></div>
        <div class="kpi"><div class="kpi-label">预算守卫触发轮次</div><div id="k-stop" class="kpi-val warn">未触顶</div></div>
      </div>
      <svg id="svg-cost" class="lab-chart" viewBox="0 0 640 240" aria-label="无缓存与前缀缓存累计费用对比曲线"></svg>

      <h3 style="margin-top:18px">模型选型对照：标价便宜 5× 真的更省钱吗？（Cost per Solved Task）</h3>
      <table class="lab-table">
        <thead><tr><th>选型方案</th><th>输入/输出单价</th><th>平均收敛轮次</th><th>单次通过率 (pass@1)</th><th>单次运行成本（含缓存）</th><th>每成功任务真实成本</th></tr></thead>
        <tbody id="tb-model-compare"></tbody>
      </table>
    </div>
  </div>
</section>

<!-- LAB 2: Hybrid RRF + Document ACL Pre-Filter Lab -->
<section id="lab-acl" class="lab-panel">
  <div class="lab-grid">
    <div class="lab-card">
      <h3>检索与权限参数（Ch05 §5.5）</h3>
      <div class="ctrl"><label>查询关键词</label>
        <input id="acl-query" type="text" value="40P01 compensation policy" />
      </div>
      <div class="ctrl"><label>快捷反例预设</label>
        <select id="acl-preset">
          <option value="starve">Top-5 越权挤占 + 正交词法（40P01）</option>
          <option value="policy">泛语义词（compensation policy）</option>
          <option value="anon">匿名/缺失主体 Fail-Closed</option>
        </select>
      </div>
      <div class="ctrl"><label>调用方主体 Principal</label>
        <select id="acl-principal">
          <option value="role:eng">role:eng（普通研发）</option>
          <option value="role:hr">role:hr（HR 薪酬专员）</option>
          <option value="both">role:eng + role:hr</option>
          <option value="none">（无主体 / 匿名）</option>
        </select>
      </div>
      <div class="ctrl"><label>过滤策略对比</label>
        <select id="acl-mode">
          <option value="prefilter">Pre-Filter 检索前过滤（本书 v2.1）</option>
          <option value="postfilter">Naive Post-Filter（先取 Top-5 再过滤）</option>
        </select>
      </div>
      <div class="ctrl"><label>查询向量方向（0°=HR语境, 90°=Eng运行手册）<strong id="v-angle">10°</strong></label><input id="acl-angle" type="range" min="0" max="90" value="10" /></div>
      <div class="ctrl"><label>RRF 平滑常数 k <strong id="v-rrfk">60</strong></label><input id="acl-rrfk" type="range" min="1" max="100" value="60" /></div>
    </div>
    <div class="lab-card">
      <h3>双路召回结果与 BM25 IDF 侧信道对比</h3>
      <div id="acl-banner" style="font-size:13.5px;margin-bottom:10px;padding:10px 12px;border-radius:8px;background:var(--bg);border:1px solid var(--border)"></div>
      <table class="lab-table">
        <thead><tr><th>名次</th><th>文档 ID</th><th>允许主体 ACL</th><th>BM25 分（IDF 语料 N）</th><th>Cosine 分</th><th>RRF 融合分</th></tr></thead>
        <tbody id="tb-acl"></tbody>
      </table>
    </div>
  </div>
</section>

<!-- LAB 3: Trajectory Replayer & pass^k Calculator -->
<section id="lab-trace" class="lab-panel">
  <div class="lab-grid">
    <div class="lab-card">
      <h3>pass@k vs pass^k 连续可靠度（Ch10）</h3>
      <div class="ctrl"><label>单次试验通过率 p <strong id="v-p">85%</strong></label><input id="in-p" type="range" min="40" max="99" value="85" /></div>
      <div class="ctrl"><label>连续重复执行次数 k <strong id="v-k">8</strong></label><input id="in-k" type="range" min="1" max="12" value="8" /></div>
      <div class="kpi-row">
        <div class="kpi"><div class="kpi-label">pass@k（至少 1 次成功）</div><div id="k-passat" class="kpi-val good">99.9%</div></div>
        <div class="kpi"><div class="kpi-label">pass^k（连续 k 次全成）</div><div id="k-passpow" class="kpi-val bad">27.2%</div></div>
      </div>
      <svg id="svg-pass" class="lab-chart" viewBox="0 0 300 170" aria-label="pass@k 与 pass^k 衰减曲线"></svg>
    </div>
    <div class="lab-card">
      <h3>Harness 结构化轨迹回放器（Ch02 / Ch14 / Ch15）</h3>
      <div class="trace-controls">
        <select id="trace-scenario" style="max-width:260px">
          <option value="coding">Ch14：Coding Agent 修 Bug + 循环外独立验真</option>
          <option value="refund">Ch15：企业退款 HITL 暂停 + 强绑定审批恢复</option>
          <option value="guard">Ch02：截断写工具拒执行 + 死循环配对熔断</option>
        </select>
        <button id="btn-prev" class="trace-btn" type="button">← 上一步</button>
        <button id="btn-next" class="trace-btn" type="button">下一步 →</button>
        <span id="trace-counter" style="font-family:var(--mono);font-size:12.5px;color:var(--muted)">1 / 1</span>
      </div>
      <div id="trace-list" class="trace-list"></div>
      <pre id="trace-json" class="trace-json"></pre>
    </div>
  </div>
</section>

<script>
(function () {
  // Tab switching
  var tabs = document.querySelectorAll(".lab-tab");
  var panels = document.querySelectorAll(".lab-panel");
  function activateTab(name) {
    tabs.forEach(function (b) {
      var on = b.getAttribute("data-tab") === name;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    panels.forEach(function (p) {
      p.classList.toggle("active", p.id === "lab-" + name);
    });
  }
  tabs.forEach(function (b) {
    b.addEventListener("click", function () { activateTab(b.getAttribute("data-tab")); });
  });
  if (location.hash === "#acl" || location.hash === "#trace" || location.hash === "#cost") {
    activateTab(location.hash.slice(1));
  }

  // ===== LAB 1: KV Cache & Model Selection =====
  function simSession(turns, prefix, delta, outTok, inputUsd, outUsd, writeMult, budget) {
    var uncachedCum = [], cachedCum = [];
    var uSum = 0, cSum = 0, stopTurn = null;
    for (var t = 1; t <= turns; t++) {
      var totalIn = prefix + (t - 1) * delta;
      uSum += (totalIn / 1e6) * inputUsd + (outTok / 1e6) * outUsd;
      if (t === 1) {
        cSum += (prefix / 1e6) * inputUsd * writeMult + (outTok / 1e6) * outUsd;
      } else {
        var cachedRead = prefix + (t - 2) * delta;
        cSum += (cachedRead / 1e6) * inputUsd * 0.1 + (delta / 1e6) * inputUsd * writeMult + (outTok / 1e6) * outUsd;
      }
      if (stopTurn === null && cSum >= budget && t < turns) stopTurn = t + 1;
      uncachedCum.push(uSum);
      cachedCum.push(cSum);
    }
    return { uncachedCum: uncachedCum, cachedCum: cachedCum, uTotal: uSum, cTotal: cSum, stopTurn: stopTurn };
  }

  function updateLab1() {
    var turns = Number(document.getElementById("in-turns").value);
    var prefix = Number(document.getElementById("in-prefix").value);
    var delta = Number(document.getElementById("in-delta").value);
    var outTok = Number(document.getElementById("in-out").value);
    var price = Number(document.getElementById("in-price").value);
    var writeMult = Number(document.getElementById("in-ttl").value);
    var budget = Number(document.getElementById("in-budget").value);
    var outPrice = price * 5;

    document.getElementById("v-turns").textContent = String(turns);
    document.getElementById("v-prefix").textContent = prefix.toLocaleString();
    document.getElementById("v-delta").textContent = delta.toLocaleString();
    document.getElementById("v-out").textContent = outTok.toLocaleString();
    document.getElementById("v-price").textContent = "$" + price.toFixed(2);
    document.getElementById("v-budget").textContent = "$" + budget.toFixed(2);

    var s = simSession(turns, prefix, delta, outTok, price, outPrice, writeMult, budget);
    document.getElementById("k-uncached").textContent = "$" + s.uTotal.toFixed(3);
    document.getElementById("k-cached").textContent = "$" + s.cTotal.toFixed(3);
    var savePct = s.uTotal > 0 ? ((1 - s.cTotal / s.uTotal) * 100).toFixed(1) : "0.0";
    document.getElementById("k-save").textContent = savePct + "%";
    document.getElementById("k-stop").textContent = s.stopTurn ? ("第 " + s.stopTurn + " 轮前熔断") : "预算内完成";

    // Draw SVG chart
    var W = 640, H = 240, padL = 54, padR = 24, padT = 22, padB = 34;
    var maxY = Math.max(s.uTotal, budget, 0.01) * 1.12;
    var xOf = function (i) { return padL + (i / Math.max(1, turns - 1)) * (W - padL - padR); };
    var yOf = function (v) { return H - padB - (v / maxY) * (H - padT - padB); };
    var ptsU = s.uncachedCum.map(function (v, i) { return xOf(i).toFixed(1) + "," + yOf(v).toFixed(1); }).join(" ");
    var ptsC = s.cachedCum.map(function (v, i) { return xOf(i).toFixed(1) + "," + yOf(v).toFixed(1); }).join(" ");
    var by = yOf(budget).toFixed(1);

    document.getElementById("svg-cost").innerHTML =
      '<line x1="' + padL + '" y1="' + (H - padB) + '" x2="' + (W - padR) + '" y2="' + (H - padB) + '" stroke="#94a3b8" stroke-width="1"/>' +
      '<line x1="' + padL + '" y1="' + padT + '" x2="' + padL + '" y2="' + (H - padB) + '" stroke="#94a3b8" stroke-width="1"/>' +
      '<line x1="' + padL + '" y1="' + by + '" x2="' + (W - padR) + '" y2="' + by + '" stroke="#d97706" stroke-width="1.3" stroke-dasharray="5 4"/>' +
      '<text x="' + (W - padR - 4) + '" y="' + (Number(by) - 5) + '" text-anchor="end" font-size="11" fill="#d97706" font-family="monospace">Budget Cap $' + budget.toFixed(2) + '</text>' +
      '<polyline fill="none" stroke="#e11d48" stroke-width="2.4" points="' + ptsU + '"/>' +
      '<polyline fill="none" stroke="#059669" stroke-width="2.6" points="' + ptsC + '"/>' +
      '<text x="' + (padL + 8) + '" y="16" font-size="11.5" fill="#e11d48" font-weight="600">● 无缓存 O(T²): $' + s.uTotal.toFixed(3) + '</text>' +
      '<text x="' + (padL + 190) + '" y="16" font-size="11.5" fill="#059669" font-weight="600">● 前缀缓存: $' + s.cTotal.toFixed(3) + '</text>' +
      '<text x="' + (W / 2) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="11" fill="#64748b">对话轮次 (1 .. ' + turns + ')</text>' +
      '<text x="8" y="' + (padT + 8) + '" font-size="10.5" fill="#64748b" font-family="monospace">$' + maxY.toFixed(2) + '</text>' +
      '<text x="8" y="' + (H - padB) + '" font-size="10.5" fill="#64748b" font-family="monospace">$0</text>';

    // Model Selection Cost per Solved Task table
    var tiers = [
      { name: "旗舰推理模型（低步数一次收敛）", inP: 3.0, outP: 15.0, t: 5, pass: 0.90 },
      { name: "均衡主力模型（Workhorse）", inP: 1.0, outP: 5.0, t: 7, pass: 0.78 },
      { name: "廉价弱模型（频繁工具报错重试）", inP: 0.30, outP: 1.20, t: 16, pass: 0.28 }
    ];
    document.getElementById("tb-model-compare").innerHTML = tiers.map(function (m) {
      var runCost = simSession(m.t, prefix, delta, outTok, m.inP, m.outP, writeMult, 999).cTotal;
      var solvedCost = runCost / m.pass;
      return "<tr><td><strong>" + m.name + "</strong></td>" +
        "<td><code>$" + m.inP.toFixed(2) + " / $" + m.outP.toFixed(2) + "</code></td>" +
        "<td>" + m.t + " 轮</td>" +
        "<td>" + Math.round(m.pass * 100) + "%</td>" +
        "<td><code>$" + runCost.toFixed(4) + "</code></td>" +
        "<td><strong><code>$" + solvedCost.toFixed(4) + "</code></strong></td></tr>";
    }).join("");
  }
  ["in-turns","in-prefix","in-delta","in-out","in-price","in-ttl","in-budget"].forEach(function (id) {
    document.getElementById(id).addEventListener("input", updateLab1);
  });
  updateLab1();

  // ===== LAB 2: Hybrid RRF + Document ACL =====
  var CORPUS = [
    { id: "hr-1", text: "error 40P01 executive bonus compensation policy q1", emb: [1, 0], acl: ["role:hr"] },
    { id: "hr-2", text: "error 40P01 executive bonus compensation policy q2", emb: [0.99, 0.05], acl: ["role:hr"] },
    { id: "hr-3", text: "error 40P01 executive bonus compensation policy q3", emb: [0.98, 0.08], acl: ["role:hr"] },
    { id: "hr-4", text: "error 40P01 executive bonus compensation policy q4", emb: [0.97, 0.10], acl: ["role:hr"] },
    { id: "hr-5", text: "error 40P01 executive bonus compensation policy board", emb: [0.96, 0.12], acl: ["role:hr"] },
    { id: "eng-runbook", text: "PostgreSQL deadlock 40P01 retry backoff runbook engineering policy", emb: [0.05, 0.998], acl: ["role:eng", "role:hr"] }
  ];
  function tok(s) { return s.toLowerCase().replace(/[^a-z0-9_\\u4e00-\\u9fff]+/g, " ").trim().split(/\\s+/).filter(Boolean); }
  function cos(a, b) {
    var d = a[0]*b[0] + a[1]*b[1], na = Math.hypot(a[0], a[1]), nb = Math.hypot(b[0], b[1]);
    return na && nb ? d / (na * nb) : 0;
  }
  function bm25(docs, q) {
    var qTerms = tok(q), N = docs.length;
    if (!N || !qTerms.length) return new Map();
    var docToks = docs.map(function (d) { return tok(d.text); });
    var avgdl = docToks.reduce(function (s, t) { return s + t.length; }, 0) / N || 1;
    var df = {};
    docToks.forEach(function (ts) { new Set(ts).forEach(function (w) { df[w] = (df[w] || 0) + 1; }); });
    var out = new Map();
    docs.forEach(function (d, idx) {
      var ts = docToks[idx], tf = {};
      ts.forEach(function (w) { tf[w] = (tf[w] || 0) + 1; });
      var score = 0;
      qTerms.forEach(function (w) {
        if (!tf[w]) return;
        var idf = Math.log(1 + (N - (df[w] || 0) + 0.5) / ((df[w] || 0) + 0.5));
        score += idf * ((tf[w] * 2.5) / (tf[w] + 1.5 * (0.25 + 0.75 * (ts.length / avgdl))));
      });
      if (score > 0) out.set(d.id, { score: score, N: N });
    });
    return out;
  }
  function allowed(doc, principal) {
    if (principal === "none") return false;
    var set = principal === "both" ? ["role:eng", "role:hr"] : [principal];
    return doc.acl.some(function (p) { return set.indexOf(p) !== -1; });
  }
  function updateLab2() {
    var q = document.getElementById("acl-query").value;
    var principal = document.getElementById("acl-principal").value;
    var mode = document.getElementById("acl-mode").value;
    var angle = Number(document.getElementById("acl-angle").value);
    var rrfK = Number(document.getElementById("acl-rrfk").value);
    document.getElementById("v-angle").textContent = angle + "°";
    document.getElementById("v-rrfk").textContent = String(rrfK);

    var rad = (angle * Math.PI) / 180;
    var qVec = [Math.cos(rad), Math.sin(rad)];
    var pool = mode === "prefilter" ? CORPUS.filter(function (d) { return allowed(d, principal); }) : CORPUS.slice();
    var lexMap = bm25(pool, q);
    var lexList = Array.from(lexMap.entries()).sort(function (a, b) { return b[1].score - a[1].score; });
    var denList = pool.map(function (d) { return { id: d.id, score: cos(d.emb, qVec) }; })
      .filter(function (x) { return x.score > 0; })
      .sort(function (a, b) { return b.score - a.score; });

    var fused = {};
    lexList.forEach(function (x, i) { fused[x[0]] = (fused[x[0]] || 0) + 1 / (rrfK + i + 1); });
    denList.forEach(function (x, i) { fused[x.id] = (fused[x.id] || 0) + 1 / (rrfK + i + 1); });

    var ranked = Object.keys(fused).map(function (id) {
      var doc = CORPUS.find(function (d) { return d.id === id; });
      return {
        doc: doc,
        lex: lexMap.get(id),
        den: cos(doc.emb, qVec),
        rrf: fused[id],
        ok: allowed(doc, principal)
      };
    }).sort(function (a, b) { return b.rrf - a.rrf; }).slice(0, 5);

    if (mode === "postfilter") {
      ranked = ranked.filter(function (r) { return r.ok; });
    }

    var banner = document.getElementById("acl-banner");
    if (mode === "postfilter" && principal === "role:eng" && ranked.length === 0) {
      banner.innerHTML = '<span class="pill pill-deny">Top-5 饥饿故障复现</span> 朴素后置过滤先取了全库 Top-5（全被 5 篇 <code>role:hr</code> 文档占满），过滤后返回 <strong>0 条结果</strong>——合法的 <code>eng-runbook</code> 被挤出窗口，且全库 IDF N=6 已发生语料侧信道泄露！';
    } else if (principal === "none") {
      banner.innerHTML = '<span class="pill pill-ok">Fail-Closed 生效</span> 未提供有效调用主体时，所有带 ACL 的文档一律拒绝召回（返回 0 条）。';
    } else {
      banner.innerHTML = '<span class="pill pill-ok">' + (mode === "prefilter" ? "Pre-Filter 安全隔离" : "Post-Filter 结果") + '</span> 参与 BM25 IDF 计算的语料数 <code>N=' + pool.length + '</code>，返回 <strong>' + ranked.length + '</strong> 条授权命中。';
    }

    document.getElementById("tb-acl").innerHTML = ranked.length === 0
      ? '<tr><td colspan="6" style="text-align:center;color:var(--muted)">（无返回结果）</td></tr>'
      : ranked.map(function (r, idx) {
          return "<tr><td>#" + (idx + 1) + "</td><td><code>" + r.doc.id + "</code></td><td>" + r.doc.acl.join(", ") + "</td>" +
            "<td><code>" + (r.lex ? r.lex.score.toFixed(4) + " (N=" + r.lex.N + ")" : "0") + "</code></td>" +
            "<td><code>" + r.den.toFixed(3) + "</code></td><td><strong><code>" + r.rrf.toFixed(5) + "</code></strong></td></tr>";
        }).join("");
  }
  document.getElementById("acl-preset").addEventListener("change", function (e) {
    var v = e.target.value;
    if (v === "starve") { document.getElementById("acl-query").value = "40P01 compensation policy"; document.getElementById("acl-principal").value = "role:eng"; document.getElementById("acl-angle").value = "5"; }
    else if (v === "policy") { document.getElementById("acl-query").value = "compensation policy"; document.getElementById("acl-principal").value = "role:hr"; document.getElementById("acl-angle").value = "15"; }
    else { document.getElementById("acl-principal").value = "none"; }
    updateLab2();
  });
  ["acl-query","acl-principal","acl-mode","acl-angle","acl-rrfk"].forEach(function (id) {
    document.getElementById(id).addEventListener("input", updateLab2);
  });
  updateLab2();

  // ===== LAB 3: pass@k vs pass^k + Trace Replayer =====
  function updatePassChart() {
    var p = Number(document.getElementById("in-p").value) / 100;
    var k = Number(document.getElementById("in-k").value);
    document.getElementById("v-p").textContent = Math.round(p * 100) + "%";
    document.getElementById("v-k").textContent = String(k);
    var passAt = 1 - Math.pow(1 - p, k);
    var passPow = Math.pow(p, k);
    document.getElementById("k-passat").textContent = (passAt * 100).toFixed(1) + "%";
    document.getElementById("k-passpow").textContent = (passPow * 100).toFixed(1) + "%";

    var W = 300, H = 170, padL = 34, padR = 14, padT = 18, padB = 26;
    var ptsA = [], ptsP = [];
    for (var i = 1; i <= 12; i++) {
      var x = padL + ((i - 1) / 11) * (W - padL - padR);
      ptsA.push(x.toFixed(1) + "," + (H - padB - (1 - Math.pow(1 - p, i)) * (H - padT - padB)).toFixed(1));
      ptsP.push(x.toFixed(1) + "," + (H - padB - Math.pow(p, i) * (H - padT - padB)).toFixed(1));
    }
    var kx = padL + ((k - 1) / 11) * (W - padL - padR);
    document.getElementById("svg-pass").innerHTML =
      '<line x1="' + padL + '" y1="' + (H - padB) + '" x2="' + (W - padR) + '" y2="' + (H - padB) + '" stroke="#94a3b8"/>' +
      '<line x1="' + kx.toFixed(1) + '" y1="' + padT + '" x2="' + kx.toFixed(1) + '" y2="' + (H - padB) + '" stroke="#2563eb" stroke-dasharray="3 3"/>' +
      '<polyline fill="none" stroke="#059669" stroke-width="2.2" points="' + ptsA.join(" ") + '"/>' +
      '<polyline fill="none" stroke="#e11d48" stroke-width="2.4" points="' + ptsP.join(" ") + '"/>' +
      '<text x="' + padL + '" y="13" font-size="10.5" fill="#059669">pass@k</text>' +
      '<text x="' + (padL + 54) + '" y="13" font-size="10.5" fill="#e11d48">pass^k</text>' +
      '<text x="' + (W / 2) + '" y="' + (H - 6) + '" text-anchor="middle" font-size="10" fill="#64748b">k = 1 .. 12 (当前 k=' + k + ')</text>';
  }
  ["in-p","in-k"].forEach(function (id) { document.getElementById(id).addEventListener("input", updatePassChart); });
  updatePassChart();

  var TRACES = {
    coding: [
      { seq: 1, type: "run_started", badge: "ok", label: "会话启动 + 锁定 KV Cache prefixHash", data: { sessionId: "coding-trial-0", model: "claude-sonnet-4-6-sim", prefixHash: "1e7d88bd0949" } },
      { seq: 2, type: "tool_call_completed", badge: "deny", label: "Step 1: run_tests 失败 (120 !== 80)", data: { tool: "run_tests", exitCode: 1, stdout: "AssertionError: 120 !== 80", sideEffect: "write_local" } },
      { seq: 3, type: "tool_call_completed", badge: "ok", label: "Step 1: read_file(math.mjs) 定位符号错误", data: { tool: "read_file", path: "math.mjs", snippet: "return price + (price * pct) / 100;" } },
      { seq: 4, type: "tool_call_completed", badge: "ok", label: "Step 2: edit_file 精准替换 + → -", data: { tool: "edit_file", path: "math.mjs", policy: "allow", cacheReadTokens: 1000 } },
      { seq: 5, type: "tool_call_completed", badge: "ok", label: "Step 3: 沙箱复跑 run_tests 绿灯", data: { tool: "run_tests", exitCode: 0, stdout: "ALL_TESTS_PASSED", cacheReadTokens: 1400 } },
      { seq: 6, type: "run_finished", badge: "ok", label: "循环外独立终态验真 + pass^3=1.0", data: { stopReason: "completed", independentVerify: true, persistedEvents: 24, totalCostUsd: 0.011625, evalPassPower3: 1 } }
    ],
    refund: [
      { seq: 1, type: "tool_call_completed", badge: "ok", label: "Phase 1: lookup_order(ORD-9042) 只读查单", data: { orderId: "ORD-9042", amountUsd: 180, status: "paid", policy: "allow" } },
      { seq: 2, type: "tool_call_blocked", badge: "wait", label: "Phase A 预鉴权拦截不可逆退款 → HITL 暂停", data: { tool: "issue_refund", sideEffect: "irreversible", requiresApproval: true, checkpointStatus: "waiting_human_approval" } },
      { seq: 3, type: "checkpoint_reloaded", badge: "ok", label: "Phase 2: 新进程 storeB 重载 + 核销 ApprovalGrant", data: { boundArgsHash: "sha256(ORD-9042,180)", expiresAtValid: true, singleUseConsumed: true } },
      { seq: 4, type: "idempotent_effect", badge: "ok", label: "写前 pending → 执行退款 → 落盘 v3.effect 回执", data: { idempotencyKey: "refund-req:REQ-9042", txId: "TX-8821", refundExecutions: 1 } },
      { seq: 5, type: "replay_verified", badge: "ok", label: "第三实例 storeC 重试同键：replayed=true 零二次扣款", data: { replayed: true, refundExecutions: 1, finalCheckpointStatus: "completed" } }
    ],
    guard: [
      { seq: 1, type: "model_responded", badge: "deny", label: "异常截断 finishReason=length 混入 edit_file", data: { finishReason: "length", toolCalls: [{ id: "t1", name: "edit_file", args: { file: "auth.ts" } }] } },
      { seq: 2, type: "truncated_guard", badge: "ok", label: "INV-01 零执行拦截 + 回填配对错误结果", data: { executedTools: 0, appendedToolMessage: "[TRUNCATED_TOOL_CALL]", toolCallId: "t1" } },
      { seq: 3, type: "tool_call_requested", badge: "wait", label: "模型连续重复相同调用触发 Doom-Loop 守卫", data: { repeatCount: 2, signature: "a4f91c22e801d47b", toolCallId: "d2" } },
      { seq: 4, type: "run_finished", badge: "ok", label: "INV-02 补齐 [DOOM_LOOP_ABORTED] 零孤儿终止", data: { stopReason: "doom_loop", orphanedToolCallIds: 0, pairedToolResult: "[DOOM_LOOP_ABORTED]" } }
    ]
  };
  var curTrace = "coding", curIdx = 0;
  function renderTrace() {
    var list = TRACES[curTrace];
    if (curIdx >= list.length) curIdx = list.length - 1;
    if (curIdx < 0) curIdx = 0;
    document.getElementById("trace-counter").textContent = (curIdx + 1) + " / " + list.length;
    document.getElementById("trace-list").innerHTML = list.map(function (item, idx) {
      var cls = item.badge === "ok" ? "pill-ok" : (item.badge === "wait" ? "pill-wait" : "pill-deny");
      return '<div class="trace-step' + (idx === curIdx ? " active" : "") + '" data-i="' + idx + '">' +
        '<span><strong>#' + item.seq + '</strong> ' + item.label + '</span>' +
        '<span class="pill ' + cls + '">' + item.type + '</span></div>';
    }).join("");
    document.querySelectorAll(".trace-step").forEach(function (el) {
      el.addEventListener("click", function () { curIdx = Number(el.getAttribute("data-i")); renderTrace(); });
    });
    document.getElementById("trace-json").textContent = JSON.stringify(list[curIdx], null, 2);
  }
  document.getElementById("trace-scenario").addEventListener("change", function (e) { curTrace = e.target.value; curIdx = 0; renderTrace(); });
  document.getElementById("btn-prev").addEventListener("click", function () { curIdx--; renderTrace(); });
  document.getElementById("btn-next").addEventListener("click", function () { curIdx++; renderTrace(); });
  renderTrace();
})();
</script>`;
}
