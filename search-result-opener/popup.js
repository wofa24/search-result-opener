// 页面级缓存：用于在点击事件同步栈内触发 sidePanel.open（用户手势保护）
let currentWindowId = null;
let activeTabId = null;

// 页面加载时初始化
document.addEventListener("DOMContentLoaded", async () => {
  await cacheActiveTab();
  await loadSearchInfo();
  await loadHistory();
  await loadQuickOpenCount();
  await loadCurrentShortcut();
  setupEventListeners();
});

// 缓存当前窗口与活跃标签页
async function cacheActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabId = tab ? tab.id : null;
    currentWindowId = tab && tab.windowId != null ? tab.windowId : null;
  } catch (e) {
    activeTabId = null;
    currentWindowId = null;
  }
}

// 加载当前快捷键显示
async function loadCurrentShortcut() {
  try {
    const commands = await chrome.commands.getAll();
    const cmd = commands.find((c) => c.name === "quick-open-results");
    const el = document.getElementById("currentShortcut");
    if (el) {
      if (cmd && cmd.shortcut) {
        el.textContent = cmd.shortcut.replace(/\+/g, " + ");
        el.className = "shortcut-key-display set";
      } else {
        el.textContent = "未设置";
        el.className = "shortcut-key-display unset";
      }
    }
  } catch (e) {
    const el = document.getElementById("currentShortcut");
    if (el) el.textContent = "读取失败";
  }
}

// 加载搜索信息
async function loadSearchInfo() {
  try {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (tab && tab.url && isSearchPage(tab.url)) {
      // 优先从 URL 的 ?q= 参数直接提取，最可靠
      let filled = false;
      try {
        const urlObj = new URL(tab.url);
        const q = urlObj.searchParams.get("q");
        if (q && q.trim()) {
          const { partNumber, supplier } = SearchCore.parsePartAndSupplier(q);
          document.getElementById("partNumber").value = partNumber;
          document.getElementById("supplier").value = supplier;
          filled = true;
        }
      } catch (e) {}

      // 如果 URL 没有 q 参数，尝试从 content script 读取搜索框当前内容
      if (!filled) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        chrome.tabs.sendMessage(
          tab.id,
          { action: "getSearchQuery" },
          (response) => {
            if (chrome.runtime.lastError) return;
            if (response && response.query) {
              const { partNumber, supplier } =
                SearchCore.parsePartAndSupplier(response.query);
              document.getElementById("partNumber").value = partNumber;
              document.getElementById("supplier").value = supplier;
            }
          },
        );
      }
    }
    showStatus("", "info");
  } catch (error) {
    console.error("Error loading search info:", error);
  }
}

// 检查是否是搜索页面
function isSearchPage(url) {
  if (!url) return false;
  try {
    const host = new URL(url).hostname;
    return (
      host.includes("bing.com") ||
      host.includes("google.com") ||
      host.includes("google.com.hk")
    );
  } catch (e) {
    return false;
  }
}

// 设置事件监听器
function setupEventListeners() {
  const customCountInput = document.getElementById("customCount");
  document.querySelectorAll('input[name="count"]').forEach((radio) => {
    radio.addEventListener("change", (e) => {
      customCountInput.disabled = e.target.value !== "custom";
    });
  });

  document
    .getElementById("confirmBtn")
    .addEventListener("click", handleConfirm);

  // 快捷键打开数量变更时自动保存（input + change 双重保证）
  const quickOpenCountEl = document.getElementById("quickOpenCount");
  if (quickOpenCountEl) {
    const saveQuickOpenCount = () => {
      const val = parseInt(quickOpenCountEl.value);
      if (!isNaN(val) && val >= 1 && val <= 50) {
        chrome.storage.local.set({ quickOpenCount: val });
      }
    };
    quickOpenCountEl.addEventListener("input", saveQuickOpenCount);
    quickOpenCountEl.addEventListener("change", saveQuickOpenCount);
  }

  // 前往 Chrome 快捷键设置
  const shortcutsBtn = document.getElementById("openShortcutsBtn");
  if (shortcutsBtn) {
    shortcutsBtn.addEventListener("click", () => {
      chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
    });
  }

  // 打开扩展设置页（齿轮按钮）
  const openOptionsBtn = document.getElementById("openOptionsBtn");
  if (openOptionsBtn) {
    openOptionsBtn.addEventListener("click", () => {
      chrome.runtime.openOptionsPage();
    });
  }
}

// 加载快捷键打开数量设置
async function loadQuickOpenCount() {
  const data = await chrome.storage.local.get("quickOpenCount");
  const el = document.getElementById("quickOpenCount");
  if (el) el.value = data.quickOpenCount || 10;
}

// 获取选中的数量
function getSelectedCount() {
  const selectedRadio = document.querySelector('input[name="count"]:checked');
  if (selectedRadio && selectedRadio.value === "custom") {
    return parseInt(document.getElementById("customCount").value) || 15;
  }
  return selectedRadio ? parseInt(selectedRadio.value) : 10;
}

// 处理确认按钮点击
// 多页提取已全部收敛到 background.js：这里只负责发起后台任务，
// 即使 Popup 立即关闭，后台仍会稳定跑完提取与建组。
async function handleConfirm() {
  const partNumber = document.getElementById("partNumber").value.trim();
  const supplier = document.getElementById("supplier").value.trim();

  if (!partNumber) {
    showStatus("请输入料号", "error");
    return;
  }

  const count = getSelectedCount();
  // 创建标签页组始终开启
  const createGroup = true;
  // 侧边栏始终自动打开
  const openSidebar = true;

  const btn = document.getElementById("confirmBtn");
  btn.disabled = true;

  // —— 用户手势保护：必须在任何 await 之前同步调用 sidePanel.open ——
  if (
    openSidebar &&
    currentWindowId != null &&
    chrome.sidePanel &&
    chrome.sidePanel.open
  ) {
    chrome.sidePanel.open({ windowId: currentWindowId }).catch(() => {});
  }

  try {
    const searchEngine = document.getElementById("searchEngine").value;
    const searchQuery = buildSearchQuery(partNumber, supplier);
    // pageIndex 统一 0-based（0 = 第 1 页）
    const searchUrl = SearchCore.buildSearchPageUrl(searchEngine, searchQuery, 0);

    await saveHistory(partNumber, supplier);
    showStatus("已提交后台处理，正在提取结果...", "info");

    chrome.runtime.sendMessage(
      {
        action: "runSearchAndOpen",
        tabId: activeTabId,
        searchUrl: searchUrl,
        count: count,
        partNumber: partNumber,
        supplier: supplier,
        searchEngine: searchEngine,
        createGroup: createGroup,
        openSidebar: openSidebar,
      },
      (response) => {
        if (chrome.runtime.lastError) {
          showStatus("后台错误: " + chrome.runtime.lastError.message, "error");
          btn.disabled = false;
          return;
        }
        if (response && response.success) {
          showStatus(`成功提取 ${response.count} 条结果`, "success");
          setTimeout(() => window.close(), 800);
        } else {
          const reason = response && response.reason;
          showStatus(
            reason === "no-results"
              ? "未能发现有效结果，请手动检查"
              : "处理失败，请重试",
            "error",
          );
          btn.disabled = false;
        }
      },
    );
  } catch (error) {
    showStatus("发生错误: " + error.message, "error");
    btn.disabled = false;
  }
}

// 构建 Search Query（仅保留 Popup 的界面选项：完全匹配 / 文件格式）
function buildSearchQuery(p, s) {
  const exact = document.getElementById("exactMatch").checked;
  const f = document.getElementById("fileType").value;
  let q = exact ? `"${p}"` : p;
  if (s) q += ` ${s}`;
  if (f && f !== "none") q += ` ${getFileTypeQuery(f)}`;
  return q.trim();
}

function getFileTypeQuery(t) {
  const m = {
    pdf: "filetype:pdf",
    doc: "(filetype:doc OR filetype:docx)",
    xls: "(filetype:xls OR filetype:xlsx)",
    image: "(filetype:jpg OR filetype:png)",
  };
  return m[t] || "";
}

async function loadHistory() {
  const r = await chrome.storage.local.get(["searchHistory"]);
  const h = r.searchHistory || [];
  const list = document.getElementById("historyList");
  if (h.length === 0) {
    list.innerHTML = '<span class="history-item empty">暂无记录</span>';
    return;
  }
  list.innerHTML = h
    .map(
      (i) =>
        `<span class="history-item" title="${i.partNumber} ${i.supplier}">${i.partNumber}</span>`,
    )
    .join("");
  list.querySelectorAll(".history-item:not(.empty)").forEach((el, idx) => {
    el.addEventListener("click", () => {
      document.getElementById("partNumber").value = h[idx].partNumber;
      document.getElementById("supplier").value = h[idx].supplier;
    });
  });
}

async function saveHistory(p, s) {
  const r = await chrome.storage.local.get(["searchHistory"]);
  let h = r.searchHistory || [];
  h = h.filter((i) => i.partNumber !== p);
  h.unshift({ partNumber: p, supplier: s, time: Date.now() });
  await chrome.storage.local.set({ searchHistory: h.slice(0, 10) });
  loadHistory();
}

function showStatus(m, t = "info") {
  const s = document.getElementById("status");
  if (s) {
    s.textContent = m;
    s.className = "status " + t;
  }
}