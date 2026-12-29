"use strict";

const {
  app, BrowserWindow, Menu, Tray, ClipboardItem, clipboard, crashReporter, desktopCapturer, dialog, globalShortcut,
  ipcMain: nativeIpc, nativeImage, net, screen, session, shell,
} = require("electron");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const log = require("./log");
const watermark = require("./watermark");
const ffmpegFetch = require("./ffmpeg-fetch");
const updater = require("./updater");
const I18N = require("../i18n/i18n.js");
const { Library, Sink, atomicJson, publish, tempName, inLibrary, isMedia, key, identity } = require("./storage");
const media = require("./media");
const { createHash } = require("node:crypto");

// Кадры и таймеры не должны замирать, когда окно свёрнуто или спрятано:
// запись идёт в setInterval-цикле renderer-а.
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");

// Локальные минидампы: падение main или renderer оставит файл в каталоге
// crashDumps рядом с настройками, отправка на сервер не нужна.
let CRASH_DUMPS_DIR = null;
try {
  crashReporter.start({
    productName: "Screen Revesane",
    companyName: "Screen Revesane",
    submitURL: "",
    uploadToServer: false,
    compress: false,
    ignoreSystemCrashHandler: false,
  });
  CRASH_DUMPS_DIR = app.getPath("crashDumps");
} catch {
  /* без дампов приложение работает */
}

const SELFTEST = process.argv.includes("--selftest");
const SELFTEST_MODES = process.argv.includes("--selftest-modes");
const UI_SHOTS = process.argv.includes("--ui-shots");
/** Автопрогоны: без трея, без второго экземпляра, без автозапуска. */
const AUTOMATION = SELFTEST || SELFTEST_MODES || UI_SHOTS;

// Одна копия программы: повторный запуск (ярлыком, из автозапуска) только
// показывает уже открытое окно — иначе две копии делили бы горячие клавиши.
if (!AUTOMATION && !app.requestSingleInstanceLock()) {
  app.exit(0);
}
const ROOT = path.join(__dirname, "..", "..");
/** Иконка окна: лежит внутри src, поэтому едет с любой сборкой и не зависит от кэша значков Windows. */
const APP_ICON = path.join(ROOT, "src", "assets", "icon.png");
const OUTPUT_DIR = path.join(app.getPath("videos"), "Screen Revesane");
const SETTINGS_PATH = path.join(app.getPath("userData"), "settings.json");
const library = new Library(app.getPath("userData"),log);
const roots = () => [...new Set([outputDir(),shotsDir()])];
const editorJobs=new Set();
function trackJob(job) {
  editorJobs.add(job);
  job.then(()=>editorJobs.delete(job),()=>editorJobs.delete(job));
  return job;
}
let quittingAfterSave=false, settingsCache=null, settingsTask=Promise.resolve();
let recovery=null, clearing=false;
function busy() { return capture.phase!=="idle" || !!recovery || clearing; }
/** Куда складывается автоматически скачанный ffmpeg, если своего нет в PATH. */
const TOOLS_DIR = path.join(app.getPath("userData"), "tools");
/** Loopback-звук экрана умеет отдавать только Windows: на macOS системный
 * звук пишется с виртуального устройства (BlackHole), выбранного источником. */
const LOOPBACK_SUPPORTED = process.platform === "win32";

/**
 * Коды ошибок: пользователь видит код, лог — расшифровку и контекст.
 * Диапазоны: 1xxx запись, 2xxx файл и конвертация, 3xxx предпросмотр,
 * 4xxx снимки, 5xxx внешние инструменты (ffmpeg).
 */
const CODES = {
  SR1001: "не удалось открыть файл записи",
  SR1002: "не выбран источник захвата",
  SR1003: "запись уже идёт",
  SR1004: "остановка без активной записи",
  SR2001: "пустой файл записи",
  SR2002: "перекод/ремукс не удался — файл сохранён как есть",
  SR2003: "не удалось убрать суффикс .part",
  SR3001: "предпросмотр не собрался",
  SR4001: "снимок не сохранён",
  SR5001: "ffmpeg недоступен",
};

function fail(code, extra = {}) {
  return { ok: false, code, message: CODES[code] ? I18N.t(CODES[code]) : null, ...extra };
}

const DEFAULT_SETTINGS = {
  fps: 30,
  quality: "balanced",
  // Качество видео и снимков. resolution — "screen" (родное разрешение экрана),
  // "screen169" (строго 16:9), "source" (как отдаёт источник) или высота кадра
  // (2160/1440/1080/720/480). bitrateKbps — 0 значит «авто».
  resolution: "screen",
  bitrateKbps: 0,
  // Финальный энкодер H.264: auto (NVENC/QSV, иначе x264), x264, nvenc, qsv
  // или copy (не перекодировать). Профиль всегда High.
  videoEncoder: "auto",
  fastSave: true,
  // JPEG-качество снимков, 50–100. PNG всегда пишется без потерь.
  shotQuality: 100,
  mic: false,
  systemAudio: true,
  webcam: false,
  countdown: 3,
  captureAction: "video",
  hideSelf: true,
  minimizeOnRecord: false,
  // Матрица вывода: auto — как отдаёт Chromium, иначе перекод/ремукс через ffmpeg.
  videoContainer: "auto",
  videoCodec: "auto",
  audioCodec: "auto",
  screenshotFormat: "png",
  // WAV по умолчанию: «только звук» пишется без потерь, пережать всегда успеется.
  audioFormat: "wav",
  audioQuality: 320,
  sampleRate: 0,
  channels: 0,
  // Выбранные аудиоустройства (deviceId из enumerateDevices); пусто — системные.
  micDeviceId: "",
  outDeviceId: "",
  // Откуда брать звук компьютера: пусто — loopback Windows, иначе deviceId входа
  // (интерфейс, виртуальный кабель). DAW на ASIO в микшер Windows не попадает.
  systemSourceId: "",
  // Баланс в видео, %: 100 — как пришло. Очистка голоса — эхо/шум/автоусиление Chromium.
  micVolume: 100,
  systemVolume: 100,
  micCleanup: true,
  keyframeSec: 1,
  autostopMin: 0,
  // Водяной знак накладывается при перекоде (см. src/main/watermark.js).
  watermarkOn: false,
  watermarkText: "",
  watermarkImage: "",
  watermarkPosition: "bottom-right",
  watermarkSize: 28,
  watermarkOpacity: 0.85,
  watermarkShadow: true,
  watermarkMargin: 24,
  cursorHighlight: false,
  soundOnStart: true,
  showPanel: true,
  panelStyle: "full",
  hotkeys: { toggle: "F9", pause: "F8", screenshot: "F10", region: "F7", regionShot: "F6", stop: "", library: "", mic: "", panel: "" },
  outputDir: OUTPUT_DIR,
  outputDirShots: "",
  // авто = язык системы
  language: "auto",
  // Тур по программе показывается при первом запуске.
  tourDone: false,
  // Версия, в которой тур показан последним: после обновления он запустится снова.
  tourVersion: "",
  smartTips: true,
  // Подсказки, которые человек попросил больше не показывать.
  tipsDismissed: [],
  // Обновления: проверять при запуске и раз в 6 часов; пропущенная версия.
  checkUpdates: true,
  skipVersion: "",
  // Крестик прячет окно в трей (горячие клавиши и запись продолжают работать).
  closeToTray: true,
  // Запуск при входе в систему — сразу в трей.
  autostart: false,
  // Подсказку «программа в трее» показываем один раз.
  trayHintShown: false,
  // Оформление: тема и своя картинка фона (копия в папке настроек).
  theme: "teal",
  themeImage: "",
};

let mainWindow = null;
let testTargetWindow = null;
let testTargetInfo = null;
let regionWindow = null;
let regionResolve = null;
let regionFinish = null;
/**
 * Открытое окно выделения: намерение и снимок экрана под ним. Нужен, чтобы
 * из окна выделения видео сделать скриншот рамки, не закрывая его.
 */
let regionSnapSource = null;
let regionAttempts = 0;
/** Что делает прогон самопроверки с очередным оверлеем области. */
const REGION_SCRIPT = ["drag", "cancel", "drag", "drag"];
/**
 * Пауза между закрытием оверлея области и началом захвата. За один кадр
 * композитор успевает убрать оверлей, иначе он попадает в снимок/запись.
 */
const OVERLAY_CLEAR_MS = 260;
let ffmpegPath = null;
let ffprobePath = null;

/** Текущая запись: цель захвата и открытый файловый поток. */
const capture = {
  phase:"idle", active:false, target:null, audioTarget:null, prewarmTarget:null,
  session:null, sink:null, finalizing:null, settings:null, startedAt:0, autostopTimer:null,
  cursorTimer:null, diskTimer:null, autostopMin:0, autostopArmedAt:0, issue:null,
};
// ─────────────────────────────────────────────────────────── настройки

function readSettings() {
  if (!settingsCache) {
    let raw={};
    try {raw=JSON.parse(fs.readFileSync(SETTINGS_PATH,"utf8"));} catch {}
    settingsCache={ ...DEFAULT_SETTINGS,...raw,hotkeys:{...DEFAULT_SETTINGS.hotkeys,...raw.hotkeys} };
  }
  return {...settingsCache,hotkeys:{...settingsCache.hotkeys}};
}
let writingSettings=0;
function writeSettings(patch) {
  writingSettings++;
  const task=settingsTask.then(async()=>{
    const next=readSettings();
    for (const [k,v] of Object.entries(patch||{})) {
      if (!Object.hasOwn(DEFAULT_SETTINGS,k)) continue;
      if (k==="hotkeys" && v && typeof v==="object") next.hotkeys={...next.hotkeys,...v};
      else if (typeof v===typeof DEFAULT_SETTINGS[k] && (!Array.isArray(DEFAULT_SETTINGS[k]) || Array.isArray(v))) next[k]=v;
    }
    await atomicJson(SETTINGS_PATH,next);
    settingsCache=next;
    return readSettings();
  });
  settingsTask=task.catch(err=>log.error("settings",err.message)).finally(()=>{writingSettings--;});
  return task;
}

/** Язык интерфейса: явный выбор пользователя, иначе язык системы. */
function resolveLang(pref) {
  if (pref === "ru" || pref === "en") return pref;
  return String(app.getLocale() || "").toLowerCase().startsWith("ru") ? "ru" : "en";
}

function outputDir() {
  const s = readSettings();
  return s.outputDir || OUTPUT_DIR;
}

function shotsDir() {
  const s = readSettings();
  return s.outputDirShots || outputDir();
}

/**
 * Матрица вывода (MP4/MKV/MOV/GIF…), но честно: Chromium пишет
 * mp4/webm, остальные контейнеры получаются перекодом через ffmpeg.
 */
const CONTAINER_ARGS = {
  mp4: ["-c:v", "libx264", "-profile:v", "high", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart"],
  mkv: ["-c:v", "libx264", "-profile:v", "high", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k"],
  mov: ["-c:v", "libx264", "-profile:v", "high", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart"],
  webm: ["-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "32", "-row-mt", "1", "-c:a", "libopus", "-b:a", "128k"],
  wmv: ["-c:v", "wmv2", "-b:v", "8M", "-c:a", "wmav2", "-b:a", "192k", "-f", "asf"],
  f4v: ["-c:v", "libx264", "-profile:v", "high", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k", "-f", "mp4"],
  ts: ["-c:v", "libx264", "-profile:v", "high", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k", "-f", "mpegts"],
  gif: null, // GIF собирается отдельным фильтром
};

const CONTAINER_EXT = {
  mp4: ".mp4",
  mkv: ".mkv",
  mov: ".mov",
  webm: ".webm",
  gif: ".gif",
  wmv: ".wmv",
  f4v: ".f4v",
  ts: ".ts",
  mpegts: ".ts",
};

/** Кодеки, доступные в этом ffmpeg (проверено: libx264, libx265, prores_ks, mpeg4, libvpx-vp9). */
const VIDEO_CODECS = {
  h264: { label: "H.264", args: ["-c:v", "libx264", "-profile:v", "high", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"] },
  hevc: { label: "HEVC (H.265)", args: ["-c:v", "libx265", "-preset", "slow", "-crf", "18", "-pix_fmt", "yuv420p", "-tag:v", "hvc1"] },
  mpeg4: { label: "MPEG-4 (XVID-совместимый)", args: ["-c:v", "mpeg4", "-q:v", "3", "-pix_fmt", "yuv420p"] },
  prores: { label: "ProRes", args: ["-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le"] },
  vp9: { label: "VP9", args: ["-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "32", "-row-mt", "1"] },
  vp8: { label: "VP8", args: ["-c:v", "libvpx", "-b:v", "6M", "-crf", "10"] },
  wmv2: { label: "WMV2", args: ["-c:v", "wmv2", "-b:v", "8M"] },
};

/**
 * H.264-энкодеры финального файла. Chromium пишет через OpenH264 с профилем
 * Baseline, поэтому при выбранном энкодере запись перекодируется в High.
 * NVENC/QSV заметно быстрее, x264 — универсальный запасной вариант.
 */
const H264_ENCODERS = {
  x264: {
    label: "x264 (CPU)",
    args: ["-c:v", "libx264", "-profile:v", "high", "-preset", "slower", "-crf", "16", "-pix_fmt", "yuv420p"],
  },
  nvenc: {
    label: "NVIDIA NVENC",
    args: ["-c:v", "h264_nvenc", "-profile:v", "high", "-preset", "p7", "-rc", "vbr", "-cq", "16", "-b:v", "0", "-pix_fmt", "yuv420p"],
  },
  qsv: {
    label: "Intel Quick Sync",
    args: ["-c:v", "h264_qsv", "-profile:v", "high", "-global_quality", "16", "-pix_fmt", "nv12"],
  },
};

/** Результаты проверки аппаратных энкодеров: FFmpeg может их знать, но GPU нет. */
const encoderProbe = new Map();

const AUDIO_CODECS = {
  aac: { label: "AAC", args: (br) => ["-c:a", "aac", "-b:a", br] },
  ac3: { label: "AC3", args: (br) => ["-c:a", "ac3", "-b:a", br] },
  mp3: { label: "MP3", args: (br) => ["-c:a", "libmp3lame", "-b:a", br] },
  opus: { label: "Opus", args: () => ["-c:a", "libopus", "-b:a", "160k"] },
  wmav2: { label: "WMA", args: (br) => ["-c:a", "wmav2", "-b:a", br] },
  pcm: { label: "PCM (без сжатия)", args: () => ["-c:a", "pcm_s16le"] },
};

/** Что с чем совместимо: контейнер → допустимые видео- и аудиокодеки. */
const CONTAINER_CODECS = {
  mp4: { video: ["h264", "hevc", "mpeg4"], audio: ["aac", "ac3", "mp3"] },
  mov: { video: ["h264", "hevc", "prores", "mpeg4"], audio: ["aac", "ac3", "mp3", "pcm"] },
  mkv: { video: ["h264", "hevc", "mpeg4", "prores", "vp9"], audio: ["aac", "ac3", "mp3", "opus", "pcm"] },
  f4v: { video: ["h264", "hevc"], audio: ["aac"] },
  ts: { video: ["h264", "hevc", "mpeg4"], audio: ["aac", "ac3", "mp3"] },
  webm: { video: ["vp9", "vp8"], audio: ["opus"] },
  wmv: { video: ["wmv2"], audio: ["wmav2"] },
};

/** Аудиоформаты из «Настройки аудиозаписи» цели. */
const AUDIO_ARGS = {
  mp3: { ext: ".mp3", args: ["-vn", "-c:a", "libmp3lame", "-b:a", "192k"] },
  m4a: { ext: ".m4a", args: ["-vn", "-c:a", "aac", "-b:a", "192k", "-f", "ipod"] },
  wma: { ext: ".wma", args: ["-vn", "-c:a", "wmav2", "-b:a", "192k", "-f", "asf"] },
  aac: { ext: ".aac", args: ["-vn", "-c:a", "aac", "-b:a", "192k", "-f", "adts"] },
  opus: { ext: ".opus", args: ["-vn", "-c:a", "libopus", "-b:a", "128k", "-f", "opus"] },
  flac: { ext: ".flac", args: ["-vn", "-c:a", "flac"] },
  wav: { ext: ".wav", args: ["-vn", "-c:a", "pcm_s16le"] },
};

/** Форматы скриншотов: png/jpg Chromium отдаёт сам, остальное собирает ffmpeg. */
const IMAGE_ARGS = {
  bmp: { ext: ".bmp", args: ["-c:v", "bmp"] },
  tiff: { ext: ".tiff", args: ["-c:v", "tiff"] },
  gif: { ext: ".gif", args: ["-c:v", "gif"] },
};

// ─────────────────────────────────────────────────────────── обновления

const UPDATE_DIR = path.join(app.getPath("temp"), "screen-revesane-update");
const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const update = { info: null, downloading: false, file: null, checking: null };

/** Установка из программы: только в собранном приложении и только Windows/macOS. */
function canInstallUpdate() {
  return app.isPackaged && (process.platform === "win32" || process.platform === "darwin");
}

/**
 * Проверить новую версию. manual — пользователь нажал кнопку: тогда
 * пропущенная версия всё равно показывается, а ответ «новых нет» тоже нужен.
 */
async function checkForUpdates(manual = false) {
  if (update.checking) return update.checking;
  update.checking = (async () => {
    const result = await updater.checkLatest({
      fetch: (url, init) => net.fetch(url, init),
      current: app.getVersion(),
    });
    if (!result.ok) {
      log.warn("update", `проверка обновлений не удалась: ${result.error}`);
      return { ...result, canInstall: false };
    }
    const info = { ...result, canInstall: canInstallUpdate() && Boolean(result.asset?.sha256) };
    if (result.available) {
      log.info("update", `доступна версия ${result.version} (сейчас ${result.current})`);
      update.info = info;
      const skipped = readSettings().skipVersion === result.version;
      if (!skipped || manual) mainWindow?.webContents.send("update:available", info);
    }
    return info;
  })().finally(() => {
    update.checking = null;
  });
  return update.checking;
}

function scheduleUpdateChecks() {
  if (SELFTEST || SELFTEST_MODES || UI_SHOTS) return;
  void updater.cleanDownloads(UPDATE_DIR);
  const run = () => {
    if (readSettings().checkUpdates === false) return;
    void checkForUpdates(false).catch((err) => log.warn("update", `проверка: ${err.message}`));
  };
  // Не в первые секунды: сначала поднимается интерфейс и ffmpeg.
  setTimeout(run, 8000).unref?.();
  setInterval(run, UPDATE_INTERVAL_MS).unref?.();
}

// ─────────────────────────────────────────────────────────── цвета темы для окон

/**
 * Акцент темы для отдельных окон (выделение области, плавающая панель):
 * rgb акцента, тёмный текст на нём и светлый вариант. Совпадает с themes.css.
 */
const THEME_ACCENTS = {
  teal: ["43 214 198", "#04211f", "#5ff0e0"],
  ocean: ["56 189 248", "#032235", "#9be3ff"],
  jungle: ["74 222 128", "#04210f", "#a7f3c0"],
  gold: ["245 183 72", "#2a1803", "#ffe0a0"],
  ruby: ["239 68 68", "#2a0505", "#ff9a9a"],
  ice: ["103 232 249", "#032a33", "#c4f6ff"],
  amber: ["234 179 8", "#271a02", "#fde68a"],
};

function themeQuery() {
  const [accent, ink, hi] = THEME_ACCENTS[readSettings().theme] || THEME_ACCENTS.teal;
  return { accent, ink, hi };
}

// ─────────────────────────────────────────────────────────── трей и автозапуск

let tray = null;
/** Выход по-настоящему (меню трея, Cmd+Q, установка обновления), а не «спрятать». */
let appQuitting = false;

/** Запущены из автозапуска — окно не показываем, только значок в трее. */
function launchedHidden() {
  if (process.argv.includes("--hidden")) return true;
  if (process.platform !== "darwin") return false;
  try {
    return Boolean(app.getLoginItemSettings().wasOpenedAtLogin);
  } catch {
    return false;
  }
}
const START_HIDDEN = !AUTOMATION && launchedHidden();

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (process.platform === "darwin") void app.dock?.show();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function hideToTray() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.hide();
  // На Mac «спрятать» — это и окно, и значок в Dock: остаётся значок в строке меню.
  if (process.platform === "darwin") app.dock?.hide();
  log.info("win", "окно спрятано в трей");
  const s = readSettings();
  if (!s.trayHintShown && tray) {
    void writeSettings({ trayHintShown: true });
    if (process.platform === "win32") {
      try {
        tray.displayBalloon({
          title: "Screen Revesane",
          content: I18N.t("Программа работает в трее: горячие клавиши и запись продолжают действовать. Открыть — значок у часов."),
          iconType: "info",
        });
      } catch {
        /* уведомления выключены — не страшно */
      }
    }
  }
}

function trayIcon() {
  const image = nativeImage.createFromPath(APP_ICON);
  if (image.isEmpty()) return image;
  const size = process.platform === "darwin" ? 18 : 16;
  return image.resize({ width: size, height: size, quality: "best" });
}

/** Меню значка собирается при каждом открытии: пункт записи зависит от состояния. */
function trayMenu() {
  const send = (channel) => () => mainWindow?.webContents.send(channel);
  return Menu.buildFromTemplate([
    { label: I18N.t("Открыть Screen Revesane"), click: showMainWindow },
    { type: "separator" },
    { label: capture.active ? I18N.t("Остановить запись") : I18N.t("Начать запись"), click: send("hotkey:toggle") },
    { label: I18N.t("Выделить и записать видео"), enabled: !capture.active, click: send("hotkey:region") },
    { label: I18N.t("Снимок области"), click: send("hotkey:regionShot") },
    { type: "separator" },
    {
      label: I18N.t("Выйти из программы"),
      click: () => {
        appQuitting = true;
        app.quit();
      },
    },
  ]);
}

function createTray() {
  if (tray || AUTOMATION) return;
  try {
    tray = new Tray(trayIcon());
  } catch (err) {
    log.warn("win", `значок в трее не создан: ${err.message}`);
    tray = null;
    return;
  }
  tray.setToolTip("Screen Revesane");
  if (process.platform === "darwin") {
    // На Mac по клику по значку в строке меню принято открывать меню.
    tray.on("click", () => tray.popUpContextMenu(trayMenu()));
  } else {
    tray.on("click", showMainWindow);
    tray.on("right-click", () => tray.popUpContextMenu(trayMenu()));
  }
  log.info("win", "значок в трее создан");
}

/**
 * Автозапуск при входе в систему: Windows — ключ Run с флагом --hidden,
 * Mac — объект входа. Из исходников не регистрируем: туда попал бы
 * electron.exe, а не программа.
 */
function applyAutostart(on) {
  if (!app.isPackaged) {
    log.info("app", `автозапуск ${on ? "вкл" : "выкл"}: из исходников не регистрируется`);
    return { ok: false, reason: "dev" };
  }
  try {
    if (process.platform === "win32") {
      app.setLoginItemSettings({ openAtLogin: Boolean(on), args: ["--hidden"] });
    } else {
      app.setLoginItemSettings({ openAtLogin: Boolean(on), openAsHidden: true });
    }
    log.info("app", `автозапуск при входе в систему: ${on ? "вкл" : "выкл"}`);
    return { ok: true };
  } catch (err) {
    log.warn("app", `автозапуск не изменён: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

/**
 * При старте: переключатель в настройках — как в системе. Автозапуск могли
 * включить галочкой в установщике или убрать вручную, и программа не должна
 * молча перебивать это своей настройкой.
 */
async function syncAutostart() {
  if (!app.isPackaged || AUTOMATION) return;
  try {
    const now = Boolean(
      app.getLoginItemSettings(process.platform === "win32" ? { args: ["--hidden"] } : undefined).openAtLogin,
    );
    if (now !== (readSettings().autostart === true)) {
      await writeSettings({ autostart: now });
      log.info("app", `автозапуск в системе: ${now ? "вкл" : "выкл"} — настройка обновлена`);
    }
  } catch (err) {
    log.warn("app", `проверка автозапуска: ${err.message}`);
  }
}

// ─────────────────────────────────────────────────────────── окна

/**
 * Снимки интерфейса в %TEMP% (их переносят в docs/): экран захвата, библиотека,
 * редактор, разметка, разделы настроек, «О программе» и «Помощь».
 *
 * Вынесено из самопроверки, чтобы те же снимки можно было снять отдельно
 * (`--ui-shots`): правки внешнего вида проверяются глазами за 20 секунд,
 * а не за полный прогон с записью экрана.
 */
async function captureUiShots() {
  const shots = {};
  const shoot = async (name) => {
    const img = await mainWindow.webContents.capturePage();
    const target = path.join(app.getPath("temp"), `screen-revesane-${name}.png`);
    await fsp.writeFile(target, img.toPNG());
    return target;
  };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    shots.capture = await shoot("ui");
    // Открытый список режимов: рядом с пунктами видны назначенные клавиши.
    await mainWindow.webContents.executeJavaScript(`document.getElementById('mode-select-btn')?.click(); true`);
    await wait(450);
    shots.modeMenu = await shoot("ui-modemenu");
    await mainWindow.webContents.executeJavaScript(`document.getElementById('mode-menu').hidden = true; true`);
    mainWindow.webContents.send("selftest:view", "library");
    await wait(700);
    shots.library = await shoot("ui-library");
    await mainWindow.webContents.executeJavaScript(
      `document.querySelector('.row-name')?.click(); true`,
    );
    await wait(900);
    shots.editorProbe = await mainWindow.webContents.executeJavaScript(`(() => {
      const v = document.getElementById('editor-video');
      if (!v) return null;
      try { v.currentTime = 0.5; } catch (e) { /* ещё не готов */ }
      return { hasSrc: Boolean(v.src), readyState: v.readyState, width: v.videoWidth, height: v.videoHeight, duration: Number(v.duration) || 0, currentTime: v.currentTime };
    })()`);
    await wait(800);
    shots.editor = await shoot("ui-editor");
    await mainWindow.webContents.executeJavaScript(
      `document.getElementById('editor-close')?.click(); true`,
    );
    await wait(250);
    const openedShot = await mainWindow.webContents.executeJavaScript(`(() => {
      const rows = [...document.querySelectorAll('.row-name')];
      const shot = rows.find((r) => /\\.(png|bmp|jpg|jpeg)$/i.test(r.textContent));
      if (shot) shot.click();
      return Boolean(shot);
    })()`);
    await wait(900);
    shots.markup = await shoot("ui-markup");
    shots.markupOpened = openedShot;
    await mainWindow.webContents.executeJavaScript(
      `document.getElementById('editor-close')?.click(); true`,
    );
    await wait(200);
    mainWindow.webContents.send("selftest:view", "settings");
    await wait(500);
    shots.settings = await shoot("ui-settings");
    for (const section of ["general", "output", "advanced", "audio", "mark", "schedule", "keys"]) {
      await mainWindow.webContents.executeJavaScript(
        `document.querySelector('.snav[data-section="${section}"]')?.click(); true`,
      );
      await wait(320);
      shots[`settings-${section}`] = await shoot(`ui-settings-${section}`);
    }
    for (const view of ["about", "help"]) {
      mainWindow.webContents.send("selftest:view", view);
      await wait(420);
      shots[view] = await shoot(`ui-${view}`);
    }
    mainWindow.webContents.send("selftest:view", "capture");
    await wait(220);
  } catch (err) {
    shots.error = String(err?.message || err);
  }
  return shots;
}

/** Время правки файлов интерфейса — «когда собрана эта копия». */
function rendererBuildTime() {
  let newest = 0;
  for (const file of ["app.js", "index.html", "styles.css"]) {
    try {
      const stat = fs.statSync(path.join(ROOT, "src", "renderer", file));
      if (stat.mtimeMs > newest) newest = stat.mtimeMs;
    } catch {
      /* файла нет — пропускаем */
    }
  }
  return newest ? new Date(newest).toISOString() : null;
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1080,
    minHeight: 620,
    show: false,
    frame: false,
    backgroundColor: "#0D1117",
    title: "Screen Revesane",
    icon: APP_ICON,
    webPreferences: {
      preload: path.join(ROOT, "src", "main", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  mainWindow.loadFile(path.join(ROOT, "src", "renderer", "index.html"), {
    query: { lang: resolveLang(readSettings().language), theme: String(readSettings().theme || "teal") },
  });
  mainWindow.on("hide",()=>mainWindow?.webContents.send("window:visible",false));
  mainWindow.on("show",()=>mainWindow?.webContents.send("window:visible",true));
  mainWindow.webContents.on("render-process-gone",()=>{
    if(capture.active) void abortCapture(capture.session.id);
  });
  mainWindow.once("ready-to-show", () => {
    if (START_HIDDEN && tray) {
      if (process.platform === "darwin") app.dock?.hide();
      log.info("win", "запуск из автозапуска: окно в трее");
      return;
    }
    mainWindow.show();
  });
  // Крестик прячет в трей, а не закрывает: горячие клавиши и запись живут дальше.
  mainWindow.on("close", (event) => {
    if (appQuitting) return;
    if (!tray || readSettings().closeToTray===false) {
      if (busy() || editorJobs.size) {event.preventDefault();app.quit();}
      return;
    }
    event.preventDefault();
    hideToTray();
  });
  // На Windows это WDA_EXCLUDEFROMCAPTURE: наше окно не попадает в запись,
  // но остаётся видимым на экране.
  try {
    mainWindow.setContentProtection(readSettings().hideSelf !== false);
  } catch {
    /* не поддерживается — не критично */
  }
  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.webContents.on("did-fail-load", (_event, code, description, url) => {
    log.error("ui", `страница не загрузилась: ${code} ${description} ${url}`);
    process.stderr.write(`[ui] load failed: ${code} ${description} ${url}\n`);
    if (SELFTEST) {
      process.stdout.write(
        `\nSELFTEST_RESULT ${JSON.stringify({ ok: false, error: `ui load failed: ${description} ${url}` })}\n`,
      );
      setTimeout(() => app.quit(), 200);
    }
  });

  // Ошибки и предупреждения renderer-а попадают в общий лог: без этого
  // причина сбоя в интерфейсе видна только в консоли разработчика.
  mainWindow.webContents.on("console-message", (event, level, message) => {
    const lvl = typeof level === "number" ? level : Number(event?.level ?? 0);
    const text = typeof message === "string" ? message : String(event?.message ?? "");
    if (!text) return;
    if (lvl >= 3) log.error("ui", text);
    else if (lvl === 2) log.warn("ui", text);
  });

  if (SELFTEST_MODES) {
    mainWindow.webContents.on("console-message", (...parts) => {
      const message = typeof parts[2] === "string" ? parts[2] : String(parts[0]?.message ?? "");
      process.stdout.write(`[renderer] ${message}\n`);
    });
    mainWindow.webContents.once("did-finish-load", () => {
      setTimeout(() => mainWindow.webContents.send("selftest:modes"), 900);
    });
    setTimeout(() => {
      process.stdout.write(
        `\nMODES_RESULT ${JSON.stringify({ ok: false, error: "timeout: renderer did not report" })}\n`,
      );
      app.quit();
    }, 300_000).unref?.();
  }

  if (UI_SHOTS) {
    mainWindow.webContents.once("did-finish-load", () => {
      setTimeout(async () => {
        const shots = await captureUiShots();
        process.stdout.write(`\nUI_SHOTS ${JSON.stringify(shots)}\n`);
        setTimeout(() => app.quit(), 200);
      }, 1200);
    });
  }

  if (SELFTEST) {
    mainWindow.webContents.on("console-message", (...parts) => {
      const message = typeof parts[2] === "string" ? parts[2] : String(parts[0]?.message ?? "");
      process.stdout.write(`[renderer] ${message}\n`);
    });
    mainWindow.webContents.once("did-finish-load", () => {
      setTimeout(() => mainWindow.webContents.send("selftest:run"), 700);
    });
    // Страховка: если renderer не отчитался, выходим с явной ошибкой, а не висим.
    // Бюджет с запасом: на этой машине каждый захват стартует ~5 с (WGC ждёт
    // первый кадр), а проверок в прогоне больше десятка.
    setTimeout(() => {
      process.stdout.write(
        `\nSELFTEST_RESULT ${JSON.stringify({ ok: false, error: "selftest timeout: renderer did not report" })}\n`,
      );
      app.quit();
    }, 300_000).unref?.();
  }
}

/** Отдельное окно известного размера — цель для теста режима «Окно». */
function createTestTarget() {
  testTargetWindow = new BrowserWindow({
    width: 640,
    height: 480,
    x: 80,
    y: 80,
    title: "SR test target",
    show: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  const html = `<!DOCTYPE html><html><body style="margin:0;background:#12241d;color:#6ee7a8;
    font:700 30px 'Segoe UI',sans-serif;display:grid;place-items:center;height:100vh">
    <div style="text-align:center;line-height:1.4">SR test target<br>
    <span style="font-size:16px;color:#9fb3c8">окно 640×480 для проверки захвата</span></div>
    </body></html>`;
  testTargetWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  testTargetWindow.webContents.once("did-finish-load", () => {
    testTargetInfo = testTargetWindow.getContentBounds();
    process.stdout.write(`[test] target bounds ${JSON.stringify(testTargetInfo)}\n`);
  });
  testTargetWindow.on("closed", () => {
    testTargetWindow = null;
  });
}

function setSelfProtection(enabled) {
  for (const win of [mainWindow, panelWindow]) {
    if (!win) continue;
    try {
      win.setContentProtection(Boolean(enabled));
    } catch {
      /* не критично */
    }
  }
}

async function showSources() {
  const sources = await desktopCapturer.getSources({
    types: ["screen", "window"],
    thumbnailSize: { width: 420, height: 236 },
    fetchWindowIcons: true,
  });
  return sources
    .filter((s) => s.id !== "window:0")
    .map((s) => ({
      id: s.id,
      kind: s.id.startsWith("screen:") ? "screen" : "window",
      name: s.name,
      displayId: s.display_id === "" ? null : s.display_id ?? null,
      thumbnail: s.thumbnail?.isEmpty() ? null : s.thumbnail.toDataURL(),
      appIcon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null,
    }));
}

let armEpoch=0;
function installDisplayMediaHandler() {
  const ses = session.defaultSession;
  ses.setDisplayMediaRequestHandler(
    (_request, callback) => {
      if (!mainWindow || mainWindow.isDestroyed() || !_request.frame || _request.frame!==mainWindow.webContents.mainFrame) return callback({});
      if (capture.session?.displayChanged) return callback({});
      const epoch=armEpoch;
      const sessionId = capture.session?.id;
      const arm = capture.audioTarget;
      const validArm = arm && arm.sessionId === sessionId && (!capture.active || capture.target?.kind==="window");
      const audioOnly = validArm && _request.audioRequested && Date.now()-arm.at<15000 ? arm : null;
      capture.audioTarget=null;
      // Прогрев: захват открывается заранее, пока человек выделяет область,
      // чтобы запись стартовала сразу после подтверждения.
      const prewarm = capture.active ? null : capture.prewarmTarget;
      capture.prewarmTarget = null;
      const target = prewarm || capture.target;
      if (!target && !audioOnly) {
        callback({});
        return;
      }
      desktopCapturer
        .getSources({ types: ["screen", "window"] })
        .then((sources) => {
          if (!mainWindow || mainWindow.isDestroyed() || _request.frame!==mainWindow.webContents.mainFrame ||
              capture.session?.displayChanged || sessionId!==capture.session?.id || (!prewarm && !audioOnly && target!==capture.target) ||
              ((prewarm || audioOnly) && epoch!==armEpoch)) return callback({});
          // Вторая заявка «только звук»: видео берём с экрана (WGC требует
          // источник, иначе loopback не выдаётся), но в запись оно не пойдёт.
          if (audioOnly) {
            const screens = sources.filter((s) => String(s.id).startsWith("screen:"));
            const byDisplay = audioOnly.displayId!=null
              ? screens.find((s) => String(s.display_id) === String(audioOnly.displayId))
              : null;
            const source = audioOnly.displayId!=null ? byDisplay : screens[0];
            // Loopback есть только на Windows; на macOS системный звук —
          if (!source) return callback({});
            const wanted = LOOPBACK_SUPPORTED
              ? { video: source, audio: "loopback" }
              : { video: source };
            try {
              callback(wanted);
            } catch {
              callback({ video: source });
            }
            return;
          }

        const source=media.selectSource(target,sources);
        if(!source) {
          log.warn("capture","Выбранный источник больше недоступен");
          return callback({});
        }
          const wanted = { video: source };
          // Системный (loopback) звук доступен только для экрана и только
          // на Windows; на macOS — виртуальное устройство источником звука.
          if (target.systemAudio && target.kind === "screen" && LOOPBACK_SUPPORTED) {
            wanted.audio = "loopback";
          }
          try {
            callback(wanted);
          } catch {
            callback({ video: source });
          }
        })
        .catch(() => callback({}));
    },
    { useSystemPicker: false },
  );
}

// ─────────────────────────────────────────────────────────── область

/** Вырезать рамку (логические пиксели экрана) из подложки (физические пиксели). */
function cropBackdrop(image, bounds, rect) {
  const size = image.getSize();
  const kx = size.width / bounds.width;
  const ky = size.height / bounds.height;
  const x = Math.max(0, Math.min(size.width - 2, Math.round(rect.x * kx)));
  const y = Math.max(0, Math.min(size.height - 2, Math.round(rect.y * ky)));
  return image.crop({
    x,
    y,
    width: Math.max(2, Math.min(size.width - x, Math.round(rect.width * kx))),
    height: Math.max(2, Math.min(size.height - y, Math.round(rect.height * ky))),
  });
}

/** Качество JPEG для снимков: 100 по умолчанию, но не ниже 50. */
function shotJpegQuality(settings = readSettings()) {
  const value = Number(settings.shotQuality);
  return Number.isFinite(value) ? Math.max(50, Math.min(100, Math.round(value))) : 100;
}

/**
 * Положить картинку в буфер обмена.
 *
 * В Electron 45 у clipboard только асинхронный W3C-интерфейс: writeImage,
 * readImage и availableFormats убраны, write() принимает массив ClipboardItem,
 * а has() возвращает промис. Прежний write({ image }) молча отклонялся, а
 * промис has() всегда был «правдив» — поэтому копирование сообщало об успехе,
 * хотя в буфере ничего не появлялось.
 */
async function writeImageToClipboard(image) {
  if (!image || image.isEmpty()) return { ok: false, reason: "empty-image" };
  try {
    if (typeof clipboard.writeImage === "function") {
      // Electron до 45: синхронный API.
      clipboard.writeImage(image);
    } else if (typeof ClipboardItem === "function" && typeof clipboard.write === "function") {
      const png = image.toPNG();
      if (!png || !png.length) return { ok: false, reason: "empty-image" };
      const item = new ClipboardItem({ "image/png": new Blob([png], { type: "image/png" }) });
      await clipboard.write([item]);
    } else {
      return { ok: false, reason: "clipboard-api" };
    }
    // has() в Electron 45 асинхронный: без await промис всегда «правдив».
    const hasImage = typeof clipboard.has === "function"
      ? await clipboard.has("image/png")
      : typeof clipboard.availableFormats === "function"
        ? clipboard.availableFormats().some((format) => /image/i.test(format))
        : true;
    if (!hasImage) return { ok: false, reason: "clipboard-empty" };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Снимок рамки из окна выделения видео: окно остаётся открытым, запись по
 * этой рамке можно начать следом. copy — в буфер вместо файла.
 */
async function snapFromRegion(rect, copy) {
  const source = regionSnapSource;
  // Кадр «как на экране» (с рамкой видео и её кнопками), если его сняли;
  // иначе — чистая подложка.
  const image = source?.composite || source?.image;
  if (!image || !rect || !(rect.width > 1) || !(rect.height > 1)) {
    return { ok: false, reason: "no-backdrop" };
  }
  const settings = readSettings();
  const format = String(settings.screenshotFormat || "png").toLowerCase();
  const crop = cropBackdrop(image, source.bounds, rect);
  const size = crop.getSize();
  let result;
  if (copy) {
    const copied = await writeImageToClipboard(crop);
    result = copied.ok
      ? { ok: true, copy: true }
      : { ok: false, copy: true, reason: copied.reason, error: copied.error };
  } else {
    const dataUrl = /^jpe?g$/.test(format)
      ? `data:image/jpeg;base64,${crop.toJPEG(shotJpegQuality(settings)).toString("base64")}`
      : crop.toDataURL();
    result = await saveScreenshot({ dataUrl, format });
  }
  log.info("shot", `снимок из окна выделения ${size.width}×${size.height}: ${result.ok ? (copy ? "буфер" : path.basename(result.path)) : result.reason || result.code}`);
  mainWindow?.webContents.send("region:snapped", { ...result, width: size.width, height: size.height });
  return { ...result, width: size.width, height: size.height };
}

/**
 * Снимок экрана как он есть сейчас — вместе с открытым окном выделения видео
 * (рамка, кнопки, подсказка). Поверх него человек выделяет область снимка.
 */
async function captureRegionComposite() {
  const source = regionSnapSource;
  if (!source || !regionWindow) return { ok: false, reason: "no-overlay" };
  try {
    const display=screen.getAllDisplays().find(d=>String(d.id)===String(source.displayId));
    if (!display || ["x","y","width","height"].some(k=>source.bounds[k]!==display.bounds[k]))
      return {ok:false,reason:"display-changed"};
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: {
        width: Math.round(source.bounds.width * display.scaleFactor),
        height: Math.round(source.bounds.height * display.scaleFactor),
      },
    });
    const own = sources.find((s) => String(s.display_id) === String(display.id));
    const shot = own?.thumbnail;
    if (!shot || shot.isEmpty()) return { ok: false, reason: "empty" };
    source.composite = shot;
    log.info("shot", "кадр экрана с окном выделения видео — для снимка поверх");
    return { ok: true, dataUrl: shot.toDataURL() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * @param {"video"|"shot"} intent
 * @param {{still?: boolean, stillFormat?: string}} [opts] still — снимок
 *   области вырезать из замороженной подложки, без отдельного захвата: так
 *   скриншот можно снять поверх идущей записи (сессия захвата в Chromium одна).
 */
async function pickRegion(intent = "video", opts = {}) {
  const still = Boolean(opts.still);
  if (regionWindow) {
    // Молчаливый отказ здесь выглядел как «нажал — оверлей не появился»:
    // поднимаем уже открытое окно и оставляем след в логе.
    log.warn("region", `выделение области уже открыто (${intent}) — поднимаю существующее окно`);
    try {
      if (!regionWindow.isDestroyed()) {
        regionWindow.setAlwaysOnTop(true, "screen-saver");
        regionWindow.show();
        regionWindow.focus();
      }
    } catch {
      /* окно уже закрывается */
    }
    return { ok: false, reason: "busy" };
  }

  const point = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(point);
  const bounds = display.bounds;
  log.info(
    "region",
    `оверлей области (${intent}): дисплей ${display.id} ${bounds.width}×${bounds.height} ` +
      `@${display.scaleFactor}x в (${bounds.x}, ${bounds.y}) · курсор (${point.x}, ${point.y})`,
  );

  return new Promise((resolve) => {
    regionResolve = resolve;
    regionWindow = new BrowserWindow({
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height,
      frame: false,
      transparent: true,
      // Прозрачному окну нужна именно прозрачная подложка: без неё Electron
      // подкладывает белую, и она «засвечивает» экран под оверлеем — видео
      // внутри рамки выглядело размытым.
      backgroundColor: "#00000000",
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      show: false,
      webPreferences: {
        preload: path.join(ROOT, "src", "region", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    regionWindow.setAlwaysOnTop(true, "screen-saver");
    // Поверх идущей записи затемнение и рамка не должны попасть в видео.
    if (capture.active) {
      try {
        regionWindow.setContentProtection(true);
      } catch {
        /* старая Windows без WDA_EXCLUDEFROMCAPTURE — оверлей будет виден в записи */
      }
    }
    // Windows обрезает новое окно по рабочей области: без явного setBounds
    // оверлей не закрывает панель задач, а замороженный снимок (он во весь
    // экран) сжимается по высоте — выделяешь по картинке, а в кадр попадает
    // соседняя область. Растягиваем окно на весь дисплей.
    try {
      regionWindow.setBounds(bounds);
    } catch (err) {
      log.warn("region", `не удалось растянуть оверлей на весь экран: ${err.message}`);
    }
    // Страховка от «зависшего» оверлея: если окно так и не показалось, оно
    // осталось бы в памяти, и все следующие вызовы получали бы busy — снаружи
    // это выглядит как «выделение области больше не открывается вообще».
    let watch = setTimeout(() => {
      if (!regionWindow) return;
      log.error("region", "оверлей области не показался за 4000 мс — закрываю, выделение снова доступно [SR6001]");
      finish(null, "timeout");
    }, 4000);
    const stopWatch = () => {
      if (!watch) return;
      clearTimeout(watch);
      watch = null;
    };
    // Намерение передаём в оверлей: у записи и снимка разные подписи на кнопке
    // подтверждения, и человек видит, что произойдёт по Enter.
    regionWindow.loadFile(path.join(ROOT, "src", "region", "region.html"), {
      // Размер дисплея нужен оверлею, чтобы положить замороженный снимок
      // пиксель в пиксель: иначе он сжимается по высоте.
      query: {
        intent: intent === "shot" ? "shot" : "video",
        w: String(bounds.width),
        h: String(bounds.height),
        // Текущий формат из настроек: оверлей показывает его в списке, чтобы
        // не выбирать заново каждый раз.
        container: String(readSettings().videoContainer || "auto"),
        // Клавиша, которой рамку можно подтвердить повторно: подписываем ею
        // кнопку и подсказку, вместо жёсткого «Enter».
        hotkey: String(
          (intent === "shot" ? readSettings().hotkeys?.regionShot : readSettings().hotkeys?.region) || "",
        ),
        shotKey: String(readSettings().hotkeys?.regionShot || ""),
        // Скрыто ли своё окно из захвата: оверлей подскажет, почему приложение
        // не видно под рамкой.
        selfHidden: readSettings().hideSelf !== false ? "1" : "0",
        // Язык интерфейса оверлея — сразу, без ожидания события от main.
        lang: resolveLang(readSettings().language),
        // Цвета выбранной темы: рамка и кнопки — под стать главному окну.
        ...themeQuery(),
      },
    });
    // Битая загрузка иначе оставляла скрытое окно навсегда: выделение области
    // переставало открываться до перезапуска приложения.
    regionWindow.webContents.on("did-fail-load", (_e, code, description, url) => {
      log.error("region", `оверлей области не загрузился: ${code} ${description} ${url} [SR6002]`);
      finish(null, "load-failed");
    });
    // Фоном — замороженный снимок экрана: живое видео под прозрачным окном
    // композитор отдаёт размытым, а со статичным снимком видно ровно то, что
    // попадёт в кадр, и без потери резкости. Снимок готовим параллельно загрузке
    // страницы, а окно показываем только с ним — иначе мелькает прозрачность.
    let backdropImage = null;
    const backdropPromise = desktopCapturer
      .getSources({
        types: ["screen"],
        // В физических пикселях: из подложки вырезаются снимки, и на экране
        // 150 % в логических пикселях они вышли бы мыльными.
        thumbnailSize: {
          width: Math.round(display.bounds.width * display.scaleFactor),
          height: Math.round(display.bounds.height * display.scaleFactor),
        },
      })
      .then((sources) => {
        const own =
          sources.find((s) => String(s.display_id) === String(display.id));
        const shot = own?.thumbnail;
        if (!shot || shot.isEmpty()) return null;
        // Держим и nativeImage: из него вырежем заглушку ровно по области,
        // чтобы первые кадры записи совпадали с тем, что человек выделил.
        backdropImage = shot;
        regionSnapSource = { intent, bounds, displayId:display.id, image: shot };
        return shot.toDataURL();
      })
      .catch(() => null);

    regionWindow.webContents.once("did-finish-load", async () => {
      const url = await Promise.race([
        backdropPromise,
        new Promise((resolve) => setTimeout(() => resolve(null), 700)),
      ]);
      if (!regionWindow) return;
      if (url) regionWindow.webContents.send("region:backdrop", url);
      regionWindow.show();
      regionWindow.focus();
      stopWatch();
      log.info("region", `оверлей показан: замороженная подложка ${url ? "есть" : "нет"}`);
      // Пока человек выделяет рамку, рендерер успевает открыть захват: WGC
      // отдаёт первый кадр через 4–5 с, и эта пауза прячется за выделением.
      // Только для записи: снимку области прогрев не нужен, а открытый захват
      // висел бы зря.
      if (intent === "video") {
        mainWindow?.webContents.send("region:display", {
          displayId: display.id,
          bounds: display.bounds,
          scaleFactor: display.scaleFactor,
        });
      }
    });

    const finish = (rect, failure) => {
      stopWatch();
      const done = regionResolve;
      regionResolve = null;
      regionFinish = null;
      regionSnapSource = null;
      if (regionWindow) {
        const win = regionWindow;
        regionWindow = null;
        try {
          // Сначала прячем, потом уничтожаем: WGC успевает снять кадр с ещё
          // видимым оверлеем, и в снимок области попадало затемнение и рамка
          // (на снимке это выглядело как «размазанная картинка»).
          win.hide();
          win.destroy();
        } catch {
          /* уже закрыто */
        }
      }
      if (!done) return;
      if (!rect) {
        log.info("region", `выделение области не подтверждено: ${failure || "cancelled"}`);
        done({ ok: false, reason: failure || "cancelled" });
        return;
      }
      // Пауза на кадр композитора: за это время экран перерисовывается без
      // оверлея, и захват начинается уже с чистого рабочего стола.
      log.info(
        "region",
        `область подтверждена: ${rect.width}×${rect.height} в (${rect.x}, ${rect.y}), ` +
          `дисплей ${display.id} ${bounds.width}×${bounds.height}`,
      );
      // Заглушка первых кадров: вырезаем выделенную область из снимка экрана,
      // снятого перед показом оверлея. WGC отдаёт живой кадр через 4–5 с,
      // и без заглушки видео начиналось бы с чёрного прямоугольника.
      let placeholder = null;
      try {
        if (backdropImage) {
          const cropped = cropBackdrop(backdropImage, bounds, rect);
          // Заглушка — в логических пикселях, как и холст записи.
          placeholder = cropped
            .resize({ width: Math.max(2, Math.round(rect.width)), height: Math.max(2, Math.round(rect.height)) })
            .toDataURL();
        }
      } catch (err) {
        log.warn("region", `заглушка области не сделана: ${err.message}`);
      }
      // Снимок поверх записи: та же подложка, но в полном разрешении.
      let stillUrl = null;
      if (still && backdropImage) {
        try {
          const crop = cropBackdrop(backdropImage, bounds, rect);
          const jpeg = /^jpe?g$/i.test(String(opts.stillFormat || ""));
          stillUrl = jpeg
            ? `data:image/jpeg;base64,${crop.toJPEG(shotJpegQuality()).toString("base64")}`
            : crop.toDataURL();
        } catch (err) {
          log.warn("region", `снимок из подложки не вырезан: ${err.message}`);
        }
      }
      setTimeout(() => {
        done({
          ok: true,
          still: stillUrl,
          // copy — значит «снять и положить в буфер», редактор не открываем.
          copy: Boolean(rect.copy),
          region: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          placeholder,
          // Формат, выбранный в оверлее (только для видео).
          container: rect.container ?? null,
          displayId: display.id,
          displaySize: { width: display.bounds.width, height: display.bounds.height },
          scaleFactor: display.scaleFactor,
        });
      }, OVERLAY_CLEAR_MS);
    };

    regionFinish = finish;

    regionWindow.on("closed", () => {
      stopWatch();
      const done = regionResolve;
      regionResolve = null;
      regionFinish = null;
      regionWindow = null;
      if (done) {
        log.info("region", "окно выделения области закрыто без подтверждения");
        done({ ok: false, reason: "cancelled" });
      }
    });

    if (SELFTEST_MODES) {
      // Сценарий оверлеев для прогона: 1 — перетаскивание, 2 — Esc, 3 — снимок
      // области, 4 — клавиша «выделить и записать видео». Очередь, а не счётчик:
      // шаги теста можно переставлять, не перенумеровывая ветки.
      const step = REGION_SCRIPT[regionAttempts] ?? "drag";
      regionAttempts += 1;
      if (step === "cancel") simulateRegionCancel(regionWindow);
      else simulateRegionDrag(regionWindow);
    }
  });
}

/** Тестовый прогон: второй оверлей закрываем Esc, как это сделал бы человек. */
function simulateRegionCancel(win) {
  win.webContents.once("did-finish-load", () => {
    setTimeout(() => {
      try {
        win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
        win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
      } catch {
        /* окно уже закрыто */
      }
    }, 500);
  });
}

/** Тестовый прогон оверлея: тянем рамку 130,120 → 520,420 без участия человека. */
/**
 * Тестовый прогон: рисуем рамку, тянем правый нижний угол, переносим крестиком
 * и подтверждаем Enter — так проверяются все три жеста оверлея области.
 */
function simulateRegionDrag(win) {
  const steps = [
    // 1. рамка 130,120 → 520,420
    { type: "mouseDown", x: 130, y: 120 },
    { type: "mouseMove", x: 300, y: 260 },
    { type: "mouseMove", x: 520, y: 420 },
    { type: "mouseUp", x: 520, y: 420 },
    // 2. правый нижний угол: +60/+40 → 450×340
    { type: "mouseDown", x: 520, y: 420 },
    { type: "mouseMove", x: 550, y: 440 },
    { type: "mouseMove", x: 580, y: 460 },
    { type: "mouseUp", x: 580, y: 460 },
    // 3. крестик на верхней линии: переносим рамку на -20/-20
    { type: "mouseDown", x: 355, y: 104 },
    { type: "mouseMove", x: 345, y: 94 },
    { type: "mouseMove", x: 335, y: 84 },
    { type: "mouseUp", x: 335, y: 84 },
    // 4. подтверждение
    { type: "keyDown", keyCode: "Enter" },
    { type: "keyUp", keyCode: "Enter" },
  ];
  win.webContents.once("did-finish-load", () => {
    steps.forEach((step, index) => {
      setTimeout(() => {
        try {
          const payload = step.type === "keyDown" || step.type === "keyUp"
            ? { type: step.type, keyCode: step.keyCode }
            : { ...step, button: "left", clickCount: 1 };
          win.webContents.sendInputEvent(payload);
        } catch {
          /* окно уже закрыто */
        }
      }, 400 + index * 140);
    });
  });
}

// ─────────────────────────────────────────────────────────── ffmpeg

let ffmpegSource = "path"; // откуда взялся ffmpeg: "path" (свой в PATH) или "auto" (скачан)

/** Команда запуска ffmpeg: из PATH или скачанная копия. */
function ffmpegBin() {
  return ffmpegPath || "ffmpeg";
}

/** Команда запуска ffprobe: из PATH или скачанная копия. */
function ffprobeBin() {
  return ffprobePath || "ffprobe";
}

/**
 * События автодоставки ffmpeg: пишем в лог и показываем в интерфейсе.
 * На «ready» ffmpeg уже скачан и проверен — после этого доступны все форматы,
 * и можно повторно попытаться починить .part-файлы, которым ffmpeg не хватало.
 */
function handleFfmpegEvent(event) {
  const summary = {
    start: "своего ffmpeg нет — скачиваю в %APPDATA%\\Screen Revesane\\tools",
    download: `источник: ${event.source}`,
    progress: `загрузка ${Number(event.percent) || 0}%`,
    extract: `распаковка (${event.source})`,
    retry: `${event.source}: не получилось — ${event.error}`,
    ready: `готово (${event.source})`,
    failed: `не удалось: ${event.error}`,
  }[event.phase];
  if (summary) {
    if (event.phase === "failed" || event.phase === "retry") log.warn("ffmpeg", summary);
    else log.info("ffmpeg", summary);
  }
  if (event.phase === "ready") {
    ffmpegPath = event.ffmpegPath;
    ffprobePath = event.ffprobePath;
    ffmpegSource = "auto";
    mainWindow?.webContents.send("ffmpeg:state", { phase: "ready" });
    void recoverPartFiles().catch((err) => log.error("capture", `recoverPartFiles: ${err.message}`));
  } else if (event.phase === "failed") {
    mainWindow?.webContents.send("ffmpeg:state", { phase: "failed", error: event.error });
  } else if (event.phase === "start") {
    mainWindow?.webContents.send("ffmpeg:state", { phase: "start" });
  } else if (event.phase === "progress") {
    mainWindow?.webContents.send("ffmpeg:state", { phase: "progress", percent: event.percent });
  }
}

/**
 * Где искать ffmpeg/ffprobe. GUI-приложения на macOS получают урезанный PATH
 * без /opt/homebrew/bin и /usr/local/bin, поэтому установленный brew ffmpeg
 * нужно проверять по явным путям — имя «ffmpeg» там не найдётся.
 */
const FFMPEG_CANDIDATES = ["ffmpeg", "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"];
const FFPROBE_CANDIDATES = ["ffprobe", "/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe"];

/** Первый рабочий кандидат из списка: полный путь или имя (в PATH). */
function probeBinary(candidates, marker) {
  return new Promise((resolve) => {
    let index = 0;
    const tryNext = () => {
      if (index >= candidates.length) {
        resolve(null);
        return;
      }
      const file = candidates[index];
      index += 1;
      let out = "";
      let child;
      try {
        child = spawn(file, ["-hide_banner", "-version"], { windowsHide: true });
      } catch {
        tryNext();
        return;
      }
      child.stdout.on("data", (chunk) => {
        out += String(chunk);
      });
      child.on("error", () => tryNext());
      child.on("close", (code) => {
        if (code === 0 && new RegExp(marker, "i").test(out)) resolve(file);
        else tryNext();
      });
    };
    tryNext();
  });
}

function probeFfmpeg() {
  return probeBinary(FFMPEG_CANDIDATES, "ffmpeg version");
}

function probeFfprobe() {
  return probeBinary(FFPROBE_CANDIDATES, "ffprobe version");
}

/** Проверяет, что энкодер реально работает: FFmpeg может его знать, а GPU — нет. */
function encoderWorks(key) {
  if (!H264_ENCODERS[key]) return Promise.resolve(false);
  if (!encoderProbe.has(key)) {
    const test = runFfmpeg([
      "-f", "lavfi",
      "-i", "color=c=black:s=256x144:d=0.2",
      ...H264_ENCODERS[key].args,
      "-an", "-f", "null", "-",
    ]).then((result) => result.ok);
    encoderProbe.set(key, test);
  }
  return encoderProbe.get(key);
}

/**
 * Выбирает H.264-энкодер для финального файла.
 * auto — сначала NVENC, потом QSV, иначе x264. Если выбранный аппаратный
 * энкодер не запускается, молча откатываемся на x264, чтобы запись не осталась
 * с профилем Baseline. copy — совсем без перекода (для тех, кому важна скорость).
 */
async function chooseH264Encoder(settings) {
  const wanted = String(settings.videoEncoder || "auto").toLowerCase();
  const pick = (key, note = null) => ({
    key,
    label: H264_ENCODERS[key]?.label || key,
    args: H264_ENCODERS[key]?.args || [],
    note,
  });
  if (wanted === "copy") return { key: "copy", label: "copy", args: [], note: null };
  if (wanted === "x264") return pick("x264");
  if (wanted === "nvenc" || wanted === "qsv") {
    if (await encoderWorks(wanted)) return pick(wanted);
    return pick("x264", I18N.t("{0} недоступен — использую x264", H264_ENCODERS[wanted].label));
  }
  for (const key of ["nvenc", "qsv"]) {
    if (await encoderWorks(key)) return pick(key);
  }
  return pick("x264");
}

function audioTailArgs(settings) {
  const out = ["-c:a", "aac", "-b:a", `${Number(settings.audioQuality) || 192}k`];
  if (Number(settings.sampleRate)) out.push("-ar", String(settings.sampleRate));
  if (Number(settings.channels)) out.push("-ac", String(settings.channels));
  return out;
}
function resolveCodecs(target, settings) {
  const allowed = CONTAINER_CODECS[target];
  if (!allowed) return null;
  const wantedVideo = String(settings.videoCodec || "auto").toLowerCase();
  const wantedAudio = String(settings.audioCodec || "auto").toLowerCase();
  const videoKey = allowed.video.includes(wantedVideo) ? wantedVideo : allowed.video[0];
  const audioKey = allowed.audio.includes(wantedAudio) ? wantedAudio : allowed.audio[0];
  const replaced =
    (wantedVideo !== "auto" && videoKey !== wantedVideo) ||
    (wantedAudio !== "auto" && audioKey !== wantedAudio);
  return {
    videoKey,
    audioKey,
    note: replaced
      ? I18N.t(
          "кодеки подогнаны под {0}: {1} + {2}",
          target.toUpperCase(),
          I18N.t(VIDEO_CODECS[videoKey].label),
          I18N.t(AUDIO_CODECS[audioKey].label),
        )
      : null,
  };
}

/** Контейнер по умолчанию для явно выбранного кодека (когда контейнер «как у Chromium»). */
function containerForCodec(codec) {
  return {
    h264: "mp4",
    hevc: "mp4",
    mpeg4: "mkv",
    prores: "mov",
    vp9: "webm",
    vp8: "webm",
    wmv2: "wmv",
  }[codec] ?? "mp4";
}

async function convertContainer(sourcePath, target, {settings,probe,wmPlan=null,forceHigh=false}={}) {
  const ext=CONTAINER_EXT[target];
  if(!Object.hasOwn(CONTAINER_EXT,target)) throw Error("Неверный контейнер");
  const cfg=resolveCodecs(target,settings);
  const requested=cfg||{videoKey:"gif",audioKey:null};
  const plan=media.planVideo({container:target,ext:probe?.format?.includes("webm")?".webm":probe?.format?.includes("mp4")?".mp4":path.extname(sourcePath),settings,probe,watermark:wmPlan,...requested});
  if(plan.direct && !forceHigh) return {path:sourcePath,converted:false,note:cfg.note};
  if(!ffmpegPath) throw Error("Для экспорта нужен FFmpeg");
  const out=tempName(path.join(path.dirname(sourcePath),"out"+ext));
  const args=["-i",sourcePath];
  let note=cfg?.note||null;
  if(target==="gif") {
    args.push("-an","-vf","fps=15,scale=iw:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse","-loop","0");
    if(wmPlan) note=I18N.t("GIF сохранён без водяного знака");
  } else {
    if(wmPlan?.mode==="image") args.push(...wmPlan.extraInputs,"-filter_complex",wmPlan.filterComplex,...wmPlan.maps);
    if(wmPlan?.mode==="text") args.push("-vf",wmPlan.videoFilter);
    if(plan.copyVideo && !forceHigh) args.push("-c:v","copy");
    else {
      if(cfg.videoKey==="h264") {
        const enc=await chooseH264Encoder(settings);
        args.push(...(enc.key==="copy"?H264_ENCODERS.x264.args:enc.args));
        note=enc.note||note;
      } else args.push(...VIDEO_CODECS[cfg.videoKey].args);
      const cap=Math.round(Number(settings.bitrateKbps)||0);
      if(cap>0 && ["h264","hevc"].includes(cfg.videoKey)) args.push("-maxrate",cap+"k","-bufsize",(2*cap)+"k");
      args.push("-g",String(Math.max(1,Math.round((settings.fps||30)*(settings.keyframeSec||1)))));
    }
    if(plan.copyAudio) args.push("-c:a","copy");
    else {
      args.push(...AUDIO_CODECS[cfg.audioKey].args((Number(settings.audioQuality)||192)+"k"));
      if(Number(settings.channels)) args.push("-ac",String(settings.channels));
      if(Number(settings.sampleRate)) args.push("-ar",String(settings.sampleRate));
    }
    if(["mp4","mov","f4v"].includes(target)) args.push("-movflags","+faststart");
    if(target==="f4v") args.push("-f","mp4");
    if(target==="ts") args.push("-f","mpegts");
    if(target==="wmv") args.push("-f","asf");
  }
  const r=await runFfmpeg([...args,out]);
  if(!r.ok){await fsp.unlink(out).catch(()=>{});throw Error(r.error||"FFmpeg");}
  return {path:out,converted:true,note};
}
async function convertAudio(sourcePath, format, settings) {
  const key = String(format || "mp3").toLowerCase();
  const spec = Object.hasOwn(AUDIO_ARGS,key) ? AUDIO_ARGS[key] : null;
  if (!spec) return { path: sourcePath, converted: false, note: I18N.t("аудиоформат {0} не поддержан", format) };
  if (!ffmpegPath) return { path: sourcePath, converted: false, note: I18N.t("ffmpeg нет — сохранён исходный контейнер") };

  const codec = {
    mp3: ["-c:a", "libmp3lame"],
    m4a: ["-c:a", "aac", "-f", "ipod"],
    wma: ["-c:a", "wmav2", "-f", "asf"],
    aac: ["-c:a", "aac", "-f", "adts"],
    opus: ["-c:a", "libopus", "-f", "opus"],
    flac: ["-c:a", "flac"],
    wav: ["-c:a", "pcm_s16le"],
  }[key];

  const args = ["-i", sourcePath, "-vn", ...codec];
  if (!["flac", "wav"].includes(key)) {
    args.push("-b:a", `${Number(settings.audioQuality) || 192}k`);
  }
  if (Number(settings.sampleRate)) args.push("-ar", String(settings.sampleRate));
  if (Number(settings.channels)) args.push("-ac", String(settings.channels));

  const outPath = sourcePath.replace(/\.[^.]+$/, "") + spec.ext;
  const run = await runFfmpeg([...args, outPath]);
  if (!run.ok) return { path: sourcePath, converted: false, note: run.error };
  return { path: outPath, converted: true };
}

/** Картинка целиком в data URL — чтобы canvas не «портился» file://-источником. */
async function readImageAsDataUrl(filePath) {
  if (!filePath) return { ok: false, reason: "no-file" };
  try {
    const st = await fsp.stat(filePath);
    if (st.size > 120 * 1024 * 1024) return { ok: false, reason: "too-large" };
    const buffer = await fsp.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const mime = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg"
      : ext === ".webp" ? "image/webp"
      : ext === ".bmp" ? "image/bmp"
        : ext === ".gif" ? "image/gif"
          : ext === ".tiff" || ext === ".tif" ? "image/tiff"
            : "image/png";
    return { ok: true, dataUrl: `data:${mime};base64,${buffer.toString("base64")}`, size: st.size };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** Сохранение размеченной копии скриншота рядом с оригиналом. */
async function saveAnnotated(payload) {
  const dataUrl = payload?.dataUrl;
  if (!dataUrl) return { ok: false, reason: "no-image" };
  const format = String(payload?.format || "png").toLowerCase();
  const ext = format === "jpg" || format === "jpeg" ? ".jpg" : ".png";
  const dir = shotsDir();
  await fsp.mkdir(dir, { recursive: true });

  const base = path.basename(String(payload?.baseName || "shot")).replace(/[<>:"|?*]/g,"_").replace(/\.[^.]+$/, "");
  const stamp = stampName("").replace("ScreenRevesane_", "");
  const outPath = await uniquePath(path.join(dir, `${base}_markup_${stamp}${ext}`));
  const base64 = String(dataUrl).replace(/^data:image\/[a-z+]+;base64,/, "");
  await fsp.writeFile(outPath,Buffer.from(base64,"base64"),{flag:"wx"});
  await library.remember(outPath);
  return { ok: true, path: outPath, size: (await fsp.stat(outPath)).size };
}

/** Метаданные файла через ffprobe (нужны для склейки и смены скорости). */
function probeMedia(filePath) {
  return new Promise((resolve) => {
    if (!ffprobePath) return resolve(null);
    const child = spawn(
      ffprobeBin(),
      ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", filePath],
      { windowsHide: true },
    );
    let out = "";
    child.stdout.on("data", (d) => {
      out += String(d);
    });
    child.stderr?.resume();
    const probeTimeout=setTimeout(()=>{try{child.kill()}catch{}resolve(null)},15000);
    child.on("error", () => { clearTimeout(probeTimeout);resolve(null);});
    child.once("close",()=>clearTimeout(probeTimeout));
    child.on("close", (code) => {
      if (code !== 0) return resolve(null);
      try {
        const parsed = JSON.parse(out);
        const video = (parsed.streams ?? []).find((s) => s.codec_type === "video");
        const audio = (parsed.streams ?? []).find((s) => s.codec_type === "audio");
        resolve({
          format: String(parsed.format?.format_name||""),
          width: Number(video?.width) || 0,
          height: Number(video?.height) || 0,
          codec: String(video?.codec_name || ""),
          profile: String(video?.profile || ""),
          pixFmt: String(video?.pix_fmt || ""),
          hasAudio: Boolean(audio),
          audioCodec: String(audio?.codec_name || ""),
          duration: Number(parsed.format?.duration) || Number(video?.duration) || Number(audio?.duration) || 0,
          videoDuration: Number(video?.duration)||0,
          audioDuration: Number(audio?.duration)||0,
        });
      } catch {
        resolve(null);
      }
    });
  });
}

function editorWrite(dest,args,expectAudio=false) {
  return media.editFile({dest,args,expectAudio,run:runFfmpeg,probe:probeMedia,verify:!!ffprobePath,remember:p=>library.remember(p)});
}
async function mergeMedia({paths}) {
  if(!Array.isArray(paths)||paths.length<2) return {ok:false,reason:"need-two"};
  if(!ffmpegPath||!ffprobePath) return {ok:false,reason:"no-ffmpeg"};
  try {
    const probes=[];
    for(const p of paths) probes.push(await probeMedia(p));
    const {args,audio}=media.joinArgs(paths,probes,readSettings());
    const result=await editorWrite(path.join(path.dirname(paths[0]),stampName("")+"_merged.mp4"),args,audio);
    return {...result,audio,merged:paths.length};
  } catch(err){return {ok:false,error:err.message};}
}
async function speedMedia({filePath,speed}) {
  const factor=Number(speed);
  if(![0.5,1.5,2].includes(factor)) return {ok:false,reason:"invalid-speed"};
  const probe=await probeMedia(filePath);
  if(!probe?.width) return {ok:false,reason:"no-video"};
  const dest=filePath.replace(/\.[^.]+$/,"")+"_x"+String(factor).replace(".","_")+media.editorExt(filePath);
  const args=["-i",filePath,"-vf","setpts=(PTS-STARTPTS)/"+factor,
    ...(probe.hasAudio ? ["-af","atempo="+factor] : ["-an"]),...media.editorArgs(dest,readSettings())];
  const result=await editorWrite(dest,args,probe.hasAudio);
  return {...result,speed:factor,durationBefore:probe.duration};
}
async function exportHigh({filePath}) {
  const probe=await probeMedia(filePath);
  if(!probe?.width) return {ok:false,reason:"no-video"};
  const settings={...readSettings(),videoCodec:"h264",audioCodec:"aac",fastSave:false};
  let r;
  try {
    r=await convertContainer(filePath,"mp4",{probe,settings,forceHigh:true});
    const p=await probeMedia(r.path);
    if(!media.valid(p,false,probe.hasAudio) || !/high/i.test(p.profile) || media.shortBy(p,probe.duration*1000)) throw Error("Проверка экспорта не пройдена");
    const file=await publish(r.path,filePath.replace(/\.[^.]+$/,"")+"_High.mp4");
    await library.remember(file);
    return {ok:true,path:file};
  } catch(err){return {ok:false,error:err.message};}
  finally {if(r?.path && r.path!==filePath) await fsp.unlink(r.path).catch(()=>{});}
}
function runFfmpeg(args) {
  return new Promise((resolve) => {
    const child = spawn(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-nostdin", "-n", ...args], { windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += String(d);
      if (stderr.length > 6000) stderr = stderr.slice(-6000);
    });
    child.on("error", (err) => resolve({ ok: false, error: err.message }));
    child.on("close", (code) =>
      resolve(code === 0 ? { ok: true } : { ok: false, error: stderr.trim() || `ffmpeg exited ${code}` }),
    );
  });
}

/**
 * То же, но с прогрессом: ffmpeg пишет в stdout пары key=value с текущим
 * временем готового потока. Нужно для долгих операций (сборка прокси).
 */
function runFfmpegProgress(args, onTick) {
  return new Promise((resolve) => {
    const child = spawn(
      ffmpegBin(),
      [
        "-hide_banner", "-loglevel", "error", "-nostats",
        "-progress", "pipe:1", "-stats_period", "0.2",
        "-n", ...args,
      ],
      { windowsHide: true },
    );
    let stderr = "";
    let buffer = "";
    let lastTick = 0;
    child.stdout.on("data", (chunk) => {
      buffer += String(chunk);
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const matched = /^out_time_us=(\d+)/.exec(line.trim());
        if (!matched) continue;
        const outSec = Number(matched[1]) / 1e6;
        if (!Number.isFinite(outSec)) continue;
        const now = Date.now();
        // Не чаще пяти событий в секунду: рендереру больше не нужно.
        if (now - lastTick < 200) continue;
        lastTick = now;
        try {
          onTick?.(outSec);
        } catch {
          /* обработчик не должен ронять конвейер */
        }
      }
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
      if (stderr.length > 6000) stderr = stderr.slice(-6000);
    });
    child.on("error", (err) => resolve({ ok: false, error: err.message }));
    child.on("close", (code) =>
      resolve(code === 0 ? { ok: true } : { ok: false, error: stderr.trim() || `ffmpeg exited ${code}` }),
    );
  });
}

async function trimMedia({ filePath, startSec, endSec, accurate = true }) {
  if (!filePath) return { ok: false, reason: "no-file" };
  if (!ffmpegPath) return { ok: false, reason: "no-ffmpeg" };
  const start = Math.max(0, Number(startSec) || 0);
  const end = Math.max(start + 0.2, Number(endSec) || 0);
  const ext = path.extname(filePath) || ".mp4";
  const base = path.basename(filePath, ext);
  const stamp = `${start.toFixed(2)}-${end.toFixed(2)}`.replace(/\./g, "s");
  const dest=path.join(path.dirname(filePath),base+"_trim_"+stamp+(accurate?media.editorExt(filePath):ext));
  const args=["-ss",String(start),"-i",filePath,"-t",String(end-start),
    ...(accurate?media.editorArgs(dest,readSettings()):["-c","copy"])];
  const result=await editorWrite(dest,args,Boolean((await probeMedia(filePath))?.hasAudio));
  return {...result,accurate,durationSec:end-start};
}

async function snapshotFromVideo({ filePath, atSec }) {
  if (!ffmpegPath) return { ok: false, reason: "no-ffmpeg" };
  if (!filePath) return { ok: false, reason: "no-file" };
  const dir = shotsDir();
  await fsp.mkdir(dir, { recursive: true });
  const outPath = path.join(dir, stampName(".png"));
  return editorWrite(outPath,["-ss",String(Math.max(0,Number(atSec)||0)),"-i",filePath,"-frames:v","1"],false);
}

async function deleteMedia({ filePath }) {
  if (!filePath) return { ok: false, reason: "no-file" };
  try {
    if (busy() || clearing || editorJobs.size || !await inLibrary(filePath,roots())) return {ok:false,reason:"busy"};
    const initial=await identity(filePath);
    if (!await library.owned(filePath)) {
      const choice=await dialog.showMessageBox(mainWindow,{
        type:"warning",buttons:[I18N.t("Отмена"),I18N.t("Переместить в корзину")],cancelId:0,defaultId:0,
        message:I18N.t("Этот файл не зарегистрирован в программе или был изменён. Переместить его в корзину?"),
        detail:filePath,
      });
      if (choice.response!==1) return {ok:false,canceled:true};
    }
    if (!await inLibrary(filePath,roots()) || await identity(filePath)!==initial) return {ok:false,reason:"changed"};
    await shell.trashItem(filePath);
    await library.update(entries=>entries.delete(key(filePath))).catch(()=>{});
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function sendPreviewProgress(payload) {
  try {
    mainWindow?.webContents.send("preview:progress", payload);
  } catch {
    /* окно уже закрыто */
  }
}

/**
 * Chromium играет MP4/WebM, но не H.264 внутри MKV и не GIF в <video>.
 * Для таких файлов собираем лёгкий прокси в temp, чтобы редактор всё же
 * показывал картинку; обрезка при этом всегда идёт по оригиналу.
 * Ход сборки уходит в окно событиями preview:progress: на длинной записи
 * перекод занимает заметное время и не должен выглядеть зависанием.
 */
async function makePreview(filePath, options = {}) {
  if (!filePath) return fail("SR3001", { reason: "no-file" });
  const ext = path.extname(filePath).toLowerCase();
  const playable = [".mp4", ".webm", ".mov"].includes(ext);
  if (playable) return { ok: true, url: pathToFileURL(filePath).href, direct: true };
  if (!ffmpegPath) {
    log.warn("preview", `прокси недоступен: нет ffmpeg, отдаю файл как есть [SR5001]`);
    return { ok: true, url: pathToFileURL(filePath).href, direct: true, note: I18N.t("прокси недоступен: нет ffmpeg") };
  }

  const previewDir = path.join(app.getPath("temp"), "screen-revesane-preview");
  await fsp.mkdir(previewDir, { recursive: true });
  const st = await fsp.stat(filePath).catch(() => null);
  if (!st) return fail("SR3001", { reason: "not-found" });
  const key = createHash("sha256").update(JSON.stringify([filePath,await identity(filePath)])).digest("hex");
  const outPath = path.join(previewDir,key+".mp4");
  const partPath = tempName(outPath);
  const note = I18N.t("предпросмотр в пониженном качестве");

  let ready = false;
  // force — пересобрать прокси заново. Нужен самопроверке (иначе готовый кэш
  // даёт единственное событие «done» и проверка прогресса ложно падает) и
  // пригодится, если кэш побился.
  if (!options.force) {
    try {
      ready = (await fsp.stat(outPath)).size > 1024;
    } catch {
      ready = false;
    }
  }
  if (ready) {
    sendPreviewProgress({ filePath, phase: "done", percent: 100, cached: true, note });
    return { ok: true, url: pathToFileURL(outPath).href, direct: false, note, cached: true };
  }

  sendPreviewProgress({ filePath, phase: "probe", percent: 0, message: I18N.t("читаю длительность записи") });
  const probe = await probeMedia(filePath);
  const durationSec = Number(probe?.duration) || 0;

  sendPreviewProgress({
    filePath,
    phase: "encode",
    percent: 0,
    durationSec,
    message: I18N.t("перекодирую в H.264 для проигрывания"),
  });
  const run = await runFfmpegProgress(
    [
      "-i", filePath,
      "-vf", "scale='min(1280,iw)':-2",
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28",
      "-c:a", "aac", "-b:a", "96k",
      "-movflags", "+faststart",
      partPath,
    ],
    (outSec) => {
      const percent = durationSec > 0
        ? Math.min(99, Math.max(0, Math.round((outSec / durationSec) * 100)))
        : 0;
      sendPreviewProgress({ filePath, phase: "encode", percent, outSec, durationSec });
    },
  );
  if (!run.ok) {
    await fsp.rm(partPath, { force: true }).catch(() => {});
    sendPreviewProgress({ filePath, phase: "error", percent: 0, error: run.error });
    log.error("preview", `прокси не собрался для ${path.basename(filePath)}: ${String(run.error).slice(0, 300)} [SR3001]`);
    return fail("SR3001", { error: run.error });
  }
  try {
    if (ffprobePath && !media.valid(await probeMedia(partPath),false,probe?.hasAudio)) throw Error("Ошибка проверки предпросмотра");
    await fsp.rename(partPath, outPath);
  } catch (err) {
    await fsp.rm(partPath, { force: true }).catch(() => {});
    sendPreviewProgress({ filePath, phase: "error", percent: 0, error: err.message });
    log.error("preview", `не удалось переименовать прокси ${path.basename(partPath)}: ${err.message} [SR3001]`);
    return fail("SR3001", { error: err.message });
  }
  sendPreviewProgress({ filePath, phase: "done", percent: 100, durationSec, note });
  log.info("preview", `прокси готов: ${path.basename(outPath)} (${durationSec ? `${Math.round(durationSec)} с` : "длительность неизвестна"})`);
  return { ok: true, url: pathToFileURL(outPath).href, direct: false, note };
}

// ─────────────────────────────────────────────────────────── запись

function stampName(ext) {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  // Миллисекунды в имени: две записи подряд не перезапишут друг друга.
  return `ScreenRevesane_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}${ext}`;
}

/** Не перезаписывать существующие файлы: добавляет _2, _3 … */
async function uniquePath(candidate) {
  const exists = async (target) => {
    try {
      await fsp.access(target);
      return true;
    } catch {
      return false;
    }
  };
  if (!(await exists(candidate))) return candidate;
  const ext = path.extname(candidate);
  const base = candidate.slice(0, candidate.length - ext.length);
  for (let index = 2; index < 1000; index += 1) {
    const next = `${base}_${index}${ext}`;
    if (!(await exists(next))) return next;
  }
  return candidate;
}

function displayChanged(display) {
  armEpoch++;
  capture.prewarmTarget=null;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("sources:changed");
  if (capture.active && capture.target?.kind==="screen" &&
      (capture.target.displayId==null || String(capture.target.displayId)===String(display.id))) {
    capture.session.displayChanged=true;
    mainWindow.webContents.send("record:command","stop");
  }
}
function displayForTarget(target) {
  if (!target) return null;
  const displays = screen.getAllDisplays();
  if (target.kind==="screen" && target.displayId==null && displays.length>1) return null;
  if (target.displayId!=null && target.kind==="screen") {
    const byId = displays.find((d) => String(d.id) === String(target.displayId));
    return byId ?? null;
  }
  return screen.getPrimaryDisplay();
}

const DISK_RESERVE=128*1024*1024;
async function freeBytes(dir) {
  const stat=await fsp.statfs(dir);
  return Number(stat.bavail)*Number(stat.bsize);
}
function captureFault(err) {
  if(capture.issue) return;
  capture.issue=err;
  log.error("capture",String(err.message)+" [SR1001]");
  if(!mainWindow?.isDestroyed())mainWindow?.webContents.send("record:command","stop");
}
function releaseCapture() {
  clearTimeout(capture.autostopTimer);
  clearInterval(capture.cursorTimer);
  clearInterval(capture.diskTimer);
  capture.active=false; capture.target=null; capture.audioTarget=null; capture.prewarmTarget=null;
  hidePanel(); hideRecordingFrame();
  setSelfProtection(readSettings().hideSelf!==false);
}
function idleCapture() {
  Object.assign(capture,{phase:"idle",session:null,sink:null,settings:null,finalizing:null,issue:null,autostopArmedAt:0});
}
async function startCapture(payload) {
  if (busy() || quittingAfterSave) return fail("SR1003",{reason:"already-recording"});
  const target=payload?.target;
  if(typeof target?.sourceId!=="string" || !["screen","window"].includes(target.kind) ||
      !target.sourceId.startsWith(target.kind+":") || (payload.region && target.kind!=="screen") ||
      (target.kind==="screen" && !displayForTarget(target))) return fail("SR1002",{reason:"display-changed"});
  const settings=readSettings();
  const dir=outputDir();
  const ext=payload.ext===".mp4"?".mp4":".webm";
  const base=stampName("");
  const filePath=path.join(dir,base+ext);
  armEpoch++; capture.phase="opening"; capture.audioTarget=null; capture.prewarmTarget=null;
  try {
    const region=payload.region;
    if(region) {
      const d=screen.getAllDisplays().find(x=>String(x.id)===String(region.displayId));
      if(!d || String(target.displayId)!==String(d.id) ||
          d.bounds.width!==region.displaySize?.width || d.bounds.height!==region.displaySize?.height ||
          (region.scaleFactor && d.scaleFactor!==region.scaleFactor) ||
          ![region.x,region.y,region.width,region.height].every(Number.isFinite) ||
          region.width<2 || region.height<2 || region.x<0 || region.y<0 ||
          region.x+region.width>d.bounds.width || region.y+region.height>d.bounds.height) {
        idleCapture(); return fail("SR1002",{reason:"display-changed"});
      }
    }
    await fsp.mkdir(dir,{recursive:true});
    if(await freeBytes(dir).catch(()=>Infinity)<DISK_RESERVE) throw Error(I18N.t("Недостаточно места на диске"));
    const sess=await library.begin(dir,base,ext,Boolean(payload.audio));
    capture.session=sess;
    capture.settings=settings;
    if (target.kind==="screen" && !displayForTarget(target)) throw Error(I18N.t("Экран недоступен"));
    capture.target=target;
    capture.sink=await Sink.open(sess.source,captureFault);
    capture.active=true;capture.startedAt=Date.now();capture.phase="recording";
    setSelfProtection(!payload.selfVisible && settings.hideSelf!==false);
    log.info("capture","старт: "+target.kind+" → "+path.basename(filePath)+" / "+sess.id);
    const minutes=Number(settings.autostopMin)||0;
    capture.autostopMin=minutes;
    capture.cursorTimer=setInterval(()=>{
      if(!capture.active || !readSettings().cursorHighlight) return;
      mainWindow?.webContents.send("cursor:point",screen.getCursorScreenPoint());
    },40);
    let checking=false;
    capture.diskTimer=setInterval(async()=>{
      if(checking || !capture.active) return;
      checking=true;
      const bytes=await freeBytes(dir).catch(()=>Infinity);
      checking=false;
      if(capture.session!==sess || !capture.active) return;
      const rate=capture.sink.bytes / Math.max(1,(Date.now()-capture.startedAt)/1000);
      if(bytes<DISK_RESERVE+rate*6 && !sess.diskLow){
        sess.diskLow=true;
        mainWindow?.webContents.send("record:command","stop");
      }
    },3000);
  if (settings.showPanel) showPanel(settings.panelStyle);

  const display = displayForTarget(target);
  // Заглушка для первых кадров: WGC отдаёт живой кадр через 4–5 с, и без неё
  // запись начиналась бы с чёрного экрана. Снимок берём заранее, параллельно
  // всё равно нужно ждать захват.
  let placeholder = null;
  // Для области заглушка уже есть — её вырезал оверлей, и лишний вызов
  // desktopCapturer только отодвигал старт записи на полсекунды.
  if (payload.needPlaceholder !== false) {
    try {
      const thumbSize = target.kind === "screen" && display
        ? { width: display.bounds.width, height: display.bounds.height }
        : { width: 1280, height: 720 };
      const sources = await desktopCapturer.getSources({
        types: ["screen", "window"],
        thumbnailSize: thumbSize,
      });
      const own = media.selectSource(target,sources);
      if (own && !own.thumbnail.isEmpty()) placeholder = own.thumbnail.toDataURL();
    } catch {
      /* без заглушки: первые кадры будут чёрными */
    }
  }

  return {
    ok: true, sessionId:sess.id,
    filePath,
    ext,
    placeholder,
    display: display
      ? {
          bounds: display.bounds,
          scaleFactor: display.scaleFactor,
          id: display.id,
        }
      : null,
    autostopMin: minutes,
  };
  } catch(err) {
    log.error("capture",err.message);
    await capture.sink?.close().catch(()=>{});
    const sess=capture.session;
    if(sess && !capture.sink?.bytes) await discardEmpty(sess);
    releaseCapture(); idleCapture();
    return fail("SR1001",{reason:"open",error:err.message});
  }
}

function chunkToBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return null;
}

/**
 * Взводит авто-остановку по первому записанному чанку — один раз за запись.
 * Так отсчёт идёт от реального начала записи, а не от выдачи разрешения на
 * захват: между этими моментами на медленной машине проходит до 10 секунд.
 */
function armAutostop() {
  if (!capture.active) return;
  const minutes = Number(capture.autostopMin) || 0;
  if (minutes <= 0) return;
  if (capture.autostopArmedAt) return;
  capture.autostopArmedAt = Date.now();
  clearTimeout(capture.autostopTimer);
  capture.autostopTimer = setTimeout(() => {
    capture.autostopTimer = null;
    mainWindow?.webContents.send("record:command", "stop");
  }, Math.max(5_000, minutes * 60_000));
}

async function discardEmpty(s) {
  const st=await fsp.stat(s.source).catch(()=>null);
  if(st?.size) return;
  if(st) await fsp.unlink(s.source).catch(()=>{});
  await fsp.rmdir(s.folder).catch(()=>{});
  await fsp.unlink(s.manifest).catch(()=>{});
}
async function receiveChunk(chunk) {
  if(!capture.active || !capture.sink || chunk?.sessionId!==capture.session.id) return {ok:false,reason:"stale-session"};
  const buf=chunkToBuffer(chunk.buffer);
  try {
    await capture.sink.push(chunk.seq,buf);
    armAutostop();
    return {ok:true};
  } catch(err) { return {ok:false,error:err.message}; }
}
function finishCapture(payload={}) {
  if(!capture.session || payload.sessionId!==capture.session.id) return Promise.resolve(fail("SR1004"));
  if(capture.finalizing) return capture.finalizing;
  if(!capture.active) return Promise.resolve(fail("SR1004"));
  capture.phase="saving";
  releaseCapture();
  const sess=capture.session;
  capture.finalizing=saveSession(sess,capture.sink,capture.settings,payload)
    .catch(async err=>{
      log.error("capture","Не завершено: "+err.message+" / "+sess.source);
      const size=(await fsp.stat(sess.source).catch(()=>null))?.size||0;
      if(!size) await discardEmpty(sess);
      return fail(size?"SR1001":"SR2001",{reason:"partial",error:err.message,partial:!!size,path:size?sess.source:null});
    }).finally(idleCapture);
  return capture.finalizing;
}
async function saveSession(sess,sink,settings,payload) {
  const t0=Date.now();
  await sink.close();
  if(capture.issue || payload.error || payload.chunks!==sink.seq || payload.bytes!==sink.bytes)
    throw capture.issue || Error(payload.error || "Запись прервана до получения всех данных");
  if(!sink.bytes || (await fsp.stat(sess.source)).size!==sink.bytes) throw Error("Размер файла не совпадает с объёмом записи");
  const probe=await probeMedia(sess.source);
  // A MIME fallback may produce WebM even if the MP4 probe succeeded earlier.
  const actualExt=probe?.format?.includes("webm")?".webm":
    probe?.format?.includes("mp4")?".mp4":
    /^(audio|video)\/webm/i.test(payload.mimeType)?".webm":/^(audio|video)\/mp4/i.test(payload.mimeType)?".mp4":sess.ext;
  if(ffprobePath && !media.valid(probe,sess.audio)) throw Error("Не удалось прочитать дорожки");
  const recordedMs=Number(payload.recordedMs)||0;
  if(media.shortBy(probe,recordedMs)) throw Error("Файл короче записи. Проверьте сохранённый фрагмент");
  const notes=[];
  let result={path:sess.source,converted:false};
  let wmPlan=null;
  if(sess.displayChanged) notes.push(I18N.t("Запись остановлена из-за изменения параметров экрана"));
  if(sess.diskLow) notes.push(I18N.t("Остановлено из-за нехватки места"));
  if(!ffprobePath) notes.push(I18N.t("Сохранено без проверки дорожек"));
  if(payload.expectAudio && probe && !probe.hasAudio) notes.push(I18N.t("Аудиодорожка отсутствует"));
  const auto=settings.videoContainer==="auto";
  const target=auto ? (settings.videoCodec!=="auto"?containerForCodec(settings.videoCodec):
    (actualExt===".webm" && settings.videoEncoder==="copy"?"webm":"mp4")) : settings.videoContainer;
  try {
    if(probe && !sess.diskLow) {
      if(sess.audio) result=await convertAudio(sess.source,settings.audioFormat,settings);
      else {
        const wm=watermark.fromSettings(settings);
        if(watermark.isActive(wm)) {
          wmPlan=watermark.plan(wm);
          if(wmPlan?.error) throw Error(wmPlan.error);
        }
        result=await convertContainer(sess.source,target,{settings,probe,wmPlan});
      }
      if(result.converted) {
        const checked=await probeMedia(result.path);
        if(!media.valid(checked,sess.audio,probe.hasAudio && target!=="gif") ||
           media.shortBy(checked,Math.max(recordedMs,probe.duration*1000))) throw Error("Проверка экспорта не пройдена");
      }
      if(result.note) notes.push(result.note);
    }
  } catch(err) {
    log.warn("capture","Сохранён исходник: "+err.message);
    if(result.path!==sess.source) await fsp.unlink(result.path).catch(()=>{});
    result={path:sess.source,converted:false};
    notes.push(I18N.t("Экспорт не удался, сохранён исходный файл"));
  } finally {await watermark.cleanup(wmPlan).catch(()=>{});}
  const dest=path.join(sess.dir,sess.base+(result.converted?path.extname(result.path):actualExt));
  const published=await publish(result.path,dest);
  const size=(await fsp.stat(published)).size;
  if(result.path!==sess.source) await fsp.unlink(result.path).catch(()=>{});
  await library.complete(sess,published).catch(e=>log.warn("library",e.message));
  log.info("capture","стоп: "+path.basename(published)+" · "+size+" Б · сохранение "+(Date.now()-t0)+" мс · перекод "+result.converted);
  return {ok:true,path:published,size,converted:result.converted,note:notes.join(" · ")||null,durationMs:recordedMs,saveMs:Date.now()-t0};
}
async function abortCapture(sessionId) {
  const sess=capture.session;
  if(!sess || sess.id!==sessionId || !capture.active) return {ok:false};
  capture.phase="aborting";
  releaseCapture();
  try{
    await capture.sink.close().catch(()=>{});
    await discardEmpty(sess);
    return {ok:true};
  }finally {idleCapture();}
}
// Recovery reads only journals written by this app. Unknown .part files are never modified.
function recoverPartFiles() {
  if(recovery) return recovery;
  if(capture.phase!=="idle" || !ffmpegPath || !ffprobePath) return Promise.resolve({fixed:0,kept:0});
  recovery=(async()=>{
    let fixed=0,kept=0;
    for(const s of await library.pending()){
      const dest=path.join(s.dir,s.base+"_recovered_"+s.id.slice(0,8)+s.ext);
      const temp=tempName(dest);
      try {
        if(await fsp.stat(dest).catch(()=>null)) {kept++;continue;}
        const src=await probeMedia(s.source);
        const r=await runFfmpeg(["-i",s.source,"-c","copy",...(s.ext===".mp4"?["-movflags","+faststart"]:[]),temp]);
        const checked=r.ok?await probeMedia(temp):null;
        if(!media.valid(checked,s.audio,src?.hasAudio) || !checked.duration || media.shortBy(checked,src?.duration*1000)){
          kept++;continue;
        }
        const file=await publish(temp,dest);
        await library.remember(file);
        // Keep the original for manual salvage, but do not recover the same session twice.
        await atomicJson(s.manifest,{id:s.id,complete:true,recovered:file,original:s.source});
        log.info("capture","Восстановлено: "+file+" · исходник: "+s.source);fixed++;
      } catch(e){kept++;log.warn("capture",e.message);}
      finally {await fsp.unlink(temp).catch(()=>{});}
    }
    if(fixed) mainWindow?.webContents.send("library:recovered",fixed);
    return {fixed,kept};
  })().finally(()=>{recovery=null;});
  return recovery;
}

async function saveScreenshot(payload) {
  const dataUrl = typeof payload === "string" ? payload : payload?.dataUrl;
  const rawFormat = (typeof payload === "object" && payload?.format) || "png";
  const format = String(rawFormat).toLowerCase();
  const dir = shotsDir();
  await fsp.mkdir(dir, { recursive: true });
  const base64 = String(dataUrl).replace(/^data:image\/[a-z]+;base64,/, "");

  const imageSpec = Object.hasOwn(IMAGE_ARGS,format) ? IMAGE_ARGS[format] : null;
  if (!imageSpec) {
    const ext = format === "jpg" || format === "jpeg" ? ".jpg" : ".png";
    const filePath = path.join(dir, stampName(ext));
    await fsp.writeFile(filePath,Buffer.from(base64,"base64"),{flag:"wx"});
    await library.remember(filePath);
    return { ok: true, path: filePath, size: (await fsp.stat(filePath)).size };
  }

  // BMP/GIF/TIFF Chromium не отдаёт — сначала PNG, потом ffmpeg.
  const tempPng = tempName(path.join(dir,"shot.png"));
  await fsp.writeFile(tempPng,Buffer.from(base64,"base64"),{flag:"wx"});
  try {
    const result=await editorWrite(path.join(dir,stampName(imageSpec.ext)),["-i",tempPng,...imageSpec.args],false);
    return result.ok ? result : fail("SR4001",{reason:"ffmpeg",error:result.error});
  } finally {await fsp.unlink(tempPng).catch(()=>{});}
}

async function listLibrary() {
  const dirs = [...new Set([outputDir(), shotsDir()])];
  const rows = [];
  for (const dir of dirs) {
    let names = [];
    try {
      names = await fsp.readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if(!isMedia(name)) continue;
      const full = path.join(dir, name);
      try {
        const st = await fsp.stat(full);
        if (!st.isFile() || !st.size || (await fsp.lstat(full)).isSymbolicLink()) continue;
        rows.push({
          name,
          path: full,
          fileUrl: pathToFileURL(full).href,
          size: st.size,
          mtime: st.mtimeMs,
          kind: /\.(png|jpe?g|bmp|tiff|tif)$/i.test(name)
            ? "shot"
            : /\.(mp3|m4a|wma|aac|opus|flac|wav)$/i.test(name)
              ? "audio"
              : "video",
        });
      } catch {
        /* пропускаем исчезнувшие */
      }
    }
  }
  rows.sort((a, b) => b.mtime - a.mtime);
  return rows;
}
async function clearLibrary() {
  if(busy() || editorJobs.size) return {ok:false,reason:"busy"};
  clearing=true;
  try {
    const files=[];
    const all=await listLibrary();
    for(const r of all) if(await library.owned(r.path)) files.push(r.path);
    if(!files.length) return {ok:true,removed:0,freed:0,empty:true};
    const preview=files.slice(0,12).map(f=>path.basename(f)).join("\n");
    const confirmation=await dialog.showMessageBox(mainWindow,{
      type:"warning",buttons:[I18N.t("Отмена"),I18N.t("Переместить в корзину")],cancelId:0,defaultId:0,
      message:I18N.t("В корзину попадут только файлы этой версии приложения ({0}).",files.length),
      detail:preview+(files.length>12?"\n… (+"+(files.length-12)+")":""),
    });
    if(confirmation.response!==1) return {ok:false,canceled:true};
    const result=await library.trash(files,roots(),file=>shell.trashItem(file));
    return {...result,skipped:result.skipped+all.length-files.length};
  } finally {clearing=false;}
}

// ─────────────────────────────────────────────────────────── IPC

// Scope incoming requests by the sending window, frame and action.
function registerIpc() {
  const chosenDirs=new Set([...roots(),OUTPUT_DIR].map(d=>key(d)));
  const editor=new Set(["library:trim","library:snapshot","library:speed","library:merge","library:exportHigh","library:preview","library:saveAnnotated","capture:screenshot"]);
  const region=new Set(["region:done","region:snap","region:snap-begin","region:snap-end"]);
  const owner=channel=>region.has(channel)?regionWindow:channel==="panel:command"?panelWindow:mainWindow;
  const trusted=(channel,e)=>{
    const win=owner(channel);
    return !!win && !win.isDestroyed() && e.sender===win.webContents && e.senderFrame===win.webContents.mainFrame;
  };
  const ipcMain={
    on(channel,fn) {
      nativeIpc.on(channel,(e,...args)=>{if(trusted(channel,e)) fn(e,...args)});
    },
    handle(channel,fn) {
      nativeIpc.handle(channel,async(e,p)=>{
        if(!trusted(channel,e)) return {ok:false,reason:"window"};
        if(channel==="selftest:report"&&!AUTOMATION) return {ok:false};
        if(channel==="shell:open"||channel==="shell:reveal"){
          if(!await inLibrary(p,roots())) return "outside library";
        }
        if(channel==="library:merge"){
          if(!Array.isArray(p?.paths)||p.paths.length<2 || p.paths.length>200) return {ok:false,reason:"invalid-files"};
          for(const f of p.paths) if(!await inLibrary(f,roots())) return {ok:false,reason:"invalid-file"};
        }
        if(["library:trim","library:snapshot","library:speed","library:probe","library:preview","library:delete","library:exportHigh","library:readImage"].includes(channel)){
          const bg=channel==="library:readImage" && typeof p?.filePath==="string" &&
            key(path.dirname(p.filePath))===key(path.join(app.getPath("userData"),"backgrounds"));
          if(!bg && !await inLibrary(p?.filePath,roots())) return channel==="library:probe"?null:{ok:false,reason:"invalid-file"};
        }
        if(editor.has(channel)){
          if(clearing || quittingAfterSave) return {ok:false,reason:"busy"};
          return trackJob(Promise.resolve().then(()=>fn(e,p))).catch(err=>({ok:false,error:err.message}));
        }
        return fn(e,p);
      });
    }
  };
  ipcMain.handle("sources:list", () => showSources());
  ipcMain.handle("self:protect", (_e, enabled) => {
    setSelfProtection(Boolean(enabled));
    return { ok: true };
  });

  ipcMain.handle("capture:start", (_e, payload) => startCapture(payload));
  ipcMain.handle("capture:chunk", (_e, chunk) => receiveChunk(chunk));
  ipcMain.handle("capture:finish", (_e, payload) => finishCapture(payload ?? {}));
  ipcMain.handle("capture:abort", (_e,id) => abortCapture(id));
  ipcMain.handle("capture:screenshot", (_e, dataUrl) => saveScreenshot(dataUrl));

  ipcMain.handle("region:pick", (_e, payload) =>
    pickRegion(payload?.intent === "shot" ? "shot" : "video", {
      still: payload?.still === true,
      stillFormat: payload?.stillFormat,
    }),
  );
  ipcMain.handle("region:snap", (_e, payload) => snapFromRegion(payload?.rect, payload?.copy === true));
  ipcMain.handle("region:snap-begin", () => captureRegionComposite());
  // Режим снимка закрыт — дальше снова чистая подложка.
  ipcMain.on("region:snap-end", () => {
    if (regionSnapSource) regionSnapSource.composite = null;
  });
  ipcMain.on("region:done", (_e, rect) => {
    if (typeof regionFinish === "function") regionFinish(rect ?? null);
  });
  ipcMain.handle("capture:arm", (_e, target) => {
    if (capture.active) return { ok: false, reason: "recording" };
    armEpoch++;
    capture.audioTarget = capture.prewarmTarget = null;
    capture.target = target ?? null;
    return { ok: true };
  });
  // Заявка «следующий getDisplayMedia — только системный звук с экрана».
  // Нужна для записи окна: loopback на Windows выдаётся только экранному источнику.
  ipcMain.handle("capture:loopbackArm", (_e, payload) => {
    if (capture.active ? (capture.target?.kind!=="window" || !payload?.sessionId || payload.sessionId!==capture.session?.id)
        : (capture.phase!=="idle" || payload?.sessionId || capture.target)) return {ok:false,reason:"session"};
    armEpoch++;
    capture.prewarmTarget=null;
    capture.audioTarget = { displayId: payload?.displayId ?? null, sessionId:payload?.sessionId, at: Date.now() };
    return { ok: true };
  });
  ipcMain.handle("settings:get", () => {
    const settings = readSettings();
    return { ...settings, lang: resolveLang(settings.language) };
  });
  ipcMain.handle("hotkeys:check", (_e, payload) => checkHotkey(payload ?? {}));
  ipcMain.handle("update:check", () => checkForUpdates(true));
  ipcMain.handle("update:state", () => ({
    info: update.info,
    downloading: update.downloading,
    ready: Boolean(update.file),
  }));
  ipcMain.handle("update:download", async () => {
    const info = update.info;
    if (!info?.available || !info.asset) return { ok: false, error: "no update" };
    if (!canInstallUpdate()) return { ok: false, error: "not packaged" };
    if (update.downloading) return { ok: false, error: "busy" };
    update.downloading = true;
    try {
      const result = await updater.downloadAsset({
        fetch: (url, init) => net.fetch(url, init),
        asset: info.asset,
        dir: UPDATE_DIR,
        onProgress: (progress) => mainWindow?.webContents.send("update:progress", progress),
      });
      if (result.ok) {
        update.file = result.path; update.digest=info.asset.sha256;
        log.info("update", `скачан ${path.basename(result.path)}${result.verified ? " (SHA-256 сверен)" : ""}`);
      } else {
        log.error("update", `скачать обновление не удалось: ${result.error}`);
      }
      return result;
    } finally {
      update.downloading = false;
    }
  });
  ipcMain.handle("update:install", async () => {
    if (!update.file) return { ok: false, error: "not downloaded" };
    if (busy() || editorJobs.size) return {ok:false,error:"recording"};
    if(!update.digest) return {ok:false,error:"missing checksum"};
    const sum=createHash("sha256");
    try {for await(const b of fs.createReadStream(update.file)) sum.update(b);}
    catch {return {ok:false,error:"read failure"};}
    if(sum.digest("hex")!==update.digest || busy() || editorJobs.size) return {ok:false,error:"file changed or busy"};
    if (process.platform === "darwin") {
      // macOS: открываем образ диска — программу перетаскивают в «Программы».
      const error = await shell.openPath(update.file);
      return error ? { ok: false, error } : { ok: true, mode: "dmg" };
    }
    try {
      const child = spawn(update.file, [], { detached: true, stdio: "ignore" });
      child.unref();
    } catch (err) {
      return { ok: false, error: err.message };
    }
    log.info("update", "установщик запущен, программа закрывается");
    setTimeout(() => app.quit(), 400);
    return { ok: true, mode: "installer" };
  });
  ipcMain.handle("update:openPage", () => {
    const page = update.info?.page;
    void shell.openExternal(updater.isTrustedUrl(page) ? page : updater.RELEASES_PAGE);
    return true;
  });
  // Свободное место в папке записей — для подсказки «мало места на диске».
  ipcMain.handle("disk:free", async () => {
    try {
      const stat = await fsp.statfs(outputDir());
      return { ok: true, bytes: Number(stat.bavail) * Number(stat.bsize) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle("settings:set", async (_e, patch) => {
    for (const field of ["outputDir","outputDirShots"]) {
      const dir=patch?.[field];
      if (dir && (typeof dir!=="string" || !path.isAbsolute(dir) || !chosenDirs.has(key(dir))))
        return {ok:false,reason:"directory"};
    }
    const next = await writeSettings(patch);
    let hotkeyErrors = [];
    if (patch && typeof patch === "object" && "hotkeys" in patch) hotkeyErrors = registerHotkeys();
    if (patch && typeof patch === "object" && "autostart" in patch) applyAutostart(patch.autostart === true);
    if (patch && typeof patch === "object" && "showPanel" in patch && !capture.active) hidePanel();
    const lang = resolveLang(next.language);
    if (patch && typeof patch === "object" && "language" in patch) {
      I18N.setLang(lang);
      for (const win of [mainWindow, panelWindow, frameWindow, regionWindow]) {
        try {
          if (win && !win.isDestroyed()) win.webContents.send("lang:changed", lang);
        } catch {
          /* окно уже закрыто */
        }
      }
    }
    return { ...next, lang, hotkeyErrors };
  });
  ipcMain.handle("library:list", () => listLibrary());
  ipcMain.handle("library:clear", () => clearLibrary());
  ipcMain.handle("library:exportHigh",(_e,payload)=> exportHigh(payload));
  ipcMain.handle("library:trim", (_e, payload) => trimMedia(payload ?? {}));
  ipcMain.handle("library:snapshot", (_e, payload) => snapshotFromVideo(payload ?? {}));
  ipcMain.handle("library:delete", (_e, payload) => deleteMedia(payload ?? {}));
  ipcMain.handle("library:preview", (_e, payload) => makePreview(payload?.filePath, { force: payload?.force === true }));
  // Проба медиафайла нужна самопроверке: доказать, что в записи окна есть звук.
  ipcMain.handle("library:probe", (_e, payload) => probeMedia(payload?.filePath));
  ipcMain.handle("library:merge", (_e, payload) => mergeMedia(payload ?? {}));
  ipcMain.handle("library:speed", (_e, payload) => speedMedia(payload ?? {}));
  ipcMain.handle("library:readImage", (_e, payload) => readImageAsDataUrl(payload?.filePath));
  ipcMain.handle("library:saveAnnotated", (_e, payload) => saveAnnotated(payload ?? {}));
  ipcMain.handle("clipboard:writeImage", async (_e, payload) => {
    const dataUrl = payload?.dataUrl;
    if (!dataUrl) return { ok: false, reason: "no-image" };
    try {
      const image = nativeImage.createFromDataURL(String(dataUrl));
      if (image.isEmpty()) return { ok: false, reason: "empty-image" };
      return await writeImageToClipboard(image);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // Выбор картинки для водяного знака.
  ipcMain.handle("dialog:chooseImage", async (_e, current) => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: I18N.t("Картинка водяного знака"),
      properties: ["openFile"],
      filters: [{ name: "PNG", extensions: ["png"] }],
      defaultPath: typeof current === "string" && current ? current : undefined,
    });
    if (result.canceled || !result.filePaths.length) return null;
    return result.filePaths[0];
  });

  // Своя картинка фона: копируем в папку настроек, чтобы фон не пропал,
  // если исходный файл переместят или удалят.
  ipcMain.handle("theme:chooseImage", async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: I18N.t("Картинка фона"),
      properties: ["openFile"],
      filters: [{ name: I18N.t("Картинки"), extensions: ["png", "jpg", "jpeg", "webp"] }],
    });
    if (result.canceled || !result.filePaths.length) return { ok: false, reason: "cancelled" };
    const source = result.filePaths[0];
    try {
      const st = await fsp.stat(source);
      if (st.size > 25 * 1024 * 1024) return { ok: false, reason: "too-large" };
      const dir = path.join(app.getPath("userData"), "backgrounds");
      await fsp.mkdir(dir, { recursive: true });
      for (const old of await fsp.readdir(dir)) await fsp.rm(path.join(dir, old), { force: true });
      const target = path.join(dir, `background${path.extname(source).toLowerCase()}`);
      await fsp.copyFile(source, target);
      log.info("theme", `своя картинка фона: ${path.basename(source)} (${st.size} Б)`);
      return { ok: true, path: target, name: path.basename(source) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle("dialog:chooseDir", async (_e, current) => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: I18N.t("Папка для сохранения"),
      properties: ["openDirectory", "createDirectory"],
      defaultPath: typeof current === "string" && current ? current : outputDir(),
    });
    if (result.canceled || !result.filePaths.length) return null;
    chosenDirs.add(key(result.filePaths[0]));
    return result.filePaths[0];
  });

  ipcMain.on("panel:state", (_e, state) => {
    panelWindow?.webContents.send("panel:state", state);
    // Тот же таймер и признак паузы нужны рамке записываемой области.
    frameWindow?.webContents.send("frame:state", state);
  });
  ipcMain.handle("frame:show", (_e, payload) => showRecordingFrame(payload ?? {}));
  ipcMain.handle("frame:hide", () => hideRecordingFrame());
  // Прогрев захвата: рендерер открывает getDisplayMedia заранее, обработчик
  // выше возьмёт источник из prewarmTarget.
  ipcMain.handle("capture:prewarm", (_e, payload) => {
    if (capture.phase!=="idle" || capture.target || payload?.target?.kind!=="screen") return {ok:false};
    armEpoch++;
    capture.audioTarget=null;
    capture.prewarmTarget = payload.target;
    return { ok: Boolean(capture.prewarmTarget) };
  });
  // Повторное нажатие клавиши «выделить и записать видео» при открытом оверлее
  // подтверждает уже нарисованную рамку — без мыши и без Enter.
  ipcMain.on("region:confirm", () => {
    if (!regionWindow) return;
    try {
      regionWindow.webContents.send("region:confirm");
    } catch {
      /* окно уже закрывается */
    }
  });
  ipcMain.on("panel:command", (_e, action) => {
    mainWindow?.webContents.send("record:command", action);
  });

  ipcMain.handle("shell:reveal", (_e, target) => {
    if (typeof target === "string" && target) shell.showItemInFolder(target);
    return true;
  });
  ipcMain.handle("shell:open", async (_e, target) => {
    const res = await shell.openPath(target);
    return res || "ok";
  });
  ipcMain.handle("shell:openOutputDir", async () => {
    const dir = outputDir();
    await fsp.mkdir(dir, { recursive: true });
    return shell.openPath(dir);
  });

  ipcMain.handle("app:info", () => {
    const settings = readSettings();
    return {
      name: "Screen Revesane",
      version: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      appPath: app.getAppPath(),
      // Когда собрана именно эта копия интерфейса. Отвечает на вопрос «я смотрю
      // новую сборку или старое окно?» без лазания в файлы.
      buildTime: rendererBuildTime(),
      outputDir: outputDir(),
      outputDirShots: shotsDir(),
      settingsPath: SETTINGS_PATH,
      logPath: log.file(),
      logDir: log.dir(),
      crashDumps: CRASH_DUMPS_DIR,
      isVisible: mainWindow?.isVisible()??true,
      ffmpeg: Boolean(ffmpegPath),
      ffmpegSource: ffmpegSource,
      hotkeys: settings.hotkeys ?? DEFAULT_SETTINGS.hotkeys,
      containers: ["auto", "mp4", "mkv", "mov", "webm", "wmv", "f4v", "ts", "gif"],
      audioFormats: ["mp3", "m4a", "wma", "aac", "opus", "flac", "wav"],
      imageFormats: ["png", "jpg", "bmp", "gif", "tiff"],
      codecMatrix: CONTAINER_CODECS,
      codecLabels: {
        video: Object.fromEntries(Object.entries(VIDEO_CODECS).map(([key, value]) => [key, I18N.t(value.label)])),
        audio: Object.fromEntries(Object.entries(AUDIO_CODECS).map(([key, value]) => [key, I18N.t(value.label)])),
      },
      selftest: SELFTEST,
      // Автопрогоны (самопроверка, снимки интерфейса): тур не запускается сам.
      automation: SELFTEST || SELFTEST_MODES || UI_SHOTS,
    };
  });

  ipcMain.handle("app:log", (_e, payload) => {
    const level = String(payload?.level || "info").toLowerCase();
    const message = String(payload?.message || "").slice(0, 2000);
    if (!message) return false;
    const module = String(payload?.module || "ui").slice(0, 24);
    if (level === "error") log.error(module, message);
    else if (level === "warn") log.warn(module, message);
    else log.info(module, message);
    return true;
  });
  ipcMain.handle("log:openDir", async () => {
    const dir = log.dir();
    if (!dir) return { ok: false, reason: "no-log" };
    await fsp.mkdir(dir, { recursive: true }).catch(() => {});
    const error = await shell.openPath(dir);
    return { ok: !error, error };
  });
  ipcMain.handle("log:tail", async (_e, payload) => log.tail(Number(payload?.lines) || 80));

  ipcMain.handle("win:focus", () => {
    if (!mainWindow) return false;
    try {
      showMainWindow();
      return true;
    } catch {
      return false;
    }
  });
  ipcMain.on("win:minimize", () => mainWindow?.minimize());
  ipcMain.handle("win:compact", (_e, compact) => setCompactWindow(Boolean(compact)));
  ipcMain.on("win:maximize", () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on("win:restore", () => {
    if (!mainWindow) return;
    // Окно, спрятанное в трей, после записи само не всплывает — только свёрнутое.
    if (!mainWindow.isMinimized()) return;
    mainWindow.restore();
    mainWindow.show();
  });
  ipcMain.handle("win:contentProtection", (_e, enabled) => {
    try {
      mainWindow?.setContentProtection(Boolean(enabled));
      return true;
    } catch {
      return false;
    }
  });
  ipcMain.on("win:close", () => mainWindow?.close());

  ipcMain.handle("selftest:report", async (_e, result) => {
    const shots = {};
    if (!SELFTEST_MODES) {
      Object.assign(shots, await captureUiShots());
    }
    let clipboardHasImage = null;
    try {
      // has() в Electron 45 возвращает промис; старый readImage убран.
      clipboardHasImage = typeof clipboard.has === "function" ? await clipboard.has("image/png") : null;
    } catch {
      clipboardHasImage = null;
    }

    const report = {
      ...result,
      uiShots: shots,
      testTarget: testTargetInfo,
      clipboardHasImage,
      ffmpeg: Boolean(ffmpegPath),
    };
    const line = SELFTEST_MODES ? "MODES_RESULT" : "SELFTEST_RESULT";
    process.stdout.write(`\n${line} ${JSON.stringify(report)}\n`);
    setTimeout(() => app.quit(), 300);
    return true;
  });
}

// ─────────────────────────────────────────────── плавающая панель записи

let panelWindow = null;

function showPanel(style) {
  const ball = style === "ball";
  if (!panelWindow) {
    panelWindow = new BrowserWindow({
      width: ball ? 104 : 306,
      height: ball ? 104 : 62,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      resizable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      focusable: false,
      webPreferences: {
        preload: path.join(ROOT, "src", "panel", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    panelWindow.setAlwaysOnTop(true, "screen-saver");
    // Панель не должна попадать в собственную запись.
    try {
      panelWindow.setContentProtection(true);
    } catch {
      /* не критично */
    }
    panelWindow.loadFile(path.join(ROOT, "src", "panel", "panel.html"), {
      query: { lang: resolveLang(readSettings().language), ...themeQuery() },
    });
    panelWindow.webContents.once("did-finish-load", () => {
      panelWindow?.webContents.send("panel:style", ball ? "ball" : "full");
    });
    panelWindow.on("closed", () => {
      panelWindow = null;
    });
  } else {
    panelWindow.setSize(ball ? 104 : 306, ball ? 104 : 62, false);
    panelWindow.webContents.send("panel:style", ball ? "ball" : "full");
  }

  const display = screen.getPrimaryDisplay();
  const { x, y, width, height } = display.workArea;
  panelWindow.setPosition(x + width - (ball ? 128 : 334), y + height - (ball ? 128 : 94), false);
}

function hidePanel() {
  if (!panelWindow) return;
  const win = panelWindow;
  panelWindow = null;
  try {
    win.destroy();
  } catch {
    /* уже закрыто */
  }
}

// ─────────────────────────────────────────── рамка записываемой области

let frameWindow = null;

/**
 * Рамка вокруг записываемой области на время записи.
 *
 * Раньше после подтверждения оверлей просто исчезал, и было непонятно, что
 * именно пишется. Теперь на экране остаётся тонкий контур с пульсирующим
 * значком REC и таймером. В кадр она не попадает: окно помечено
 * `setContentProtection` (WDA_EXCLUDEFROMCAPTURE), поэтому его нет в захвате
 * WGC. Клики проходят сквозь рамку — она не мешает работать в области.
 */
function showRecordingFrame(payload = {}) {
  const region = payload.region;
  if (!region || !(Number(region.width) >= 8) || !(Number(region.height) >= 8)) {
    log.warn("frame", "рамка записи не создана: нет размеров области");
    return { ok: false };
  }

  const displays = screen.getAllDisplays();
  const display =
    displays.find((d) => String(d.id) === String(region.displayId)) ||
    screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const bounds = {
    x: Math.round(display.bounds.x + Number(region.x)),
    y: Math.round(display.bounds.y + Number(region.y)),
    width: Math.round(Number(region.width)),
    height: Math.round(Number(region.height)),
  };

  hideRecordingFrame();
  frameWindow = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    // Фокус не забираем: запись области не должна выдёргивать пользователя
    // из программы, которую он пишет.
    focusable: false,
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      preload: path.join(ROOT, "src", "frame", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  frameWindow.setAlwaysOnTop(true, "screen-saver");
  // Клики — мимо рамки, в окно под ней.
  frameWindow.setIgnoreMouseEvents(true, { forward: true });
  // Главное: рамка исключается из захвата и в видео не попадает.
  try {
    frameWindow.setContentProtection(true);
  } catch {
    /* не критично */
  }
  frameWindow.loadFile(path.join(ROOT, "src", "frame", "frame.html"), {
    query: {
      w: String(bounds.width),
      h: String(bounds.height),
      // Формат записи виден в значке рядом с таймером.
      format: String(payload.format || ""),
      // Язык интерфейса рамки — сразу, без ожидания события от main.
      lang: resolveLang(readSettings().language),
    },
  });
  frameWindow.once("ready-to-show", () => {
    try {
      frameWindow?.showInactive();
    } catch {
      /* окно уже закрыто */
    }
  });
  frameWindow.webContents.once("did-finish-load", () => {
    // Первое состояние — сразу, чтобы таймер не ждал первого тика.
    frameWindow?.webContents.send("frame:state", payload.state ?? { elapsedMs: 0, paused: false });
  });
  frameWindow.on("closed", () => {
    frameWindow = null;
  });
  log.info(
    "frame",
    `рамка записи: ${bounds.width}×${bounds.height} в (${bounds.x}, ${bounds.y}) · ` +
      `дисплей ${display.id}`,
  );
  return { ok: true };
}

function hideRecordingFrame() {
  if (!frameWindow) return { ok: true };
  const win = frameWindow;
  frameWindow = null;
  try {
    win.destroy();
  } catch {
    /* уже закрыто */
  }
  return { ok: true };
}

// ─────────────────────────────────────────── компактный режим окна

/** Размер «карманного» окна. Меняется здесь, разметка подстраивается. */
const COMPACT_BOUNDS = { width: 470, height: 306 };
let normalWindowBounds = null;

/**
 * Компактный режим: окно уменьшается до 470×306, уезжает в правый нижний угол
 * и остаётся поверх остальных, чтобы запись можно было запускать, не отвлекаясь
 * от работы. Обратно — те же кнопки в заголовке.
 */
function setCompactWindow(compact) {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
  if (compact) {
    if (!normalWindowBounds) normalWindowBounds = mainWindow.getBounds();
    // Без снятия минимального размера Windows не даст окну стать маленьким.
    mainWindow.setMinimumSize(360, 240);
    mainWindow.setResizable(false);
    const display =
      screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) || screen.getPrimaryDisplay();
    const area = display.workArea;
    mainWindow.setBounds({
      x: Math.round(area.x + area.width - COMPACT_BOUNDS.width - 24),
      y: Math.round(area.y + area.height - COMPACT_BOUNDS.height - 24),
      width: COMPACT_BOUNDS.width,
      height: COMPACT_BOUNDS.height,
    });
    mainWindow.setAlwaysOnTop(true, "floating");
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    log.info("win", `компактный режим: ${COMPACT_BOUNDS.width}×${COMPACT_BOUNDS.height}`);
    return { ok: true, compact: true };
  }
  mainWindow.setAlwaysOnTop(false);
  mainWindow.setResizable(true);
  mainWindow.setMinimumSize(1080, 620);
  if (normalWindowBounds) mainWindow.setBounds(normalWindowBounds);
  normalWindowBounds = null;
  log.info("win", "обычный режим окна");
  return { ok: true, compact: false };
}

/**
 * Действия с глобальными клавишами: один список и для регистрации, и для
 * сообщений об ошибках. Новые действия по умолчанию пустые — глобальная
 * клавиша воруется у всей системы, поэтому назначает её пользователь.
 */
const HOTKEY_ACTIONS = [
  { name: "toggle", label: "старт/стоп" },
  { name: "stop", label: "только стоп" },
  { name: "pause", label: "пауза" },
  { name: "screenshot", label: "скриншот" },
  { name: "region", label: "выделить и записать видео" },
  { name: "regionShot", label: "снимок области" },
  { name: "library", label: "библиотека" },
  { name: "mic", label: "микрофон вкл/выкл" },
  { name: "panel", label: "плавающая панель" },
];

function registerHotkeys() {
  globalShortcut.unregisterAll();
  const keys = readSettings().hotkeys ?? DEFAULT_SETTINGS.hotkeys;
  const failed = [];
  for (const action of HOTKEY_ACTIONS) {
    const accelerator = keys[action.name];
    if (!accelerator) continue;
    try {
      const ok = globalShortcut.register(accelerator, () => {
        // Клавиша снимка области при открытом выделении видео: снимаем эту же
        // рамку, окно выделения не закрываем.
        if (action.name === "regionShot" && regionWindow && regionSnapSource?.intent === "video") {
          regionWindow.webContents.send("region:snap-request");
          return;
        }
        // Канал совпадает с именем действия: hotkey:toggle, hotkey:regionShot…
        mainWindow?.webContents.send(`hotkey:${action.name}`);
      });
      if (!ok) failed.push(I18N.t("{0} ({1}) — занято другой программой", I18N.t(action.label), accelerator));
    } catch (err) {
      failed.push(I18N.t("{0} ({1}) — {2}", I18N.t(action.label), accelerator, err.message));
    }
  }
  return failed;
}

/** Одно и то же сочетание в разных записях — сравниваем без учёта регистра и порядка модификаторов. */
function sameAccelerator(left, right) {
  const normalize = (value) =>
    String(value || "")
      .split("+")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const lower = part.toLowerCase();
        if (lower === "ctrl" || lower === "control" || lower === "commandorcontrol" || lower === "cmdorctrl") {
          return "control";
        }
        if (lower === "alt") return "alt";
        if (lower === "shift") return "shift";
        if (lower === "super" || lower === "meta" || lower === "win") return "super";
        return part.toUpperCase();
      })
      .sort()
      .join("+");
  return Boolean(left && right) && normalize(left) === normalize(right);
}

/**
 * Проверка сочетания ДО записи в настройки: занято ли оно другим действием
 * и отдаёт ли его система (глобально клавишу может держать другая программа).
 * Прежние привязки после проверки восстанавливаются.
 */
function checkHotkey({ name, accelerator }) {
  if (!accelerator) return { ok: true, empty: true };
  const keys = readSettings().hotkeys ?? DEFAULT_SETTINGS.hotkeys;
  for (const [other, value] of Object.entries(keys)) {
    if (other === name || !value) continue;
    if (sameAccelerator(value, accelerator)) {
      return { ok: false, reason: "duplicate", owner: other, ownerKey: value };
    }
  }
  let result = { ok: true };
  globalShortcut.unregisterAll();
  try {
    const taken = globalShortcut.register(accelerator, () => {});
    if (taken) globalShortcut.unregister(accelerator);
    else result = { ok: false, reason: "busy" };
  } catch (err) {
    result = { ok: false, reason: "invalid", error: err.message };
  }
  registerHotkeys();
  return result;
}

// ─────────────────────────────────────────────────────────── старт

app.whenReady().then(async () => {
  // На macOS пустое меню ломает Cmd+C/V и выход: mac-приложению нужен
  // стандартный набор ролей. На Windows свой рамочный интерфейс — меню нет.
  if (process.platform === "darwin") {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([{ role: "appMenu" }, { role: "editMenu" }, { role: "windowMenu" }]),
    );
  } else {
    Menu.setApplicationMenu(null);
  }
  // Свой идентификатор: панель задач группирует окна и берёт значок по нему, а не у Electron.
  app.setAppUserModelId("com.screenrevesane.app");
  if (process.platform === "darwin" && app.dock) {
    try {
      app.dock.setIcon(APP_ICON);
    } catch {
      /* значок дока не критичен */
    }
  }
  app.on("web-contents-created",(_e,contents)=>{
    contents.setWindowOpenHandler(()=>({action:"deny"}));
    contents.on("will-navigate",e=>e.preventDefault());
  });
  log.init(app.getPath("userData"));
  log.info("app", `${app.getName()} ${app.getVersion()} · Electron ${process.versions.electron} · Node ${process.versions.node}`);
  log.info("app", `логи: ${log.file()}`);
  await fsp.mkdir(outputDir(), { recursive: true }).catch(() => {});
  ffmpegPath = await probeFfmpeg();
  ffprobePath = await probeFfprobe();
  log.info("app", `ffmpeg: ${ffmpegPath ? "найден" : "нет"}, ffprobe: ${ffprobePath ? "найден" : "нет"}`);
  // Своего ffmpeg нет — берём скачанную копию, а если и её нет, качаем в фоне:
  // интерфейс поднимается сразу, ffmpeg приезжает сам и без прав администратора.
  if (!ffmpegPath || !ffprobePath) {
    void ffmpegFetch.ensureFfmpeg({
      toolsDir: TOOLS_DIR,
      havePath: Boolean(ffmpegPath && ffprobePath),
      // Сеть — стек Chromium: системный прокси работает так же, как в браузере.
      fetch: (url, init) => net.fetch(url, init),
      onEvent: handleFfmpegEvent,
    });
  }
  installDisplayMediaHandler();
  screen.on("display-removed",(_e,display)=>displayChanged(display));
  screen.on("display-metrics-changed",(_e,display,changed)=>{
    if (changed.some(k=>["bounds","rotation","scaleFactor"].includes(k))) displayChanged(display);
  });
  registerIpc();
  createTray();
  await syncAutostart();
  // Язык выбирается до создания окон: первые же строки интерфейса и сообщений
  // main-процесса должны быть на нужном языке.
  I18N.setLang(resolveLang(readSettings().language));
  createMainWindow();
  if (SELFTEST_MODES) createTestTarget();
  registerHotkeys();
  scheduleUpdateChecks();
  // Недописанные записи от прошлых падений чиним после того, как известен ffmpeg.
  void recoverPartFiles().catch((err) => log.error("capture", `recoverPartFiles: ${err.message}`));

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    else if (mainWindow && !mainWindow.isVisible()) showMainWindow();
  });
  // Повторный запуск программы — показать окно этой копии.
  app.on("second-instance", () => showMainWindow());
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" || SELFTEST) app.quit();
});

// Never exit in the middle of writing the final media packet.
app.on("before-quit",(event)=>{
  if(appQuitting) return;
  if(!busy() && !editorJobs.size && !writingSettings) {appQuitting=true;return;}
  event.preventDefault();
  if(quittingAfterSave) return;
  quittingAfterSave=true;
  if(capture.active || capture.phase==="opening") mainWindow?.webContents.send("record:command","stop");
  const started=Date.now();
  const wait=setInterval(()=>{
    if(!busy() && !editorJobs.size && !writingSettings) {
      clearInterval(wait);
      void settingsTask.finally(()=>{appQuitting=true;app.quit();});
    } else if(capture.active && Date.now()-started>20000){
      clearInterval(wait);quittingAfterSave=false;
      log.warn("capture","Выход отменён: нет подтверждения остановки");
      showMainWindow();
    }
  },150);
});
app.on("will-quit",()=>globalShortcut.unregisterAll());
process.on("uncaughtException",err=>{
  log.error("app",String(err.stack||err));
  if(capture.active) captureFault(err);
});

process.on("unhandledRejection", (reason) => {
  log.error("app", `unhandledRejection: ${reason?.stack || reason}`);
});
