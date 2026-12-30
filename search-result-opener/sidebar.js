let currentGroupId = null;
let tabs = [];
let currentTabId = null;
let loadTabGroupTimer = null;

// 默认图标（本地灰色地球，经 encodeURIComponent 编码，避免内联 onerror 与 MV3 CSP 冲突）
const DEFAULT_FAVICON_SVG =
  "data:image/svg+xml;charset=utf-8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#eceff1"/><circle cx="16" cy="16" r="9" fill="none" stroke="#9aa0a6" stroke-width="2"/><ellipse cx="16" cy="16" rx="4" ry="9" fill="none" stroke="#9aa0a6" stroke-width="2"/><line x1="7" y1="16" x2="25" y2="16" stroke="#9aa0a6" stroke-width="2"/></svg>',
  );

// 页面加载时初始化
document.addEventListener("DOMContentLoaded", async () => {
  await migrateLegacyCurrentGroup();
  loadTabGroup();
  setupEventListeners();
});

// 防抖刷新（150ms），替代原 3 秒轮询，避免列表闪烁与重复渲染
function scheduleLoadTabGroup() {
  if (loadTabGroupTimer) clearTimeout(loadTabGroupTimer);
  loadTabGroupTimer = setTimeout(() => {
    loadTabGroupTimer = null;
    loadTabGroup();
  }, 150);
}

// 一次性兼容迁移：把旧版 currentGroup 合并进 tabGroups 后删除该键
async function migrateLegacyCurrentGroup() {
  try {
    const data = await chrome.storage.local.get([
      "currentGroup",
      "tabGroups",
      "activeGroupId",
    ]);
    if (!data.currentGroup) return;

    const legacy = data.currentGroup;
    const tabGroups = data.tabGroups || [];

    if (data.activeGroupId === undefined && legacy.groupId != null) {
      const idx = tabGroups.findIndex((g) => g.groupId === legacy.groupId);
      if (idx === -1) {
        tabGroups.push({
          groupId: legacy.groupId,
          partNumber: legacy.partNumber,
          supplier: legacy.supplier,
          searchEngine: legacy.searchEngine,
          tabIds: legacy.tabIds || [],
          pinnedTabIds: legacy.pinnedTabIds || [],
          timestamp: legacy.timestamp || Date.now(),
        });
      } else {
        const merged = new Set([
          ...(tabGroups[idx].pinnedTabIds || []),
          ...(legacy.pinnedTabIds || []),
        ]);
        tabGroups[idx].pinnedTabIds = Array.from(merged);
      }
      await chrome.storage.local.set({
        tabGroups,
        activeGroupId: legacy.groupId,
      });
    }

    await chrome.storage.local.remove("currentGroup");
  } catch (e) {
    console.error("migrateLegacyCurrentGroup error:", e);
  }
}

// 分组 ID 兼容 number | string 的相等比较
// （建组成功时 groupId 为原生数字 ID，未建组/建组失败时为 'ug_...' 字符串 ID）
function sameGroupId(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) {
    return false;
  }
  return String(a) === String(b);
}

// 按标签页定位所属分组的料号
// 从最新组往前遍历，仅当该 tab 确实属于某组时返回其料号；
// 不属于任何组时返回空字符串，由调用方走原有的 URL / 标题推导兜底。
async function getGroupPartNumberForTab(tabId) {
  if (!tabId) return "";
  try {
    const data = await chrome.storage.local.get(["tabGroups"]);
    const tabGroups = data.tabGroups || [];
    for (let i = tabGroups.length - 1; i >= 0; i--) {
      const group = tabGroups[i];
      if (group && group.tabIds && group.tabIds.includes(tabId)) {
        return group.partNumber || "";
      }
    }
    return "";
  } catch (e) {
    return "";
  }
}

// 设置事件监听器
function setupEventListeners() {
  // 关闭按钮
  document.getElementById("closeBtn").addEventListener("click", () => {
    window.close();
  });

  // 打开扩展设置页（齿轮按钮）
  document.getElementById("openOptionsBtn").addEventListener("click", () => {
    chrome.runtime.openOptionsPage();
  });

  // 上一个/下一个按钮
  document.getElementById("prevBtn").addEventListener("click", () => {
    navigateTab(-1);
  });

  document.getElementById("nextBtn").addEventListener("click", () => {
    navigateTab(1);
  });

  // 保存图片按钮：在当前活跃标签页中启动图片捕捉模式
  document.getElementById("captureBtn").addEventListener("click", () => {
    startImageCapture();
  });

  // 关闭未标记页面按钮
  document.getElementById("closeUnpinnedBtn").addEventListener("click", () => {
    closeUnpinnedTabs();
  });

  // 监听标签页激活变化（切换高亮）
  chrome.tabs.onActivated.addListener((activeInfo) => {
    // 用户切到其他标签页：原标签页遮罩与侧边栏 Esc 监听已无意义，主动清理
    if (activeCaptureSession && activeInfo && activeInfo.tabId !== activeCaptureSession.tabId) {
      endCaptureSession("标签页切换").catch(() => {});
    }
    scheduleLoadTabGroup();
  });

  // 监听存储变化（tabGroups / activeGroupId 任一变化都刷新）
  chrome.storage.onChanged.addListener((changes) => {
    if (changes.tabGroups || changes.activeGroupId) {
      scheduleLoadTabGroup();
    }
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    // 目标标签页开始刷新 / 跳转：页面注入态已销毁，立即结束会话
    if (changeInfo.status === "loading" && isSessionTab(tabId)) {
      endCaptureSession("目标标签页刷新或跳转").catch(() => {});
    }
    if (
      changeInfo.status === "complete" ||
      changeInfo.title ||
      changeInfo.favIconUrl
    ) {
      scheduleLoadTabGroup();
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    // 目标标签页被关闭：会话彻底失效，必须解绑侧边栏监听
    if (isSessionTab(tabId)) {
      endCaptureSession("目标标签页已关闭").catch(() => {});
    }
    scheduleLoadTabGroup();
  });
}

// 当前 pinnedTabIds（全局，供 renderTabList 使用）
let pinnedTabIds = [];

// 加载标签页组信息（支持多群组：根据当前活跃标签找到所属群组）
async function loadTabGroup() {
  try {
    const data = await chrome.storage.local.get(["tabGroups", "activeGroupId"]);
    const allGroups = data.tabGroups || [];
    const activeGroupId =
      data.activeGroupId !== undefined ? data.activeGroupId : null;

    // 获取当前活跃标签
    const [activeTab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    currentTabId = activeTab ? activeTab.id : null;

    // 优先按活跃标签归属定位分组
    let groupInfo = null;
    if (currentTabId) {
      groupInfo =
        allGroups.find((g) => g.tabIds && g.tabIds.includes(currentTabId)) ||
        null;
    }

    // 活跃标签不在任何分组（如停留在搜索页）时，按 activeGroupId 定位
    if (!groupInfo && activeGroupId !== null) {
      groupInfo =
        allGroups.find((g) => sameGroupId(g.groupId, activeGroupId)) || null;
    }

    // 兜底：取最新一组（tabGroups 采用 push + slice(-10)，最新组位于末尾）
    if (!groupInfo && allGroups.length > 0) {
      groupInfo = allGroups[allGroups.length - 1];
    }

    if (!groupInfo || !groupInfo.tabIds || groupInfo.tabIds.length === 0) {
      showEmptyState();
      return;
    }

    currentGroupId = groupInfo.groupId;
    pinnedTabIds = groupInfo.pinnedTabIds || [];

    document.getElementById("partNumber").textContent =
      groupInfo.partNumber || "-";
    document.getElementById("supplier").textContent = groupInfo.supplier || "-";

    const tabPromises = groupInfo.tabIds.map((id) =>
      chrome.tabs.get(id).catch(() => null),
    );

    const allTabs = await Promise.all(tabPromises);
    const validTabs = allTabs.filter((tab) => tab !== null);

    // 排序：被旗帜标记的排在最前，其余按原序
    const pinned = validTabs.filter((t) => pinnedTabIds.includes(t.id));
    const unpinned = validTabs.filter((t) => !pinnedTabIds.includes(t.id));
    tabs = [...pinned, ...unpinned];

    document.getElementById("tabCount").textContent = `${tabs.length}个页面`;

    renderTabList();
    updateNavigationButtons();
  } catch (error) {
    console.error("Error loading tab group:", error);
    showEmptyState();
  }
}

// 显示空状态
function showEmptyState() {
  const tabList = document.getElementById("tabList");
  tabList.innerHTML = `
    <div class="empty-state">
      <p>暂无标签页</p>
      <p class="hint">使用插件打开搜索结果后，这里会显示所有页面</p>
    </div>
  `;

  document.getElementById("partNumber").textContent = "-";
  document.getElementById("supplier").textContent = "-";
  document.getElementById("tabCount").textContent = "0个页面";

  document.getElementById("prevBtn").disabled = true;
  document.getElementById("nextBtn").disabled = true;
}

// 关闭单个标签页
async function closeTab(tabId, event) {
  event.stopPropagation();
  try {
    await chrome.tabs.remove(tabId);
    // tabs.onRemoved 会触发 loadTabGroup 自动刷新
  } catch (e) {
    console.error("close tab error:", e);
  }
}

// 切换旗帜标记（支持多个，所有被标记的显示在最前）
async function togglePinTab(tabId, event) {
  event.stopPropagation();
  try {
    const data = await chrome.storage.local.get(["tabGroups"]);
    const tabGroups = data.tabGroups || [];
    const group = tabGroups.find((g) => sameGroupId(g.groupId, currentGroupId));
    if (!group) return;
    if (!group.pinnedTabIds) group.pinnedTabIds = [];

    const pinIdx = group.pinnedTabIds.indexOf(tabId);
    const isNewPin = pinIdx === -1;

    if (isNewPin) {
      // 未标记 → 标记
      group.pinnedTabIds.push(tabId);
    } else {
      // 已标记 → 取消标记
      group.pinnedTabIds.splice(pinIdx, 1);
    }

    await chrome.storage.local.set({ tabGroups });

    // 如果是新标记操作，自动跳到下一个未标记的页面
    if (isNewPin) {
      // 在当前 tabs 列表中找到被标记项的位置，然后找下一个未被标记的 tab
      const currentIndex = tabs.findIndex((t) => t.id === tabId);
      const newPinnedIds = group.pinnedTabIds;
      let nextTab = null;
      // 从当前位置往后找第一个未标记的
      for (let i = currentIndex + 1; i < tabs.length; i++) {
        if (!newPinnedIds.includes(tabs[i].id)) {
          nextTab = tabs[i];
          break;
        }
      }
      // 如果后面没有，从头找
      if (!nextTab) {
        for (let i = 0; i < currentIndex; i++) {
          if (!newPinnedIds.includes(tabs[i].id)) {
            nextTab = tabs[i];
            break;
          }
        }
      }
      if (nextTab) {
        await chrome.tabs.update(nextTab.id, { active: true });
        await chrome.windows.update(nextTab.windowId, { focused: true });
      }
    }

    // 立即刷新列表
    await loadTabGroup();
  } catch (e) {
    console.error("pin tab error:", e);
  }
}

// 渲染标签页列表
function renderTabList() {
  const tabList = document.getElementById("tabList");

  if (tabs.length === 0) {
    showEmptyState();
    return;
  }

  tabList.innerHTML = "";
  let activeItem = null;

  tabs.forEach((tab, index) => {
    const tabItem = document.createElement("div");
    tabItem.className = "tab-item";
    const isActive = tab.id === currentTabId;
    if (isActive) {
      tabItem.classList.add("active");
      activeItem = tabItem;
    }

    let hostname = "-";
    try {
      hostname = new URL(tab.url).hostname;
    } catch (e) {
      hostname = tab.url;
    }

    const favicon = resolveFaviconUrl(tab.favIconUrl);

    // 是否已被旗帜标记
    const isPinned = pinnedTabIds.includes(tab.id);

    tabItem.innerHTML = `
      <div class="tab-favicon">
        <img src="${escapeHtml(favicon)}" alt="favicon">
      </div>
      <div class="tab-info">
        <div class="tab-header">
          <div class="tab-number">${index + 1}.</div>
          <div class="tab-title" title="${escapeHtml(tab.title)}">${escapeHtml(tab.title)}</div>
        </div>
        <div class="tab-url" title="${escapeHtml(hostname)}">${escapeHtml(hostname)}</div>
      </div>
      <button class="tab-pin-btn${isPinned ? " pinned" : ""}" title="${isPinned ? "取消标记" : "标记并置顶"}">🚩</button>
      <button class="tab-close-btn" title="关闭此页面">×</button>
    `;

    // 点击跳转到标签页
    tabItem.addEventListener("click", () => {
      chrome.tabs.update(tab.id, { active: true });
      chrome.windows.update(tab.windowId, { focused: true });
    });

    // 旗帜按钮（切换标记）
    tabItem.querySelector(".tab-pin-btn").addEventListener("click", (e) => {
      togglePinTab(tab.id, e);
    });

    // 关闭按钮
    tabItem.querySelector(".tab-close-btn").addEventListener("click", (e) => {
      closeTab(tab.id, e);
    });

    // 图标加载失败兜底（JS 绑定，替代内联 onerror，兼容 MV3 CSP）
    const faviconImg = tabItem.querySelector(".tab-favicon img");
    if (faviconImg) {
      faviconImg.addEventListener("error", () => {
        if (faviconImg.src !== DEFAULT_FAVICON_SVG) {
          faviconImg.src = DEFAULT_FAVICON_SVG;
        }
      });
    }

    tabList.appendChild(tabItem);
  });

  // active 项滚动到可视区域中间
  if (activeItem) {
    requestAnimationFrame(() => {
      activeItem.scrollIntoView({ block: "center", behavior: "smooth" });
    });
  }
}

// 导航到上一个/下一个标签页
async function navigateTab(direction) {
  if (tabs.length === 0) return;

  const currentIndex = tabs.findIndex((t) => t.id === currentTabId);

  if (currentIndex === -1) {
    await chrome.tabs.update(tabs[0].id, { active: true });
    await chrome.windows.update(tabs[0].windowId, { focused: true });
    return;
  }

  const nextIndex = (currentIndex + direction + tabs.length) % tabs.length;
  const nextTab = tabs[nextIndex];

  await chrome.tabs.update(nextTab.id, { active: true });
  await chrome.windows.update(nextTab.windowId, { focused: true });
}

// 更新导航按钮状态
function updateNavigationButtons() {
  const prevBtn = document.getElementById("prevBtn");
  const nextBtn = document.getElementById("nextBtn");

  if (tabs.length <= 1) {
    prevBtn.disabled = true;
    nextBtn.disabled = true;
  } else {
    prevBtn.disabled = false;
    nextBtn.disabled = false;
  }
}

// HTML转义函数（字符串替换实现，完整转义 & < > " '，避免属性被截断）
function escapeHtml(text) {
  const map = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };
  return String(text == null ? "" : text).replace(
    /[&<>"']/g,
    (ch) => map[ch],
  );
}

// 图标地址校验：仅接受 http/https/data 协议，其余回退到本地默认图标
function resolveFaviconUrl(favIconUrl) {
  if (!favIconUrl || typeof favIconUrl !== "string") return DEFAULT_FAVICON_SVG;
  if (/^(https?:|data:)/i.test(favIconUrl)) return favIconUrl;
  return DEFAULT_FAVICON_SVG;
}

// 关闭所有未标记旗帜的页面
async function closeUnpinnedTabs() {
  try {
    const unpinnedTabs = tabs.filter((t) => !pinnedTabIds.includes(t.id));
    if (unpinnedTabs.length === 0) return;
    const tabIds = unpinnedTabs.map((t) => t.id);
    await chrome.tabs.remove(tabIds);
    // tabs.onRemoved 会触发 loadTabGroup 自动刷新
  } catch (e) {
    console.error("closeUnpinnedTabs error:", e);
  }
}

// ============================================================
// 截图会话管理（修复报告 4.3.3「孤儿监听」）
// 侧边栏只保留一份活跃截图会话；目标标签页关闭 / 刷新 / 切走时立即清理，
// 避免侧边栏的 Esc 监听仍指向已销毁的页面 window。
// ============================================================
let activeCaptureSession = null;

// 恢复截图按钮文案（会话结束时调用）
function restoreCaptureButton() {
  const btn = document.getElementById("captureBtn");
  if (!btn) return;
  const label = btn.querySelector("span:last-child");
  if (!label) return;
  label.textContent = "保存截图";
}

// 向目标标签页注入一次页面侧清理（页面可能已跳转/关闭，失败可忽略）
async function tryInjectPageCleanup(tabId) {
  if (tabId == null) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: function () {
        if (window.__imgc_cleanup) window.__imgc_cleanup();
      },
    });
  } catch (e) {
    // 目标页面已不可注入（跳转 / 关闭 / 受限页面），忽略即可
  }
}

// 结束当前截图会话：解绑侧边栏监听 → 复位按钮 → 尝试清理页面侧遮罩
async function endCaptureSession(reason) {
  const session = activeCaptureSession;
  if (!session) return;
  activeCaptureSession = null;
  try {
    if (session.cleanupSidebarListener) session.cleanupSidebarListener();
  } catch (e) {
    console.warn("[截图会话] 解绑侧边栏监听失败:", e);
  }
  restoreCaptureButton();
  await tryInjectPageCleanup(session.tabId);
  if (reason) console.debug("[截图会话] 已结束:", reason);
}

// 登记新的截图会话（调用方需自行保证旧会话已被 endCaptureSession 清理）
function beginCaptureSession(tabId, cleanupSidebarListener) {
  activeCaptureSession = {
    tabId: tabId,
    cleanupSidebarListener: cleanupSidebarListener || null,
  };
}

// 事件是否指向当前截图会话的目标标签页
function isSessionTab(tabId) {
  return !!activeCaptureSession && activeCaptureSession.tabId === tabId;
}

// 启动元素捕捉模式：在活跃标签页中注入元素选择器（类似 Save to Notion）
async function startImageCapture() {
  const btn = document.getElementById("captureBtn");
  const btnLabel = btn.querySelector("span:last-child");
  const origText = btnLabel.textContent;
  btnLabel.textContent = "正在准备...";
  try {
    // 启动前先结束旧会话，避免旧标签页的 Esc 监听变成孤儿
    await endCaptureSession("启动新的元素截图");
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) { console.error("[截图捕获] 无法获取当前标签页"); return; }

    // 检查是否为受限页面（chrome://, chrome-extension:// 等无法注入脚本）
    if (tab.url && (tab.url.startsWith("chrome://") || tab.url.startsWith("edge://") || tab.url.startsWith("chrome-extension://") || tab.url.startsWith("about:") || tab.url.startsWith("edge-extension://"))) {
      btnLabel.textContent = "此页面不支持";
      setTimeout(() => { btnLabel.textContent = origText; }, 2000);
      return;
    }

    // 获取当前料号作为文件名（统一从 tabGroups 读取）
    const groupPartNumber = await getGroupPartNumberForTab(tab.id);
    let partNumber = "capture";
    if (groupPartNumber) {
      partNumber = groupPartNumber;
    } else {
      // 不是批量打开的标签页
      try {
        const url = new URL(tab.url);
        // 优先从搜索 URL 提取搜索词作为文件名
        const q = url.searchParams.get("q");
        if (q && (url.hostname.includes("bing.com") || url.hostname.includes("google.com"))) {
          partNumber = q.trim().replace(/\s+/g, "") || "capture";
        } else {
          // 从 URL 路径提取有意义的文件名
          const pathParts = url.pathname.split("/").filter(Boolean);
          const lastPath = pathParts.length > 0 ? pathParts[pathParts.length - 1] : "";
          if (lastPath && /\.[a-z0-9]+$/i.test(lastPath)) {
            partNumber = lastPath.replace(/\.[^.]+$/, "").replace(/[<>:"/\|?*]/g, "_") || "capture";
          } else {
            partNumber = url.hostname.replace(/^www\./, "").replace(/[<>:"/\|?*]/g, "_") || "capture";
          }
        }
      } catch (e) {
        partNumber = "capture";
      }
    }
    // 统一文件名清洗（非法字符替换为 _、合并下划线、限长 120）
    partNumber = SearchCore.sanitizeFilename(partNumber, 120);

    console.log("[截图捕获] 正在注入到标签页", tab.id, tab.url, "partNumber:", partNumber);
    var injectResult = null;
    var lastErr = null;
    for (var attempt = 0; attempt < 8; attempt++) {
      try {
        injectResult = await Promise.race([
          chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: CaptureElement.injectImageCapture,
            args: [partNumber],
          }),
          new Promise(function(_, reject) { setTimeout(function() { reject(new Error("注入超时")); }, 3000); })
        ]);
        if (chrome.runtime.lastError) throw new Error(chrome.runtime.lastError.message);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        console.warn("[截图捕获] 注入第" + (attempt + 1) + "次失败:", e.message);
        if (attempt < 7) {
          btnLabel.textContent = "等待页面(" + (attempt + 2) + "/8)...";
          await new Promise(function(r) { setTimeout(r, 800); });
        }
      }
    }
    if (lastErr) {
      console.error("[截图捕获] 注入8次均失败:", lastErr.message);
      throw lastErr;
    }
    btnLabel.textContent = origText;
    console.log("[截图捕获] 注入完成, result:", injectResult);
    // 将焦点还给目标页面，使键盘事件（Esc）能到达注入的监听器
    try { await chrome.tabs.update(tab.id, { active: true }); } catch (e) {}

    // 在侧边栏也监听 Esc，确保即使焦点在侧边栏也能退出截图模式
    const sidebarEscHandler = function(e) {
      if (e.key === "Escape") {
        document.removeEventListener("keydown", sidebarEscHandler, true);
        if (window.__imgc_sidebarEscHandler === sidebarEscHandler) window.__imgc_sidebarEscHandler = null;
        chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: function() { if (window.__imgc_cleanup) window.__imgc_cleanup(); }
        }).catch(function() {});
        if (isSessionTab(tab.id)) endCaptureSession("侧边栏 Esc 退出");
      }
    };
    document.addEventListener("keydown", sidebarEscHandler, true);
    // 保存引用以便页面侧的 cleanup 也能移除它（通过代数标记自然过期）
    window.__imgc_sidebarEscHandler = sidebarEscHandler;
    // 登记会话：标签页关闭 / 刷新 / 切走时由 chrome.tabs 事件统一清理
    beginCaptureSession(tab.id, function() {
      document.removeEventListener("keydown", sidebarEscHandler, true);
      if (window.__imgc_sidebarEscHandler === sidebarEscHandler) window.__imgc_sidebarEscHandler = null;
    });
  } catch (e) {
    console.error("startImageCapture error:", e);
    console.error("[截图捕获] startImageCapture error:", e);
    btnLabel.textContent = "注入失败";
    setTimeout(() => { btnLabel.textContent = origText; }, 2000);
  }
}