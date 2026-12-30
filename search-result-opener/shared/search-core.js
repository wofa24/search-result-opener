// 单一提取与工具内核
// 兼容两种加载方式：
//   1) Service Worker: importScripts('shared/search-core.js')
//   2) 扩展页面:       <script src="shared/search-core.js"></script>
// 统一挂载到 globalThis.SearchCore，避免各模块重复实现。
(function () {
  "use strict";

  // ------------------------------------------------------------
  // 1) 搜索词拆分：料号 + 供应商
  // - 恰好 2 个词 → 第 1 个=料号，第 2 个=供应商
  // - 3+ 个词且最后一个词含 CJK 字符 → 最后一个词=供应商，前面=料号
  // - 其余情况（1 个词 / 3+ 个纯英文数字词）→ 整体作为料号
  // ------------------------------------------------------------
  function parsePartAndSupplier(rawQuery) {
    var query = String(rawQuery == null ? "" : rawQuery).trim();
    if (!query) return { partNumber: "", supplier: "" };

    var words = query.split(/\s+/).filter(Boolean);
    if (words.length === 2) {
      return { partNumber: words[0], supplier: words[1] };
    }
    if (words.length >= 3) {
      var lastWord = words[words.length - 1];
      var hasCJK = /[一-鿿㐀-䶿぀-ゟ゠-ヿ가-힯]/.test(lastWord);
      if (hasCJK) {
        return { partNumber: words.slice(0, -1).join(" "), supplier: lastWord };
      }
    }
    return { partNumber: query, supplier: "" };
  }

  // ------------------------------------------------------------
  // 2) 文件名清洗
  // 非法字符 → "_"，合并连续下划线，去首尾空格/句点，限长截断
  // ------------------------------------------------------------
  function sanitizeFilename(name, maxLen) {
    var limit = typeof maxLen === "number" && maxLen > 0 ? Math.floor(maxLen) : 120;
    var s = String(name == null ? "" : name);
    s = s.replace(/[\\/:*?"<>|\r\n]+/g, "_");
    s = s.replace(/_+/g, "_");
    s = s.replace(/^[\s.]+/, "").replace(/[\s.]+$/, "");
    if (s.length > limit) {
      s = s.slice(0, limit);
      s = s.replace(/^[\s.]+/, "").replace(/[\s.]+$/, "");
    }
    return s || "capture";
  }

  // ------------------------------------------------------------
  // 3) 构造搜索分页 URL
  // pageIndex 统一约定为 0-based（0 = 第 1 页），所有调用方必须使用该约定：
  //   Bing:   pageIndex 0 不带 first；pageIndex > 0 → first = pageIndex * 10 + 1
  //   Google: pageIndex 0 不带 start；pageIndex > 0 → start = pageIndex * 10，num 固定 10
  // ------------------------------------------------------------
  function buildSearchPageUrl(engine, query, pageIndex) {
    var idx = typeof pageIndex === "number" && pageIndex > 0 ? Math.floor(pageIndex) : 0;
    var q = String(query == null ? "" : query);

    if (engine === "google") {
      var g = new URL("https://www.google.com/search");
      g.searchParams.set("q", q);
      g.searchParams.set("num", "10");
      if (idx > 0) g.searchParams.set("start", String(idx * 10));
      return g.toString();
    }

    var b = new URL("https://www.bing.com/search");
    b.searchParams.set("q", q);
    if (idx > 0) b.searchParams.set("first", String(idx * 10 + 1));
    return b.toString();
  }

  // ------------------------------------------------------------
  // 4) 页面内提取搜索结果
  // ⚠️ 该函数会以 func 形式传给 chrome.scripting.executeScript 被序列化注入，
  //    因此必须 100% 自包含：不得引用 SearchCore 或任何外部闭包变量，
  //    所有辅助函数（解码 / 过滤 / 去重）都定义在本函数体内部。
  // 返回 Array<{ title: string, url: string }>
  // ------------------------------------------------------------
  function extractSearchResultsInPage(engine) {
    var results = [];
    var seen = Object.create(null);

    function utf8Decode(bytes) {
      var out = "";
      var i = 0;
      var len = bytes.length;
      while (i < len) {
        var c = bytes.charCodeAt(i);
        i += 1;
        if (c < 0x80) {
          out += String.fromCharCode(c);
        } else if (c >= 0xc0 && c < 0xe0) {
          var c2 = bytes.charCodeAt(i);
          i += 1;
          out += String.fromCharCode(((c & 0x1f) << 6) | (c2 & 0x3f));
        } else if (c >= 0xe0 && c < 0xf0) {
          var c3 = bytes.charCodeAt(i);
          i += 1;
          var c4 = bytes.charCodeAt(i);
          i += 1;
          out += String.fromCharCode(((c & 0x0f) << 12) | ((c3 & 0x3f) << 6) | (c4 & 0x3f));
        } else if (c >= 0xf0) {
          var c5 = bytes.charCodeAt(i);
          i += 1;
          var c6 = bytes.charCodeAt(i);
          i += 1;
          var c7 = bytes.charCodeAt(i);
          i += 1;
          var cp = ((c & 0x07) << 18) | ((c5 & 0x3f) << 12) | ((c6 & 0x3f) << 6) | (c7 & 0x3f);
          cp -= 0x10000;
          out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
        } else {
          out += String.fromCharCode(c);
        }
      }
      return out;
    }

    function decodeBingRedirect(rawUrl) {
      try {
        var u = new URL(rawUrl);
        var host = u.hostname.toLowerCase();
        if (!(host === "bing.com" || /(^|\.)bing\.com$/.test(host))) return rawUrl;
        if (u.pathname.indexOf("/ck/a") !== 0) return rawUrl;

        var p = u.searchParams.get("u");
        if (!p || p.slice(0, 2) !== "a1") return rawUrl;

        var b64 = p.slice(2).replace(/ /g, "+").replace(/-/g, "+").replace(/_/g, "/");
        if (b64.indexOf("%") !== -1) {
          try {
            b64 = decodeURIComponent(b64);
          } catch (e) {
            /* 保留原始内容继续尝试 */
          }
        }
        while (b64.length % 4 !== 0) b64 += "=";

        var decoded;
        try {
          decoded = atob(b64);
        } catch (e) {
          return rawUrl;
        }
        if (/[^\x00-\x7F]/.test(decoded)) decoded = utf8Decode(decoded);
        return /^https?:\/\//i.test(decoded) ? decoded : rawUrl;
      } catch (e) {
        return rawUrl;
      }
    }

    function unwrapGoogleRedirect(rawUrl) {
      try {
        var u = new URL(rawUrl);
        var host = u.hostname.toLowerCase();
        if (!(host === "google.com" || /(^|\.)google\.[a-z.]+$/.test(host))) return rawUrl;
        if (u.pathname !== "/url") return rawUrl;
        var q = u.searchParams.get("q") || u.searchParams.get("url") || "";
        return /^https?:\/\//i.test(q) ? q : rawUrl;
      } catch (e) {
        return rawUrl;
      }
    }

    function isBingInternal(url) {
      try {
        var u = new URL(url);
        var host = u.hostname.toLowerCase();
        var path = u.pathname.toLowerCase();
        if (host === "bing.com" || /(^|\.)bing\.com$/.test(host)) {
          if (
            path.indexOf("/search") === 0 ||
            path.indexOf("/aclick") === 0 ||
            path.indexOf("/ck/a") === 0
          ) {
            return true;
          }
        }
        if (host === "microsoft.com" || /(^|\.)microsoft\.com$/.test(host)) return true;
        if (host === "go.microsoft.com") return true;
        return false;
      } catch (e) {
        return true;
      }
    }

    function isGoogleInternal(url) {
      try {
        var u = new URL(url);
        var host = u.hostname.toLowerCase();
        var path = u.pathname.toLowerCase();

        if (host.indexOf("translate.google") === 0) return true;
        if (host.indexOf("webcache.googleusercontent") === 0) return true;
        if (host === "googleadservices.com" || /(^|\.)googleadservices\.com$/.test(host)) return true;
        if (host === "googlesyndication.com" || /(^|\.)googlesyndication\.com$/.test(host)) return true;
        if (host === "accounts.google.com" || host === "policies.google.com" || host === "support.google.com") return true;

        if (host === "google.com" || /(^|\.)google\.[a-z.]+$/.test(host)) {
          if (
            path.indexOf("/search") === 0 ||
            path.indexOf("/aclk") === 0 ||
            path.indexOf("/url") === 0 ||
            path.indexOf("/imgres") === 0 ||
            path.indexOf("/preferences") === 0
          ) {
            return true;
          }
        }
        return false;
      } catch (e) {
        return true;
      }
    }

    function normalizeKey(url) {
      try {
        var u = new URL(url);
        u.hash = "";
        var host = u.hostname.toLowerCase();
        var path = u.pathname.replace(/\/+$/, "");
        return (u.protocol + "//" + host + path + u.search).toLowerCase();
      } catch (e) {
        return String(url).toLowerCase();
      }
    }

    function cleanTitle(text) {
      return String(text == null ? "" : text).replace(/\s+/g, " ").trim();
    }

    function pushResult(title, rawUrl) {
      if (!/^https?:\/\//i.test(rawUrl)) return;
      var realUrl = engine === "google" ? unwrapGoogleRedirect(rawUrl) : decodeBingRedirect(rawUrl);
      if (!/^https?:\/\//i.test(realUrl)) return;
      if (engine === "google" ? isGoogleInternal(realUrl) : isBingInternal(realUrl)) return;

      var finalTitle = cleanTitle(title);
      if (finalTitle.length < 2) {
        try {
          finalTitle = new URL(realUrl).hostname.replace(/^www\./, "");
        } catch (e) {
          finalTitle = "";
        }
      }
      if (!finalTitle) return;

      var key = normalizeKey(realUrl);
      if (seen[key]) return;
      seen[key] = true;
      results.push({ title: finalTitle, url: realUrl });
    }

    var candidates = [];

    if (engine === "bing") {
      var items = document.querySelectorAll("#b_results li.b_algo, li.b_algo, .b_algo");
      for (var i = 0; i < items.length; i++) {
        var item = items[i];
        var anchor = item.querySelector("h2 a[href]");
        if (!anchor) anchor = item.querySelector("a[href]");
        if (!anchor) continue;
        var titleEl = item.querySelector("h2") || item.querySelector("h3") || anchor;
        candidates.push({ anchor: anchor, titleEl: titleEl });
      }
    } else {
      var headings = document.querySelectorAll("#rso h3, #search h3");
      for (var j = 0; j < headings.length; j++) {
        var h3 = headings[j];
        var linked = h3.closest("a[href]");
        if (!linked) continue;
        candidates.push({ anchor: linked, titleEl: h3 });
      }
      var extraAnchors = document.querySelectorAll("#rso .g h2 a[href], #rso .g h3 a[href]");
      for (var k = 0; k < extraAnchors.length; k++) {
        var extraAnchor = extraAnchors[k];
        var container = extraAnchor.closest(".g");
        var extraTitleEl = (container && (container.querySelector("h2") || container.querySelector("h3"))) || extraAnchor;
        candidates.push({ anchor: extraAnchor, titleEl: extraTitleEl });
      }
    }

    for (var n = 0; n < candidates.length; n++) {
      var cand = candidates[n];
      var href = cand.anchor.href || cand.anchor.getAttribute("href") || "";
      if (!href) continue;
      var titleText = cand.titleEl && cand.titleEl.textContent ? cand.titleEl.textContent : "";
      pushResult(titleText, href);
    }

    return results;
  }

  globalThis.SearchCore = {
    parsePartAndSupplier: parsePartAndSupplier,
    sanitizeFilename: sanitizeFilename,
    buildSearchPageUrl: buildSearchPageUrl,
    extractSearchResultsInPage: extractSearchResultsInPage,
  };
})();