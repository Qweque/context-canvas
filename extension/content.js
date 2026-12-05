// Runs on ChatGPT / Claude / Gemini pages.
// Two jobs: capture the visible conversation, and inject a context pack.

const SITE = detectSite();
// Node ids from the last injected pack; capture links the reply back to them.
let lastInjected = [];
try {
  lastInjected = JSON.parse(sessionStorage.getItem("ccanvas:lastInjected") || "[]");
} catch {
  lastInjected = [];
}

function detectSite() {
  const host = location.hostname;
  if (host.includes("chatgpt") || host.includes("openai")) return "chatgpt-web";
  if (host.includes("claude")) return "claude-web";
  if (host.includes("gemini")) return "gemini-web";
  return "web";
}

function conversationId() {
  const match = location.pathname.match(/\/(?:c|chat|app)\/([a-zA-Z0-9-]+)/);
  return match ? match[1] : location.pathname.replace(/\//g, "_") || "root";
}

function getTurns() {
  if (SITE === "chatgpt-web") {
    return [...document.querySelectorAll("[data-message-author-role]")]
      .map((el) => ({
        role: el.getAttribute("data-message-author-role") === "user" ? "user" : "assistant",
        text: clean(el.innerText),
      }))
      .filter((t) => t.text);
  }

  if (SITE === "claude-web") {
    const nodes = [
      ...document.querySelectorAll('[data-testid="user-message"], .font-claude-message'),
    ];
    return nodes
      .map((el) => ({
        role:
          el.matches('[data-testid="user-message"]') ||
          el.closest('[data-testid="user-message"]')
            ? "user"
            : "assistant",
        text: clean(el.innerText),
      }))
      .filter((t) => t.text);
  }

  if (SITE === "gemini-web") {
    return [...document.querySelectorAll("user-query, model-response")]
      .map((el) => ({
        role: el.tagName.toLowerCase() === "user-query" ? "user" : "assistant",
        text: clean(el.innerText),
      }))
      .filter((t) => t.text);
  }

  // Generic fallback: chat bubbles that alternate user / assistant.
  const candidates = [...document.querySelectorAll("main article, main [class*='message']")];
  return candidates
    .map((el, i) => ({ role: i % 2 === 0 ? "user" : "assistant", text: clean(el.innerText) }))
    .filter((t) => t.text);
}

function clean(text) {
  return String(text || "")
    .replace(/ /g, " ")
    .trim()
    .slice(0, 20000);
}

function getSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get(["server", "token"], (items) => {
      resolve({
        server: items.server || "http://127.0.0.1:4173",
        token: items.token || "",
      });
    });
  });
}

async function capture() {
  const { server, token } = await getSettings();
  if (!token) return { ok: false, error: "未配置 token（在扩展弹窗里填写）" };
  const turns = getTurns();
  if (!turns.length) return { ok: false, error: "没有找到对话内容" };

  const response = await fetch(`${server}/api/capture`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-ccanvas-token": token },
    body: JSON.stringify({
      origin: SITE,
      conversation_id: conversationId(),
      title: document.title,
      turns,
      last_bundle_nodes: lastInjected,
    }),
  });
  if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
  const data = await response.json();
  return { ok: true, ...data, turns: turns.length };
}

function findComposer() {
  const selectors = [
    "#prompt-textarea",
    '[data-testid="chat-input"]',
    ".ql-editor[contenteditable='true']",
    "rich-textarea .ql-editor",
    "div[contenteditable='true']",
    "textarea",
  ];
  for (const selector of selectors) {
    const candidates = [...document.querySelectorAll(selector)].filter(isVisible);
    if (candidates.length) return candidates[candidates.length - 1];
  }
  return null;
}

function isVisible(el) {
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function inject(text) {
  const composer = findComposer();
  if (!composer) return { ok: false, error: "没有找到输入框" };
  composer.focus();

  if (composer.tagName === "TEXTAREA" || composer.tagName === "INPUT") {
    const setter = Object.getOwnPropertyDescriptor(
      composer.tagName === "TEXTAREA"
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype,
      "value",
    ).set;
    setter.call(composer, text);
    composer.dispatchEvent(new Event("input", { bubbles: true }));
  } else {
    composer.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(composer);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
    document.execCommand("insertText", false, text);
    composer.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
  }
  return { ok: true, length: text.length };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === "capture") {
    capture().then(sendResponse).catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
  if (message.type === "inject") {
    try {
      const result = inject(message.text);
      if (result.ok && Array.isArray(message.nodeIds)) {
        lastInjected = message.nodeIds.slice(0, 8);
        sessionStorage.setItem("ccanvas:lastInjected", JSON.stringify(lastInjected));
      }
      sendResponse(result);
    } catch (err) {
      sendResponse({ ok: false, error: String(err) });
    }
    return true;
  }
  return false;
});
