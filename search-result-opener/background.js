importScripts("shared/search-core.js");

// 单一提取与工具内核（parsePartAndSupplier / sanitizeFilename / buildSearchPageUrl / extractSearchResultsInPage）
const SearchCore = globalThis.SearchCore;

// ============================================================
// 消息路由
// ============================================================
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "runSearchAndOpen") {
    // 统一动作：搜索（可选）→ 多页提取 → 批量打开 → 建组 → 写 tabGroups
    runSearchAndOpen(request)
      .then((result) => {
        sendResponse(result);
      })
      .catch((error) => {
        console.error("runSearchAndOpen error:", error);
        sendResponse({
          success: false,
          error: error && error.message ? error.message : String(error),
        });
      });
    return true;
  } else if (request.action === "openLinks") {
    // 兼容入口：直接打开已知结果列表
    openLinksDirectly(
      request.links,
      request.partNumber,
      request.supplier,
      request.searchEngine,
      request.createGroup,
      request.openSidebar,
    )
      .then(() => {
        sendResponse({ success: true });
      })
      .catch((error) => {
        console.error("Error opening links:", error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  } else if (request.action === "downloadImage") {
    // 截图下载：按设置决定是否弹「另存为」、以及归档到哪个相对路径
    handleDownloadImage(request)
      .then((result) => {
        sendResponse(result);
      })
      .catch((error) => {
        console.error("downloadImage error:", error);
        sendResponse({
          success: false,
          error: error && error.message ? error.message : String(error),
        });
      });
    return true;
  } else if (request.action === "captureViewport") {
    // 后台截屏：由永远在线的 Service Worker 调用高权限 API
    chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: "png" }, (dataUrl) => {
      if (chrome.runtime.lastError) {
        sendResponse({ success: false, error: chrome.runtime.lastError.message });
      } else {
        sendResponse({ success: true, dataUrl: dataUrl });
      }
    });
    return true;
  }
  return false;
});

// ============================================================
// 截图下载：免弹窗静默保存 + 按料号归档
// ============================================================

// 拆分扩展名，仅对主文件名做限长清洗，避免非法字符导致 downloads.download 报错
function buildSafeFilename(filename) {
  const raw = String(filename == null ? "" : filename);
  const dot = raw.lastIndexOf(".");
  const hasExt = dot > 0 && dot < raw.length - 1;
  const base = hasExt ? raw.slice(0, dot) : raw;
  const ext = hasExt ? raw.slice(dot) : "";
  const safeExt = ext.replace(/[\\/:*?"<>|\r\n]/g, "");
  return SearchCore.sanitizeFilename(base, 120) + safeExt;
}

// 拼接归档相对路径：过滤空段后用 "/" 连接（相对系统默认下载目录）
function buildRelativePath(segments) {
  return segments
    .filter((seg) => typeof seg === "string" && seg.length > 0)
    .join("/");
}

async function handleDownloadImage(request) {
  const settings = await chrome.storage.local.get([
    "silentDownload",
    "downloadSubfolder",
    "groupByPartNumber",
  ]);

  const safeFilename = buildSafeFilename(request.filename);
  const subfolder = String(settings.downloadSubfolder || "").trim();
  const partNumber = String(request.partNumber || "").trim();
  const usePartNumberDir =
    settings.groupByPartNumber === true && partNumber.length > 0;
  const finalRelativePath = buildRelativePath([
    subfolder,
    usePartNumberDir ? SearchCore.sanitizeFilename(partNumber, 60) : "",
    safeFilename,
  ]);

  // 默认保持原有习惯：弹出「另存为」；开启免弹窗后直接静默保存
  const saveAs = settings.silentDownload !== true;

  return new Promise((resolve) => {
    chrome.downloads.download(
      {
        url: request.url,
        filename: finalRelativePath,
        saveAs,
        conflictAction: "uniquify",
      },
      (downloadId) => {
        if (chrome.runtime.lastError) {
          resolve({
            success: false,
            error: chrome.runtime.lastError.message,
          });
        } else {
          resolve({ success: true, downloadId, filename: finalRelativePath });
        }
      },
    );
  });
}

// ============================================================
// SW 保活封装：多页提取期间每 20 秒唤醒一次，防止 Service Worker 中途休眠
// ============================================================
function withKeepAlive(asyncFn) {
  const timer = setInterval(() => {
    try {
      chrome.runtime.getPlatformInfo(() => {
        // 读取 lastError 以避免未处理告警；保活本身失败不影响主流程
        void chrome.runtime.lastError;
      });
    } catch (e) {
      /* 忽略保活失败 */
    }
  }, 20000);

  return Promise.resolve()
    .then(() => asyncFn())
    .finally(() => clearInterval(timer));
}

// ============================================================
// 快捷键命令：手势入口修复
// 注意：sidePanel.open 必须在用户手势的有效期内调用，
// 因此在 tabs.query 的第一个同步回调里、任何 await 之前立即触发。
// ============================================================
chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== "quick-open-results") return;

  const gestureWindowId = tab && tab.windowId != null ? tab.windowId : null;

  // —— 手势保护：监听器同步传入的 tab 优先级最高，必须在任何 await/回调之前打开侧边栏 ——
  if (gestureWindowId != null && chrome.sidePanel && chrome.sidePanel.open) {
    chrome.sidePanel.open({ windowId: gestureWindowId }).catch(() => {});
  }

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const activeTab = tabs && tabs[0];
    if (!activeTab) return;

    // 兜底：仅当监听器未提供 windowId 时才在回调内补一次（此时手势可能已过期）
    if (
      gestureWindowId == null &&
      activeTab.windowId != null &&
      chrome.sidePanel &&
      chrome.sidePanel.open
    ) {
      chrome.sidePanel.open({ windowId: activeTab.windowId }).catch(() => {});
    }

    // 之后的异步流程与手势无关
    handleQuickOpenCommand(activeTab).catch((error) => {
      console.error("quick-open-results error:", error);
    });
  });
});

async function handleQuickOpenCommand(tab) {
  const url = tab.url || "";
  const isBing = url.includes("bing.com/search");
  const isGoogle = url.includes("google.com/search");
  if (!isBing && !isGoogle) return;

  const data = await chrome.storage.local.get(["quickOpenCount"]);
  const count = data.quickOpenCount || 10;
  const engine = isBing ? "bing" : "google";

  let query = "";
  try {
    query = new URL(url).searchParams.get("q") || "";
  } catch (e) {
    query = "";
  }

  const parsed = SearchCore.parsePartAndSupplier(query);
  const partNumber = parsed.partNumber || "搜索结果";

  await withKeepAlive(async () => {
    const links = await quickMultiPageExtract(tab.id, engine, query, count);
    if (links.length === 0) return;
    // 侧边栏已在手势栈内打开，这里不再重复触发
    await openLinksDirectly(links, partNumber, parsed.supplier, engine, true, false);
  });
}

// ============================================================
// 统一动作：搜索 → 多页提取 → 打开 → 建组 → 存储
// ============================================================
async function runSearchAndOpen(payload) {
  const engine = payload.searchEngine === "google" ? "google" : "bing";
  const count = Math.max(1, parseInt(payload.count, 10) || 10);
  const createGroup = payload.createGroup !== false;
  const openSidebar = payload.openSidebar !== false;

  return withKeepAlive(async () => {
    let tabId = payload.tabId != null ? payload.tabId : null;
    let baseUrl = payload.searchUrl || "";

    if (baseUrl) {
      // 用户在 Popup 输入新料号发起搜索：复用当前/新建标签页导航到第 1 页
      if (tabId != null) {
        try {
          await chrome.tabs.update(tabId, { url: baseUrl });
        } catch (e) {
          const created = await chrome.tabs.create({ url: baseUrl, active: true });
          tabId = created.id;
        }
      } else {
        const created = await chrome.tabs.create({ url: baseUrl, active: true });
        tabId = created.id;
      }
    } else {
      if (tabId == null) return { success: false, reason: "no-tab" };
      const current = await chrome.tabs.get(tabId);
      baseUrl = current.url || "";
    }

    let query = "";
    try {
      query = new URL(baseUrl).searchParams.get("q") || "";
    } catch (e) {
      query = "";
    }

    const parsed = SearchCore.parsePartAndSupplier(query);
    const partNumber = payload.partNumber || parsed.partNumber || "搜索结果";
    const supplier = payload.supplier || parsed.supplier || "";

    if (baseUrl && payload.searchUrl) {
      // 导航后短暂等待，避免读到旧页面残留的 "complete" 状态
      await new Promise((r) => setTimeout(r, 400));
    }

    const links = await quickMultiPageExtract(tabId, engine, query, count);
    if (links.length === 0) {
      return { success: false, reason: "no-results" };
    }

    await openLinksDirectly(links, partNumber, supplier, engine, createGroup, openSidebar);
    return { success: true, count: links.length, partNumber: partNumber };
  });
}

// 等待标签页加载完成
function waitTabReadyBg(id, timeout = 20000, extraDelay = 800) {
  return new Promise((res) => {
    const startTime = Date.now();
    const check = async () => {
      if (Date.now() - startTime > timeout) return res(null);
      try {
        const t = await chrome.tabs.get(id);
        if (t.status === "complete") {
          setTimeout(() => res(t), extraDelay);
        } else {
          setTimeout(check, 300);
        }
      } catch (e) {
        res(null);
      }
    };
    check();
  });
}

// 从标签页提取搜索结果（注入自包含纯函数）
async function extractFromTab(tabId, engine) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: SearchCore.extractSearchResultsInPage,
      args: [engine],
    });
    const out = results && results[0] ? results[0].result : null;
    return Array.isArray(out) ? out : [];
  } catch (e) {
    console.warn("extractFromTab failed:", e && e.message ? e.message : e);
    return [];
  }
}

// 多页提取主函数（pageIndex 采用 0-based，与 SearchCore.buildSearchPageUrl 一致）
async function quickMultiPageExtract(tabId, engine, query, count) {
  if (!query) {
    console.warn("quickMultiPageExtract: 搜索词为空，终止提取");
    return [];
  }

  const allLinks = [];
  const seen = new Set();
  const maxPages = 5;
  let pageIndex = 0;

  // 确保第一页加载完成
  await waitTabReadyBg(tabId, 20000, 500);

  while (allLinks.length < count && pageIndex < maxPages) {
    if (pageIndex > 0) {
      const pageUrl = SearchCore.buildSearchPageUrl(engine, query, pageIndex);
      await chrome.tabs.update(tabId, { url: pageUrl });
      await new Promise((r) => setTimeout(r, 600));
      const ready = await waitTabReadyBg(tabId, 20000);
      if (!ready) break;
    }

    const pageLinks = await extractFromTab(tabId, engine);
    if (pageLinks.length === 0) break;

    for (const link of pageLinks) {
      if (allLinks.length >= count) break;
      if (seen.has(link.url)) continue;
      seen.add(link.url);
      allLinks.push(link);
    }
    pageIndex += 1;
  }

  return allLinks.slice(0, count);
}

// ============================================================
// 批量打开链接并建组（单条失败隔离，分组 API 异常不阻断数据落库）
// ============================================================
async function openLinksDirectly(
  links,
  partNumber,
  supplier,
  searchEngine,
  createGroup,
  openSidebar,
) {
  if (!Array.isArray(links)) throw new Error("无效的结果列表");

  const urls = links
    .map((l) => (typeof l === "string" ? l : l && l.url))
    .filter((u) => typeof u === "string" && /^https?:\/\//i.test(u));

  const resultTabs = [];
  let chromeGroupId = null;
  let groupingOk = !!createGroup && typeof chrome.tabGroups !== "undefined";

  for (let i = 0; i < urls.length; i++) {
    let tab;
    try {
      tab = await chrome.tabs.create({ url: urls[i], active: false });
    } catch (e) {
      console.warn("[打开] 单个链接失败，跳过:", urls[i], e && e.message ? e.message : e);
      continue;
    }
    resultTabs.push(tab);

    if (!groupingOk) continue;
    try {
      if (chromeGroupId === null) {
        chromeGroupId = await chrome.tabs.group({ tabIds: tab.id });
        await chrome.tabGroups.update(chromeGroupId, {
          title: partNumber || "搜索结果",
          color: "blue",
          collapsed: false,
        });
      } else {
        await chrome.tabs.group({ groupId: chromeGroupId, tabIds: tab.id });
      }
    } catch (e) {
      // 分组失败：已打开的标签页仍然纳入侧边栏管理，仅失去原生分组外观
      groupingOk = false;
      console.warn("[分组] 失败，后续标签页跳过建组:", e && e.message ? e.message : e);
    }
  }

  // groupId 统一为非空唯一标识：
  // 建组成功 → 原生数字 ID；未建组或建组失败 → 本地唯一字符串 ID（ug_ 前缀）
  const recordGroupId =
    chromeGroupId !== null ? chromeGroupId : "ug_" + Date.now();

  // tabGroups 为唯一数据源，activeGroupId 指向当前组
  const currentGroupData = {
    groupId: recordGroupId,
    partNumber: partNumber,
    supplier: supplier,
    searchEngine: searchEngine,
    tabIds: resultTabs.map((t) => t.id),
    pinnedTabIds: [],
    timestamp: Date.now(),
  };

  const stored = await chrome.storage.local.get("tabGroups");
  const tabGroups = stored.tabGroups || [];
  const existIdx = tabGroups.findIndex((g) => g.groupId === recordGroupId);
  if (existIdx !== -1) tabGroups.splice(existIdx, 1);
  tabGroups.push(currentGroupData);
  // 保留最近 10 个群组，最新组始终位于末尾
  const trimmed = tabGroups.length > 10 ? tabGroups.slice(-10) : tabGroups;
  await chrome.storage.local.set({
    tabGroups: trimmed,
    activeGroupId: recordGroupId,
  });
  await chrome.storage.local.remove("currentGroup");

  if (resultTabs.length > 0) {
    try {
      await chrome.tabs.update(resultTabs[0].id, { active: true });
    } catch (e) {
      console.warn("[激活] 首个结果标签页激活失败:", e && e.message ? e.message : e);
    }
  }

  if (openSidebar && typeof chrome.sidePanel !== "undefined") {
    // 手势入口（Popup 点击 / 快捷键）通常已打开侧边栏；
    // 此处仅作兜底，失败不抛出，避免污染整批结果
    try {
      const target =
        resultTabs[0] ||
        (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
      if (target && target.windowId != null) {
        await chrome.sidePanel.open({ windowId: target.windowId });
      }
    } catch (e) {
      console.warn("[侧边栏] 自动打开失败（可忽略）:", e && e.message ? e.message : e);
    }
  }

  return true;
}

// ============================================================
// 标签页关闭：同步清理 tabIds 与 pinnedTabIds，剔除空组，回退 activeGroupId
// ============================================================
chrome.tabs.onRemoved.addListener(async (tabId) => {
  try {
    const data = await chrome.storage.local.get(["tabGroups", "activeGroupId"]);
    const tabGroups = data.tabGroups || [];
    let activeGroupId = data.activeGroupId ?? null;

    let changed = false;
    const updatedGroups = tabGroups
      .map((g) => {
        const tabIds = g.tabIds || [];
        if (!tabIds.includes(tabId)) return g;
        changed = true;
        const remainingTabIds = tabIds.filter((id) => id !== tabId);
        if (remainingTabIds.length === 0) return null;
        const pinnedTabIds = (g.pinnedTabIds || []).filter((id) => id !== tabId);
        return { ...g, tabIds: remainingTabIds, pinnedTabIds };
      })
      .filter(Boolean);

    if (!changed) return;

    const activeGroupStillExists = updatedGroups.some(
      (g) => g.groupId === activeGroupId,
    );
    if (!activeGroupStillExists && activeGroupId !== null) {
      // 最新组位于数组末尾
      activeGroupId =
        updatedGroups.length > 0
          ? updatedGroups[updatedGroups.length - 1].groupId
          : null;
    }

    await chrome.storage.local.set({ tabGroups: updatedGroups, activeGroupId });
    await chrome.storage.local.remove("currentGroup");
  } catch (error) {
    console.error("Error updating tab list:", error);
  }
});