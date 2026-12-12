// ============================================================
// background.js - Service Worker (v6.0)
// ============================================================

const PRINT_SERVER = "http://127.0.0.1:3000/print";
const RANGE_STATE_KEY = "rangePrintState";
const RANGE_DELAY_MS = 350;
const WATCHDOG_ALARM = "rangePrintWatchdog";

let cachedLastCell = null;
let autoPrintQueue = [];
let isProcessingAutoQueue = false;

chrome.storage.local.get(["lastPrintedCell", "pendingLearning"], (res) => {
  if (res.lastPrintedCell) cachedLastCell = res.lastPrintedCell;
  updateBadge(res.pendingLearning);
});

function updateBadge(pendingLearning) {
  if (pendingLearning && Array.isArray(pendingLearning.candidates) && pendingLearning.candidates.length > 0) {
    chrome.action.setBadgeText({ text: "!" });
    chrome.action.setBadgeBackgroundColor({ color: "#D93025" });
  } else {
    chrome.action.setBadgeText({ text: "" });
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
        updateBadge(null);
        sendResponse({ ok: true });
      });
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

  chrome.storage.local.get(["pendingLearning", "ignoredUrlPatterns"], (res) => {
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
      updateBadge(pending);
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
  updateBadge(null);
}

async function confirmLearningRule(urlPattern, jsonPath, cellNumber) {
  const res = await chrome.storage.local.get(["learnedRules", "ignoredUrlPatterns"]);
  let rules = Array.isArray(res.learnedRules) ? res.learnedRules : [];
  let ignored = Array.isArray(res.ignoredUrlPatterns) ? res.ignoredUrlPatterns : [];

  // Если правило подтвердили — убираем его из чёрного списка, если оно там было
  ignored = ignored.filter(p => p !== urlPattern);

  rules = rules.filter(r => !(r.urlPattern === urlPattern && JSON.stringify(r.jsonPath) === JSON.stringify(jsonPath)));
  rules.unshift({
    urlPattern,
    jsonPath,
    updatedAt: new Date().toISOString()
  });
  if (rules.length > 3) rules = rules.slice(0, 3);

  await chrome.storage.local.set({ learnedRules: rules, ignoredUrlPatterns: ignored });
  await chrome.storage.local.remove("pendingLearning");
  updateBadge(null);

  if (cellNumber) {
    cachedLastCell = null;
    enqueueAutoPrint(cellNumber);
  }
}

// ============================================================
// Серийная/ручная печать из popup
// ============================================================
resumeRangePrintIfNeeded();

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === WATCHDOG_ALARM) {
    resumeRangePrintIfNeeded();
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
      await new Promise(resolve => setTimeout(resolve, RANGE_DELAY_MS));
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
