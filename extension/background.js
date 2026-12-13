// ============================================================
// background.js - Service Worker (v6.0)
// ============================================================

const PRINT_SERVER = "http://127.0.0.1:3000/print";
const UPDATE_SERVER = "http://127.0.0.1:3000/api/update";
const GITHUB_LATEST_API = "https://api.github.com/repos/nicegrade/StickerPrint/releases/latest";

const RANGE_STATE_KEY = "rangePrintState";
const RANGE_DELAY_MS = 350;
const WATCHDOG_ALARM = "rangePrintWatchdog";
const UPDATE_ALARM = "checkUpdatesDaily";
const UPDATE_INTERVAL_MINUTES = 1440;

let cachedLastCell = null;
let autoPrintQueue = [];
let isProcessingAutoQueue = false;

chrome.storage.local.get(["lastPrintedCell", "pendingLearning", "pendingUpdate"], (res) => {
  if (res.lastPrintedCell) cachedLastCell = res.lastPrintedCell;
  updateBadge(res.pendingLearning, res.pendingUpdate);
  ensureUpdateAlarm();
});

chrome.runtime.onInstalled.addListener(() => {
  ensureUpdateAlarm();
  checkForUpdates(false);
});

chrome.runtime.onStartup.addListener(() => {
  ensureUpdateAlarm();
});

function ensureUpdateAlarm() {
  chrome.alarms.get(UPDATE_ALARM, (alarm) => {
    if (!alarm) {
      chrome.alarms.create(UPDATE_ALARM, {
        delayInMinutes: 1,
        periodInMinutes: UPDATE_INTERVAL_MINUTES
      });
    }
  });
}

function hasActiveLearning(pendingLearning) {
  return Boolean(
    pendingLearning &&
    Array.isArray(pendingLearning.candidates) &&
    pendingLearning.candidates.length > 0
  );
}

function hasActiveUpdate(pendingUpdate) {
  return Boolean(pendingUpdate && pendingUpdate.available && !pendingUpdate.dismissed);
}

function updateBadge(pendingLearning, pendingUpdate) {
  if (hasActiveLearning(pendingLearning) || hasActiveUpdate(pendingUpdate)) {
    chrome.action.setBadgeText({ text: "!" });
    chrome.action.setBadgeBackgroundColor({ color: "#D93025" });
  } else {
    chrome.action.setBadgeText({ text: "" });
  }
}

function syncBadgeFromStorage() {
  chrome.storage.local.get(["pendingLearning", "pendingUpdate"], (res) => {
    updateBadge(res.pendingLearning, res.pendingUpdate);
  });
}

function normalizeVersion(tag) {
  return String(tag || "")
    .trim()
    .replace(/^v/i, "")
    .replace(/-.*$/, "");
}

function compareVersions(a, b) {
  const pa = normalizeVersion(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = normalizeVersion(b).split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

async function checkForUpdates(manual = false) {
  const currentVersion = chrome.runtime.getManifest().version;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 7000);

  try {
    const resp = await fetch(GITHUB_LATEST_API, {
      method: "GET",
      headers: { "Accept": "application/vnd.github+json" },
      cache: "no-store",
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    if (!resp.ok) {
      return { ok: false, error: `GitHub HTTP ${resp.status}` };
    }

    const release = await resp.json();
    const latestTag = release.tag_name || "";
    const latestVersion = normalizeVersion(latestTag);
    const isNewer = Boolean(latestVersion) && compareVersions(latestVersion, currentVersion) > 0;

    const stored = await chrome.storage.local.get(["pendingUpdate"]);
    const prev = stored.pendingUpdate || null;

    if (!isNewer) {
      await chrome.storage.local.set({
        pendingUpdate: {
          available: false,
          currentVersion,
          version: latestVersion || currentVersion,
          checkedAt: Date.now(),
          dismissed: false
        }
      });
      syncBadgeFromStorage();
      return { ok: true, available: false, currentVersion, version: latestVersion || currentVersion };
    }

    const asset = Array.isArray(release.assets)
      ? release.assets.find((a) => a && a.name === "StickerPrint_Setup.exe")
      : null;

    const dismissed = !manual && Boolean(prev && prev.version === latestVersion && prev.dismissed);
    const pendingUpdate = {
      available: true,
      currentVersion,
      version: latestVersion,
      tagName: latestTag,
      htmlUrl: release.html_url || "https://github.com/nicegrade/StickerPrint/releases/latest",
      downloadUrl: asset ? asset.browser_download_url : "",
      checkedAt: Date.now(),
      dismissed
    };

    await chrome.storage.local.set({ pendingUpdate });
    syncBadgeFromStorage();
    return { ok: true, ...pendingUpdate };
  } catch (e) {
    clearTimeout(timeoutId);
    return { ok: false, error: e && e.name === "AbortError" ? "Таймаут запроса" : "Нет связи с GitHub" };
  }
}

async function dismissUpdateNotice() {
  const stored = await chrome.storage.local.get(["pendingUpdate"]);
  if (stored.pendingUpdate) {
    await chrome.storage.local.set({
      pendingUpdate: { ...stored.pendingUpdate, dismissed: true }
    });
  }
  syncBadgeFromStorage();
}

async function installUpdateViaServer() {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetch(UPDATE_SERVER, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
      signal: controller.signal
    });
    clearTimeout(timeoutId);
    let data = {};
    try { data = await resp.json(); } catch {}
    if (!resp.ok || (data.status !== "success" && data.status !== "started")) {
      return { ok: false, error: data.message || `Ошибка сервера (${resp.status})` };
    }
    return { ok: true, status: data.status, message: data.message || "Загружаем обновление..." };
  } catch {
    clearTimeout(timeoutId);
    return { ok: false, error: "Сервер печати недоступен" };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.action) return;

  switch (message.action) {
    case "printCell":
      enqueueAutoPrint(message.cellNumber);
      return;

    case "learningCandidates":
      handleLearningCandidates(message);
      return;

    case "confirmLearningRule":
      confirmLearningRule(message.urlPattern, message.jsonPath, message.cellNumber)
        .then(() => sendResponse({ ok: true }));
      return true;

    case "dismissLearning":
      dismissAndIgnorePattern(message.urlPattern)
        .then(() => sendResponse({ ok: true }));
      return true;

    case "resetLearnedRules":
      chrome.storage.local.remove(["learnedRules", "ignoredUrlPatterns", "pendingLearning"], () => {
        syncBadgeFromStorage();
        sendResponse({ ok: true });
      });
      return true;

    case "checkForUpdates":
      checkForUpdates(true).then(sendResponse);
      return true;

    case "dismissUpdate":
      dismissUpdateNotice().then(() => sendResponse({ ok: true }));
      return true;

    case "installUpdate":
      installUpdateViaServer().then(sendResponse);
      return true;

    case "startRangePrint":
      startRangePrint(message.cells);
      sendResponse({ ok: true });
      return;

    case "cancelRangePrint":
      cancelRangePrint();
      sendResponse({ ok: true });
      return;

    case "getRangePrintState":
      getRangeState().then(sendResponse);
      return true;
  }
});

// ============================================================
// Ускоренная FIFO-очередь автопечати
// ============================================================
function enqueueAutoPrint(cell) {
  if (!cell) return;
  const cleanCell = String(cell).trim();
  if (!cleanCell) return;

  if (cachedLastCell === cleanCell) return;
  cachedLastCell = cleanCell;

  autoPrintQueue.push(cleanCell);
  processAutoQueue();
}

async function processAutoQueue() {
  if (isProcessingAutoQueue) return;
  isProcessingAutoQueue = true;

  while (autoPrintQueue.length > 0) {
    const cell = autoPrintQueue.shift();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 1500);

    try {
      const response = await fetch(PRINT_SERVER, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cellNumber: cell }),
        signal: controller.signal
      });
      clearTimeout(timeoutId);

      if (response.ok) {
        chrome.storage.local.set({
          lastPrintedCell: cell,
          lastPrintTime: new Date().toLocaleTimeString()
        });
      }
    } catch {
      clearTimeout(timeoutId);
    }
  }

  isProcessingAutoQueue = false;
}

// ============================================================
// Логика самообучения (Human-in-the-Loop) + Чёрный список
// ============================================================
function handleLearningCandidates(payload) {
  if (!payload.candidates || payload.candidates.length === 0) return;

  chrome.storage.local.get(["pendingLearning", "ignoredUrlPatterns", "pendingUpdate"], (res) => {
    const ignored = Array.isArray(res.ignoredUrlPatterns) ? res.ignoredUrlPatterns : [];
    if (payload.urlPattern && ignored.includes(payload.urlPattern)) return;

    const existing = res.pendingLearning;
    const newTopScore = payload.candidates[0]?.score || 0;

    if (existing && existing.candidates && existing.candidates.length > 0) {
      const oldTopScore = existing.candidates[0]?.score || 0;
      if (oldTopScore >= 150 && newTopScore < 150) return;
    }

    const pending = {
      url: payload.url,
      urlPattern: payload.urlPattern,
      candidates: payload.candidates,
      createdAt: Date.now()
    };

    chrome.storage.local.set({ pendingLearning: pending }, () => {
      updateBadge(pending, res.pendingUpdate);
    });
  });
}

async function dismissAndIgnorePattern(urlPattern) {
  const res = await chrome.storage.local.get(["ignoredUrlPatterns"]);
  let ignored = Array.isArray(res.ignoredUrlPatterns) ? res.ignoredUrlPatterns : [];

  if (urlPattern && !ignored.includes(urlPattern)) {
    ignored.unshift(urlPattern);
    if (ignored.length > 20) ignored = ignored.slice(0, 20);
  }

  await chrome.storage.local.set({ ignoredUrlPatterns: ignored });
  await chrome.storage.local.remove("pendingLearning");
  syncBadgeFromStorage();
}

async function confirmLearningRule(urlPattern, jsonPath, cellNumber) {
  const res = await chrome.storage.local.get(["learnedRules", "ignoredUrlPatterns"]);
  let rules = Array.isArray(res.learnedRules) ? res.learnedRules : [];
  let ignored = Array.isArray(res.ignoredUrlPatterns) ? res.ignoredUrlPatterns : [];

  ignored = ignored.filter((p) => p !== urlPattern);

  rules = rules.filter((r) => !(r.urlPattern === urlPattern && JSON.stringify(r.jsonPath) === JSON.stringify(jsonPath)));
  rules.unshift({
    urlPattern,
    jsonPath,
    updatedAt: new Date().toISOString()
  });
  if (rules.length > 3) rules = rules.slice(0, 3);

  await chrome.storage.local.set({ learnedRules: rules, ignoredUrlPatterns: ignored });
  await chrome.storage.local.remove("pendingLearning");
  syncBadgeFromStorage();

  if (cellNumber) {
    cachedLastCell = null;
    enqueueAutoPrint(cellNumber);
  }
}

// ============================================================
// Серийная/ручная печать и расписание проверки обновлений
// ============================================================
resumeRangePrintIfNeeded();

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === WATCHDOG_ALARM) {
    resumeRangePrintIfNeeded();
  } else if (alarm.name === UPDATE_ALARM) {
    checkForUpdates(false);
  }
});

async function getRangeState() {
  const result = await chrome.storage.local.get([RANGE_STATE_KEY]);
  return result[RANGE_STATE_KEY] || null;
}

async function setRangeState(state) {
  await chrome.storage.local.set({ [RANGE_STATE_KEY]: state });
  chrome.runtime.sendMessage({ action: "rangePrintUpdate", state }, () => {
    void chrome.runtime.lastError;
  });
}

async function startRangePrint(cells) {
  const existing = await getRangeState();
  if (existing && existing.running) return;

  const state = {
    running: true,
    cancelRequested: false,
    cells,
    total: cells.length,
    processedCount: 0,
    successCount: 0,
    failCount: 0,
    failedCells: [],
    currentCell: null
  };

  await setRangeState(state);
  chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
  runRangeQueue();
}

async function cancelRangePrint() {
  const state = await getRangeState();
  if (!state || !state.running) return;
  state.cancelRequested = true;
  await setRangeState(state);
}

async function runRangeQueue() {
  let state = await getRangeState();
  if (!state || !state.running) return;

  for (let i = state.processedCount; i < state.cells.length; i++) {
    state = await getRangeState();
    if (!state || !state.running) return;
    if (state.cancelRequested) break;
    if (i < state.processedCount) continue;

    const cell = state.cells[i];
    state.currentCell = cell;
    await setRangeState(state);

    try {
      const response = await fetch(PRINT_SERVER, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cellNumber: cell })
      });

      let data = {};
      try { data = await response.json(); } catch {}

      if (response.ok && data.status === "success") {
        state.successCount++;
        cachedLastCell = cell;
        await chrome.storage.local.set({
          lastPrintedCell: cell,
          lastPrintTime: new Date().toLocaleTimeString()
        });
      } else {
        state.failCount++;
        state.failedCells.push(cell);
      }
    } catch {
      state.failCount++;
      state.failedCells.push(cell);
    }

    state.processedCount = i + 1;
    await setRangeState(state);

    if (i < state.cells.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, RANGE_DELAY_MS));
    }
  }

  state = await getRangeState();
  if (!state) return;

  const wasCancelled = state.cancelRequested;
  state.running = false;
  state.cancelRequested = false;
  state.currentCell = null;
  await setRangeState(state);
  chrome.alarms.clear(WATCHDOG_ALARM);

  chrome.runtime.sendMessage(
    { action: "rangePrintComplete", state, cancelled: wasCancelled },
    () => { void chrome.runtime.lastError; }
  );
}

async function resumeRangePrintIfNeeded() {
  const state = await getRangeState();
  if (state && state.running) {
    runRangeQueue();
  } else {
    chrome.alarms.clear(WATCHDOG_ALARM);
  }
}
