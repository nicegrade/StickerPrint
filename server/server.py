# ================================================================
# server.py - Сервер печати для StickerPrint (v2.1)
# Быстрая фоновая FIFO-очередь печати, веб-настройки и автообновление
# ================================================================

import os
import sys
import json
import queue
import threading
import webbrowser
import socket
import re
import hashlib
import tempfile
import subprocess
import urllib.request
from flask import Flask, request, jsonify, render_template_string
import win32print
import win32ui
import win32con
import pystray
from PIL import Image, ImageDraw

# ================================================================
# КОНСТАНТЫ
# ================================================================

SERVER_VERSION = "v2.1"
GITHUB_LATEST_API = "https://api.github.com/repos/nicegrade/StickerPrint/releases/latest"
SETUP_ASSET_NAME = "StickerPrint_Setup.exe"

DEFAULT_CONFIG = {
    "label_width_mm": 30,       # Ширина этикетки в мм
    "label_height_mm": 20,      # Высота этикетки в мм
    "dpi": 203,                 # DPI принтера (203 - стандарт)
    "max_font_size": 100,       # Максимальный размер шрифта
    "min_font_size": 4,         # Минимальный размер шрифта
    "margin_mm": 1.0,           # Внутренний отступ от краёв этикетки в мм
    "offset_x_mm": 0.0,         # Смещение печати по горизонтали в мм
    "offset_y_mm": 0.0,         # Смещение печати по вертикали в мм
    "strip_after_dash": True,   # Убирать всё после тире ('-')
    "append_dot": True,         # Ставить точку в конце
    "printer_name": ""          # Имя принтера (пусто = системный по умолчанию)
}


def get_app_dir():
    """Возвращает каталог рядом с server.exe или server.py независимо от cwd."""
    if getattr(sys, "frozen", False):
        return os.path.dirname(os.path.abspath(sys.executable))
    return os.path.dirname(os.path.abspath(__file__))


CONFIG_FILE = os.path.join(get_app_dir(), "config.json")
PORT = 3000
HOST = "0.0.0.0"

DASH_PATTERN = re.compile(r"[-\u2010-\u2015\u2212].*")

update_lock = threading.Lock()
update_in_progress = False
update_state = {
    "state": "idle",
    "version": "",
    "downloaded": 0,
    "total": 0,
    "percent": 0,
    "error": "",
}


def set_update_state(**kwargs):
    with update_lock:
        update_state.update(kwargs)


def get_update_state():
    with update_lock:
        return dict(update_state)


# ================================================================
# РЕСУРСЫ (иконка и т.п.) — работают и в .exe (--onefile)
# ================================================================

def get_resource_path(relative_path):
    """
    Возвращает путь к ресурсу для обычного запуска и для .exe (--onefile).
    """
    if hasattr(sys, "_MEIPASS"):
        return os.path.join(sys._MEIPASS, relative_path)
    return os.path.join(os.path.abspath("."), relative_path)


# ================================================================
# КЛАСС УПРАВЛЕНИЯ КОНФИГУРАЦИЕЙ
# ================================================================

def to_bool(value, default=False):
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "on")
    return default


class PrinterConfig:
    """Управление настройками принтера с кэшированием списка принтеров и шрифтов."""

    def __init__(self):
        self._printers_cache = []
        self._font_size_cache = {}
        self.load_config()
        self.refresh_printers()

    def load_config(self):
        self.set_defaults()
        if os.path.exists(CONFIG_FILE):
            try:
                with open(CONFIG_FILE, "r", encoding="utf-8") as f:
                    loaded = json.load(f)
                self.label_width_mm = float(loaded.get("label_width_mm", DEFAULT_CONFIG["label_width_mm"]))
                self.label_height_mm = float(loaded.get("label_height_mm", DEFAULT_CONFIG["label_height_mm"]))
                self.dpi = int(loaded.get("dpi", DEFAULT_CONFIG["dpi"]))
                self.max_font_size = int(loaded.get("max_font_size", DEFAULT_CONFIG["max_font_size"]))
                self.min_font_size = int(loaded.get("min_font_size", DEFAULT_CONFIG["min_font_size"]))
                self.margin_mm = float(loaded.get("margin_mm", DEFAULT_CONFIG["margin_mm"]))
                self.offset_x_mm = float(loaded.get("offset_x_mm", DEFAULT_CONFIG["offset_x_mm"]))
                self.offset_y_mm = float(loaded.get("offset_y_mm", DEFAULT_CONFIG["offset_y_mm"]))
                self.strip_after_dash = to_bool(loaded.get("strip_after_dash", DEFAULT_CONFIG["strip_after_dash"]), True)
                self.append_dot = to_bool(loaded.get("append_dot", DEFAULT_CONFIG["append_dot"]), True)
                self.printer_name = str(loaded.get("printer_name", DEFAULT_CONFIG["printer_name"]))
            except Exception:
                self.set_defaults()
        self._font_size_cache.clear()

    def set_defaults(self):
        for key, value in DEFAULT_CONFIG.items():
            setattr(self, key, value)
        self._font_size_cache.clear()

    def save_config(self):
        data = {key: getattr(self, key) for key in DEFAULT_CONFIG.keys()}
        try:
            with open(CONFIG_FILE, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=4, ensure_ascii=False)
            self._font_size_cache.clear()
            return True
        except Exception:
            return False

    def refresh_printers(self):
        printers = []
        try:
            for printer in win32print.EnumPrinters(
                win32print.PRINTER_ENUM_LOCAL | win32print.PRINTER_ENUM_CONNECTIONS
            ):
                printers.append(printer[2])
        except Exception:
            pass
        self._printers_cache = printers
        return printers

    def get_available_printers(self, force_refresh=False):
        if force_refresh or not self._printers_cache:
            return self.refresh_printers()
        return list(self._printers_cache)

    def get_printer_name(self):
        if self.printer_name:
            if self.printer_name in self._printers_cache:
                return self.printer_name
            if self.printer_name in self.refresh_printers():
                return self.printer_name
        try:
            default = win32print.GetDefaultPrinter()
            return default if default else None
        except Exception:
            return None


# ================================================================
# ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ
# ================================================================

def get_local_ips():
    ips = []
    try:
        hostname = socket.gethostname()
        ip_list = socket.gethostbyname_ex(hostname)[2]
        ips.extend(ip_list)
        ips.append("127.0.0.1")
        ips = list(dict.fromkeys(ips))
    except Exception:
        ips = ["127.0.0.1"]
    return ips


def is_text_only_value(value):
    """Возвращает True для чисто текстовых значений (без цифр)."""
    return not any(ch.isdigit() for ch in value)


def format_cell_number(cell_number, strip_after_dash=None, append_dot=None):
    """
    Форматирует значение перед печатью:
    - Текстовые значения (без цифр) всегда печатаются как есть.
    - Для остальных значений применяются настройки strip_after_dash и append_dot.
    """
    raw = str(cell_number).strip()
    if not raw:
        return ""

    if is_text_only_value(raw):
        return raw

    use_strip = config.strip_after_dash if strip_after_dash is None else strip_after_dash
    use_dot = config.append_dot if append_dot is None else append_dot

    formatted = DASH_PATTERN.sub("", raw).strip() if use_strip else raw
    if not formatted:
        formatted = raw

    if use_dot and not formatted.endswith("."):
        formatted += "."

    return formatted


# ================================================================
# АВТООБНОВЛЕНИЕ С GITHUB RELEASES
# ================================================================

def fetch_latest_setup_asset():
    """Запрашивает последний стабильный релиз nicegrade/StickerPrint на GitHub."""
    req = urllib.request.Request(
        GITHUB_LATEST_API,
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": f"StickerPrint-Server/{SERVER_VERSION}",
        },
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        release = json.loads(resp.read().decode("utf-8"))

    assets = release.get("assets") or []
    for asset in assets:
        if asset.get("name") == SETUP_ASSET_NAME and asset.get("browser_download_url"):
            return {
                "tag": release.get("tag_name", ""),
                "url": asset["browser_download_url"],
                "size": int(asset.get("size") or 0),
                "digest": str(asset.get("digest") or ""),
            }
    return None


def watch_installer_process(proc):
    """Отслеживает завершение установщика и сбрасывает update_state."""
    try:
        exit_code = proc.wait()
        if exit_code == 0:
            set_update_state(state="idle", downloaded=0, total=0, percent=0, error="")
        else:
            set_update_state(
                state="error",
                downloaded=0,
                total=0,
                percent=0,
                error=f"Установка отменена или прервана (код {exit_code}).",
            )
    except Exception:
        set_update_state(state="idle", downloaded=0, total=0, percent=0, error="")


def download_and_run_installer(asset):
    """Скачивает StickerPrint_Setup.exe во временную папку и запускает тихое обновление."""
    global update_in_progress
    target_path = os.path.join(tempfile.gettempdir(), SETUP_ASSET_NAME)
    total_size = int(asset.get("size") or 0)
    tag = str(asset.get("tag") or "")

    try:
        set_update_state(
            state="downloading",
            version=tag,
            downloaded=0,
            total=total_size,
            percent=0,
            error="",
        )

        req = urllib.request.Request(
            asset["url"],
            headers={"User-Agent": f"StickerPrint-Server/{SERVER_VERSION}"},
        )
        hasher = hashlib.sha256()
        downloaded = 0

        with urllib.request.urlopen(req, timeout=120) as resp, open(target_path, "wb") as out:
            if total_size <= 0:
                header_len = resp.headers.get("Content-Length")
                if header_len and header_len.isdigit():
                    total_size = int(header_len)
                    set_update_state(total=total_size)

            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                out.write(chunk)
                hasher.update(chunk)
                downloaded += len(chunk)
                percent = min(100, int(downloaded * 100 / total_size)) if total_size > 0 else 0
                set_update_state(
                    state="downloading",
                    downloaded=downloaded,
                    total=total_size,
                    percent=percent,
                )

        if downloaded <= 0 or (asset["size"] > 0 and downloaded != asset["size"]):
            set_update_state(
                state="error",
                error="Размер загруженного файла не совпадает с релизом.",
            )
            return

        set_update_state(
            state="verifying",
            downloaded=downloaded,
            total=total_size or downloaded,
            percent=100,
        )

        if asset["digest"].startswith("sha256:"):
            expected_sha = asset["digest"].split(":", 1)[1].strip().lower()
            if expected_sha and hasher.hexdigest().lower() != expected_sha:
                set_update_state(
                    state="error",
                    error="Ошибка проверки контрольной суммы SHA-256.",
                )
                return

        set_update_state(state="launching", percent=100)

        creationflags = (
            getattr(subprocess, "DETACHED_PROCESS", 0x00000008)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
            | getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0x01000000)
        )
        proc = subprocess.Popen(
            [target_path, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"],
            close_fds=True,
            creationflags=creationflags,
        )
        threading.Thread(target=watch_installer_process, args=(proc,), daemon=True).start()
    except Exception as e:
        set_update_state(state="error", error=str(e))
    finally:
        with update_lock:
            update_in_progress = False


# ================================================================
# ПЕЧАТЬ И ФОНОВАЯ FIFO-ОЧЕРЕДЬ
# ================================================================

print_queue = queue.Queue()


def print_direct_to_printer(text):
    """
    Печатает текст на выбранном принтере с учётом отступов, смещения и кэша шрифта.
    """
    hdc = None
    doc_started = False
    page_started = False
    try:
        printer_name = config.get_printer_name()
        if not printer_name:
            return False, "Не удалось определить принтер."

        hdc = win32ui.CreateDC()
        hdc.CreatePrinterDC(printer_name)
        hdc.StartDoc(text)
        doc_started = True
        hdc.StartPage()
        page_started = True

        px_per_mm = config.dpi / 25.4
        label_width = max(10, int(round(config.label_width_mm * px_per_mm)))
        label_height = max(10, int(round(config.label_height_mm * px_per_mm)))
        margin_px = max(0, int(round(config.margin_mm * px_per_mm)))

        max_text_width = max(10, label_width - margin_px * 2)
        max_text_height = max(10, label_height - margin_px * 2)

        offset_x_px = int(round(config.offset_x_mm * px_per_mm))
        offset_y_px = int(round(config.offset_y_mm * px_per_mm))

        hdc.SetMapMode(win32con.MM_TEXT)
        hdc.SetWindowExt((label_width, label_height))
        hdc.SetViewportExt((label_width, label_height))
        hdc.SetViewportOrg((0, 0))

        cache_key = (
            text,
            label_width,
            label_height,
            margin_px,
            config.max_font_size,
            config.min_font_size,
        )
        cached_size = config._font_size_cache.get(cache_key)

        if cached_size is not None:
            font = win32ui.CreateFont({
                "name": "Arial",
                "height": -cached_size,
                "weight": win32con.FW_BOLD,
                "italic": False,
                "underline": False,
            })
            hdc.SelectObject(font)
            text_width, text_height = hdc.GetTextExtent(text)
        else:
            font_size = config.max_font_size
            text_width = 0
            text_height = 0
            chosen_size = config.min_font_size

            while font_size >= config.min_font_size:
                font = win32ui.CreateFont({
                    "name": "Arial",
                    "height": -font_size,
                    "weight": win32con.FW_BOLD,
                    "italic": False,
                    "underline": False,
                })
                hdc.SelectObject(font)
                text_width, text_height = hdc.GetTextExtent(text)
                chosen_size = font_size

                if text_width <= max_text_width and text_height <= max_text_height:
                    break
                font_size -= 2

            config._font_size_cache[cache_key] = chosen_size

        x = (label_width - text_width) // 2 + offset_x_px
        y = (label_height - text_height) // 2 + offset_y_px

        hdc.TextOut(x, y, text)

        hdc.EndPage()
        page_started = False
        hdc.EndDoc()
        doc_started = False

        return True, f"Отправлено на принтер: {printer_name}"

    except Exception as e:
        return False, f"Ошибка печати: {str(e)}"
    finally:
        if hdc is not None:
            try:
                if page_started:
                    hdc.EndPage()
            except Exception:
                pass
            try:
                if doc_started:
                    hdc.EndDoc()
            except Exception:
                pass
            try:
                hdc.DeleteDC()
            except Exception:
                pass


def print_worker():
    """Единственный фоновый поток: сохраняет строгий FIFO-порядок без задержки HTTP-ответа."""
    while True:
        text = print_queue.get()
        try:
            print_direct_to_printer(text)
        finally:
            print_queue.task_done()


# ================================================================
# СОЗДАНИЕ ПРИЛОЖЕНИЯ FLASK
# ================================================================

config = PrinterConfig()
app = Flask(__name__)


# ================================================================
# ВЕБ-ИНТЕРФЕЙС НАСТРОЕК (ТЁМНАЯ ТЕМА С КАРТОЧКАМИ)
# ================================================================

SETTINGS_HTML = r"""
<!DOCTYPE html>
<html lang="ru">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>StickerPrint Server — Настройки</title>
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
            background: #14161b;
            color: #e4e6eb;
            padding: 28px 18px 40px;
            line-height: 1.45;
        }
        .wrap {
            max-width: 960px;
            margin: 0 auto;
        }
        .topbar {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            margin-bottom: 22px;
        }
        .brand {
            display: flex;
            align-items: center;
            gap: 12px;
        }
        .brand h1 {
            font-size: 22px;
            font-weight: 700;
            color: #ffffff;
        }
        .pill {
            font-size: 12px;
            font-weight: 600;
            padding: 4px 10px;
            border-radius: 999px;
            background: #1f2937;
            color: #61afef;
            border: 1px solid #2e3b4e;
        }
        .pill.ok {
            background: #14261c;
            color: #3fb950;
            border-color: #234731;
        }
        .grid {
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 18px;
        }
        @media (max-width: 780px) {
            .grid { grid-template-columns: 1fr; }
        }
        .card {
            background: #1b1e25;
            border: 1px solid #2a2e38;
            border-radius: 12px;
            padding: 20px;
            box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
        }
        .card.full {
            grid-column: 1 / -1;
        }
        .card-title {
            font-size: 16px;
            font-weight: 700;
            color: #ffffff;
            margin-bottom: 14px;
            padding-bottom: 10px;
            border-bottom: 1px solid #272b34;
        }
        .field {
            margin-bottom: 14px;
        }
        .field:last-child {
            margin-bottom: 0;
        }
        .row-2 {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 12px;
        }
        .row-3 {
            display: grid;
            grid-template-columns: repeat(3, 1fr);
            gap: 12px;
        }
        label {
            display: block;
            font-size: 13px;
            font-weight: 600;
            color: #b4bcc8;
            margin-bottom: 6px;
        }
        input[type="number"],
        input[type="text"],
        select {
            width: 100%;
            padding: 10px 12px;
            background: #121419;
            border: 1px solid #343946;
            border-radius: 8px;
            color: #f0f2f5;
            font-size: 14px;
            outline: none;
        }
        input:focus, select:focus {
            border-color: #61afef;
        }
        .hint {
            display: block;
            margin-top: 4px;
            font-size: 12px;
            color: #7f8794;
        }
        .toggle-row {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 14px;
            background: #14171d;
            border: 1px solid #282c36;
            border-radius: 10px;
            padding: 12px 14px;
            margin-bottom: 12px;
            cursor: pointer;
        }
        .toggle-text strong {
            display: block;
            font-size: 14px;
            color: #f0f2f5;
        }
        .toggle-text span {
            display: block;
            font-size: 12px;
            color: #848d9a;
            margin-top: 2px;
        }
        .switch {
            position: relative;
            flex-shrink: 0;
            width: 44px;
            height: 24px;
        }
        .switch input {
            opacity: 0;
            width: 0;
            height: 0;
        }
        .slider {
            position: absolute;
            inset: 0;
            background: #333844;
            border-radius: 999px;
            transition: 0.2s;
        }
        .slider:before {
            content: "";
            position: absolute;
            width: 18px;
            height: 18px;
            left: 3px;
            top: 3px;
            background: #e4e6eb;
            border-radius: 50%;
            transition: 0.2s;
        }
        .switch input:checked + .slider {
            background: #2ea043;
        }
        .switch input:checked + .slider:before {
            transform: translateX(20px);
        }
        .note-box {
            background: #17202b;
            border: 1px solid #283a50;
            color: #9ec5f8;
            font-size: 12.5px;
            border-radius: 8px;
            padding: 10px 12px;
            margin-bottom: 14px;
        }
        .preview-table {
            width: 100%;
            border-collapse: collapse;
            font-size: 13px;
        }
        .preview-table th,
        .preview-table td {
            padding: 8px 10px;
            border-bottom: 1px solid #262a33;
            text-align: left;
        }
        .preview-table th {
            color: #848d9a;
            font-weight: 600;
            font-size: 12px;
        }
        .preview-table tr:last-child td {
            border-bottom: none;
        }
        .mono {
            font-family: Consolas, Monaco, monospace;
            color: #c9d1d9;
        }
        .badge-out {
            display: inline-block;
            font-family: Consolas, Monaco, monospace;
            font-weight: 700;
            background: #121419;
            border: 1px solid #353b48;
            color: #3fb950;
            padding: 3px 9px;
            border-radius: 6px;
        }
        .actions {
            display: flex;
            flex-wrap: wrap;
            gap: 12px;
            margin-top: 18px;
        }
        .btn {
            border: none;
            border-radius: 8px;
            padding: 12px 18px;
            font-size: 14px;
            font-weight: 700;
            cursor: pointer;
            transition: opacity 0.15s;
        }
        .btn:hover { opacity: 0.92; }
        .btn-save {
            flex: 1.5;
            background: #2ea043;
            color: #fff;
        }
        .btn-test {
            flex: 1;
            background: #2b7de9;
            color: #fff;
        }
        .test-inline {
            display: flex;
            gap: 10px;
            align-items: center;
            margin-top: 12px;
        }
        .test-inline input {
            max-width: 220px;
        }
        .msg {
            margin-top: 14px;
            padding: 11px 14px;
            border-radius: 8px;
            font-size: 13.5px;
            display: none;
        }
        .msg.success {
            display: block;
            background: #14261c;
            border: 1px solid #265437;
            color: #56d364;
        }
        .msg.error {
            display: block;
            background: #2b1619;
            border: 1px solid #6b262d;
            color: #ff938b;
        }
        .meta-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
            gap: 12px;
            font-size: 13px;
        }
        .meta-item {
            background: #14171d;
            border: 1px solid #272b34;
            border-radius: 8px;
            padding: 10px 12px;
        }
        .meta-item span {
            display: block;
            font-size: 11.5px;
            color: #7f8794;
            margin-bottom: 3px;
        }
        .meta-item strong {
            color: #e4e6eb;
            word-break: break-word;
        }
        .ip-chip {
            display: inline-block;
            font-family: Consolas, monospace;
            font-size: 12px;
            background: #1f2937;
            color: #8cc4ff;
            padding: 2px 7px;
            border-radius: 4px;
            margin: 2px 4px 0 0;
        }
    </style>
</head>
<body>
    <div class="wrap">
        <div class="topbar">
            <div class="brand">
                <h1>StickerPrint Server</h1>
                <span class="pill">{{ version }}</span>
            </div>
            <span class="pill ok">Запущен · порт {{ port }}</span>
        </div>

        <form id="settingsForm">
            <div class="grid">
                <!-- Карточка 1: Принтер и геометрия этикетки -->
                <div class="card">
                    <div class="card-title">Принтер и этикетка</div>

                    <div class="field">
                        <label for="printer">Принтер</label>
                        <select id="printer" name="printer">
                            <option value="" {% if not config.printer_name %}selected{% endif %}>
                                Системный по умолчанию
                            </option>
                            {% for printer in printers %}
                                <option value="{{ printer }}" {% if printer == config.printer_name %}selected{% endif %}>
                                    {{ printer }}
                                </option>
                            {% endfor %}
                        </select>
                    </div>

                    <div class="row-2 field">
                        <div>
                            <label for="label_width">Ширина (мм)</label>
                            <input type="number" id="label_width" name="label_width"
                                   value="{{ config.label_width_mm }}" min="10" max="150" step="0.5">
                        </div>
                        <div>
                            <label for="label_height">Высота (мм)</label>
                            <input type="number" id="label_height" name="label_height"
                                   value="{{ config.label_height_mm }}" min="10" max="150" step="0.5">
                        </div>
                    </div>

                    <div class="row-3 field">
                        <div>
                            <label for="dpi">DPI</label>
                            <input type="number" id="dpi" name="dpi"
                                   value="{{ config.dpi }}" min="100" max="600" step="1">
                        </div>
                        <div>
                            <label for="max_font_size">Макс. шрифт</label>
                            <input type="number" id="max_font_size" name="max_font_size"
                                   value="{{ config.max_font_size }}" min="10" max="300" step="1">
                        </div>
                        <div>
                            <label for="min_font_size">Мин. шрифт</label>
                            <input type="number" id="min_font_size" name="min_font_size"
                                   value="{{ config.min_font_size }}" min="4" max="60" step="1">
                        </div>
                    </div>

                    <div class="row-3 field">
                        <div>
                            <label for="margin_mm">Отступ (мм)</label>
                            <input type="number" id="margin_mm" name="margin_mm"
                                   value="{{ config.margin_mm }}" min="0" max="20" step="0.5">
                        </div>
                        <div>
                            <label for="offset_x_mm">Смещение X (мм)</label>
                            <input type="number" id="offset_x_mm" name="offset_x_mm"
                                   value="{{ config.offset_x_mm }}" min="-20" max="20" step="0.5">
                        </div>
                        <div>
                            <label for="offset_y_mm">Смещение Y (мм)</label>
                            <input type="number" id="offset_y_mm" name="offset_y_mm"
                                   value="{{ config.offset_y_mm }}" min="-20" max="20" step="0.5">
                        </div>
                    </div>
                    <span class="hint">Отступ не даёт крайним символам и точке срезаться на кромке ленты.</span>
                </div>

                <!-- Карточка 2: Форматирование и живые примеры -->
                <div class="card">
                    <div class="card-title">Форматирование текста</div>

                    <label class="toggle-row" for="strip_after_dash">
                        <span class="toggle-text">
                            <strong>Убирать всё после тире (-)</strong>
                            <span>Из «282-3» оставляет номер ячейки «282»</span>
                        </span>
                        <span class="switch">
                            <input type="checkbox" id="strip_after_dash" name="strip_after_dash"
                                   {% if config.strip_after_dash %}checked{% endif %}>
                            <span class="slider"></span>
                        </span>
                    </label>

                    <label class="toggle-row" for="append_dot">
                        <span class="toggle-text">
                            <strong>Ставить точку в конце</strong>
                            <span>Добавляет точку для чёткой ориентации чисел (6 и 9)</span>
                        </span>
                        <span class="switch">
                            <input type="checkbox" id="append_dot" name="append_dot"
                                   {% if config.append_dot %}checked{% endif %}>
                            <span class="slider"></span>
                        </span>
                    </label>

                    <div class="note-box">
                        Текстовые значения печатаются как есть.
                    </div>

                    <table class="preview-table">
                        <thead>
                            <tr>
                                <th>Входное значение</th>
                                <th>На этикетке</th>
                            </tr>
                        </thead>
                        <tbody id="previewBody"></tbody>
                    </table>
                </div>

                <!-- Карточка 3: Действия и статус сервера -->
                <div class="card full">
                    <div class="card-title">Управление и состояние сервера</div>

                    <div class="meta-grid">
                        <div class="meta-item">
                            <span>Активный принтер</span>
                            <strong>{{ config.get_printer_name() or 'Не выбран' }}</strong>
                        </div>
                        <div class="meta-item">
                            <span>Адреса в сети</span>
                            <div>
                                {% for ip in ips %}
                                    <span class="ip-chip">{{ ip }}:{{ port }}</span>
                                {% endfor %}
                            </div>
                        </div>
                        <div class="meta-item">
                            <span>Файл конфигурации</span>
                            <strong class="mono">{{ config_file }}</strong>
                        </div>
                    </div>

                    <div class="test-inline">
                        <input type="text" id="testCell" value="282-3" placeholder="Текст для пробы">
                        <button type="button" id="testPrintBtn" class="btn btn-test">Пробная печать</button>
                    </div>

                    <div class="actions">
                        <button type="submit" class="btn btn-save">Сохранить настройки</button>
                    </div>

                    <div id="message" class="msg"></div>
                </div>
            </div>
        </form>
    </div>

    <script>
        const SAMPLES = ["282-3", "85-4", "П88"];

        const stripEl = document.getElementById("strip_after_dash");
        const dotEl = document.getElementById("append_dot");
        const previewBody = document.getElementById("previewBody");
        const msg = document.getElementById("message");

        function formatPreview(raw) {
            const clean = String(raw).trim();
            if (!clean) return "";
            if (!/\d/.test(clean)) return clean;
            let out = stripEl.checked ? clean.replace(/[-\u2010-\u2015\u2212].*/, "").trim() : clean;
            if (!out) out = clean;
            if (dotEl.checked && !out.endsWith(".")) {
                out += ".";
            }
            return out;
        }

        function renderPreview() {
            previewBody.innerHTML = "";
            for (const sample of SAMPLES) {
                const tr = document.createElement("tr");
                const tdIn = document.createElement("td");
                tdIn.className = "mono";
                tdIn.textContent = sample;

                const tdOut = document.createElement("td");
                const badge = document.createElement("span");
                badge.className = "badge-out";
                badge.textContent = formatPreview(sample);
                tdOut.appendChild(badge);

                tr.appendChild(tdIn);
                tr.appendChild(tdOut);
                previewBody.appendChild(tr);
            }
        }

        function showMessage(text, isError) {
            msg.className = "msg " + (isError ? "error" : "success");
            msg.textContent = text;
        }

        stripEl.addEventListener("change", renderPreview);
        dotEl.addEventListener("change", renderPreview);
        renderPreview();

        document.getElementById("settingsForm").addEventListener("submit", async function(e) {
            e.preventDefault();
            const payload = {
                printer: document.getElementById("printer").value,
                label_width: document.getElementById("label_width").value,
                label_height: document.getElementById("label_height").value,
                dpi: document.getElementById("dpi").value,
                max_font_size: document.getElementById("max_font_size").value,
                min_font_size: document.getElementById("min_font_size").value,
                margin_mm: document.getElementById("margin_mm").value,
                offset_x_mm: document.getElementById("offset_x_mm").value,
                offset_y_mm: document.getElementById("offset_y_mm").value,
                strip_after_dash: stripEl.checked,
                append_dot: dotEl.checked
            };

            try {
                const response = await fetch("/api/settings", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(payload)
                });
                const result = await response.json();
                if (result.status === "success") {
                    showMessage(result.message, false);
                    setTimeout(() => location.reload(), 900);
                } else {
                    showMessage(result.message || "Ошибка сохранения", true);
                }
            } catch (error) {
                showMessage("Ошибка связи: " + error.message, true);
            }
        });

        document.getElementById("testPrintBtn").addEventListener("click", async function() {
            const sample = document.getElementById("testCell").value.trim() || "282-3";
            try {
                const response = await fetch("/print", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        cellNumber: sample,
                        stripAfterDash: stripEl.checked,
                        appendDot: dotEl.checked
                    })
                });
                const result = await response.json();
                if (result.status === "success") {
                    showMessage(result.message, false);
                } else {
                    showMessage(result.message || "Ошибка пробной печати", true);
                }
            } catch (error) {
                showMessage("Ошибка связи: " + error.message, true);
            }
        });
    </script>
</body>
</html>
"""


# ================================================================
# МАРШРУТЫ FLASK
# ================================================================

@app.route("/")
def index():
    return jsonify({
        "status": "running",
        "server": "StickerPrint server",
        "version": SERVER_VERSION,
        "host": "0.0.0.0 (все интерфейсы)",
        "port": PORT,
        "ip_addresses": get_local_ips(),
        "endpoints": {
            "settings": "/settings",
            "print": "/print (POST)",
            "api_settings": "/api/settings (POST)",
            "api_printers": "/api/printers (GET)",
            "api_update": "/api/update (POST)",
            "api_update_status": "/api/update/status (GET)"
        },
        "config": {
            "printer": config.get_printer_name() or "Не выбран",
            "label_width_mm": config.label_width_mm,
            "label_height_mm": config.label_height_mm,
            "dpi": config.dpi,
            "max_font_size": config.max_font_size,
            "min_font_size": config.min_font_size,
            "margin_mm": config.margin_mm,
            "offset_x_mm": config.offset_x_mm,
            "offset_y_mm": config.offset_y_mm,
            "strip_after_dash": config.strip_after_dash,
            "append_dot": config.append_dot
        }
    })


@app.route("/settings")
def settings_page():
    return render_template_string(
        SETTINGS_HTML,
        config=config,
        printers=config.get_available_printers(force_refresh=True),
        config_file=CONFIG_FILE,
        ips=get_local_ips(),
        port=PORT,
        version=SERVER_VERSION
    )


@app.route("/api/settings", methods=["POST"])
def save_settings():
    try:
        data = request.get_json(silent=True) or {}

        config.label_width_mm = float(data.get("label_width", DEFAULT_CONFIG["label_width_mm"]))
        config.label_height_mm = float(data.get("label_height", DEFAULT_CONFIG["label_height_mm"]))
        config.dpi = int(data.get("dpi", DEFAULT_CONFIG["dpi"]))
        config.max_font_size = int(data.get("max_font_size", DEFAULT_CONFIG["max_font_size"]))
        config.min_font_size = int(data.get("min_font_size", DEFAULT_CONFIG["min_font_size"]))
        config.margin_mm = float(data.get("margin_mm", DEFAULT_CONFIG["margin_mm"]))
        config.offset_x_mm = float(data.get("offset_x_mm", DEFAULT_CONFIG["offset_x_mm"]))
        config.offset_y_mm = float(data.get("offset_y_mm", DEFAULT_CONFIG["offset_y_mm"]))
        config.strip_after_dash = to_bool(data.get("strip_after_dash", DEFAULT_CONFIG["strip_after_dash"]), True)
        config.append_dot = to_bool(data.get("append_dot", DEFAULT_CONFIG["append_dot"]), True)
        config.printer_name = str(data.get("printer", ""))

        if config.save_config():
            return jsonify({"status": "success", "message": "Настройки сохранены"})
        return jsonify({"status": "error", "message": "Ошибка сохранения настроек"}), 500
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 400


@app.route("/api/printers")
def get_printers():
    return jsonify({"printers": config.get_available_printers(force_refresh=True)})


@app.route("/api/update", methods=["POST"])
def trigger_update():
    global update_in_progress
    with update_lock:
        if update_in_progress:
            return jsonify({"status": "started", "message": "Обновление уже загружается"})
        update_in_progress = True

    try:
        asset = fetch_latest_setup_asset()
    except Exception as e:
        with update_lock:
            update_in_progress = False
        set_update_state(state="error", error=f"Не удалось проверить релиз: {e}")
        return jsonify({"status": "error", "message": f"Не удалось проверить релиз: {e}"}), 502

    if not asset:
        with update_lock:
            update_in_progress = False
        set_update_state(
            state="error",
            error=f"Файл {SETUP_ASSET_NAME} не найден в последнем релизе",
        )
        return jsonify({"status": "error", "message": f"Файл {SETUP_ASSET_NAME} не найден в последнем релизе"}), 404

    set_update_state(
        state="downloading",
        version=asset["tag"],
        downloaded=0,
        total=int(asset.get("size") or 0),
        percent=0,
        error="",
    )
    threading.Thread(target=download_and_run_installer, args=(asset,), daemon=True).start()
    return jsonify({
        "status": "started",
        "version": asset["tag"],
        "message": f"Загружаем {SETUP_ASSET_NAME} ({asset['tag']}) и запускаем установку"
    })


@app.route("/api/update/status", methods=["GET"])
def update_status():
    return jsonify(get_update_state())


@app.route("/print", methods=["POST"])
def print_cell_number():
    data = request.get_json(silent=True)
    if not data:
        return jsonify({"status": "error", "message": "Некорректный JSON."}), 400

    cell_number = data.get("cellNumber")
    if not cell_number:
        return jsonify({"status": "error", "message": "Номер ячейки не указан."}), 400

    strip_override = to_bool(data["stripAfterDash"]) if "stripAfterDash" in data else None
    dot_override = to_bool(data["appendDot"]) if "appendDot" in data else None

    formatted = format_cell_number(
        cell_number,
        strip_after_dash=strip_override,
        append_dot=dot_override
    )
    if not formatted:
        return jsonify({"status": "error", "message": "Пустое значение после форматирования."}), 400

    print_queue.put(formatted)

    return jsonify({
        "status": "success",
        "message": f"Ячейка '{formatted}' поставлена в очередь печати",
        "formatted": formatted,
        "printer": config.get_printer_name()
    })


# ================================================================
# СИСТЕМНЫЙ ТРЕЙ (TRAY ICON)
# ================================================================

def create_tray_icon():
    icon_path = None
    for ext in [".ico", ".png"]:
        for name in ["icon", "printer", "label"]:
            test_path = get_resource_path(name + ext)
            if os.path.exists(test_path):
                icon_path = test_path
                break
        if icon_path:
            break

    if icon_path:
        image = Image.open(icon_path)
    else:
        image = Image.new("RGB", (64, 64), color="#2ea043")
        draw = ImageDraw.Draw(image)
        draw.text((16, 16), "P", fill="white")

    def on_settings(icon, item):
        webbrowser.open(f"http://127.0.0.1:{PORT}/settings")

    def on_exit(icon, item):
        icon.stop()
        os._exit(0)

    return pystray.Icon(
        "printer_server",
        image,
        f"StickerPrint server {SERVER_VERSION}",
        menu=pystray.Menu(
            pystray.MenuItem("Настройки", on_settings),
            pystray.MenuItem("Выход", on_exit)
        )
    )


# ================================================================
# ЗАПУСК СЕРВЕРА
# ================================================================

def is_already_running():
    """Проверяет, занят ли локальный порт сервера другим экземпляром."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.2)
        return s.connect_ex(("127.0.0.1", PORT)) == 0


def run_server():
    app.run(host=HOST, port=PORT, debug=False, use_reloader=False, threaded=True)


def main():
    if is_already_running():
        return

    worker_thread = threading.Thread(target=print_worker, daemon=True)
    worker_thread.start()

    server_thread = threading.Thread(target=run_server, daemon=True)
    server_thread.start()

    icon = create_tray_icon()
    icon.run()


if __name__ == "__main__":
    main()
