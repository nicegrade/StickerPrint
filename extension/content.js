// ============================================================
// content.js - Content Script (изолированный мир)
// ============================================================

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
  chrome.storage.local.get(["learnedRules", "ignoredUrlPatterns", "learningMode"], (res) => {
    window.postMessage({
      source: "StickerPrint_Config",
      type: "RULES_UPDATED",
      rules: res.learnedRules || [],
      ignored: res.ignoredUrlPatterns || [],
      learningMode: Boolean(res.learningMode)
    }, "*");
  });
}

// Передаём конфигурацию при загрузке и при любом изменении в storage
pushConfigToPage();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local") {
    if (changes.learnedRules || changes.ignoredUrlPatterns || changes.learningMode) {
      pushConfigToPage();
    }
    // Если появился новый кандидат на обучение (pendingLearning) — проигрываем alert.wav
    if (changes.pendingLearning && changes.pendingLearning.newValue) {
      playAlertSound();
    }
    // Если найдено активное обновление (available === true и не dismissed) — проигрываем alert.wav
    if (
      changes.pendingUpdate &&
      changes.pendingUpdate.newValue &&
      changes.pendingUpdate.newValue.available &&
      !changes.pendingUpdate.newValue.dismissed
    ) {
      playAlertSound();
    }
  }
});

window.addEventListener("message", (event) => {
  if (event.source !== window || !event.data || event.data.source !== "StickerPrint") return;

  if (event.data.type === "REQUEST_RULES") {
    pushConfigToPage();
    return;
  }

  if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
    console.warn("[StickerPrint] Контекст расширения обновлен. Обновите страницу (F5).");
    return;
  }

  if (event.data.type === "PRINT_CELL") {
    chrome.runtime.sendMessage({
      action: "printCell",
      cellNumber: event.data.cellNumber
    }).catch(() => {});
  } else if (event.data.type === "LEARNING_CANDIDATES") {
    chrome.runtime.sendMessage({
      action: "learningCandidates",
      url: event.data.url,
      urlPattern: event.data.urlPattern,
      candidates: event.data.candidates
    }).catch(() => {});
  }
});
