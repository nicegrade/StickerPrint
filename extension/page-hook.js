(function() {
  function sendCell(cellNumber, allowDuplicate) {
    if (!cellNumber) return;
    window.postMessage({
      source: "StickerPrint",
      type: "PRINT_CELL",
      cellNumber: cellNumber,
      allowDuplicate: !!allowDuplicate
    }, "*");
  }

  function shelfToCell(raw) {
    if (typeof raw !== "string") return null;
    const m = raw.match(/Полка\s*[-\u2010-\u2015\u2212]?\s*(\d+)/i);
    return m ? "П" + m[1] : null;
  }

  function handleResponse(url, data) {
    if (!data) return;

    // 1. Приемка (обновленная структура ответа)
    if (url.includes("/p-api/inbound/ReceiveByScan")) {
      const articles = data.article && data.article.articles;
      if (Array.isArray(articles) && articles.length > 0) {
        const address = articles[0].article && articles[0].article.position && articles[0].article.position.address;
        if (address) {
          sendCell(address, false);
        }
      }
      return;
    }

    // 2. Размещение на Озон-полку (как есть)
    if (url.includes("/MicroFFTransferApi/TransferByBarcodeArticle")) {
      const cell = shelfToCell(data.transferSuccess && data.transferSuccess.cell);
      if (cell) sendCell(cell, true);
      return;
    }

    // 3. Размещение на Озон-полку (переупакованные)
    if (url.includes("/p-api/wms-selector/MicroFFTransferApi/TransferPackingArticle")) {
      const cell = shelfToCell(data.success && data.success.cell);
      if (cell) sendCell(cell, true);
    }
  }

  // Перехват fetch
  const originalFetch = window.fetch;
  window.fetch = async function(...args) {
    const response = await originalFetch.apply(this, args);
    try {
      const url = typeof args[0] === "string" ? args[0] : (args[0] && args[0].url) || "";
      if (
        url.includes("/p-api/inbound/ReceiveByScan") ||
        url.includes("/MicroFFTransferApi/TransferByBarcodeArticle") ||
        url.includes("/p-api/wms-selector/MicroFFTransferApi/TransferPackingArticle")
      ) {
        response.clone().json().then(data => handleResponse(url, data)).catch(() => {});
      }
    } catch (e) {}
    return response;
  };

  // Перехват XHR
  const originalSend = XMLHttpRequest.prototype.send;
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
        handleResponse(this.responseURL || "", readJson(this));
      } catch (e) {}
    });
    return originalSend.apply(this, args);
  };
})();
