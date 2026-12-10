// ============================================================
// content.js - Content Script (изолированный мир)
// Перехватывает сообщения от page-hook и отправляет в background
// ============================================================

window.addEventListener("message", (event) => {
  if (event.source !== window) return;
  if (!event.data || event.data.source !== "StickerPrint") return;

  if (event.data.type === "PRINT_CELL") {
    // Проверяем, не потеряна ли связь с расширением после его обновления
    if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
      console.warn("[StickerPrint] Контекст расширения обновлен. Обновите страницу (F5) для продолжения печати.");
      return;
    }

    chrome.runtime.sendMessage({
      action: "printCell",
      cellNumber: event.data.cellNumber,
      allowDuplicate: !!event.data.allowDuplicate
    }).catch((err) => {
      console.warn("[StickerPrint] Ошибка отправки в background:", err);
    });
  }
});
