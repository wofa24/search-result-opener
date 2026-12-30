// ============================================================
// 元素 / 区域捕捉器（注入到目标标签页执行）
// 类似 Save to Notion — Save Custom Area：
//   元素模式: 鼠标移动 → 蓝色遮罩 + tooltip 信息 → 滚轮切换父/子元素 → 单击保存
//   区域模式: 按 R 切换 → 拖拽框选矩形区域 → 松开保存
//   Esc 退出
// ============================================================

// 说明：本函数通过 chrome.scripting.executeScript({ func }) 注入到目标标签页执行，
//       必须保持 100% 自包含（函数体内不得引用任何外部变量或闭包），
//       所有辅助函数都定义在函数体内部。
function injectImageCapture(partNumber) {
  console.log("[截图捕获] 开始注入, partNumber:", partNumber);

  function waitForDOM(cb) {
    if (document.readyState !== "loading") { cb(); return; }
    document.addEventListener("DOMContentLoaded", cb);
  }

  waitForDOM(function() {
  try {
    // --- 清理上一次残留 ---
    if (window.__img_capture_timer) { clearTimeout(window.__img_capture_timer); window.__img_capture_timer = null; }
    var IDS = ["__imgc_banner", "__imgc_style", "__imgc_overlay", "__imgc_label"];
    IDS.forEach(function (id) {
      try { var old = document.getElementById(id); if (old) old.remove(); } catch (e) {}
    });

    // --- 代数标记 ---
    window.__img_capture_gen = (window.__img_capture_gen || 0) + 1;
    var currentGen = window.__img_capture_gen;

    // ================================================================
    // 注入样式（仅 banner）
    // ================================================================
    var style = document.createElement("style");
    style.id = "__imgc_style";
    style.textContent =
      "#__imgc_banner{" +
        "position:fixed;top:0;left:0;right:0;z-index:2147483647;" +
        "padding:10px 16px;text-align:center;pointer-events:none;" +
        "background:linear-gradient(135deg,#1a73e8,#1557b0);color:#fff;font-size:13px;" +
        "font-family:system-ui,'Microsoft YaHei',sans-serif;" +
        "box-shadow:0 2px 12px rgba(0,0,0,0.25);line-height:1.5;" +
      "}" +
      "#__imgc_banner kbd{" +
        "display:inline-block;padding:1px 6px;margin:0 2px;" +
        "background:rgba(255,255,255,0.2);border-radius:3px;" +
        "font-size:12px;font-family:monospace;border:1px solid rgba(255,255,255,0.3);" +
      "}" +
      "#__imgc_overlay{" +
        "position:fixed;pointer-events:none;z-index:2147483646;" +
        "border:2px solid #1a73e8;background:rgba(26,115,232,0.08);" +
        "transition:all 0.08s ease;border-radius:2px;display:none;" +
      "}" +
      "#__imgc_label{" +
        "position:fixed;pointer-events:none;z-index:2147483647;" +
        "padding:2px 6px;background:#1a73e8;color:#fff;font-size:11px;" +
        "font-family:system-ui,'Microsoft YaHei',sans-serif;border-radius:3px;" +
        "white-space:nowrap;display:none;line-height:1.4;" +
      "}";
    document.head.appendChild(style);

    // ================================================================
    // 创建 UI（仅 banner）
    // ================================================================
    var banner = document.createElement("div");
    banner.id = "__imgc_banner";
    banner.innerHTML = '📷 <b>截图模式</b> — <kbd>单击</kbd> 保存光标处元素 &nbsp;|&nbsp; <kbd>Esc</kbd> 退出' +
      '<div id="__imgc_status" style="font-size:12px;margin-top:4px;min-height:18px;opacity:0.9;"></div>';

    document.body.appendChild(banner);

    // 创建高亮预选框和标签
    var overlay = document.createElement("div");
    overlay.id = "__imgc_overlay";
    document.body.appendChild(overlay);

    var labelEl = document.createElement("div");
    labelEl.id = "__imgc_label";
    document.body.appendChild(labelEl);

    // ================================================================
    // 状态
    // ================================================================
    var hoveredEl = null;
    var OUR_IDS = {};
    IDS.forEach(function (id) { OUR_IDS[id] = true; });
    // 将 overlay 和 label 也加入排除列表，防止 getElementAtPoint 选中它们
    OUR_IDS["__imgc_overlay"] = true;
    OUR_IDS["__imgc_label"] = true;

    // ---- 状态反馈函数 ----
    function setStatus(text, isError) {
      var statusEl = document.getElementById("__imgc_status");
      if (statusEl) {
        statusEl.textContent = text;
        statusEl.style.color = isError ? "#ff6b6b" : "#fff";
        statusEl.style.fontWeight = isError ? "bold" : "normal";
      }
    }

    // ---- 工具函数 ----

    function isOurUI(el) {
      for (var e = el; e; e = e.parentElement) {
        if (OUR_IDS[e.id]) return true;
      }
      return false;
    }

    function getElementAtPoint(x, y) {
      var all = document.elementsFromPoint(x, y);
      if (!all || all.length === 0) return null;

      // 第一遍：原图绝对优先！找媒体元素，无视上面的遮罩层（保障你的核心需求：存图）
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        if (!el || el === document.body || el === document.documentElement) continue;
        if (OUR_IDS[el.id]) continue;
        if (/^(IMG|VIDEO|CANVAS|SVG)$/i.test(el.tagName)) {
          var rr = el.getBoundingClientRect();
          var minW = el.tagName === 'CANVAS' ? 10 : 20;
          var minH = el.tagName === 'CANVAS' ? 10 : 20;
          if (rr.width >= minW && rr.height >= minH) {
            return el;
          }
        }
      }

      // 第二遍：如果没有图片，就抓取鼠标当前指着的任意有效非透明元素（满足你的强迫症：存万物）
      var ZOOM_LENS_CLASSES = ['zoom-lens', 'zoomLens', 'cloud-zoom-lens', 'img-zoom-lens',
                               'magnify-lens', 'magnifier-lens', 'zoomContainer', 'zoomWindow'];
      for (var j = 0; j < all.length; j++) {
        var el2 = all[j];
        if (!el2 || el2 === document.body || el2 === document.documentElement) continue;
        if (OUR_IDS[el2.id]) continue;
        // 过滤专门的放大镜遮罩层
        var isZoomLens = false;
        var elClass = el2.className || '';
        if (typeof elClass === 'string') {
          for (var z = 0; z < ZOOM_LENS_CLASSES.length; z++) {
            if (elClass.indexOf(ZOOM_LENS_CLASSES[z]) !== -1) { isZoomLens = true; break; }
          }
        }
        if (isZoomLens) continue;
        // 过滤全透明的不可见遮罩
        try {
          var el2Style = getComputedStyle(el2);
          if (el2Style.opacity === '0' || el2Style.visibility === 'hidden') continue;
        } catch (e) {}
        var rr2 = el2.getBoundingClientRect();
        // 只要有尺寸，不再往里乱挖，直接返回你选中的这个元素
        if (rr2.width > 0 && rr2.height > 0) {
          return el2;
        }
      }
      return null;
    }

    // 修正 Bug 3：返回 rect 供复用
    function showOverlay(el) {
      return el ? el.getBoundingClientRect() : null;
    }

    // ---- 清理 ----
    function cleanup() {
      if (window.__img_capture_timer) { clearTimeout(window.__img_capture_timer); window.__img_capture_timer = null; }
      window.__imgc_capturing = false;
      delete window.__imgc_cleanup;
      delete window.__imgc_last_fail;
      try { document.body.removeChild(banner); } catch (e) {}
      try { document.head.removeChild(style); } catch (e) {}
      try { document.body.removeChild(overlay); } catch (e) {}
      try { document.body.removeChild(labelEl); } catch (e) {}
      window.removeEventListener("mousemove", onMouseMove, true);
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("contextmenu", onContextMenu, true);
    }
    // 暴露 cleanup 到 window，使侧边栏可以通过注入脚本调用退出
    window.__imgc_cleanup = cleanup;

    // ================================================================
    // 获取图片的最佳（最高分辨率）URL
    // ================================================================
    function getBestImageUrl(imgEl) {
      // 按优先级检查高分辨率来源
      var attrs = ["data-zoom", "data-src", "data-large", "data-full",
                   "data-original", "data-lazy-src", "data-high-res", "data-zoomed"];
      for (var i = 0; i < attrs.length; i++) {
        var val = imgEl.getAttribute(attrs[i]);
        if (val && /^(https?:)?\/\//.test(val)) return val;
      }
      // 检查 srcset 中最大 w 描述符的 URL
      var srcset = imgEl.getAttribute("srcset");
      if (srcset) {
        var candidates = srcset.split(",").map(function(s) { return s.trim(); });
        var bestUrl = null, bestW = 0;
        for (var j = 0; j < candidates.length; j++) {
          var parts = candidates[j].split(/\s+/);
          if (parts.length >= 2) {
            var url = parts[0];
            var wMatch = parts[1].match(/^(\d+)w$/);
            if (wMatch) {
              var w = parseInt(wMatch[1], 10);
              if (w > bestW) { bestW = w; bestUrl = url; }
            }
          }
        }
        if (bestUrl) return bestUrl;
      }
      // 检查父元素上的 data 属性
      var parent = imgEl.parentElement;
      if (parent) {
        for (var k = 0; k < attrs.length; k++) {
          var pv = parent.getAttribute(attrs[k]);
          if (pv && /^(https?:)?\/\//.test(pv)) return pv;
        }
      }
      // 兜底返回 img.src
      return imgEl.src;
    }

    // ================================================================
    // 元素截图入口（修正 Bug 2：容器内图片穿透）
    // 返回: Promise<string|null> — 成功返回 dataURL，失败返回 null
    // ================================================================
        async function captureElement(el, depth) {
      // depth: 递归层级（Level 3 复用附近 img 源图时会再次进入本函数）
      var lvl = depth || 0;
      // 不再强行挖掘子节点。因为若是图片，getElementAtPoint 第一步就已经选中了；
      // 若传到这里不是图片，说明用户就是要保存这个纯文本或卡片！
      var tag = el.tagName.toUpperCase();
      var r = el.getBoundingClientRect();
      var downloadUrl = null;
      // 降级链失败原因收集：仅在最终失败时统一输出一次，避免静默吞错
      const failReasons = [];

      try {
        if (tag === "IMG") {
          setStatus("正在处理图片...");
          var srcUrl = getBestImageUrl(el);
          try {
            var cv1 = document.createElement("canvas");
            cv1.width = el.naturalWidth; cv1.height = el.naturalHeight;
            cv1.getContext("2d").drawImage(el, 0, 0);
            downloadUrl = cv1.toDataURL("image/png", 0.95);
          } catch (directErr) {
            failReasons.push("直接绘制图片失败: " + (directErr && directErr.message ? directErr.message : directErr));
            try {
              downloadUrl = await new Promise(function (resolve, reject) {
                var resolved = false;
                var timeoutId = setTimeout(function() {
                  if (!resolved) { resolved = true; reject(new Error("image load timeout")); }
                }, 5000);
                var tmpImg = new Image();
                tmpImg.crossOrigin = "anonymous";
                tmpImg.onload = function () {
                  if (resolved) return;
                  resolved = true;
                  clearTimeout(timeoutId);
                  var cv = document.createElement("canvas");
                  cv.width = tmpImg.naturalWidth; cv.height = tmpImg.naturalHeight;
                  cv.getContext("2d").drawImage(tmpImg, 0, 0);
                  resolve(cv.toDataURL("image/png", 0.95));
                };
                tmpImg.onerror = function () {
                  if (resolved) return;
                  resolved = true;
                  clearTimeout(timeoutId);
                  reject(new Error("reload failed"));
                };
                tmpImg.src = srcUrl;
              });
            } catch (reloadErr) {
              // 不再走 SVG foreignObject，直接为文字 fallback 留 null
              failReasons.push("重新加载图片失败: " + (reloadErr && reloadErr.message ? reloadErr.message : reloadErr));
              downloadUrl = null;
            }
          }
        } else if (tag === "CANVAS") {
          setStatus("正在获取canvas...");
          downloadUrl = null;
          // Level 1: 直接 toDataURL（同步，大多数情况）
          try {
            downloadUrl = el.toDataURL("image/png");
          } catch (e1) {
            failReasons.push("canvas.toDataURL 失败: " + (e1 && e1.message ? e1.message : e1));
            // Level 2: 新建 canvas + drawImage（对 WebGL canvas 有效）
            try {
              var tmpCv = document.createElement("canvas");
              tmpCv.width = el.width || r.width;
              tmpCv.height = el.height || r.height;
              tmpCv.getContext("2d").drawImage(el, 0, 0);
              downloadUrl = tmpCv.toDataURL("image/png");
            } catch (e2) {
              failReasons.push("canvas.drawImage 失败: " + (e2 && e2.message ? e2.message : e2));
              // Level 3: 查找附近 img 源图（向上最多 5 层）
              setStatus("查找图片源...");
              var parent = el.parentElement;
              var sourceImg = null;
              for (var pi = 0; pi < 5 && parent; pi++) {
                var imgs = parent.querySelectorAll("img");
                for (var ii = 0; ii < imgs.length; ii++) {
                  if (imgs[ii].naturalWidth >= 100 && imgs[ii].getBoundingClientRect().width >= 20) {
                    sourceImg = imgs[ii]; break;
                  }
                }
                if (sourceImg) break;
                parent = parent.parentElement;
              }
              if (sourceImg) {
                downloadUrl = await captureElement(sourceImg, lvl + 1);
              }
            }
          }
          // 若 CSS 显示尺寸与 canvas 内部分辨率不同，缩放到显示尺寸
          if (downloadUrl) {
            var nativeW = el.width || r.width;
            var nativeH = el.height || r.height;
            if (Math.abs(r.width - nativeW) > 2 || Math.abs(r.height - nativeH) > 2) {
              try {
                var scaledUrl = await new Promise(function(resolve) {
                  var img = new Image();
                  img.onload = function() {
                    var cv = document.createElement("canvas");
                    cv.width = r.width;
                    cv.height = r.height;
                    cv.getContext("2d").drawImage(img, 0, 0, r.width, r.height);
                    resolve(cv.toDataURL("image/png", 0.95));
                  };
                  img.src = downloadUrl;
                });
                if (scaledUrl) downloadUrl = scaledUrl;
              } catch (e) {
                failReasons.push("显示尺寸缩放失败: " + (e && e.message ? e.message : e));
              }
            }
          }
          if (!downloadUrl) {
            setStatus("Canvas 跨域污染，无法捕获", true);
          }
        } else if (tag === "VIDEO") {
          setStatus("正在捕获视频帧...");
          var vw = el.videoWidth || r.width, vh = el.videoHeight || r.height;
          var cv2 = document.createElement("canvas");
          cv2.width = vw; cv2.height = vh;
          cv2.getContext("2d").drawImage(el, 0, 0, vw, vh);
          downloadUrl = cv2.toDataURL("image/png", 0.95);
        } else if (tag === "SVG") {
          setStatus("正在捕获SVG...");
          try {
            var svgClone = el.cloneNode(true);
            var svgW = r.width, svgH = r.height;
            svgClone.setAttribute("width", svgW);
            svgClone.setAttribute("height", svgH);
            var svgData = new XMLSerializer().serializeToString(svgClone);
            var svgBlob = new Blob([svgData], { type: "image/svg+xml;charset=utf-8" });
            var svgUrl = URL.createObjectURL(svgBlob);
            downloadUrl = await new Promise(function(resolve, reject) {
              var resolved = false;
              var tid = setTimeout(function() {
                if (!resolved) { resolved = true; URL.revokeObjectURL(svgUrl); reject(new Error("SVG render timeout")); }
              }, 5000);
              var tmpImg = new Image();
              tmpImg.onload = function() {
                if (resolved) return;
                resolved = true; clearTimeout(tid); URL.revokeObjectURL(svgUrl);
                var cv = document.createElement("canvas");
                cv.width = svgW; cv.height = svgH;
                cv.getContext("2d").drawImage(tmpImg, 0, 0, svgW, svgH);
                resolve(cv.toDataURL("image/png", 0.95));
              };
              tmpImg.onerror = function() {
                if (resolved) return;
                resolved = true; clearTimeout(tid); URL.revokeObjectURL(svgUrl);
                reject(new Error("SVG render failed"));
              };
              tmpImg.src = svgUrl;
            });
          } catch (svgErr) {
            failReasons.push("SVG 渲染失败: " + (svgErr && svgErr.message ? svgErr.message : svgErr));
            downloadUrl = null;
          }
          if (!downloadUrl) {
            setStatus("SVG渲染失败，尝试截屏...", false);
          }
        } else {
          // 非媒体元素：先尝试 CSS background-image，失败后用 captureVisibleTab
          var bgImage = getComputedStyle(el).backgroundImage;
          if (bgImage && bgImage !== "none" && bgImage.indexOf("linear-gradient") === -1 && bgImage.indexOf("radial-gradient") === -1) {
            var urlMatch = bgImage.match(/url\(["']?([^"')]+)["']?\)/);
            if (urlMatch) {
              var bgUrl = urlMatch[1];
              setStatus("正在加载背景图...");
              try {
                downloadUrl = await new Promise(function(resolve, reject) {
                  var resolved = false;
                  var timeoutId = setTimeout(function() {
                    if (!resolved) { resolved = true; reject(new Error("bg image load timeout")); }
                  }, 5000);
                  var tmp = new Image();
                  tmp.crossOrigin = "anonymous";
                  tmp.onload = function() {
                    if (resolved) return;
                    resolved = true;
                    clearTimeout(timeoutId);
                    var cv = document.createElement("canvas");
                    cv.width = tmp.naturalWidth; cv.height = tmp.naturalHeight;
                    cv.getContext("2d").drawImage(tmp, 0, 0);
                    resolve(cv.toDataURL("image/png", 0.95));
                  };
                  tmp.onerror = function() {
                    if (resolved) return;
                    resolved = true;
                    clearTimeout(timeoutId);
                    reject(new Error("background-image load failed"));
                  };
                  tmp.src = bgUrl;
                });
              } catch (bgErr) {
                failReasons.push("背景图加载失败: " + (bgErr && bgErr.message ? bgErr.message : bgErr));
                downloadUrl = null;
              }
            }
          }
          // background-image 失败 → 后台 Service Worker 截屏 + 本地裁剪
          if (!downloadUrl) {
            setStatus("正在截图...");
            try {
              var capDpr = window.devicePixelRatio || 1;
              var capRect = el.getBoundingClientRect();
              var vw = window.innerWidth;
              var vh = window.innerHeight;
              var clipRect = {
                left: Math.max(0, capRect.left),
                top: Math.max(0, capRect.top),
                width: Math.min(capRect.width, vw - Math.max(0, capRect.left)),
                height: Math.min(capRect.height, vh - Math.max(0, capRect.top))
              };
              if (clipRect.width <= 0 || clipRect.height <= 0) throw new Error("元素在可视区域外");

              // 1. 隐藏UI元素，避免被截入截图
              var savedOverlayDisplay = overlay.style.display;
              var savedLabelDisplay = labelEl.style.display;
              var savedBannerDisplay = banner.style.display;
              overlay.style.display = "none";
              labelEl.style.display = "none";
              banner.style.display = "none";

              // 等待浏览器重绘，确保UI已从屏幕消失
              await new Promise(function(r) { requestAnimationFrame(function() { requestAnimationFrame(r); }); });

              // 2. 呼叫后台 Service Worker 索要当前屏幕的高清原图
              var fullScreenDataUrl;
              try {
                fullScreenDataUrl = await new Promise(function(resolve, reject) {
                  chrome.runtime.sendMessage({ action: "captureViewport" }, function(res) {
                    if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
                    else if (!res || !res.success) reject(new Error(res ? res.error : "截屏API无响应"));
                    else resolve(res.dataUrl);
                  });
                });
              } finally {
                // 3. 恢复UI元素
                overlay.style.display = savedOverlayDisplay;
                labelEl.style.display = savedLabelDisplay;
                banner.style.display = savedBannerDisplay;
              }

              // 2. 本地裁剪出鼠标指向的元素
              downloadUrl = await new Promise(function(resolve, reject) {
                var img = new Image();
                img.onload = function() {
                  var cv = document.createElement("canvas");
                  cv.width = clipRect.width * capDpr;
                  cv.height = clipRect.height * capDpr;
                  var ctx = cv.getContext("2d");
                  ctx.drawImage(img,
                    clipRect.left * capDpr, clipRect.top * capDpr, clipRect.width * capDpr, clipRect.height * capDpr,
                    0, 0, cv.width, cv.height
                  );
                  resolve(cv.toDataURL("image/png", 0.95));
                };
                img.onerror = function() { reject(new Error("裁剪图片数据加载失败")); };
                img.src = fullScreenDataUrl;
              });

            } catch (captureErr) {
              failReasons.push("后台截屏失败: " + (captureErr && captureErr.message ? captureErr.message : captureErr));
              console.error("captureViewport failed:", captureErr);
              throw new Error("截屏操作失败: " + (captureErr.message || "未知异常"));
            }
          }
        }


        // 返回 downloadUrl（null 表示所有路径都失败）
        if (!downloadUrl) {
          window.__imgc_last_fail = failReasons.join(" | ");
          // 仅在最外层调用且最终失败时统一输出一次，避免递归层级重复刷屏
          if (lvl === 0) {
            console.warn("[SearchOpener ElementCapture] 降级全部失败:", failReasons);
            setStatus(
              "捕获失败：" + (failReasons.length ? failReasons[failReasons.length - 1] : "未知原因"),
              true
            );
          }
        }
        return downloadUrl || null;
      } catch (err) {
        failReasons.push("异常中断: " + (err && err.message ? err.message : err));
        window.__imgc_last_fail = failReasons.join(" | ");
        if (lvl === 0) {
          console.warn("[SearchOpener ElementCapture] 降级全部失败:", failReasons);
        }
        console.error("captureElement:", err);
        throw err;
      }
    }

    // ================================================================
    // 事件处理器
    // ================================================================
    function onMouseMove(e) {
      if (window.__img_capture_gen !== currentGen) return;
      if (window.__imgc_capturing) return; // 捕获进行中，冻结 overlay
      var el = getElementAtPoint(e.clientX, e.clientY);
      if (el) {
        hoveredEl = el;
        var r = el.getBoundingClientRect();
        // 更新 overlay 位置（position:fixed 直接对应视口坐标）
        overlay.style.left = r.left + "px";
        overlay.style.top = r.top + "px";
        overlay.style.width = r.width + "px";
        overlay.style.height = r.height + "px";
        overlay.style.display = "block";
        // 更新标签内容（防 XSS 用 textContent）
        var tag = el.tagName;
        var info = tag;
        if (tag === "IMG" && el.naturalWidth) {
          info = "IMG · " + el.naturalWidth + "×" + el.naturalHeight;
        } else if (tag === "CANVAS") {
          info = "CANVAS · " + el.width + "×" + el.height;
        } else if (tag === "VIDEO") {
          info = "VIDEO · " + (el.videoWidth || "?") + "×" + (el.videoHeight || "?");
        }
        labelEl.textContent = info;
        // 标签定位在 overlay 上方
        labelEl.style.left = r.left + "px";
        labelEl.style.top = Math.max(0, r.top - 22) + "px";
        labelEl.style.display = "block";
      } else {
        hoveredEl = null;
        overlay.style.display = "none";
        labelEl.style.display = "none";
      }
    }

    function onClick(e) {
      if (window.__img_capture_gen !== currentGen) return;
      if (!hoveredEl) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      // 冻结 overlay，防止捕获过程中鼠标移动导致 overlay 重新出现
      window.__imgc_capturing = true;
      overlay.style.borderColor = "rgba(26,115,232,0.4)";
      overlay.style.background = "rgba(26,115,232,0.02)";
      labelEl.style.opacity = "0.6";
      var el = hoveredEl;
      setStatus("正在捕获...");
      // 直接调用（内部为异步），去掉 setTimeout
      captureElement(el).then(async function(downloadUrl) {
        if (!downloadUrl) {
          // 首次失败，延迟 300ms 重试一次（给懒加载/初始化留时间）
          setStatus("首次失败，重试中...");
          await new Promise(function(r) { setTimeout(r, 300); });
          downloadUrl = await captureElement(el);
        }
        if (!downloadUrl) {
          setStatus(
            "捕获失败：" + (window.__imgc_last_fail || "无法渲染该元素"),
            true
          );
          window.__img_capture_timer = setTimeout(cleanup, 2000);
          return;
        }
        setStatus("正在保存...");
        // 带超时的 sendMessage 回调
        var resolved = false;
        var timeoutId = setTimeout(function() {
          if (!resolved) { resolved = true; setStatus("保存超时", true); cleanup(); }
        }, 5000);
        try {
          chrome.runtime.sendMessage(
            { action: "downloadImage", url: downloadUrl, filename: partNumber + ".png", partNumber: partNumber },
            function(response) {
              if (resolved) return;
              resolved = true;
              clearTimeout(timeoutId);
              if (chrome.runtime.lastError) {
                setStatus("下载失败: " + chrome.runtime.lastError.message, true);
              } else if (response && response.success) {
                setStatus("已保存 ✓", false);
              } else {
                setStatus("下载失败", true);
              }
              window.__img_capture_timer = setTimeout(cleanup, 1500);
            }
          );
        } catch (e4) {
          if (!resolved) { resolved = true; clearTimeout(timeoutId); setStatus("发送失败", true); }
          window.__img_capture_timer = setTimeout(cleanup, 1500);
        }
      }).catch(function(err) {
        setStatus("捕获失败: " + (err && err.message ? err.message : err), true);
        window.__img_capture_timer = setTimeout(cleanup, 2000);
      });
    }

    function onKeyDown(e) {
      if (window.__img_capture_gen !== currentGen) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        cleanup();
      }
    }

    function onContextMenu(e) {
      if (window.__img_capture_gen !== currentGen) return;
      e.preventDefault();
      e.stopPropagation();
    }

    // ================================================================
    // 启动事件监听
    // ================================================================
    window.addEventListener("mousemove", onMouseMove, true);
    window.addEventListener("click", onClick, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("contextmenu", onContextMenu, true);

    // 确保焦点在页面上，使键盘事件（Esc）能到达
    window.focus();

    console.log("[截图捕获] 注入成功");
  } catch (err) {
    console.error("[截图捕获] 注入失败:", err.message, err.stack);
    try { cleanup(); } catch (e2) {}
  }
  }); // waitForDOM
}

// 挂载到全局命名空间：sidebar.js 以 func: CaptureElement.injectImageCapture 调用
globalThis.CaptureElement = { injectImageCapture };