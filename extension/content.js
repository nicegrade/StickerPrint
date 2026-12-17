// ============================================================
// content.js - Content Script (изолированный мир)
// ============================================================

if (typeof window.__SP_CLEANUP__ === "function") {
  try { window.__SP_CLEANUP__(); } catch (e) {}
}

let alertAudio = null;
let audioUnlocked = false;

function initAlertAudio() {
  if (alertAudio) return;
  try {
    const soundUrl = chrome.runtime.getURL("alert.wav");
    alertAudio = new Audio(soundUrl);
    alertAudio.volume = 1.0;
    alertAudio.preload = "auto";
  } catch (e) {}
}

function unlockAudio() {
  if (audioUnlocked) return;
  initAlertAudio();
  if (!alertAudio) return;

  const origVol = alertAudio.volume;
  alertAudio.volume = 0;
  alertAudio.play().then(() => {
    alertAudio.pause();
    alertAudio.currentTime = 0;
    alertAudio.volume = origVol;
    audioUnlocked = true;
    window.removeEventListener("pointerdown", unlockAudio);
    window.removeEventListener("keydown", unlockAudio);
  }).catch(() => {
    alertAudio.volume = origVol;
  });
}

window.addEventListener("pointerdown", unlockAudio, { passive: true });
window.addEventListener("keydown", unlockAudio, { passive: true });

function playAlertSound() {
  initAlertAudio();
  if (!alertAudio) return;
  try {
    alertAudio.currentTime = 0;
    alertAudio.play().catch(() => {});
  } catch (e) {}
}

function pushConfigToPage() {
  try {
    if (
      typeof chrome === "undefined" ||
      !chrome.runtime ||
      !chrome.runtime.id ||
      !chrome.storage ||
      !chrome.storage.local
    ) {
      return;
    }
    chrome.storage.local.get(["learnedRules", "ignoredUrlPatterns", "learningMode"], (res) => {
      try {
        window.postMessage({
          source: "StickerPrint_Config",
          type: "RULES_UPDATED",
          rules: res.learnedRules || [],
          ignored: res.ignoredUrlPatterns || [],
          learningMode: Boolean(res.learningMode)
        }, "*");
      } catch (e) {}
    });
  } catch (e) {
    if (typeof window.__SP_CLEANUP__ === "function") {
      try { window.__SP_CLEANUP__(); } catch {}
    }
  }
}

function safeSendMessage(payload) {
  try {
    if (
      typeof chrome === "undefined" ||
      !chrome.runtime ||
      !chrome.runtime.id ||
      !chrome.runtime.sendMessage
    ) {
      if (typeof window.__SP_CLEANUP__ === "function") {
        try { window.__SP_CLEANUP__(); } catch {}
      }
      return;
    }
    chrome.runtime.sendMessage(payload).catch(() => {});
  } catch (e) {
    if (typeof window.__SP_CLEANUP__ === "function") {
      try { window.__SP_CLEANUP__(); } catch {}
    }
  }
}

function onStorageChanged(changes, area) {
  if (area !== "local") return;

  if (changes.learnedRules || changes.ignoredUrlPatterns || changes.learningMode) {
    pushConfigToPage();
  }
  if (changes.pendingLearning && changes.pendingLearning.newValue) {
    playAlertSound();
  }
  if (
    changes.pendingUpdate &&
    changes.pendingUpdate.newValue &&
    changes.pendingUpdate.newValue.available &&
    !changes.pendingUpdate.newValue.dismissed
  ) {
    playAlertSound();
  }
}

function onPageMessage(event) {
  if (event.source !== window || !event.data || event.data.source !== "StickerPrint") return;

  if (event.data.type === "REQUEST_RULES") {
    pushConfigToPage();
    return;
  }

  if (event.data.type === "PRINT_CELL") {
    safeSendMessage({
      action: "printCell",
      cellNumber: event.data.cellNumber
    });
  } else if (event.data.type === "LEARNING_CANDIDATES") {
    safeSendMessage({
      action: "learningCandidates",
      url: event.data.url,
      urlPattern: event.data.urlPattern,
      candidates: event.data.candidates
    });
  }
}

pushConfigToPage();
try {
  if (chrome && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(onStorageChanged);
  }
} catch (e) {}
window.addEventListener("message", onPageMessage);

window.__SP_CLEANUP__ = () => {
  window.removeEventListener("message", onPageMessage);
  window.removeEventListener("pointerdown", unlockAudio);
  window.removeEventListener("keydown", unlockAudio);
  try {
    if (chrome && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.removeListener(onStorageChanged);
    }
  } catch (e) {}
};
