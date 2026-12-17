(function() {
  if (window.__SP_INSTALLED__) return;
  window.__SP_INSTALLED__ = true;

  let learnedRules = [];
  let ignoredPatterns = [];
  let learningMode = false;

  function sendToContent(type, payload) {
    window.postMessage({
      source: "StickerPrint",
      type,
      ...payload
    }, "*");
  }

  function sendCell(cellNumber) {
    if (!cellNumber) return;
    sendToContent("PRINT_CELL", { cellNumber: String(cellNumber).trim() });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data) return;
    if (event.data.source === "StickerPrint_Config" && event.data.type === "RULES_UPDATED") {
      learnedRules = Array.isArray(event.data.rules) ? event.data.rules : [];
      ignoredPatterns = Array.isArray(event.data.ignored) ? event.data.ignored : [];
      learningMode = Boolean(event.data.learningMode);
    }
  });
  sendToContent("REQUEST_RULES", {});

  function normalizeUrlPattern(rawUrl) {
    try {
      const u = new URL(rawUrl, window.location.origin);
      return u.pathname.replace(/\/\d+(?=\/|$)/g, "/*");
    } catch {
      return rawUrl.split("?")[0];
    }
  }

  function extractByWildcardPath(obj, pathArray) {
    const results = [];
    function walk(node, idx) {
      if (node === null || node === undefined) return;
      if (idx === pathArray.length) {
        if (typeof node === "string" || typeof node === "number") {
          const val = String(node).trim();
          if (val) results.push(val);
        }
        return;
      }
      const key = pathArray[idx];
      if (key === "*") {
        if (Array.isArray(node)) {
          for (let i = 0; i < node.length; i++) {
            walk(node[i], idx + 1);
          }
        }
      } else if (typeof node === "object" && key in node) {
        walk(node[key], idx + 1);
      }
    }
    walk(obj, 0);
    return results;
  }

  const MEDIA_AND_NOISE_RE = /\.(?:wav|mp3|ogg|jpg|jpeg|png|webp|gif|svg|ico|woff2?|ttf|css|js)(?:\?|$)/i;
  const PRIORITY_KEYS = new Set(["address", "positionaddress", "celladdress", "cell", "position"]);
  const SECONDARY_KEYS = new Set(["soundcode", "zone", "shelf"]);
  const KNOWN_STATUSES = new Set(["возвратный поток", "засыл"]);

  function findCandidates(data) {
    const foundMap = new Map();

    function traverse(node, path) {
      if (node === null || node === undefined) return;

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          traverse(node[i], [...path, "*"]);
        }
        return;
      }

      if (typeof node === "object") {
        for (const [k, v] of Object.entries(node)) {
          traverse(v, [...path, k]);
        }
        return;
      }

      if (typeof node === "string" || typeof node === "number") {
        const val = String(node).trim();
        if (val.length < 2 || val.length > 30) return;

        if (/^GRPC_/i.test(val)) return;
        if (/^\d{6,}-\d+-\d+$/.test(val)) return;
        if (/^ii\d{8,}$/i.test(val)) return;
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(val)) return;
        if (/_ХАБ_|СКЛАД|СЦ_/i.test(val)) return;
        if (/^\d{10,}$/.test(val)) return;

        const lastKey = String(path[path.length - 1] || "").toLowerCase();
        const isCellMask = /^\d{1,4}-\d{1,2}$/.test(val);
        const isKnownStatus = KNOWN_STATUSES.has(val.toLowerCase());
        const isPriorityKey = PRIORITY_KEYS.has(lastKey);
        const isSecondaryKey = SECONDARY_KEYS.has(lastKey);

        let score = 0;
        if ((isCellMask || isKnownStatus) && isPriorityKey) score = 150;
        else if (isCellMask || isKnownStatus) score = 120;
        else if (isPriorityKey) score = 100;
        else if (isSecondaryKey) score = 90;

        if (score > 0) {
          const pathKey = path.join(".");
          const uniqueId = `${val}::${pathKey}`;
          if (!foundMap.has(uniqueId)) {
            foundMap.set(uniqueId, { value: val, jsonPath: path, score });
          }
        }
      }
    }

    traverse(data, []);
    return Array.from(foundMap.values()).sort((a, b) => b.score - a.score);
  }

  function isRelevantPostUrl(url) {
    if (!url || MEDIA_AND_NOISE_RE.test(url)) return false;
    if (learningMode) {
      return !url.includes("/tracker/");
    }
    if (url.includes("/p-api/inbound/Receive/ReceiveByScanV2")) return true;
    if (learnedRules.length > 0) {
      const pattern = normalizeUrlPattern(url);
      return learnedRules.some((r) => r.urlPattern === pattern);
    }
    return false;
  }

  function handleResponse(url, method, data) {
    if (!data || typeof data !== "object") return;
    if (String(method || "POST").toUpperCase() !== "POST") return;

    const urlPattern = normalizeUrlPattern(url);

    // УРОВЕНЬ 1: Проверка обученных пользователем правил
    for (const rule of learnedRules) {
      if (rule.urlPattern === urlPattern && Array.isArray(rule.jsonPath)) {
        const cells = extractByWildcardPath(data, rule.jsonPath);
        if (cells.length > 0) {
          cells.forEach((c) => sendCell(c));
          return;
        }
      }
    }

    // УРОВЕНЬ 2: Базовый штатный маршрут (/p-api/inbound/Receive/ReceiveByScanV2)
    if (url.includes("/p-api/inbound/Receive/ReceiveByScanV2")) {
      const cells = extractByWildcardPath(data, ["article", "articles", "*", "article", "position", "address"]);
      if (cells.length > 0) {
        cells.forEach((c) => sendCell(c));
        return;
      }
    }

    // УРОВЕНЬ 3: Полное сканирование только при включённом пользователем режиме обучения
    if (!learningMode) return;
    if (ignoredPatterns.includes(urlPattern)) return;

    const candidates = findCandidates(data);
    if (candidates.length > 0) {
      sendToContent("LEARNING_CANDIDATES", {
        url,
        urlPattern,
        candidates: candidates.slice(0, 5)
      });
    }
  }

  const originalFetch = window.fetch;
  window.fetch = async function(...args) {
    const req = args[0];
    const init = args[1] || {};
    const method = (init.method || (req && req.method) || "GET").toUpperCase();
    const url = typeof req === "string" ? req : (req && req.url) || "";

    const response = await originalFetch.apply(this, args);
    try {
      if (response.ok && method === "POST" && isRelevantPostUrl(url)) {
        response.clone().json().then((data) => handleResponse(url, method, data)).catch(() => {});
      }
    } catch (e) {}
    return response;
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    this.__spMethod = (method || "GET").toUpperCase();
    this.__spUrl = url || "";
    return originalOpen.apply(this, [method, url, ...rest]);
  };

  function readJson(xhr) {
    if (xhr.responseType === "json") return xhr.response;
    if (xhr.responseType === "" || xhr.responseType === "text") {
      return xhr.responseText ? JSON.parse(xhr.responseText) : null;
    }
    return null;
  }

  XMLHttpRequest.prototype.send = function(...args) {
    this.addEventListener("load", function() {
      try {
        const finalUrl = this.responseURL || this.__spUrl || "";
        if (this.status >= 200 && this.status < 300 && this.__spMethod === "POST" && isRelevantPostUrl(finalUrl)) {
          handleResponse(finalUrl, this.__spMethod, readJson(this));
        }
      } catch (e) {}
    });
    return originalSend.apply(this, args);
  };
})();
