const $ = (id) => document.getElementById(id);
const status = (text) => { $("status").textContent = text; };

function settings() {
  return {
    server: $("server").value.trim().replace(/\/$/, "") || "http://127.0.0.1:4173",
    token: $("token").value.trim(),
    query: $("query").value.trim(),
    budget: $("budget").value,
  };
}

function save() {
  const s = settings();
  chrome.storage.local.set(s, () => status("已保存"));
}

chrome.storage.local.get(["server", "token", "query", "budget"], (items) => {
  $("server").value = items.server || "http://127.0.0.1:4173";
  $("token").value = items.token || "";
  $("query").value = items.query || "";
  $("budget").value = items.budget || "6000";
});

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

$("save").addEventListener("click", save);

// Pairing: trade the short code printed by `ccanvas serve --pair` for the token.
$("pair").addEventListener("click", async () => {
  const s = settings();
  const code = s.token.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (!code) return status("先输入配对码");
  try {
    const response = await fetch(`${s.server}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    const data = await response.json();
    if (!response.ok) return status(`配对失败：${data.error ?? response.status}`);
    $("token").value = data.token;
    save();
    status(`已配对项目「${data.project}」`);
  } catch (err) {
    status(`配对失败：${err.message}`);
  }
});

$("capture").addEventListener("click", async () => {
  save();
  const tab = await activeTab();
  if (!tab) return status("没有活动标签页");
  try {
    const result = await chrome.tabs.sendMessage(tab.id, { type: "capture" });
    status(result.ok
      ? `已采集 ${result.turns} 轮 · +${result.nodes} 节点 · +${result.edges} 边` +
        (result.linked ? ` · 回连 ${result.linked}` : "") + ` · 跳过 ${result.skipped}`
      : `失败：${result.error}`);
  } catch (err) {
    status(`失败：${err.message}（确认页面是 ChatGPT/Claude/Gemini，并已刷新）`);
  }
});

$("inject").addEventListener("click", async () => {
  save();
  const s = settings();
  if (!s.token) return status("先填写 token");
  try {
    const url = `${s.server}/api/bundle?q=${encodeURIComponent(s.query)}&budget=${s.budget}`;
    const response = await fetch(url, { headers: { "x-ccanvas-token": s.token } });
    if (!response.ok) return status(`获取上下文包失败：HTTP ${response.status}`);
    const bundle = await response.json();
    const tab = await activeTab();
    if (!tab) return status("没有活动标签页");
    const result = await chrome.tabs.sendMessage(tab.id, {
      type: "inject",
      text: bundle.markdown,
      nodeIds: bundle.nodeIds,
    });
    status(result.ok
      ? `已注入 ≈${bundle.tokens} tokens（${bundle.nodeIds.length}/${bundle.totalNodes} 节点）`
      : `注入失败：${result.error}`);
  } catch (err) {
    status(`失败：${err.message}`);
  }
});

$("canvas").addEventListener("click", async () => {
  save();
  const s = settings();
  if (!s.token) return status("先填写 token");
  chrome.tabs.create({ url: `${s.server}/#token=${encodeURIComponent(s.token)}` });
});
