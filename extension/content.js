// ============================================================
// content.js - Content Script (изолированный мир)
// ============================================================

window.__SP_CLEANUP__?.();

let alertAudio = null;
let audioUnlocked = false;

function initAlertAudio() {
  if (alertAudio) return;
  try {
    alertAudio = new Audio(chrome.runtime.getURL("alert.wav"));
    alertAudio.volume = 1.0;
    alertAudio.preload = "auto";
  } catch {}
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
  } catch {}
}

function pushConfigToPage() {
  try {
    chrome.storage.local.get(["learnedRules", "ignoredUrlPatterns", "learningMode"], (res) => {
      window.postMessage({
        source: "StickerPrint_Config",
        type: "RULES_UPDATED",
        rules: res.learnedRules || [],
        ignored: res.ignoredUrlPatterns || [],
        learningMode: Boolean(res.learningMode)
      }, "*");
    });
  } catch {
    window.__SP_CLEANUP__?.();
  }
}

function onStorageChanged(changes, area) {
  if (area !== "local") return;

  if (changes.learnedRules || changes.ignoredUrlPatterns || changes.learningMode) {
    pushConfigToPage();
  }
  if (changes.pendingLearning?.newValue) {
    playAlertSound();
  }
  if (changes.pendingUpdate?.newValue?.available && !changes.pendingUpdate.newValue.dismissed) {
    playAlertSound();
  }
}

function onPageMessage(event) {
  if (event.source !== window || !event.data || event.data.source !== "StickerPrint") return;

  if (event.data.type === "REQUEST_RULES") {
    pushConfigToPage();
    return;
  }

  try {
    if (event.data.type === "PRINT_CELL") {
      chrome.runtime.sendMessage(
        { action: "printCell", cellNumber: event.data.cellNumber },
        () => { void chrome.runtime.lastError; }
      );
    } else if (event.data.type === "LEARNING_CANDIDATES") {
      chrome.runtime.sendMessage(
        {
          action: "learningCandidates",
          url: event.data.url,
          urlPattern: event.data.urlPattern,
          candidates: event.data.candidates
        },
        () => { void chrome.runtime.lastError; }
      );
    }
  } catch {
    window.__SP_CLEANUP__?.();
  }
}

pushConfigToPage();
try { chrome.storage.onChanged.addListener(onStorageChanged); } catch {}
window.addEventListener("message", onPageMessage);

window.__SP_CLEANUP__ = () => {
  window.removeEventListener("message", onPageMessage);
  window.removeEventListener("pointerdown", unlockAudio);
  window.removeEventListener("keydown", unlockAudio);
  try { chrome.storage.onChanged.removeListener(onStorageChanged); } catch {}
};
