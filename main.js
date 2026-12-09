const { Notice, Plugin, PluginSettingTab, Setting } = require("obsidian");

const THEME_KEY = "pdfjs-is-themed";
const PDF_VIEW_TYPE = "pdf";
const PAGE_RENDERED_EVENT = "pagerendered";
const PAGE_CHANGING_EVENT = "pagechanging";
const PAGES_INIT_EVENT = "pagesinit";
const PAGES_LOADED_EVENT = "pagesloaded";
const PAGE_CLASS = "dark-pdf-reader-scan";
const BRIGHTNESS_SAMPLE_SIZE = 32;
const PRELOAD_BEFORE = 5;
const PRELOAD_AFTER = 5;
const PRELOAD_CONCURRENCY = 2;
const PRELOAD_RENDER_MAX = 64;
const CACHE_VERSION = 2;
const DEFAULT_SETTINGS = {
  enabled: true,
  brightnessThreshold: 0.55,
};

const IMAGE_OP_NAMES = [
  "paintImageXObject",
  "paintInlineImageXObject",
  "paintImageMaskXObject",
  "paintImageXObjectRepeat",
  "paintImageMaskXObjectRepeat",
  "paintImageMaskXObjectGroup",
  "paintInlineImageXObjectGroup",
  "paintSolidColorImageMask",
];

const TEXT_OP_NAMES = [
  "showText",
  "showSpacedText",
  "nextLineShowText",
  "nextLineSetSpacingShowText",
];

let cachedOps = null;
let cachedImageOps = null;
let cachedTextOps = null;

function getOpSets() {
  const ops = globalThis.pdfjsLib?.OPS;
  if (!ops) return null;

  if (cachedOps !== ops) {
    cachedOps = ops;
    cachedImageOps = new Set(
      IMAGE_OP_NAMES.map((name) => ops[name]).filter(Number.isInteger)
    );
    cachedTextOps = new Set(
      TEXT_OP_NAMES.map((name) => ops[name]).filter(Number.isInteger)
    );
  }

  return { imageOps: cachedImageOps, textOps: cachedTextOps };
}

class DarkPdfReaderSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Dark PDF Reader" });

    new Setting(containerEl)
      .setName("Тёмный режим PDF")
      .setDesc("Принудительно включать тёмную тему PDF и затемнять светлые сканы.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.enabled).onChange(async (value) => {
          await this.plugin.setEnabled(value);
        })
      );

    new Setting(containerEl)
      .setName("Порог яркости")
      .setDesc("Страницы ярче этого значения считаются светлыми. Порог используется для смешанных страниц и как запасной вариант.")
      .addSlider((slider) =>
        slider
          .setLimits(0.3, 0.9, 0.01)
          .setValue(this.plugin.settings.brightnessThreshold)
          .setDynamicTooltip()
          .onChange((value) => {
            this.plugin.settings.brightnessThreshold = value;
            this.plugin.scheduleSave();
            this.plugin.scheduleReclassify(false);
          })
      );

    new Setting(containerEl)
      .setName("Ручная пометка страниц")
      .setDesc("В палитре команд доступно действие «Пометить текущую страницу PDF как скан или текст».")
      .addButton((button) =>
        button.setButtonText("Сбросить классификацию").onClick(() => {
          this.plugin.reclassifyAll(true);
          new Notice("Классификация PDF-страниц сброшена.");
        })
      );
  }
}

module.exports = class DarkPdfReaderPlugin extends Plugin {
  constructor() {
    super(...arguments);
    this.settings = { ...DEFAULT_SETTINGS };
    this.classifications = new Map();
    this.viewers = new Map();
    this.sampleCanvas = null;
    this.previousTheme = null;
    this.themeApplied = false;
    this.saveTimer = null;
    this.reclassifyTimer = null;
    this.classificationEpoch = 0;
    this.unloaded = false;
  }

  async onload() {
    await this.loadPluginData();
    if (this.unloaded) return;

    this.addSettingTab(new DarkPdfReaderSettingTab(this.app, this));
    this.addCommands();

    if (this.settings.enabled) this.applyDarkTheme();

    this.app.workspace.onLayoutReady(() => {
      if (this.unloaded) return;
      this.scanAll();
      this.registerEvent(
        this.app.workspace.on("layout-change", () => this.scanAll())
      );
      this.registerEvent(
        this.app.workspace.on("active-leaf-change", () => this.scanAll())
      );
    });
  }

  onunload() {
    this.unloaded = true;
    this.classificationEpoch += 1;
    this.restoreDarkTheme();

    if (this.saveTimer) clearTimeout(this.saveTimer);
    if (this.reclassifyTimer) clearTimeout(this.reclassifyTimer);

    for (const viewer of this.viewers.keys()) {
      this.detachViewer(viewer);
    }

    this.clearDocumentPages(document);
    void this.persistData();
  }

  async loadPluginData() {
    let data = null;
    try {
      data = await this.loadData();
    } catch {
      data = null;
    }

    this.settings = Object.assign({}, DEFAULT_SETTINGS, data?.settings ?? {});
    this.settings.enabled = Boolean(this.settings.enabled);

    const threshold = Number(this.settings.brightnessThreshold);
    this.settings.brightnessThreshold =
      Number.isFinite(threshold) && threshold > 0 && threshold < 1
        ? threshold
        : DEFAULT_SETTINGS.brightnessThreshold;

    this.classifications = new Map();
    const cacheVersion = Number(data?.cacheVersion);
    for (const [key, value] of Object.entries(data?.cache ?? {})) {
      const entry = this.normalizeCacheEntry(value);
      if (entry && (cacheVersion === CACHE_VERSION || entry.manual)) {
        this.classifications.set(key, entry);
      }
    }

    if (cacheVersion !== CACHE_VERSION) this.scheduleSave();
  }

  async persistData() {
    try {
      await this.saveData({
        cacheVersion: CACHE_VERSION,
        settings: this.settings,
        cache: Object.fromEntries(this.classifications),
      });
    } catch {
      return;
    }
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.persistData();
    }, 500);
  }

  normalizeCacheEntry(value) {
    if (value === "scan" || value === "text") {
      return { mode: value, manual: false };
    }

    if (value && (value.mode === "scan" || value.mode === "text")) {
      return { mode: value.mode, manual: Boolean(value.manual) };
    }

    return null;
  }

  addCommands() {
    this.addCommand({
      id: "toggle-dark-mode",
      name: "Включить или выключить тёмный режим PDF",
      callback: () => {
        void this.setEnabled(!this.settings.enabled);
      },
    });

    this.addCommand({
      id: "reset-page-classification",
      name: "Сбросить классификацию PDF-страниц",
      callback: () => {
        this.reclassifyAll(true);
        new Notice("Классификация PDF-страниц сброшена.");
      },
    });

    this.addCommand({
      id: "toggle-current-page-classification",
      name: "Пометить текущую страницу PDF как скан или текст",
      callback: () => this.toggleCurrentPage(),
    });
  }

  async setEnabled(enabled) {
    if (this.settings.enabled === enabled) return;
    this.settings.enabled = enabled;

    if (enabled) {
      this.applyDarkTheme();
      this.scanAll();
    } else {
      this.restoreDarkTheme();
      this.cancelAllPreloads(true);
      this.clearAllPageClasses();
    }

    await this.persistData();
  }

  applyDarkTheme() {
    if (this.themeApplied) return;
    this.previousTheme = this.readTheme();
    this.writeTheme("true");
    this.themeApplied = true;
    try {
      this.app.workspace.trigger("css-change");
    } catch {
      /* ignore */
    }
  }

  restoreDarkTheme() {
    if (!this.themeApplied) return;
    const current = this.readTheme();
    if (current === "true" || current === true) {
      this.writeTheme(this.previousTheme);
    }
    this.themeApplied = false;
    try {
      this.app.workspace.trigger("css-change");
    } catch {
      /* ignore */
    }
  }

  readTheme() {
    try {
      if (typeof this.app.loadLocalStorage === "function") {
        return this.app.loadLocalStorage(THEME_KEY);
      }
    } catch {
      /* fall back to localStorage */
    }

    try {
      const raw = window.localStorage.getItem(`${this.app.appId}-${THEME_KEY}`);
      return raw === null ? null : JSON.parse(raw);
    } catch {
      return null;
    }
  }

  writeTheme(value) {
    try {
      if (typeof this.app.saveLocalStorage === "function") {
        this.app.saveLocalStorage(THEME_KEY, value);
        return;
      }
    } catch {
      /* fall back to localStorage */
    }

    try {
      const key = `${this.app.appId}-${THEME_KEY}`;
      if (value === null || value === undefined) {
        window.localStorage.removeItem(key);
      } else {
        window.localStorage.setItem(key, JSON.stringify(value));
      }
    } catch {
      /* ignore */
    }
  }

  scanAll() {
    const activeViewers = new Set();

    for (const leaf of this.app.workspace.getLeavesOfType(PDF_VIEW_TYPE)) {
      const viewer = this.getViewer(leaf);
      if (!viewer) continue;
      activeViewers.add(viewer);
      this.attachViewer(viewer, leaf);
      if (!viewer.pagesCount) continue;
      this.markAllPages(viewer);
      void this
        .preloadAround(viewer, viewer.currentPageNumber ?? 1)
        .catch(() => {});
    }

    for (const viewer of this.viewers.keys()) {
      if (!activeViewers.has(viewer)) this.detachViewer(viewer);
    }
  }

  getViewer(leaf) {
    return leaf?.view?.viewer?.child?.pdfViewer?.pdfViewer ?? null;
  }

  attachViewer(viewer, leaf) {
    const documentKey = this.getDocumentKey(leaf, viewer);
    const existing = this.viewers.get(viewer);
    if (existing) {
      existing.leaf = leaf;
      if (existing.documentKey !== documentKey) {
        this.classificationEpoch += 1;
        this.cancelPreload(existing);
        existing.preloadCenter = null;
        existing.documentKey = documentKey;
        this.clearViewerPages(viewer);
      }
      return;
    }

    const onPageRendered = (event) => {
      if (this.settings.enabled) {
        void this.markPage(viewer, event.pageNumber).catch(() => {});
      }
    };
    const onPageChanging = (event) => {
      if (this.settings.enabled) {
        void this.preloadAround(viewer, event.pageNumber).catch(() => {});
      }
    };
    const onPagesInit = () => {
      if (this.settings.enabled) {
        void this.preloadAround(viewer, viewer.currentPageNumber ?? 1, true).catch(
          () => {}
        );
      }
    };
    const onPagesLoaded = () => {
      if (this.settings.enabled) {
        void this.preloadAround(viewer, viewer.currentPageNumber ?? 1, true).catch(
          () => {}
        );
      }
    };

    viewer.eventBus.on(PAGE_RENDERED_EVENT, onPageRendered);
    viewer.eventBus.on(PAGE_CHANGING_EVENT, onPageChanging);
    viewer.eventBus.on(PAGES_INIT_EVENT, onPagesInit);
    viewer.eventBus.on(PAGES_LOADED_EVENT, onPagesLoaded);

    this.viewers.set(viewer, {
      handlers: {
        onPageRendered,
        onPageChanging,
        onPagesInit,
        onPagesLoaded,
      },
      leaf,
      documentKey,
      preloadEpoch: 0,
      preloadTasks: new Set(),
      preloadCenter: null,
      preloadReady: false,
      preloadRunning: false,
    });
  }

  detachViewer(viewer) {
    const context = this.viewers.get(viewer);
    if (context) {
      viewer.eventBus.off(
        PAGE_RENDERED_EVENT,
        context.handlers.onPageRendered
      );
      viewer.eventBus.off(
        PAGE_CHANGING_EVENT,
        context.handlers.onPageChanging
      );
      viewer.eventBus.off(PAGES_INIT_EVENT, context.handlers.onPagesInit);
      viewer.eventBus.off(PAGES_LOADED_EVENT, context.handlers.onPagesLoaded);
      this.cancelPreload(context);
    }
    this.viewers.delete(viewer);
    this.clearViewerPages(viewer);
  }

  getDocumentKey(leaf, viewer) {
    const file = leaf?.view?.file;
    if (file?.path) {
      const mtime = file.stat?.mtime ?? 0;
      const size = file.stat?.size ?? 0;
      return `${file.path}|${mtime}|${size}`;
    }

    const fingerprint = viewer?.pdfDocument?.fingerprints?.[0];
    return fingerprint ? `fp:${fingerprint}` : "unknown";
  }

  getCacheKey(documentKey, pageNumber) {
    return `${documentKey}#${pageNumber}`;
  }

  markAllPages(viewer) {
    if (!this.settings.enabled) return;

    for (let pageNumber = 1; pageNumber <= viewer.pagesCount; pageNumber++) {
      void this.markPage(viewer, pageNumber).catch(() => {});
    }
  }

  getPageView(viewer, index) {
    return typeof viewer.getPageView === "function"
      ? viewer.getPageView(index)
      : viewer._pages?.[index];
  }

  async preloadAround(viewer, centerPage, force = false) {
    if (!this.settings.enabled || this.unloaded) return;

    const context = this.viewers.get(viewer);
    if (!context) return;

    const center = Math.max(
      1,
      Math.min(viewer.pagesCount || 1, Number(centerPage) || 1)
    );

    if (
      !force &&
      context.preloadCenter === center &&
      (context.preloadReady || context.preloadRunning)
    ) {
      return;
    }

    context.preloadCenter = center;
    context.preloadReady = false;
    this.cancelPreload(context);
    context.preloadRunning = true;
    const epoch = context.preloadEpoch;

    const pageNumbers = [];
    for (let offset = 1; offset <= PRELOAD_BEFORE; offset += 1) {
      pageNumbers.push(center - offset);
    }
    for (let offset = 1; offset <= PRELOAD_AFTER; offset += 1) {
      pageNumbers.push(center + offset);
    }

    const tasks = [];
    for (const pageNumber of pageNumbers) {
      if (pageNumber < 1 || pageNumber > viewer.pagesCount) continue;

      const pageEl = this.getPageView(viewer, pageNumber - 1)?.div;
      if (!pageEl) continue;

      const cacheKey = this.getCacheKey(context.documentKey, pageNumber);
      const cached = this.classifications.get(cacheKey);
      if (cached) {
        this.applyPageMode(pageEl, cached.mode);
        continue;
      }

      tasks.push(() => this.preloadPage(viewer, pageNumber, epoch));
    }

    const allOk =
      tasks.length > 0
        ? await this.runPreloadTasks(tasks, epoch, context)
        : true;

    if (!this.unloaded && epoch === context.preloadEpoch) {
      context.preloadRunning = false;
      context.preloadReady = allOk;
    }
  }

  async runPreloadTasks(tasks, epoch, context) {
    let next = 0;
    let allOk = true;

    const workerCount = Math.min(PRELOAD_CONCURRENCY, tasks.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (next < tasks.length) {
        if (this.unloaded || epoch !== context.preloadEpoch) {
          allOk = false;
          return;
        }
        const task = tasks[next];
        next += 1;
        let ok = false;
        try {
          ok = await task();
        } catch {
          ok = false;
        }
        if (!ok) allOk = false;
      }
    });

    await Promise.all(workers);
    return allOk;
  }

  async preloadPage(viewer, pageNumber, epoch) {
    if (!this.settings.enabled || this.unloaded) return false;

    const context = this.viewers.get(viewer);
    if (!context || epoch !== context.preloadEpoch) return false;

    const pageEl = this.getPageView(viewer, pageNumber - 1)?.div;
    if (!pageEl) return false;

    const cacheKey = this.getCacheKey(context.documentKey, pageNumber);
    const cached = this.classifications.get(cacheKey);
    if (cached) {
      this.applyPageMode(pageEl, cached.mode);
      return true;
    }

    if (pageEl.dataset.darkPdfReaderBusy === "1") return true;

    pageEl.dataset.darkPdfReaderBusy = "1";

    try {
      const mode = await this.classifyPageOffscreen(
        viewer,
        pageNumber,
        context,
        epoch
      );
      if (!mode || this.unloaded || epoch !== context.preloadEpoch) {
        return false;
      }

      const latest = this.classifications.get(cacheKey);
      if (latest) {
        this.applyPageMode(pageEl, latest.mode);
        return true;
      }

      this.classifications.set(cacheKey, { mode, manual: false });
      this.applyPageMode(pageEl, mode);
      this.scheduleSave();
      return true;
    } catch {
      return false;
    } finally {
      delete pageEl.dataset.darkPdfReaderBusy;
    }
  }

  async classifyPageOffscreen(viewer, pageNumber, context, epoch) {
    const pageView = this.getPageView(viewer, pageNumber - 1);
    const pdfPage = pageView?.pdfPage;
    if (!pdfPage) return null;

    const kind = await this.analyzePageKind(viewer, pageNumber);
    if (epoch !== context.preloadEpoch || this.unloaded) return null;
    if (kind === "text") return "text";

    const brightness = await this.renderBrightnessSample(
      pageView,
      pdfPage,
      context,
      epoch
    );
    if (brightness === null) return null;

    return brightness > this.settings.brightnessThreshold ? "scan" : "text";
  }

  async renderBrightnessSample(pageView, pdfPage, context, epoch) {
    if (epoch !== context.preloadEpoch || this.unloaded) return null;

    const pageEl = pageView?.div;
    const doc = pageEl?.ownerDocument ?? document;
    const canvas = doc.createElement("canvas");

    try {
      const baseViewport = pdfPage.getViewport({ scale: 1 });
      const maxSide = Math.max(baseViewport.width, baseViewport.height);
      const scale = Math.min(0.25, PRELOAD_RENDER_MAX / maxSide);
      const viewport = pdfPage.getViewport({ scale });

      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));

      const renderContext = canvas.getContext("2d", {
        alpha: false,
        willReadFrequently: true,
      });
      if (!renderContext) return null;

      const background = this.getPageBackground(pageEl);
      renderContext.fillStyle = background;
      renderContext.fillRect(0, 0, canvas.width, canvas.height);

      const task = pdfPage.render({
        canvasContext: renderContext,
        viewport,
        background,
        invert: this.isDarkTheme(pageEl),
        intent: "display",
      });

      context.preloadTasks.add(task);

      try {
        await task.promise;
      } catch {
        return null;
      } finally {
        context.preloadTasks.delete(task);
      }

      if (epoch !== context.preloadEpoch || this.unloaded) return null;
      return this.averageBrightness(canvas);
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  isDarkTheme(pageEl) {
    const win = pageEl?.ownerDocument?.defaultView ?? globalThis.window;
    return Boolean(win?.document?.body?.classList.contains("theme-dark"));
  }

  getPageBackground(pageEl) {
    const win = pageEl?.ownerDocument?.defaultView ?? globalThis.window;
    const container = pageEl?.closest?.(".pdf-container");
    const value =
      container && win?.getComputedStyle
        ? win
            .getComputedStyle(container)
            .getPropertyValue("--pdf-page-background")
            .trim()
        : "";

    if (value) return value;
    return this.isDarkTheme(pageEl) ? "#1e1e1e" : "#ffffff";
  }

  cancelPreload(context) {
    context.preloadEpoch += 1;
    context.preloadReady = false;
    context.preloadRunning = false;

    for (const task of context.preloadTasks) {
      try {
        task.cancel();
      } catch {
        continue;
      }
    }

    context.preloadTasks.clear();
  }

  cancelAllPreloads(resetCenter = false) {
    for (const context of this.viewers.values()) {
      this.cancelPreload(context);
      if (resetCenter) context.preloadCenter = null;
    }
  }

  async markPage(viewer, pageNumber) {
    if (!this.settings.enabled) return;

    const context = this.viewers.get(viewer);
    if (!context) return;

    const pageEl = this.getPageView(viewer, pageNumber - 1)?.div;
    if (!pageEl) return;

    const cacheKey = this.getCacheKey(context.documentKey, pageNumber);
    const cached = this.classifications.get(cacheKey);
    if (cached) {
      this.applyPageMode(pageEl, cached.mode);
      return;
    }

    const canvas = pageEl.querySelector(".canvasWrapper canvas");
    if (!canvas || pageEl.dataset.darkPdfReaderBusy === "1") return;

    const brightness = this.averageBrightness(canvas);
    if (
      brightness !== null &&
      brightness > this.settings.brightnessThreshold
    ) {
      pageEl.classList.add(PAGE_CLASS);
    }

    pageEl.dataset.darkPdfReaderBusy = "1";
    const epoch = this.classificationEpoch;

    try {
      const mode = await this.classifyPage(viewer, pageNumber, canvas);
      if (!mode || epoch !== this.classificationEpoch) return;

      const latest = this.classifications.get(cacheKey);
      if (latest) {
        this.applyPageMode(pageEl, latest.mode);
        return;
      }

      this.classifications.set(cacheKey, { mode, manual: false });
      this.applyPageMode(pageEl, mode);
      this.scheduleSave();
    } catch {
      return;
    } finally {
      if (!this.classifications.has(cacheKey)) {
        pageEl.classList.remove(PAGE_CLASS);
      }
      delete pageEl.dataset.darkPdfReaderBusy;
    }
  }

  async classifyPage(viewer, pageNumber, canvas) {
    const brightness = this.averageBrightness(canvas);
    const threshold = this.settings.brightnessThreshold;

    if (brightness !== null && brightness <= threshold) return "text";

    const kind = await this.analyzePageKind(viewer, pageNumber);

    if (kind === "scan" || kind === "mixed") return "scan";
    if (kind === "text") return "text";

    return brightness !== null && brightness > threshold ? "scan" : "text";
  }

  async analyzePageKind(viewer, pageNumber) {
    const pageView = this.getPageView(viewer, pageNumber - 1);
    const pdfPage = pageView?.pdfPage;
    if (!pdfPage || typeof pdfPage.getOperatorList !== "function") return null;

    const opSets = getOpSets();
    if (!opSets) return null;

    try {
      const operatorList = await pdfPage.getOperatorList();
      const fnArray = operatorList?.fnArray;
      if (!Array.isArray(fnArray)) return null;

      let images = 0;
      let text = 0;

      for (const fn of fnArray) {
        if (opSets.imageOps.has(fn)) images += 1;
        else if (opSets.textOps.has(fn)) text += 1;
      }

      if (images === 0) return text > 0 ? "text" : "vector";
      return text === 0 ? "scan" : "mixed";
    } catch {
      return null;
    }
  }

  averageBrightness(canvas) {
    try {
      const sample = this.getSampleCanvas(canvas.ownerDocument);
      sample.width = BRIGHTNESS_SAMPLE_SIZE;
      sample.height = BRIGHTNESS_SAMPLE_SIZE;
      const context = sample.getContext("2d", { willReadFrequently: true });
      if (!context) return null;

      context.clearRect(0, 0, BRIGHTNESS_SAMPLE_SIZE, BRIGHTNESS_SAMPLE_SIZE);
      context.drawImage(
        canvas,
        0,
        0,
        BRIGHTNESS_SAMPLE_SIZE,
        BRIGHTNESS_SAMPLE_SIZE
      );
      const pixels = context.getImageData(
        0,
        0,
        BRIGHTNESS_SAMPLE_SIZE,
        BRIGHTNESS_SAMPLE_SIZE
      ).data;
      let sum = 0;

      for (let index = 0; index < pixels.length; index += 4) {
        sum +=
          (0.2126 * pixels[index] +
            0.7152 * pixels[index + 1] +
            0.0722 * pixels[index + 2]) /
          255;
      }

      return sum / (pixels.length / 4);
    } catch {
      return null;
    }
  }

  getSampleCanvas(doc) {
    if (!this.sampleCanvas || this.sampleCanvas.ownerDocument !== doc) {
      this.sampleCanvas = doc.createElement("canvas");
    }
    return this.sampleCanvas;
  }

  applyPageMode(pageEl, mode) {
    pageEl.classList.toggle(PAGE_CLASS, this.settings.enabled && mode === "scan");
  }

  clearAllPageClasses() {
    for (const viewer of this.viewers.keys()) {
      this.clearViewerPages(viewer);
    }
    this.clearDocumentPages(document);
  }

  clearViewerPages(viewer) {
    for (let pageNumber = 1; pageNumber <= viewer.pagesCount; pageNumber++) {
      this.clearPage(this.getPageView(viewer, pageNumber - 1)?.div);
    }
  }

  clearDocumentPages(doc) {
    for (const pageEl of doc.querySelectorAll(`.${PAGE_CLASS}`)) {
      this.clearPage(pageEl);
    }
  }

  clearPage(pageEl) {
    if (!pageEl) return;
    pageEl.classList.remove(PAGE_CLASS);
    delete pageEl.dataset.darkPdfReaderBusy;
  }

  reclassifyAll(clearManual = false) {
    this.classificationEpoch += 1;
    this.cancelAllPreloads(true);

    for (const [key, entry] of this.classifications) {
      if (clearManual || !entry.manual) {
        this.classifications.delete(key);
      }
    }

    this.clearAllPageClasses();
    this.scheduleSave();
    this.scanAll();
  }

  scheduleReclassify(clearManual = false) {
    if (this.reclassifyTimer) clearTimeout(this.reclassifyTimer);
    this.reclassifyTimer = setTimeout(() => {
      this.reclassifyTimer = null;
      this.reclassifyAll(clearManual);
    }, 300);
  }

  getActivePdfLeaf() {
    const recentLeaf = this.app.workspace.getMostRecentLeaf?.();
    if (recentLeaf?.view?.getViewType?.() === PDF_VIEW_TYPE) return recentLeaf;

    const leaves = this.app.workspace.getLeavesOfType(PDF_VIEW_TYPE);
    return (
      leaves.find((leaf) => {
        const container = leaf.view?.containerEl;
        const activeElement = container?.ownerDocument?.activeElement;
        return Boolean(container && activeElement && container.contains(activeElement));
      }) ??
      leaves[0] ??
      null
    );
  }

  toggleCurrentPage() {
    const leaf = this.getActivePdfLeaf();
    if (!leaf) {
      new Notice("Откройте PDF-файл.");
      return;
    }

    const viewer = this.getViewer(leaf);
    if (!viewer) {
      new Notice("PDF-просмотрщик ещё не готов.");
      return;
    }

    const pageNumber = viewer.currentPageNumber ?? 1;
    const pageEl = this.getPageView(viewer, pageNumber - 1)?.div;
    if (!pageEl) {
      new Notice("Страница ещё не отрисована.");
      return;
    }

    const context = this.viewers.get(viewer);
    const documentKey = context?.documentKey ?? this.getDocumentKey(leaf, viewer);
    const cacheKey = this.getCacheKey(documentKey, pageNumber);
    const cached = this.classifications.get(cacheKey);
    const currentMode =
      cached?.mode ?? (pageEl.classList.contains(PAGE_CLASS) ? "scan" : "text");
    const mode = currentMode === "scan" ? "text" : "scan";

    this.classifications.set(cacheKey, { mode, manual: true });
    if (this.settings.enabled) this.applyPageMode(pageEl, mode);
    this.scheduleSave();

    new Notice(
      `Страница ${pageNumber}: ${mode === "scan" ? "скан" : "текст"}.`
    );
  }
};
