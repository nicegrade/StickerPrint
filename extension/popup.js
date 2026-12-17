document.addEventListener("DOMContentLoaded", () => {
  const input        = document.getElementById("cellInput");
  const printButton  = document.getElementById("printButton");
  const cancelButton = document.getElementById("cancelButton");
  const serverBadge  = document.getElementById("serverBadge");
  const serverStatus = document.getElementById("serverStatus");
  const lastCell     = document.getElementById("lastCell");
  const statusMsg    = document.getElementById("statusMessage");
  const progressBar  = document.getElementById("progressBar");
  const progressFill = document.getElementById("progressBarFill");

  const learningCard   = document.getElementById("learningCard");
  const candidateValue = document.getElementById("candidateValue");
  const candidatePath  = document.getElementById("candidatePath");
  const btnLearnYes    = document.getElementById("btnLearnYes");
  const btnLearnNo     = document.getElementById("btnLearnNo");
  const learnModeBtn   = document.getElementById("learnModeBtn");
  const resetRulesBtn  = document.getElementById("resetRulesBtn");

  const updateCard       = document.getElementById("updateCard");
  const updateVersion    = document.getElementById("updateVersion");
  const btnUpdateInstall = document.getElementById("btnUpdateInstall");
  const btnUpdateDismiss = document.getElementById("btnUpdateDismiss");
  const checkUpdateBtn   = document.getElementById("checkUpdateBtn");

  const UPDATE_STATUS_URL = "http://127.0.0.1:3000/api/update/status";
  const UPDATE_IN_PROGRESS_KEY = "updateInProgress";
  const UPDATE_MAX_AGE_MS = 180000;
  const RELOAD_DELAY_MS = 2000;

  let statusTimeout = null;
  let resetConfirmTimeout = null;
  let isConfirmingReset = false;
  let isLearningMode = false;
  let savedRulesCount = 0;
  let pendingData = null;
  let pendingUpdateData = null;
  let candidateIndex = 0;
  let updatePollTimer = null;
  let updateProgressActive = false;
  let updateSawLaunching = false;
  let storedUpdateInProgress = false;
  let isInitialStatusCheck = true;

  function showStatus(message, type = "info", duration = 5000) {
    statusMsg.textContent = message;
    statusMsg.className = "status-message " + type;
    if (statusTimeout) clearTimeout(statusTimeout);
    if (duration > 0) {
      statusTimeout = setTimeout(() => {
        statusMsg.className = "status-message";
        statusMsg.textContent = "";
      }, duration);
    }
  }

  function hideStatus() {
    statusMsg.className = "status-message";
    statusMsg.textContent = "";
    if (statusTimeout) clearTimeout(statusTimeout);
  }

  function formatMegabytes(bytes) {
    const mb = (Number(bytes) || 0) / (1024 * 1024);
    return mb.toFixed(1);
  }

  function stopUpdatePolling(resetBar = false) {
    if (updatePollTimer) {
      clearInterval(updatePollTimer);
      updatePollTimer = null;
    }
    if (resetBar && updateProgressActive) {
      updateProgressActive = false;
      progressBar.className = "progress-bar";
      progressFill.style.width = "0%";
    }
  }

  function renderUpdateStatus(data, silentError = false) {
    if (!data || !data.state || data.state === "idle") {
      if (updateSawLaunching || storedUpdateInProgress) {
        updateSawLaunching = false;
        storedUpdateInProgress = false;
        stopUpdatePolling(true);
        showStatus("Установка завершена — перезапускаем расширение...", "success", 0);
        chrome.storage.local.remove(["pendingUpdate", UPDATE_IN_PROGRESS_KEY], () => {
          setTimeout(() => {
            chrome.runtime.reload();
          }, RELOAD_DELAY_MS);
        });
        return false;
      }
      btnUpdateInstall.disabled = false;
      stopUpdatePolling(true);
      return false;
    }

    if (data.state === "downloading") {
      updateProgressActive = true;
      btnUpdateInstall.disabled = true;
      progressBar.className = "progress-bar active";
      const downloaded = Number(data.downloaded) || 0;
      const total = Number(data.total) || 0;
      const percent = total > 0
        ? Math.min(100, Math.max(0, Math.round(Number(data.percent) || (downloaded * 100) / total)))
        : 0;
      progressFill.style.width = percent + "%";
      if (total > 0) {
        showStatus(
          `Загрузка обновления: ${formatMegabytes(downloaded)} / ${formatMegabytes(total)} МБ (${percent}%)`,
          "info",
          0
        );
      } else {
        showStatus(`Загрузка обновления: ${formatMegabytes(downloaded)} МБ...`, "info", 0);
      }
      return true;
    }

    if (data.state === "verifying") {
      updateProgressActive = true;
      btnUpdateInstall.disabled = true;
      progressBar.className = "progress-bar active";
      progressFill.style.width = "100%";
      showStatus("Проверка целостности файла...", "info", 0);
      return true;
    }

    if (data.state === "launching") {
      updateSawLaunching = true;
      updateProgressActive = true;
      btnUpdateInstall.disabled = true;
      progressBar.className = "progress-bar active";
      progressFill.style.width = "100%";
      showStatus("Установка обновления...", "info", 0);
      return true;
    }

    if (data.state === "error") {
      updateSawLaunching = false;
      storedUpdateInProgress = false;
      btnUpdateInstall.disabled = false;
      chrome.storage.local.remove(UPDATE_IN_PROGRESS_KEY);
      stopUpdatePolling(true);
      if (!silentError) {
        showStatus("⚠️ " + (data.error || "Ошибка загрузки обновления"), "warning", 7000);
      }
      return false;
    }

    return false;
  }

  async function pollUpdateStatusOnce() {
    const silent = isInitialStatusCheck;
    isInitialStatusCheck = false;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const resp = await fetch(UPDATE_STATUS_URL, {
        method: "GET",
        cache: "no-store",
        signal: controller.signal
      });
      clearTimeout(timer);
      if (!resp.ok) return false;
      const data = await resp.json();
      const shouldContinue = renderUpdateStatus(data, silent);
      if (!shouldContinue) {
        stopUpdatePolling(false);
      }
      return shouldContinue;
    } catch {
      clearTimeout(timer);
      if (storedUpdateInProgress || updateSawLaunching) {
        updateSawLaunching = true;
        updateProgressActive = true;
        btnUpdateInstall.disabled = true;
        progressBar.className = "progress-bar active";
        progressFill.style.width = "100%";
        showStatus("Перезапуск сервера и установка обновления...", "info", 0);
        return true;
      }
      return false;
    }
  }

  function startUpdatePolling(fromUserClick = false) {
    if (fromUserClick) {
      isInitialStatusCheck = false;
    }
    if (updatePollTimer) return;
    pollUpdateStatusOnce().then((active) => {
      if (active && !updatePollTimer) {
        updatePollTimer = setInterval(() => {
          pollUpdateStatusOnce();
        }, 1000);
      }
    });
  }

  function renderLearningModeButton(enabled) {
    isLearningMode = Boolean(enabled);
    if (isLearningMode) {
      learnModeBtn.classList.add("learning-active");
      learnModeBtn.textContent = "Обучение: ВКЛ";
    } else {
      learnModeBtn.classList.remove("learning-active");
      learnModeBtn.textContent = "Обучить печати";
    }
  }

  function resetConfirmState() {
    isConfirmingReset = false;
    if (resetConfirmTimeout) {
      clearTimeout(resetConfirmTimeout);
      resetConfirmTimeout = null;
    }
    resetRulesBtn.classList.remove("confirming");
    resetRulesBtn.textContent = `Сброс (${savedRulesCount}/3)`;
  }

  async function checkServer() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    try {
      const resp = await fetch("http://127.0.0.1:3000/", {
        method: "GET",
        cache: "no-store",
        signal: controller.signal
      });
      clearTimeout(timer);
      if (!resp.ok) throw new Error("bad status");
      serverStatus.textContent = "online";
      serverBadge.className = "pill online";
      return true;
    } catch {
      clearTimeout(timer);
      serverStatus.textContent = "offline";
      serverBadge.className = "pill offline";
      return false;
    }
  }

  function renderUpdateCard(update) {
    if (update && update.available && !update.dismissed) {
      pendingUpdateData = update;
      updateVersion.textContent = `v${update.version}`;
      updateCard.classList.add("active");
    } else {
      pendingUpdateData = null;
      updateCard.classList.remove("active");
    }
  }

  function loadStorageState() {
    chrome.storage.local.get(
      ["lastPrintedCell", "pendingLearning", "learnedRules", "pendingUpdate", "learningMode", UPDATE_IN_PROGRESS_KEY],
      (res) => {
        if (res.lastPrintedCell) {
          lastCell.textContent = res.lastPrintedCell;
        }
        savedRulesCount = Array.isArray(res.learnedRules) ? res.learnedRules.length : 0;
        if (!isConfirmingReset) {
          resetRulesBtn.textContent = `Сброс (${savedRulesCount}/3)`;
        }

        renderLearningModeButton(res.learningMode);
        renderUpdateCard(res.pendingUpdate);

        const inProgress = res[UPDATE_IN_PROGRESS_KEY];
        if (inProgress && Date.now() - inProgress.startedAt < UPDATE_MAX_AGE_MS) {
          storedUpdateInProgress = true;
          updateProgressActive = true;
          btnUpdateInstall.disabled = true;
          progressBar.className = "progress-bar active";
          progressFill.style.width = "100%";
          showStatus("Идёт установка обновления...", "info", 0);
          startUpdatePolling(true);
        } else if (inProgress) {
          chrome.storage.local.remove(UPDATE_IN_PROGRESS_KEY);
        }

        if (res.pendingLearning && Array.isArray(res.pendingLearning.candidates) && res.pendingLearning.candidates.length > 0) {
          pendingData = res.pendingLearning;
          candidateIndex = 0;
          renderCandidate();
        } else {
          learningCard.classList.remove("active");
          if (res.learningMode && !storedUpdateInProgress) {
            showStatus("Режим обучения активен — отсканируйте или примите товар в Ozon", "info", 0);
          }
        }
      }
    );
  }

  function renderCandidate() {
    if (!pendingData || candidateIndex >= pendingData.candidates.length) {
      learningCard.classList.remove("active");
      chrome.runtime.sendMessage({
        action: "dismissLearning",
        urlPattern: pendingData ? pendingData.urlPattern : null
      });
      pendingData = null;
      showStatus("Подходящих полей больше не найдено — повторите действие на странице", "warning", 5000);
      return;
    }

    const cand = pendingData.candidates[candidateIndex];
    learningCard.classList.add("active");
    candidateValue.textContent = cand.value;
    candidatePath.textContent = cand.jsonPath.join(" → ");
  }

  learnModeBtn.addEventListener("click", () => {
    const nextState = !isLearningMode;
    chrome.runtime.sendMessage({ action: "setLearningMode", enabled: nextState }, (res) => {
      const enabled = res ? res.enabled : nextState;
      renderLearningModeButton(enabled);
      if (enabled) {
        showStatus("Режим обучения включён — выполните нужное действие на странице Ozon", "info", 0);
      } else {
        learningCard.classList.remove("active");
        pendingData = null;
        showStatus("Режим обучения выключен", "info", 3000);
      }
    });
  });

  btnLearnYes.addEventListener("click", () => {
    if (!pendingData || !pendingData.candidates[candidateIndex]) return;
    const cand = pendingData.candidates[candidateIndex];

    chrome.runtime.sendMessage({
      action: "confirmLearningRule",
      urlPattern: pendingData.urlPattern,
      jsonPath: cand.jsonPath,
      cellNumber: cand.value
    }, () => {
      learningCard.classList.remove("active");
      pendingData = null;
      renderLearningModeButton(false);
      showStatus(`✅ Правило сохранено! Печатаем: ${cand.value}`, "success", 5000);
      loadStorageState();
    });
  });

  btnLearnNo.addEventListener("click", () => {
    candidateIndex++;
    renderCandidate();
  });

  btnUpdateInstall.addEventListener("click", () => {
    btnUpdateInstall.disabled = true;
    updateSawLaunching = false;
    storedUpdateInProgress = true;
    showStatus("Запуск загрузки обновления...", "info", 0);
    chrome.runtime.sendMessage({ action: "installUpdate" }, (res) => {
      if (res && res.ok) {
        startUpdatePolling(true);
      } else if (pendingUpdateData && pendingUpdateData.htmlUrl) {
        storedUpdateInProgress = false;
        btnUpdateInstall.disabled = false;
        showStatus((res && res.error ? res.error + ". " : "") + "Открываем страницу релиза...", "warning", 6000);
        chrome.tabs.create({ url: pendingUpdateData.htmlUrl });
      } else {
        storedUpdateInProgress = false;
        btnUpdateInstall.disabled = false;
        showStatus((res && res.error) || "Не удалось запустить обновление", "warning", 6000);
      }
    });
  });

  btnUpdateDismiss.addEventListener("click", () => {
    chrome.runtime.sendMessage({ action: "dismissUpdate" }, () => {
      updateCard.classList.remove("active");
      pendingUpdateData = null;
    });
  });

  checkUpdateBtn.addEventListener("click", () => {
    checkUpdateBtn.disabled = true;
    checkUpdateBtn.textContent = "Проверяем...";
    chrome.runtime.sendMessage({ action: "checkForUpdates" }, (res) => {
      checkUpdateBtn.disabled = false;
      checkUpdateBtn.textContent = "Обновления";
      if (!res || !res.ok) {
        showStatus("⚠️ " + ((res && res.error) || "Ошибка проверки обновлений"), "warning", 5000);
        return;
      }
      if (res.available) {
        renderUpdateCard(res);
        showStatus(`Доступна версия v${res.version}`, "info", 5000);
      } else {
        renderUpdateCard(null);
        showStatus(`Установлена актуальная версия (v${res.currentVersion})`, "success", 4000);
      }
    });
  });

  resetRulesBtn.addEventListener("click", () => {
    if (!isConfirmingReset) {
      isConfirmingReset = true;
      resetRulesBtn.classList.add("confirming");
      resetRulesBtn.textContent = "Точно удалить?";
      resetConfirmTimeout = setTimeout(resetConfirmState, 3500);
      return;
    }

    resetConfirmState();
    chrome.runtime.sendMessage({ action: "resetLearnedRules" }, () => {
      learningCard.classList.remove("active");
      pendingData = null;
      renderLearningModeButton(false);
      showStatus("🗑️ Сохранённые правила сброшены", "info", 4000);
      loadStorageState();
    });
  });

  const MAX_CELLS = 1000;
  function parseCellRange(text) {
    const cells = [];
    const normalized = text.replace(/[‐-―−]/g, "-");
    const parts = normalized.split(",").map((p) => p.trim()).filter(Boolean);

    for (const part of parts) {
      const m = part.match(/^(\p{L}*)(\d+)\s*-\s*(\p{L}*)(\d+)$/u);
      if (m) {
        const prefixA = m[1];
        const prefixB = m[3];
        if (prefixB && prefixA.toLowerCase() !== prefixB.toLowerCase()) {
          return { cells: [], error: `Разные литеры в диапазоне «${part}»` };
        }
        const prefix = prefixA;
        const start = parseInt(m[2], 10);
        const end = parseInt(m[4], 10);
        const width = m[2].length;
        const useLeadingZeros = m[2].startsWith("0") && width > 1;
        const step = start <= end ? 1 : -1;

        for (let i = start; step > 0 ? i <= end : i >= end; i += step) {
          const num = useLeadingZeros ? String(i).padStart(width, "0") : String(i);
          cells.push(prefix + num);
          if (cells.length > MAX_CELLS) {
            return { cells: [], error: `Слишком много ячеек (максимум ${MAX_CELLS})` };
          }
        }
      } else {
        cells.push(part);
      }
    }
    return { cells, error: null };
  }

  function renderRangeState(state) {
    if (!state || !state.running) {
      printButton.disabled = false;
      printButton.textContent = "Напечатать";
      cancelButton.style.display = "none";
      input.disabled = false;
      if (!updateProgressActive) {
        progressBar.className = "progress-bar";
        progressFill.style.width = "0%";
      }
      return;
    }

    printButton.disabled = true;
    printButton.textContent = `⏳ ${state.processedCount}/${state.total}`;
    cancelButton.style.display = "block";
    input.disabled = true;

    progressBar.className = "progress-bar active";
    const percent = state.total ? Math.round((state.processedCount / state.total) * 100) : 0;
    progressFill.style.width = percent + "%";

    if (state.currentCell) {
      showStatus(`Печать ячейки ${state.currentCell} (${state.processedCount + 1} из ${state.total})`, "info", 0);
      lastCell.textContent = state.currentCell;
    }
  }

  function renderCompletion(state, cancelled) {
    printButton.disabled = false;
    printButton.textContent = "Напечатать";
    cancelButton.style.display = "none";
    input.disabled = false;
    input.focus();

    progressFill.style.width = "100%";
    setTimeout(() => {
      if (!updateProgressActive) {
        progressBar.className = "progress-bar";
        progressFill.style.width = "0%";
      }
    }, 800);

    if (cancelled) {
      showStatus(`⏹️ Отменено. Напечатано ${state.successCount} из ${state.total}`, "warning", 6000);
    } else if (state.failCount === 0) {
      showStatus(`✅ Напечатано ${state.successCount} из ${state.total} ячеек`, "success", 6000);
    } else {
      showStatus(`⚠️ Успешно: ${state.successCount}, ошибок: ${state.failCount} (${state.failedCells.join(", ")})`, "warning", 8000);
    }
    loadStorageState();
  }

  async function startPrint(text) {
    const { cells, error } = parseCellRange(text.trim());
    if (error) {
      showStatus("⚠️ " + error, "warning", 5000);
      return;
    }
    if (!cells.length) {
      showStatus("⚠️ Введите номер ячейки или диапазон!", "warning", 3000);
      return;
    }

    const online = await checkServer();
    if (!online) {
      showStatus("⚠️ Сервер печати недоступен — значения не отправлены", "warning", 5000);
      return;
    }

    input.value = "";
    chrome.runtime.sendMessage({ action: "startRangePrint", cells }, () => { void chrome.runtime.lastError; });
  }

  function cancelPrint() {
    chrome.runtime.sendMessage({ action: "cancelRangePrint" }, () => { void chrome.runtime.lastError; });
    showStatus("⏹️ Останавливаем после текущей ячейки...", "warning", 0);
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message.action === "rangePrintUpdate") renderRangeState(message.state);
    else if (message.action === "rangePrintComplete") renderCompletion(message.state, message.cancelled);
  });

  printButton.addEventListener("click", () => startPrint(input.value));
  input.addEventListener("keydown", (event) => { if (event.key === "Enter") startPrint(input.value); });
  input.addEventListener("focus", hideStatus);
  cancelButton.addEventListener("click", cancelPrint);

  checkServer();
  loadStorageState();
  startUpdatePolling(false);
  setInterval(checkServer, 10000);

  chrome.runtime.sendMessage({ action: "getRangePrintState" }, (state) => {
    void chrome.runtime.lastError;
    if (state) renderRangeState(state);
  });
});
