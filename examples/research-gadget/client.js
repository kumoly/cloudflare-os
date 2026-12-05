const css = document.createElement("style");
css.textContent = `
*{box-sizing:border-box}body{margin:0;background:#f7f6f0;color:#1d302b;font:15px/1.52 "Inter",system-ui,sans-serif}main{max-width:1160px;margin:auto;padding:36px 5vw}h1,h2,h3,p{margin:0 0 .6em}h1{font:500 clamp(36px,6vw,64px)/1.08 Georgia,serif;letter-spacing:-.045em}h2{font:500 25px Georgia,serif}aside{min-width:0}header{padding-bottom:20px;border-bottom:2px solid #375e52;margin-bottom:22px}.layout{display:grid;grid-template-columns:minmax(250px,1fr) minmax(0,1.85fr);gap:32px}section,article,fieldset{margin:0 0 18px;padding:17px 0;border:0;border-bottom:1px solid #cbd3c9}label{display:block;font-size:.89rem;margin:10px 0 3px}input,textarea,select,button{font:inherit}input:not([type=checkbox]),textarea,select{width:100%;border:1px solid #9caea3;background:#fffef9;color:inherit;border-radius:5px;padding:8px}textarea{min-height:68px}button{margin:5px 6px 4px 0;background:#234e42;color:white;border:0;border-radius:5px;padding:7px 12px;cursor:pointer}button:disabled{opacity:.5;cursor:wait}a{color:#165b49;overflow-wrap:anywhere}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#eeefe6;border-left:3px solid #90a595;padding:9px;font:12px/1.5 ui-monospace,monospace}small{display:block;color:#53665c;overflow-wrap:anywhere}summary{cursor:pointer;font-weight:600}#message{color:#88451b;min-height:1.5em}.prior{padding-left:10px;border-left:2px solid #9caea3}li{margin:6px 0}@media(max-width:740px){main{padding:20px}.layout{grid-template-columns:1fr;gap:8px}}`;
document.head.append(css);
const main = document.createElement("main");
document.body.append(main);
main.innerHTML = `<header><h1>研究工作台</h1><p>提出一个问题，追踪资料与证据，沿着发现继续研究。</p></header><div class="layout"><aside><section><label for="question">你想研究什么？</label><textarea id="question" maxlength="8000" placeholder="例如：比较热泵烘干机与冷凝式烘干机的能耗、使用限制和适用场景。"></textarea><details><summary>补充资料（可选）</summary><label for="links">公开 HTTPS 链接，每行一个</label><textarea id="links"></textarea><label for="context">背景资料或原文</label><textarea id="context" maxlength="24000"></textarea><small>当前支持公开网页链接和粘贴文本。文件上传、登录页面和动态网页尚未验收。</small></details><button id="start" type="button">开始研究</button></section><p id="message" role="status"></p><section><label for="history">研究记录</label><select id="history"></select></section><section id="followSection" hidden><label for="followup">继续追问或调整方向</label><textarea id="followup" maxlength="8000" placeholder="例如：只看欧洲，重点核查第二点。"></textarea><button id="follow" type="button">继续研究</button><button id="stop" type="button">停止</button></section><details><summary>旧版仓库调查</summary><select id="legacy" aria-label="旧版调查记录"></select><div id="legacyReport"></div></details></aside><div><div id="progress" aria-live="polite"></div><label for="versions" id="versionLabel" hidden>报告版本</label><select id="versions" hidden></select><div id="report"></div></div></div>`;
const $ = (id) => document.getElementById(id);
function el(parent, tag, text) {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  parent.append(n);
  return n;
}
const names = {
  running: "研究中",
  complete: "已完成",
  partial: "部分完成",
  stopped: "已停止",
  clarification: "需要补充信息",
  plan: "规划",
  investigate: "调查",
  review: "复核",
  pending: "待开始",
  done: "已交付",
  failed: "失败",
  cancelled: "已停止",
  supported: "有证据支持",
  contradicted: "存在反证",
  insufficient: "证据不足",
};
let current = null,
  version = null,
  busy = false,
  refreshing = false,
  last = "",
  pending = null;
let client = crypto.randomUUID();
try {
  client = localStorage.getItem("research-client") || client;
  localStorage.setItem("research-client", client);
} catch {}
const error = (e) => {
  $("message").textContent = e.message || String(e);
};
function quoteView(parent, ref, sources) {
  const s = sources.find((s) => s.id === ref.sourceId),
    d = el(parent, "details");
  el(d, "summary", `${ref.citationLabel || s?.citationLabel || "来源"} · ${s?.title || "来源"}`);
  if (s) {
    const a = el(d, "a", "打开原文");
    a.href = s.url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    el(
      d,
      "small",
      `${s.location} · ${s.accessedAt}${s.truncated ? " · 原文被截断" : ""}`,
    );
    el(d, "small", "来源内容由研究员读取并回传；摘录经过文本一致性校验。");
  }
  el(d, "blockquote", ref.quote);
}
function findingsView(parent, findings, sources) {
  for (const f of findings) {
    const a = el(parent, "article");
    el(a, "small", `${f.findingLabel ? f.findingLabel + " · " : ""}${names[f.verdict]}`);
    el(a, "h3", f.claim);
    for (const ref of f.refs) quoteView(a, ref, sources);
  }
}
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const rows = await gadget.listResearch();
    if (!current && rows.length) current = rows[0].researchId;
    const select = $("history");
    select.replaceChildren();
    el(select, "option", rows.length ? "选择研究" : "还没有研究记录").value =
      "";
    for (const r of rows) {
      const o = el(
        select,
        "option",
        `${names[r.status]} · ${r.message.slice(0, 65)}`,
      );
      o.value = r.researchId;
    }
    select.value = current || "";
    $("followSection").hidden = !current;
    if (!current) return;
    const id = current,
      state = await gadget.getResearch({ researchId: id });
    if (id !== current) return;
    const versions = $("versions");
    versions.hidden = !state.reportVersions.length;
    $("versionLabel").hidden = versions.hidden;
    versions.replaceChildren();
    el(versions, "option", "最新报告").value = "";
    for (const v of state.reportVersions) {
      const o = el(versions, "option", `第 ${v.version} 版 · ${v.at}`);
      o.value = String(v.version);
    }
    versions.value = version ? String(version) : "";
    let page = await gadget.getReport({
        researchId: id,
        ...(version ? { version } : {}),
      }),
      cursor = page.nextCursor;
    while (cursor) {
      const next = await gadget.getReport({ researchId: id, cursor });
      page.report.findings.push(...next.report.findings);
      page.sources.push(...next.sources);
      cursor = next.nextCursor;
    }
    if (id !== current) return;
    $("stop").disabled = state.status !== "running" || busy;
    const key = JSON.stringify([state, page]);
    if (key === last) return;
    last = key;
    const progress = $("progress");
    progress.replaceChildren();
    el(progress, "h2", state.message);
    el(progress, "p", `${names[state.status]} · 第 ${state.round} 轮`);
    el(progress, "p", state.progress);
    if (state.plan) {
      const d = el(progress, "details");
      d.open = true;
      el(d, "summary", "研究范围与待回答问题");
      el(d, "p", state.plan.scope);
      const ul = el(d, "ol");
      state.plan.questions.forEach((q) => el(ul, "li", q));
    }
    for (const j of state.jobs) {
      const p = el(
        progress,
        "p",
        `${names[j.role]} · ${names[j.status] || j.status}：${j.assignment}`,
      );
      if (j.reason) el(p, "small", j.reason);
    }
    const log = el(progress, "details");
    el(log, "summary", "过程记录");
    for (const m of state.messages) el(log, "p", `${m.at} · ${m.message}`);
    const diag = el(progress, "details");
    el(diag, "summary", "运行信息");
    el(
      diag,
      "small",
      `派发 ${state.diagnostics.attempts}/${state.diagnostics.maxAttempts} · 搜索 ${state.diagnostics.searchCalls} 次 · 保存 ${state.sourceCount} 条来源`,
    );
    el(diag, "small", state.diagnostics.costNote);
    const failures = state.diagnostics.toolFailures || [];
    for (const message of new Set(failures.map(f => f.message || "搜索曾失败，具体原因未记录。")))
      el(progress, "p", message);
    page.sources = [...new Map(page.sources.map(s => [s.id, s])).values()];
    const box = $("report");
    box.replaceChildren();
    const report = page.report;
    if (report) {
      if (report.round !== state.round)
        el(
          box,
          "small",
          `以下为第 ${report.round} 轮报告；本轮尚未交付新报告。`,
        );
      el(box, "h2", "研究结论");
      const answer = el(box, "p", report.answer);
      answer.style.whiteSpace = "pre-wrap";
      findingsView(box, report.findings, page.sources);
      for (const [title, items] of [
        ["适用范围", [report.applicability]],
        ["不同观点与反证", report.counterviews],
        ["仍需核实", report.gaps],
      ]) {
        if (items.length) {
          el(box, "h3", title);
          const ul = el(box, "ul");
          items.forEach((s) => el(ul, "li", s));
        }
      }
      const coverage = el(box, "details");
      el(coverage, "summary", "问题覆盖情况");
      for (const c of report.coverage)
        el(
          coverage,
          "p",
          `${report.questions[c.question]}：${c.status === "answered" ? "已回答" : "证据不足"} — ${c.explanation}${c.findingIndexes?.length ? "（" + c.findingIndexes.map(i => `F${i + 1}`).join("、") + "）" : ""}`,
        );
    } else {
      el(box, "h2", "已取得的发现");
      findingsView(box, page.partialFindings || [], page.sources);
    }
    const missing = page.sources.filter((s) => s.status === "missing");
    if (missing.length) {
      el(box, "h3", "未能读取的来源");
      missing.forEach((s) => el(box, "p", `${s.title}：${s.reason}`));
    }
  } catch (e) {
    error(e);
  } finally {
    refreshing = false;
  }
}
async function act(kind, input) {
  if (busy) return;
  busy = true;
  $("message").textContent = "";
  for (const id of ["start", "follow", "stop"]) $(id).disabled = true;
  const fingerprint = JSON.stringify([kind, input]);
  if (!pending || pending.fingerprint !== fingerprint)
    pending = {
      fingerprint,
      metadata: { clientId: client, requestId: crypto.randomUUID() },
    };
  try {
    const result = await gadget[kind](input, pending.metadata);
    current = result.researchId;
    version = null;
    last = "";
    pending = null;
    if (kind === "continueResearch") $("followup").value = "";
    await refresh();
  } catch (e) {
    error(e);
  } finally {
    busy = false;
    $("start").disabled = false;
    $("follow").disabled = false;
    await refresh();
  }
}
$("start").addEventListener("click", () => {
  const message = $("question").value.trim();
  if (!message) {
    error(Error("请先写下研究问题。"));
    return;
  }
  const links = $("links")
    .value.split(/\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  act("startResearch", {
    message,
    context: { links, text: $("context").value.trim() },
  });
});
$("follow").addEventListener("click", () => {
  const message = $("followup").value.trim();
  if (!message) {
    error(Error("请写下补充信息或追问。"));
    return;
  }
  act("continueResearch", { researchId: current, message });
});
$("stop").addEventListener("click", () => act("stopResearch", { researchId: current }));
$("history").addEventListener("change", () => {
  current = $("history").value || null;
  version = null;
  last = "";
  refresh();
});
$("versions").addEventListener("change", () => {
  version = Number($("versions").value) || null;
  last = "";
  refresh();
});
async function legacy() {
  try {
    const runs = await gadget.listRuns();
    const s = $("legacy");
    el(s, "option", "查看旧版记录").value = "";
    for (const r of runs) el(s, "option", r.question).value = r.runId;
    s.addEventListener("change", async () => {
      const b = $("legacyReport");
      b.replaceChildren();
      if (!s.value) return;
      try {
        let cursor;
        do {
          const p = await gadget.getResultPage({
            runId: s.value,
            ...(cursor ? { cursor } : {}),
          });
          if (!cursor) {
            el(b, "p", p.summary);
            el(b, "small", p.revision);
          }
          for (const f of p.items) {
            el(b, "p", f.claim);
            for (const r of f.refs) {
              const d = el(b, "details");
              el(d, "summary", r.path);
              el(d, "pre", r.shortExcerpt);
            }
          }
          cursor = p.nextCursor;
        } while (cursor);
      } catch (e) {
        error(e);
      }
    });
  } catch (e) {
    error(e);
  }
}
await refresh();
await legacy();
setInterval(refresh, 5000);
