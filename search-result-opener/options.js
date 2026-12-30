// 插件设置页逻辑

// 归档子文件夹默认值
const DEFAULT_SUBFOLDER = 'SearchCaptures';

document.addEventListener('DOMContentLoaded', async () => {
  await loadSettings();
  setupEventListeners();
  await loadCurrentShortcut();
});

// 从 storage 加载已保存的设置
async function loadSettings() {
  const data = await chrome.storage.local.get([
    'quickOpenCount',
    'silentDownload',
    'downloadSubfolder',
    'groupByPartNumber',
  ]);
  const countEl = document.getElementById('quickOpenCount');
  if (countEl) countEl.value = data.quickOpenCount ?? 10;

  const silentEl = document.getElementById('silentDownload');
  if (silentEl) silentEl.checked = data.silentDownload === true;

  const subEl = document.getElementById('downloadSubfolder');
  if (subEl) {
    subEl.value =
      data.downloadSubfolder !== undefined
        ? data.downloadSubfolder
        : DEFAULT_SUBFOLDER;
  }

  const groupEl = document.getElementById('groupByPartNumber');
  if (groupEl) groupEl.checked = data.groupByPartNumber === true;
}

// 子文件夹名清洗：复用 SearchCore.sanitizeFilename，但“清洗后为空”需存空字符串
// （sanitizeFilename 对空结果会兜底返回 "capture"，不能直接用于“可留空”的字段）
function sanitizeSubfolder(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  const cleaned = SearchCore.sanitizeFilename(s, 60);
  if (cleaned === 'capture' && s.replace(/[\\/:*?"<>|\r\n\s._]+/g, '') === '') {
    return '';
  }
  return cleaned;
}

// 加载当前已配置的快捷键（通过 chrome.commands API 读取）
async function loadCurrentShortcut() {
  try {
    const commands = await chrome.commands.getAll();
    const quickOpenCmd = commands.find(c => c.name === 'quick-open-results');
    if (quickOpenCmd && quickOpenCmd.shortcut) {
      const shortcutEl = document.getElementById('currentShortcut');
      if (shortcutEl) {
        const formatted = quickOpenCmd.shortcut.replace(/\+/g, ' + ');
        shortcutEl.textContent = formatted;
      }
    }
  } catch (e) {
    console.error('读取快捷键失败:', e);
  }
}

// 设置事件监听器
function setupEventListeners() {
  document.getElementById('saveBtn').addEventListener('click', saveSettings);

  const saveCaptureBtn = document.getElementById('saveCaptureBtn');
  if (saveCaptureBtn) {
    saveCaptureBtn.addEventListener('click', saveCaptureSettings);
  }

  const shortcutsBtn = document.getElementById('shortcutsPageBtn');
  if (shortcutsBtn) {
    shortcutsBtn.addEventListener('click', (e) => {
      e.preventDefault();
      chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
    });
  }
}

// 保存设置
async function saveSettings() {
  const countEl = document.getElementById('quickOpenCount');
  const count = parseInt(countEl.value);
  if (isNaN(count) || count < 1 || count > 50) {
    showStatus('打开数量必须在 1 到 50 之间', 'error');
    return;
  }
  try {
    await chrome.storage.local.set({ quickOpenCount: count });
    showStatus('✅ 设置已保存！', 'success');
  } catch (e) {
    showStatus('保存失败: ' + e.message, 'error');
  }
}

// 保存截图设置
async function saveCaptureSettings() {
  const silentEl = document.getElementById('silentDownload');
  const subEl = document.getElementById('downloadSubfolder');
  const groupEl = document.getElementById('groupByPartNumber');

  const cleanedSubfolder = sanitizeSubfolder(subEl ? subEl.value : '');
  try {
    await chrome.storage.local.set({
      silentDownload: !!(silentEl && silentEl.checked),
      downloadSubfolder: cleanedSubfolder,
      groupByPartNumber: !!(groupEl && groupEl.checked),
    });
    // 回写清洗结果，让用户看到实际生效的文件夹名
    if (subEl) subEl.value = cleanedSubfolder;
    showStatus('✅ 截图设置已保存！', 'success', 'captureSaveStatus');
  } catch (e) {
    showStatus('保存失败: ' + e.message, 'error', 'captureSaveStatus');
  }
}

// 显示状态消息（elementId 区分不同卡片的提示条）
function showStatus(msg, type, elementId) {
  const statusEl = document.getElementById(elementId || 'saveStatus');
  if (!statusEl) return;
  statusEl.textContent = msg;
  statusEl.className = 'save-status ' + type;
  setTimeout(() => {
    statusEl.className = 'save-status';
  }, 3000);
}