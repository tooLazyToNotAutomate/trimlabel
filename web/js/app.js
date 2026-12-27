/**
 * App: Controller for TrimLabel Web Studio.
 */

// pdf.js hardening: no eval of font programs (CVE-2024-4367), same-origin worker only
if (window.pdfjsLib) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = "shared/vendor/pdf.worker.min.js";
}
const PDFJS_SAFE_OPTS = { isEvalSupported: false, enableXfa: false };

class App {
  constructor() {
    this.currentView = "dashboard";
    this.processFiles = [];
    this.croppedCache = new Map();
    this.croppedBuffers = [];
    this.excludedUnits = new Set();
    this.previewBytes = null;
    this.previewMeta = { fileExt: "pdf", mimeType: "application/pdf", totalSheets: 0, activeUnits: 0 };
    this._previewSeq = 0;
    this._previewTimer = null;
    this._previewPdfDoc = null;
    this._currentSheet = 1;
    this._detectPromise = null;

    // Meesho extras: cards, picklist, checks (all local, nothing uploaded)
    this.extras = window.MeeshoExtras ? MeeshoExtras.load() : null;
    this.labelCache = new Map();     // same key as croppedCache -> parsed label details
    this.currentLabels = [];         // one entry per label unit (original order)
    this.unitOrder = null;           // output position -> original unit index (when labels are re-ordered)
    this.dismissedFlags = new Set();
    this.picklistBytes = null;

    this.settings = {
      defaultMode: "A4 Sheet (4-up Grid)",
      cutMarks: true,
      autoDetect: true
    };

    this.history = [];

    this.init();
  }

  init() {
    this.loadSettings();
    this.loadHistory();

    this.bindNavigation();
    this.bindProcess();
    this.bindPreview();
    this.bindHistory();
    this.bindSettings();
    this.bindExtras();

    this.renderHistory();

    // Landing pages link to /#print to open the tool directly
    if (window.location.hash === "#print") this.switchView("process");
  }

  // Settings Storage
  loadSettings() {
    try {
      const stored = Security.storageGet("trimlabel_settings");
      if (stored) {
        const p = JSON.parse(stored) || {};
        this.settings = {
          defaultMode: Security.pick(p.defaultMode, Security.OUTPUT_MODES, this.settings.defaultMode),
          cutMarks: typeof p.cutMarks === "boolean" ? p.cutMarks : this.settings.cutMarks,
          autoDetect: typeof p.autoDetect === "boolean" ? p.autoDetect : this.settings.autoDetect
        };
      }
    } catch (e) {
      console.error("Settings load error:", e);
    }

    this.applySettingsToControls();
  }

  // Push the saved defaults into the Settings form, the Print Labels form
  applySettingsToControls() {
    const set = (id, prop, value) => {
      const el = document.getElementById(id);
      if (el) el[prop] = value;
    };
    set("setting-default-mode", "value", this.settings.defaultMode);
    set("setting-cut-marks", "checked", this.settings.cutMarks);
    set("setting-autodetect", "checked", this.settings.autoDetect);

    set("process-cut-marks", "checked", this.settings.cutMarks);
    this.setRadio("process-layout", this.settings.defaultMode);
  }

  setRadio(name, value) {
    document.querySelectorAll(`input[name="${name}"]`).forEach(r => { r.checked = r.value === value; });
  }

  getRadio(name, fallback) {
    const r = document.querySelector(`input[name="${name}"]:checked`);
    return r ? r.value : fallback;
  }

  saveSettings(silent = false) {
    this.settings.defaultMode = document.getElementById("setting-default-mode").value;
    this.settings.cutMarks = document.getElementById("setting-cut-marks").checked;
    this.settings.autoDetect = document.getElementById("setting-autodetect").checked;

    this.settings.defaultMode = Security.pick(this.settings.defaultMode, Security.OUTPUT_MODES, "A4 Sheet (4-up Grid)");
    const ok = Security.storageSet("trimlabel_settings", JSON.stringify(this.settings));
    this.applySettingsToControls();
    if (!ok) alert("Could not save settings (browser storage unavailable).");
    else if (!silent) this.showSettingsSaved();
  }

  showSettingsSaved() {
    const note = document.getElementById("settings-saved-note");
    if (!note) return;
    note.textContent = "Saved. New defaults are applied to Print Labels.";
    clearTimeout(this._savedTimer);
    this._savedTimer = setTimeout(() => (note.textContent = ""), 3000);
  }

  // History Storage
  loadHistory() {
    try {
      const stored = Security.storageGet("trimlabel_history");
      if (stored) {
        const parsed = JSON.parse(stored);
        this.history = Array.isArray(parsed)
          ? parsed.slice(0, 50).map(Security.sanitizeHistoryEntry).filter(Boolean)
          : [];
      }
    } catch (e) {
      console.error("History load error:", e);
      this.history = [];
    }
  }

  addHistoryEntry(entry) {
    entry = Security.sanitizeHistoryEntry(entry) || {};
    entry.id = "hist_" + Date.now();
    entry.timestamp = new Date().toLocaleString();
    this.history.unshift(entry);
    if (this.history.length > 50) this.history.pop(); // keep last 50
    Security.storageSet("trimlabel_history", JSON.stringify(this.history));
    this.renderHistory();
  }

  clearHistory() {
    if (confirm("Clear all processing history?")) {
      this.history = [];
      Security.storageRemove("trimlabel_history");
      this.renderHistory();
    }
  }

  renderHistory() {
    const tbody = document.getElementById("history-table-body");
    if (!tbody) return;

    tbody.textContent = "";
    if (this.history.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 5;
      td.style.cssText = "text-align: center; color: var(--text-muted); padding: 30px;";
      td.textContent = "No processing history yet.";
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    this.history.forEach(item => {
      const tr = document.createElement("tr");
      const cell = (text, extra) => {
        const td = document.createElement("td");
        td.style.cssText = "padding: 10px;" + (extra || "");
        td.textContent = text;
        tr.appendChild(td);
        return td;
      };
      cell(item.timestamp);
      const mpTd = cell("");
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = item.marketplace || "Custom";
      mpTd.appendChild(badge);
      cell(`${item.filesCount} file(s)`, " font-weight: 600;");
      cell(item.mode);
      cell("Completed", " color: var(--success); font-weight: 600;");
      tbody.appendChild(tr);
    });
  }

  // Navigation
  bindNavigation() {
    const mobileMenuBtn = document.getElementById("mobile-menu-btn");
    const sidebarCloseBtn = document.getElementById("sidebar-close-btn");
    const sidebar = document.getElementById("sidebar");
    const overlay = document.getElementById("sidebar-overlay");

    const toggleSidebar = (show) => {
      if (!sidebar || !overlay) return;
      if (show) {
        sidebar.classList.add("open");
        overlay.classList.add("active");
      } else {
        sidebar.classList.remove("open");
        overlay.classList.remove("active");
      }
    };

    if (mobileMenuBtn) mobileMenuBtn.addEventListener("click", () => toggleSidebar(true));
    if (sidebarCloseBtn) sidebarCloseBtn.addEventListener("click", () => toggleSidebar(false));
    if (overlay) overlay.addEventListener("click", () => toggleSidebar(false));

    document.querySelectorAll("[data-goto]").forEach(btn => {
      btn.addEventListener("click", (e) => { e.preventDefault(); this.switchView(btn.getAttribute("data-goto")); });
    });

    document.querySelectorAll("[data-scroll]").forEach(btn => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        document.getElementById(btn.getAttribute("data-scroll"))?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    });

    document.querySelectorAll(".nav-item").forEach(item => {
      item.addEventListener("click", () => {
        const view = item.getAttribute("data-view");
        this.switchView(view);
        // Close sidebar on mobile after clicking
        if (window.innerWidth <= 900) {
          toggleSidebar(false);
        }
      });
    });
  }

  switchView(viewName) {
    this.currentView = viewName;
    window.scrollTo(0, 0);
    const main = document.getElementById("main-content");
    if (main) main.scrollTop = 0;
    document.querySelectorAll(".nav-item").forEach(item => {
      const target = item.getAttribute("data-view");
      item.classList.toggle("active", target === viewName || (viewName === "preview" && target === "process"));
    });

    document.querySelectorAll(".view").forEach(v => {
      v.classList.toggle("active", v.id === `view-${viewName}`);
    });

    if (viewName === "process") {
      this.populateTemplateDropdown("process-template-select");
      this.updateProcessSummary();
    } else if (viewName === "preview") {
      this.populateTemplateDropdown("preview-template-select");
      this.updatePreviewControls();
    } else if (viewName === "history") {
      this.renderHistory();
    }
  }

  // Smart Marketplace Auto-Detection
  async autoDetectMarketplace(file, selectId, badgeId) {
    if (!this.settings.autoDetect) return;

    try {
      const buffer = await file.arrayBuffer();
      const pdf = await pdfjsLib.getDocument({ data: buffer, ...PDFJS_SAFE_OPTS }).promise;
      const page = await pdf.getPage(1);
      const textContent = await page.getTextContent();
      const text = textContent.items.map(i => i.str).join(" ").toLowerCase();

      let detectedMp = null;
      let matchedTmplId = null;

      const isMeesho = text.includes("meesho") || (
        text.includes("customer address") &&
        text.includes("if undelivered, return to") &&
        text.includes("product details")
      ) || file.name.toLowerCase().includes("sub_order_labels");

      if (text.includes("flipkart") || text.includes("e-kart") || text.includes("ekart")) {
        detectedMp = "Flipkart";
        matchedTmplId = "flipkart-3x5-default";
      } else if (isMeesho) {
        detectedMp = "Meesho";
        matchedTmplId = "meesho-thermal-default";
      } else if (text.includes("amazon")) {
        detectedMp = "Amazon";
        matchedTmplId = "amazon-a6-default";
      } else if (text.includes("shiprocket")) {
        detectedMp = "Shiprocket";
        matchedTmplId = "shiprocket-thermal-default";
      }

      if (detectedMp && matchedTmplId) {
        const select = document.getElementById(selectId);
        if (select) select.value = matchedTmplId;
        this.updateProcessSummary();

        const badge = document.getElementById(badgeId);
        if (badge) {
          badge.style.display = "flex";
          const text = document.getElementById("process-autodetect-text");
          if (text) text.textContent = `We recognised ${detectedMp} labels and picked the right style for you.`;
        }
      }
    } catch (e) {
      console.log("Auto-detection skipped:", e);
    }
  }

  // Drag & Drop Helper
  setupDropzone(dropzoneEl, fileInputEl, onFilesSelected) {
    dropzoneEl.addEventListener("click", () => fileInputEl.click());
    dropzoneEl.setAttribute("role", "button");
    dropzoneEl.setAttribute("tabindex", "0");
    dropzoneEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        fileInputEl.click();
      }
    });

    dropzoneEl.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropzoneEl.classList.add("dragover");
    });

    dropzoneEl.addEventListener("dragleave", (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropzoneEl.classList.remove("dragover");
    });

    dropzoneEl.addEventListener("drop", (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropzoneEl.classList.remove("dragover");

      this.acceptFiles(Array.from(e.dataTransfer.files), onFilesSelected, dropzoneEl);
    });

    fileInputEl.addEventListener("change", (e) => {
      const files = Array.from(e.target.files);
      e.target.value = ""; // allow re-selecting the same file
      this.acceptFiles(files, onFilesSelected, dropzoneEl);
    });
  }

  // Validate (type, magic bytes, size, count) before any parsing, and tell the user why files were skipped
  async acceptFiles(files, onFilesSelected, dropzoneEl) {
    if (files.length === 0) return;
    const { valid, errors } = await Security.validatePdfFiles(files);
    this.showUploadNotice(dropzoneEl, valid.length, files.length, errors);
    if (valid.length > 0) onFilesSelected(valid);
  }

  showUploadNotice(dropzoneEl, accepted, total, errors) {
    if (!dropzoneEl) return;
    let box = dropzoneEl.parentElement.querySelector(".upload-notice");
    if (errors.length === 0) {
      if (box) box.remove();
      return;
    }
    if (!box) {
      box = document.createElement("div");
      box.className = "upload-notice";
      box.setAttribute("role", "alert");
      dropzoneEl.insertAdjacentElement("afterend", box);
    }
    box.textContent = "";
    const head = document.createElement("strong");
    head.textContent = accepted > 0
      ? `${accepted} of ${total} file(s) accepted. Some were skipped:`
      : "No files were accepted:";
    box.appendChild(head);
    const list = document.createElement("ul");
    errors.slice(0, 8).forEach(msg => {
      const li = document.createElement("li");
      li.textContent = msg;
      list.appendChild(li);
    });
    if (errors.length > 8) {
      const li = document.createElement("li");
      li.textContent = `...and ${errors.length - 8} more.`;
      list.appendChild(li);
    }
    box.appendChild(list);
  }

  populateTemplateDropdown(selectId) {
    const select = document.getElementById(selectId);
    select.innerHTML = "";
    const templates = window.templateManager.getAll();

    templates.forEach(t => {
      const opt = document.createElement("option");
      opt.value = t.id;
      opt.textContent = `${t.name} (${t.marketplace})`;
      select.appendChild(opt);
    });
  }

  // Print Labels view (handles one file or hundreds)
  bindProcess() {
    const dropzone = document.getElementById("process-dropzone");
    const fileInput = document.getElementById("process-file-input");
    const btnSubmit = document.getElementById("btn-process-submit");

    this.setupDropzone(dropzone, fileInput, (files) => {
      const key = f => `${f.name}|${f.size}|${f.lastModified}`;
      const have = new Set(this.processFiles.map(key));
      let added = false;
      files.forEach(f => { if (!have.has(key(f))) { this.processFiles.push(f); have.add(key(f)); added = true; } });
      this.processFiles = this.processFiles.slice(0, Security.MAX_FILES);
      if (added) this.excludedUnits.clear();
      this.renderProcessFiles();
      if (this.processFiles.length === files.length) {
        this._detectPromise = this.autoDetectMarketplace(files[0], "process-template-select", "process-autodetect-badge");
      }
      if (this.currentView === "preview") {
        this.renderPreviewFiles();
        this.refreshPreview();
      }
    });

    document.querySelectorAll('input[name="process-layout"]').forEach(r => {
      r.addEventListener("change", () => this.updateProcessSummary());
    });
    document.getElementById("process-template-select")?.addEventListener("change", () => this.updateProcessSummary());
    this.renderProcessFiles();
    document.getElementById("btn-detect-change")?.addEventListener("click", () => document.getElementById("process-template-select")?.focus());

    btnSubmit.addEventListener("click", async () => {
      if (this.processFiles.length === 0) {
        alert("Please add at least one PDF file.");
        return;
      }

      if (this._detectPromise) {
        await this._detectPromise.catch(() => {});
        this._detectPromise = null;
      }

      const tmplId = document.getElementById("process-template-select").value;
      const tmpl = window.templateManager.getById(tmplId);
      if (!tmpl) {
        alert("Please select a valid label type.");
        return;
      }

      await this.openPreview();
    });
  }

  fileKey(file) {
    return `${file.name}|${file.size}|${file.lastModified}`;
  }

  bindPreview() {
    document.getElementById("btn-preview-back")?.addEventListener("click", () => {
      this.switchView("process");
    });

    document.getElementById("btn-preview-add-files")?.addEventListener("click", () => {
      document.getElementById("process-file-input")?.click();
    });

    document.getElementById("btn-preview-restore")?.addEventListener("click", () => {
      this.excludedUnits.clear();
      this.refreshPreview();
    });

    document.querySelectorAll('input[name="preview-layout"]').forEach(r => {
      r.addEventListener("change", () => {
        this.setRadio("process-layout", r.value);
        this.updateProcessSummary();
        this.updatePreviewControls();
        this.schedulePreview();
      });
    });

    document.querySelectorAll('input[name="preview-zoom"]').forEach(r => {
      r.addEventListener("change", () => {
        this.setRadio("process-zoom", r.value);
        this.schedulePreview();
      });
    });

    document.getElementById("preview-template-select")?.addEventListener("change", (e) => {
      const procSel = document.getElementById("process-template-select");
      if (procSel) procSel.value = e.target.value;
      this.excludedUnits.clear();
      this.updateProcessSummary();
      this.updatePreviewControls();
      this.schedulePreview();
    });

    document.getElementById("preview-cut-marks")?.addEventListener("change", (e) => {
      const procCut = document.getElementById("process-cut-marks");
      if (procCut) procCut.checked = e.target.checked;
      this.schedulePreview();
    });

    document.getElementById("preview-include-invoice")?.addEventListener("change", (e) => {
      const procInv = document.getElementById("process-include-invoice");
      if (procInv) procInv.checked = e.target.checked;
      this.updatePreviewControls();
      this.schedulePreview();
    });

    document.getElementById("btn-prev-sheet")?.addEventListener("click", () => this.stepPreviewSheet(-1));
    document.getElementById("btn-next-sheet")?.addEventListener("click", () => this.stepPreviewSheet(1));

    const scroller = document.getElementById("preview-scroller");
    if (scroller) {
      scroller.addEventListener("scroll", () => this.syncSheetIndicatorOnScroll(), { passive: true });
    }

    document.getElementById("btn-preview-download")?.addEventListener("click", () => this.downloadPreview());
  }

  async openPreview() {
    this.switchView("preview");
    const tmplId = document.getElementById("process-template-select")?.value;
    const prevSel = document.getElementById("preview-template-select");
    if (prevSel && tmplId) prevSel.value = tmplId;

    const mode = Security.pick(this.getRadio("process-layout", this.settings.defaultMode), Security.OUTPUT_MODES, "A4 Sheet (4-up Grid)");
    this.setRadio("preview-layout", mode);

    const zoom = this.getRadio("process-zoom", "1");
    this.setRadio("preview-zoom", zoom);

    const procCut = document.getElementById("process-cut-marks");
    const prevCut = document.getElementById("preview-cut-marks");
    if (procCut && prevCut) prevCut.checked = procCut.checked;

    const procInv = document.getElementById("process-include-invoice");
    const prevInv = document.getElementById("preview-include-invoice");
    if (procInv && prevInv) prevInv.checked = procInv.checked;

    this.renderPreviewFiles();
    this.updatePreviewControls();
    await this.refreshPreview();
  }

  updatePreviewControls(sheetInfo = null) {
    const mode = Security.pick(this.getRadio("preview-layout", this.settings.defaultMode), Security.OUTPUT_MODES, "A4 Sheet (4-up Grid)");
    const isGrid = mode.startsWith("A4 Sheet");
    const isPng = mode === "PNG ZIP";
    const isMeesho = document.getElementById("preview-template-select")?.value === "meesho-thermal-default";

    const zoomGroup = document.getElementById("preview-zoom-group");
    const zoomNote = document.getElementById("preview-zoom-note");
    if (zoomGroup) {
      zoomGroup.classList.toggle("is-disabled", !isGrid);
      const maxPct = (isGrid && sheetInfo && Number.isFinite(sheetInfo.maxSafeZoomPct))
        ? sheetInfo.maxSafeZoomPct
        : null;
      zoomGroup.querySelectorAll('input[name="preview-zoom"]').forEach(r => {
        const pct = parseFloat(r.value) * 100;
        const tooBig = maxPct !== null && pct > maxPct + 0.05;
        r.disabled = !isGrid || tooBig;
        const lbl = r.closest("label");
        if (lbl) lbl.title = tooBig ? `Too big (max ${maxPct.toFixed(1)}% — would cross cutting line)` : "";
        if (tooBig && r.checked) {
          r.checked = false;
          this.setRadio("preview-zoom", "1");
          this.setRadio("process-zoom", "1");
        }
      });
      if (zoomNote) {
        zoomNote.textContent = (isGrid && maxPct !== null)
          ? `Max safe zoom for this layout: ${maxPct.toFixed(1)}% (above this is disabled to keep ${sheetInfo.minSafePad}pt clear of cut lines)`
          : "";
      }
    }

    const cutGroup = document.getElementById("preview-cutmarks-group");
    const cutInput = document.getElementById("preview-cut-marks");
    if (cutGroup && cutInput) {
      cutGroup.classList.toggle("is-disabled", !isGrid);
      cutInput.disabled = !isGrid;
    }

    const invGroup = document.getElementById("preview-invoice-group");
    const invInput = document.getElementById("preview-include-invoice");
    if (invGroup && invInput) {
      invGroup.classList.toggle("is-disabled", !isMeesho);
      invInput.disabled = !isMeesho;
    }

    const extrasBlock = document.getElementById("preview-extras-block");
    if (extrasBlock) extrasBlock.hidden = !(isMeesho && window.MeeshoExtras);
    if (!isMeesho) {
      const checks = document.getElementById("preview-checks-block");
      if (checks) checks.hidden = true;
      const pick = document.getElementById("btn-preview-picklist");
      if (pick) pick.hidden = true;
    }
    const styleRow = document.getElementById("preview-extra-style-row");
    const thermal35 = document.getElementById("preview-extra-thermal-note");
    if (styleRow) styleRow.classList.toggle("is-disabled", mode === "Thermal 3x5");
    if (thermal35) thermal35.hidden = mode !== "Thermal 3x5";

    const dlLabel = document.getElementById("btn-preview-download-label");
    if (dlLabel) dlLabel.textContent = isPng ? "Download ZIP" : "Download PDF";
  }

  renderPreviewFiles() {
    const list = document.getElementById("preview-file-list");
    const countEl = document.getElementById("preview-file-count");
    if (countEl) countEl.textContent = this.processFiles.length;
    if (!list) return;
    list.textContent = "";
    this.processFiles.forEach((file, idx) => {
      const li = document.createElement("li");
      const ico = document.createElement("span");
      ico.className = "file-ico";
      ico.innerHTML = '<svg class="icon icon-sm"><use href="#i-files"/></svg>';
      const name = document.createElement("span");
      name.className = "file-name";
      name.textContent = file.name;
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "file-remove";
      rm.setAttribute("aria-label", `Remove ${file.name}`);
      rm.innerHTML = '<svg class="icon icon-sm"><use href="#i-x"/></svg>';
      rm.addEventListener("click", () => {
        this.processFiles.splice(idx, 1);
        this.excludedUnits.clear();
        this.renderProcessFiles();
        this.renderPreviewFiles();
        this.refreshPreview();
      });
      li.append(ico, name, rm);
      list.appendChild(li);
    });
  }

  schedulePreview(delayMs = 180) {
    clearTimeout(this._previewTimer);
    this._previewTimer = setTimeout(() => this.refreshPreview(), delayMs);
  }

  setPreviewLoading(busy, text = "Rendering sheets…") {
    const overlay = document.getElementById("preview-loading");
    const loadText = document.getElementById("preview-loading-text");
    const status = document.getElementById("preview-status");
    if (overlay) overlay.style.display = busy ? "inline-flex" : "none";
    if (loadText && text) loadText.textContent = text;
    if (status) {
      status.classList.toggle("is-busy", busy);
      if (busy) status.textContent = text;
    }
  }

  async _getCroppedBuffersForPreview(tmpl, includeInvoice, seq) {
    const buffers = [];
    const isMeesho = tmpl.id === "meesho-thermal-default";
    const wantLabels = isMeesho && !!window.MeeshoExtras;
    const labels = [];
    for (let i = 0; i < this.processFiles.length; i++) {
      const file = this.processFiles[i];
      const invKey = isMeesho ? String(includeInvoice) : "na";
      const cacheKey = `${this.fileKey(file)}|${tmpl.id}|${invKey}`;
      let cropped = this.croppedCache.get(cacheKey);
      if (!cropped || (wantLabels && !this.labelCache.has(cacheKey))) {
        this.setPreviewLoading(true, this.processFiles.length > 1
          ? `Preparing file ${i + 1} of ${this.processFiles.length}…`
          : "Detecting labels…");
        const buf = await file.arrayBuffer();
        if (seq !== this._previewSeq) return null;
        const cropSpec = (tmpl.id === "meesho-thermal-default" && typeof PDFEngine.detectMeeshoCropRects === "function")
          ? await PDFEngine.detectMeeshoCropRects(buf, tmpl.cropRect, { includeInvoice })
          : tmpl.cropRect;
        if (seq !== this._previewSeq) return null;
        cropped = await PDFEngine.cropPDF(buf, cropSpec);
        if (seq !== this._previewSeq) return null;
        if (wantLabels) {
          this.setPreviewLoading(true, "Reading orders…");
          const parsed = await MeeshoExtras.parseUnits(buf, cropSpec);
          if (seq !== this._previewSeq) return null;
          this.labelCache.set(cacheKey, parsed);
        }
        this.croppedCache.set(cacheKey, cropped);
      }
      if (wantLabels) {
        // Keep one entry per cropped page so label numbers always line up
        const pages = (await PDFLib.PDFDocument.load(cropped)).getPageCount();
        const parsed = this.labelCache.get(cacheKey) || [];
        for (let p = 0; p < pages; p++) labels.push(parsed[p] || null);
      }
      buffers.push(cropped);
    }
    this.currentLabels = labels;
    return buffers;
  }

  // ---------- Meesho extras ----------
  isMeeshoSelected(selectId = "preview-template-select") {
    return document.getElementById(selectId)?.value === "meesho-thermal-default" && !!window.MeeshoExtras;
  }

  bindExtras() {
    if (!this.extras) return;
    const controls = () => document.querySelectorAll("[data-extra]");
    const readValue = el => el.type === "checkbox" ? el.checked : el.value;

    controls().forEach(el => {
      const isText = el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && (el.type === "text" || el.type === "url"));
      el.addEventListener(isText ? "input" : "change", () => {
        if (el.type === "radio" && !el.checked) return;
        const key = el.dataset.extra;
        this.extras = MeeshoExtras.sanitize({ ...this.extras, [key]: readValue(el) });
        MeeshoExtras.save(this.extras);
        this.syncExtrasControls(el);
        if (this.currentView === "preview") this.schedulePreview(isText ? 600 : 180);
      });
    });
    this.syncExtrasControls();

    document.getElementById("btn-preview-picklist")?.addEventListener("click", () => {
      if (!this.picklistBytes) return;
      this.saveBlob(this.picklistBytes, "application/pdf", "TrimLabel_Meesho_Picklist.pdf");
    });
  }

  // Push saved extras into every matching control (process + preview), except the one being typed in
  syncExtrasControls(source = null) {
    const x = this.extras;
    if (!x) return;
    document.querySelectorAll("[data-extra]").forEach(el => {
      if (el === source) return;
      const v = x[el.dataset.extra];
      if (el.type === "checkbox") el.checked = !!v;
      else if (el.type === "radio") el.checked = el.value === String(v);
      else if (el.value !== String(v ?? "")) el.value = String(v ?? "");
    });

    document.querySelectorAll(".extra-custom-wrap").forEach(w => { w.hidden = x.msg !== "custom"; });
    document.querySelectorAll(".extra-custom-count").forEach(c => { c.textContent = `${x.custom.length}/${MeeshoExtras.CUSTOM_MAX}`; });
    document.querySelectorAll(".extra-thanks-only").forEach(e => e.classList.toggle("is-disabled", !x.thanks));
    document.querySelectorAll(".extra-qr-only").forEach(e => e.classList.toggle("is-disabled", !x.qr));

    const linkStatus = document.getElementById("extra-link-status");
    if (linkStatus) {
      const ok = MeeshoExtras.cleanLink(x.link);
      linkStatus.classList.toggle("is-warn", !!x.link && !ok);
      linkStatus.textContent = !x.link
        ? "Paste your Meesho store link once. It is saved on this device for every print."
        : ok ? `Saved. The QR opens ${ok}` : "This does not look like a web link. The QR card is skipped until it is fixed.";
    }
    const qrNote = document.getElementById("preview-extra-qr-note");
    if (qrNote) qrNote.hidden = !x.qr || !!MeeshoExtras.cleanLink(x.link);
  }

  saveBlob(bytes, mimeType, filename) {
    const blob = new Blob([bytes], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /** Flags still worth showing: not dismissed and not already handled by removing labels. */
  activeFlags() {
    if (!this.currentLabels.length) return [];
    return MeeshoExtras.runChecks(this.currentLabels).filter(f => {
      if (this.dismissedFlags.has(f.id)) return false;
      const kept = f.units.filter(u => !this.excludedUnits.has(u));
      return f.type === "Risky COD" ? kept.length > 0 : kept.length > 1;
    });
  }

  renderChecks(flags) {
    const block = document.getElementById("preview-checks-block");
    const list = document.getElementById("preview-checks-list");
    const count = document.getElementById("preview-checks-count");
    if (!block || !list) return;
    block.hidden = false;
    if (count) {
      count.textContent = flags.length ? String(flags.length) : "";
      count.hidden = !flags.length;
    }
    list.textContent = "";
    if (!flags.length) {
      const ok = document.createElement("p");
      ok.className = "checks-ok";
      ok.textContent = this.currentLabels.some(Boolean)
        ? "All clear. No duplicate or risky COD orders found."
        : "Could not read order details from this PDF, so checks were skipped.";
      list.appendChild(ok);
      return;
    }
    flags.forEach(f => {
      const item = document.createElement("div");
      item.className = `check-item is-${f.level}`;
      const head = document.createElement("div");
      head.className = "check-head";
      const type = document.createElement("strong");
      type.textContent = f.type;
      const where = document.createElement("span");
      where.className = "check-where";
      where.textContent = `Label ${f.units.map(u => u + 1).join(", ")}`;
      head.append(type, where);
      const name = document.createElement("div");
      name.className = "check-name";
      name.textContent = f.name || "";
      const why = document.createElement("ul");
      why.className = "check-why";
      f.why.forEach(w => { const li = document.createElement("li"); li.textContent = w; why.appendChild(li); });

      const actions = document.createElement("div");
      actions.className = "check-actions";
      const fine = document.createElement("button");
      fine.type = "button";
      fine.className = "btn btn-ghost btn-sm";
      fine.textContent = "Looks fine";
      fine.addEventListener("click", () => { this.dismissedFlags.add(f.id); this.refreshPreview(); });
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "btn btn-ghost btn-sm check-remove";
      const risky = f.type === "Risky COD";
      rm.textContent = risky ? "Remove label" : f.type === "Exact duplicate" ? "Remove extra copies" : "Keep first only";
      rm.addEventListener("click", () => {
        (risky ? f.units : f.units.slice(1)).forEach(u => this.excludedUnits.add(u));
        this.refreshPreview();
      });
      actions.append(fine, rm);
      item.append(head, name, why, actions);
      list.appendChild(item);
    });
  }

  /** Put the picklist page(s) in front of the label sheets. */
  async prependPages(frontBytes, mainBytes) {
    const { PDFDocument } = PDFLib;
    const out = await PDFDocument.create();
    const front = await PDFDocument.load(frontBytes);
    const main = await PDFDocument.load(mainBytes);
    (await out.copyPages(front, front.getPageIndices())).forEach(p => out.addPage(p));
    (await out.copyPages(main, main.getPageIndices())).forEach(p => out.addPage(p));
    return { bytes: await out.save(), frontPages: front.getPageCount() };
  }

  async refreshPreview() {
    const seq = ++this._previewSeq;
    const sheetsEl = document.getElementById("preview-sheets");
    const dlBtn = document.getElementById("btn-preview-download");
    const subtitle = document.getElementById("preview-subtitle");
    const removedBar = document.getElementById("preview-removed-bar");
    const removedText = document.getElementById("preview-removed-text");

    if (this._previewPdfDoc && this._previewPdfDoc.destroy) {
      this._previewPdfDoc.destroy();
      this._previewPdfDoc = null;
    }

    if (this.processFiles.length === 0) {
      this.previewBytes = null;
      this.croppedBuffers = [];
      this.setPreviewLoading(false);
      if (sheetsEl) {
        sheetsEl.textContent = "";
        const empty = document.createElement("div");
        empty.className = "preview-empty";
        empty.textContent = "No PDFs selected. Add files or go back to choose your labels.";
        sheetsEl.appendChild(empty);
      }
      if (subtitle) subtitle.textContent = "No files selected";
      if (dlBtn) dlBtn.disabled = true;
      if (removedBar) removedBar.style.display = "none";
      this.updateSheetPager(0, 0);
      return;
    }

    const tmplId = document.getElementById("preview-template-select")?.value;
    const tmpl = window.templateManager.getById(tmplId);
    if (!tmpl) return;

    const mode = Security.pick(this.getRadio("preview-layout", this.settings.defaultMode), Security.OUTPUT_MODES, "A4 Sheet (4-up Grid)");
    const cutMarks = document.getElementById("preview-cut-marks")?.checked ?? true;
    const includeInvoice = document.getElementById("preview-include-invoice")?.checked ?? true;
    const zoomRaw = parseFloat(this.getRadio("preview-zoom", "1"));
    const zoom = Number.isFinite(zoomRaw) ? Math.max(1.0, Math.min(1.3, zoomRaw)) : 1.0;

    if (dlBtn) dlBtn.disabled = true;
    this.setPreviewLoading(true, "Building preview…");

    try {
      const croppedBuffers = await this._getCroppedBuffersForPreview(tmpl, includeInvoice, seq);
      if (!croppedBuffers || seq !== this._previewSeq) return;
      this.croppedBuffers = croppedBuffers;

      if (removedBar && removedText) {
        const removedCount = this.excludedUnits.size;
        removedBar.style.display = removedCount > 0 ? "flex" : "none";
        if (removedCount > 0) {
          removedText.textContent = `${removedCount} label${removedCount === 1 ? "" : "s"} removed`;
        }
      }

      this.setPreviewLoading(true, "Laying out sheets…");

      // Meesho: checks, cards, order and picklist. Removed labels are tracked by their ORIGINAL number.
      const meesho = this.isMeeshoSelected();
      let layoutBuffers = croppedBuffers;
      let layoutSkip = this.excludedUnits;
      let flags = [];
      this.unitOrder = null;
      this.picklistBytes = null;
      const checksBlock = document.getElementById("preview-checks-block");
      if (checksBlock) checksBlock.hidden = !meesho;
      if (meesho) {
        this.setPreviewLoading(true, "Adding cards…");
        flags = this.activeFlags();
        this.renderChecks(flags);
        const fallbackStore = (this.currentLabels.find(l => l && l.returnName) || {}).returnName || "";
        const dec = await MeeshoExtras.decorate(croppedBuffers, this.currentLabels, {
          settings: this.extras, mode, exclude: this.excludedUnits, fallbackStore
        });
        if (seq !== this._previewSeq) return;
        if (dec) {
          layoutBuffers = [dec.bytes];
          layoutSkip = null;
          this.unitOrder = dec.order;
          const kept = dec.order.map(u => this.currentLabels[u]).filter(Boolean);
          if (this.extras.picklist && kept.length) {
            this.picklistBytes = await MeeshoExtras.buildPicklist(kept, flags, {
              storeName: this.extras.storeName || fallbackStore, sort: this.extras.sort
            });
            if (seq !== this._previewSeq) return;
          }
        } else {
          layoutBuffers = [];
        }
      }
      const toOriginal = i => (this.unitOrder ? this.unitOrder[i] : i);
      const flagUnits = new Map();
      flags.forEach(f => f.units.forEach(u => { if (!flagUnits.has(u)) flagUnits.set(u, f); }));

      const pickBtn = document.getElementById("btn-preview-picklist");
      if (pickBtn) pickBtn.hidden = !(this.picklistBytes && !mode.startsWith("A4 Sheet"));

      if (mode === "PNG ZIP") {
        await this._renderPngPreview(layoutBuffers, tmpl, seq, layoutSkip, toOriginal, flagUnits);
        return;
      }

      let result = null;
      if (layoutBuffers.length === 0) {
        result = null;
      } else if (mode.startsWith("Thermal")) {
        result = await PDFEngine.exportThermal(layoutBuffers, mode, {
          skipUnits: layoutSkip,
          withMeta: true
        });
      } else {
        let rows = 2, cols = 2;
        if (mode.includes("6-up")) { rows = 2; cols = 3; }
        else if (mode.includes("2-up")) { rows = 2; cols = 1; }
        result = await PDFEngine.exportGrid(layoutBuffers, rows, cols, "A4", cutMarks, zoom, {
          skipUnits: layoutSkip,
          withMeta: true
        });
      }
      if (seq !== this._previewSeq) return;

      // A4 output: the picklist goes in front of the label sheets, so one print does everything
      if (result && result.bytes && this.picklistBytes && mode.startsWith("A4 Sheet")) {
        const merged = await this.prependPages(this.picklistBytes, result.bytes);
        if (seq !== this._previewSeq) return;
        result.bytes = merged.bytes;
        result.placements = [...Array.from({ length: merged.frontPages }, () => []), ...result.placements];
        result.frontPages = merged.frontPages;
      }

      if (!result || !result.bytes) {
        this.previewBytes = null;
        if (sheetsEl) {
          sheetsEl.textContent = "";
          const empty = document.createElement("div");
          empty.className = "preview-empty";
          empty.textContent = "All labels were removed. Click \"Restore all\" to bring them back.";
          sheetsEl.appendChild(empty);
        }
        if (subtitle) subtitle.textContent = "0 labels in output";
        this.updateSheetPager(0, 0);
        return;
      }

      this.previewBytes = result.bytes;
      const activeUnits = result.placements.reduce((n, s) => n + s.length, 0);
      const pdf = await pdfjsLib.getDocument({ data: result.bytes.slice(0), ...PDFJS_SAFE_OPTS }).promise;
      if (seq !== this._previewSeq) {
        pdf.destroy && pdf.destroy();
        return;
      }
      this._previewPdfDoc = pdf;

      const totalSheets = pdf.numPages;
      this.previewMeta = { fileExt: "pdf", mimeType: "application/pdf", totalSheets, activeUnits };
      const unitWord = mode.startsWith("Thermal") ? "page" : "A4 sheet";
      if (subtitle) {
        subtitle.textContent = `${activeUnits} label${activeUnits === 1 ? "" : "s"} · ${totalSheets} ${unitWord}${totalSheets === 1 ? "" : "s"}`;
      }

      if (sheetsEl) sheetsEl.textContent = "";
      for (let pageNum = 1; pageNum <= totalSheets; pageNum++) {
        if (seq !== this._previewSeq) return;
        this.setPreviewLoading(true, `Rendering sheet ${pageNum} of ${totalSheets}…`);
        const page = await pdf.getPage(pageNum);
        const baseVp = page.getViewport({ scale: 1.0 });
        const renderScale = Math.min(2.2, Math.max(1.25, 1100 / Math.max(baseVp.width, baseVp.height)));
        const vp = page.getViewport({ scale: renderScale });

        const card = document.createElement("div");
        card.className = "preview-sheet-card";
        card.dataset.sheet = String(pageNum);

        const wrap = document.createElement("div");
        wrap.className = "preview-sheet-wrap";

        const canvas = document.createElement("canvas");
        canvas.width = Math.round(vp.width);
        canvas.height = Math.round(vp.height);
        const ctx = canvas.getContext("2d");
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        if (seq !== this._previewSeq) return;
        wrap.appendChild(canvas);

        const placements = result.placements[pageNum - 1] || [];
        placements.forEach(p => {
          const rmBtn = document.createElement("button");
          rmBtn.type = "button";
          rmBtn.className = "preview-label-remove";
          rmBtn.title = "Remove this label from output";
          const orig = toOriginal(p.unitIndex);
          rmBtn.setAttribute("aria-label", `Remove label ${orig + 1} from output`);
          rmBtn.textContent = "×";
          const leftPct = Math.min(97.5, Math.max(3, (p.xNorm + p.wNorm) * 100));
          const topPct = Math.min(96, Math.max(2.5, p.yNorm * 100));
          rmBtn.style.left = `${leftPct.toFixed(2)}%`;
          rmBtn.style.top = `${topPct.toFixed(2)}%`;
          rmBtn.addEventListener("click", () => {
            this.excludedUnits.add(orig);
            this.refreshPreview();
          });
          wrap.appendChild(rmBtn);
          const flag = flagUnits.get(orig);
          if (flag) wrap.appendChild(this.makeFlagBadge(flag, p.xNorm, p.yNorm));
        });

        const caption = document.createElement("div");
        caption.className = "preview-sheet-caption";
        caption.textContent = pageNum <= (result.frontPages || 0)
          ? `Picklist · page ${pageNum} of ${totalSheets}`
          : `Sheet ${pageNum} of ${totalSheets}`;

        card.append(wrap, caption);
        sheetsEl?.appendChild(card);
      }

      if (dlBtn) dlBtn.disabled = false;
      this.updatePreviewControls(result.sheetInfo || null);
      this.updateSheetPager(1, totalSheets);
      const status = document.getElementById("preview-status");
      if (status) {
        status.classList.remove("is-busy");
        const orient = result.sheetInfo && result.sheetInfo.pageW > result.sheetInfo.pageH ? "Landscape" : "Portrait";
        status.textContent = mode.startsWith("Thermal")
          ? `${mode} · ${totalSheets} page${totalSheets === 1 ? "" : "s"}`
          : `A4 ${orient} · ${totalSheets} sheet${totalSheets === 1 ? "" : "s"}`;
      }
    } catch (err) {
      if (seq !== this._previewSeq) return;
      console.error("Preview error:", err);
      if (sheetsEl) {
        sheetsEl.textContent = "";
        const empty = document.createElement("div");
        empty.className = "preview-empty";
        empty.textContent = "Could not render preview. The PDF may be corrupted, encrypted, or unsupported.";
        sheetsEl.appendChild(empty);
      }
      const status = document.getElementById("preview-status");
      if (status) { status.classList.remove("is-busy"); status.textContent = "Preview failed"; }
    } finally {
      if (seq === this._previewSeq) this.setPreviewLoading(false);
    }
  }

  makeFlagBadge(flag, xNorm, yNorm) {
    const b = document.createElement("span");
    b.className = `preview-flag-badge is-${flag.level}`;
    b.textContent = flag.type === "Risky COD" ? "Check COD" : flag.type === "Exact duplicate" ? "Duplicate" : "Double order?";
    b.title = flag.why.join(" · ");
    b.style.left = `${Math.min(80, Math.max(1, xNorm * 100 + 1)).toFixed(2)}%`;
    b.style.top = `${Math.min(95, Math.max(1, yNorm * 100 + 1)).toFixed(2)}%`;
    return b;
  }

  async _renderPngPreview(croppedBuffers, tmpl, seq, skip = this.excludedUnits, toOriginal = i => i, flagUnits = new Map()) {
    const sheetsEl = document.getElementById("preview-sheets");
    const dlBtn = document.getElementById("btn-preview-download");
    const subtitle = document.getElementById("preview-subtitle");
    if (sheetsEl) sheetsEl.textContent = "";

    const zipBytes = croppedBuffers.length ? await PDFEngine.exportPNGZip(
      croppedBuffers,
      Security.safeFilePart(tmpl.marketplace),
      { skipUnits: skip }
    ) : null;
    if (seq !== this._previewSeq) return;
    this.previewBytes = zipBytes;

    let unitIndex = 0;
    const cards = [];
    for (const pdfBytes of croppedBuffers) {
      const pdf = await pdfjsLib.getDocument({ data: pdfBytes.slice(0), ...PDFJS_SAFE_OPTS }).promise;
      try {
        for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
          const pos = unitIndex++;
          if (skip && skip.has(pos)) continue;
          const idx = toOriginal(pos);
          const page = await pdf.getPage(pageNum);
          const baseVp = page.getViewport({ scale: 1.0 });
          const renderScale = Math.min(2.0, Math.max(1.2, 900 / Math.max(baseVp.width, baseVp.height)));
          const vp = page.getViewport({ scale: renderScale });

          const card = document.createElement("div");
          card.className = "preview-sheet-card";
          card.dataset.sheet = String(cards.length + 1);

          const wrap = document.createElement("div");
          wrap.className = "preview-sheet-wrap";

          const canvas = document.createElement("canvas");
          canvas.width = Math.round(vp.width);
          canvas.height = Math.round(vp.height);
          await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
          if (seq !== this._previewSeq) return;
          wrap.appendChild(canvas);

          const rmBtn = document.createElement("button");
          rmBtn.type = "button";
          rmBtn.className = "preview-label-remove";
          rmBtn.title = "Remove this image from ZIP";
          rmBtn.setAttribute("aria-label", `Remove image ${idx + 1}`);
          rmBtn.textContent = "×";
          rmBtn.style.left = "97%";
          rmBtn.style.top = "3%";
          rmBtn.addEventListener("click", () => {
            this.excludedUnits.add(idx);
            this.refreshPreview();
          });
          wrap.appendChild(rmBtn);
          const flag = flagUnits.get(idx);
          if (flag) wrap.appendChild(this.makeFlagBadge(flag, 0, 0));

          const caption = document.createElement("div");
          caption.className = "preview-sheet-caption";
          card.append(wrap, caption);
          cards.push({ card, caption });
          sheetsEl?.appendChild(card);
        }
      } finally {
        pdf.destroy && pdf.destroy();
      }
    }

    const total = cards.length;
    cards.forEach((c, i) => { c.caption.textContent = `Image ${i + 1} of ${total}`; });
    this.previewMeta = { fileExt: "zip", mimeType: "application/zip", totalSheets: total, activeUnits: total };

    if (total === 0 && sheetsEl) {
      const empty = document.createElement("div");
      empty.className = "preview-empty";
      empty.textContent = "All labels were removed. Click \"Restore all\" to bring them back.";
      sheetsEl.appendChild(empty);
    }
    if (subtitle) subtitle.textContent = `${total} PNG image${total === 1 ? "" : "s"} in ZIP`;
    if (dlBtn) dlBtn.disabled = total === 0;
    this.updateSheetPager(total > 0 ? 1 : 0, total);
    const status = document.getElementById("preview-status");
    if (status) { status.classList.remove("is-busy"); status.textContent = `PNG ZIP · ${total} image${total === 1 ? "" : "s"}`; }
  }

  updateSheetPager(current, total) {
    this._currentSheet = current;
    const ind = document.getElementById("preview-page-indicator");
    const prev = document.getElementById("btn-prev-sheet");
    const next = document.getElementById("btn-next-sheet");
    if (ind) ind.textContent = total > 0 ? `Sheet ${current} of ${total}` : "Sheet 0 of 0";
    if (prev) prev.disabled = total <= 1 || current <= 1;
    if (next) next.disabled = total <= 1 || current >= total;
  }

  stepPreviewSheet(delta) {
    const total = this.previewMeta.totalSheets || 0;
    if (total <= 0) return;
    const targetIdx = Math.max(1, Math.min(total, this._currentSheet + delta));
    const card = document.querySelector(`.preview-sheet-card[data-sheet="${targetIdx}"]`);
    if (card) {
      card.scrollIntoView({ behavior: "smooth", block: "start" });
      this.updateSheetPager(targetIdx, total);
    }
  }

  syncSheetIndicatorOnScroll() {
    const scroller = document.getElementById("preview-scroller");
    const total = this.previewMeta.totalSheets || 0;
    if (!scroller || total <= 1) return;
    const cards = Array.from(scroller.querySelectorAll(".preview-sheet-card"));
    if (cards.length === 0) return;
    const mid = scroller.getBoundingClientRect().top + scroller.clientHeight * 0.35;
    let best = 1;
    let bestDist = Infinity;
    cards.forEach(c => {
      const rect = c.getBoundingClientRect();
      const dist = Math.abs(rect.top - mid);
      if (dist < bestDist) {
        bestDist = dist;
        best = parseInt(c.dataset.sheet || "1", 10);
      }
    });
    if (best !== this._currentSheet) this.updateSheetPager(best, total);
  }

  downloadPreview() {
    if (!this.previewBytes || this.processFiles.length === 0) return;
    const tmplId = document.getElementById("preview-template-select")?.value;
    const tmpl = window.templateManager.getById(tmplId);
    const mode = Security.pick(this.getRadio("preview-layout", this.settings.defaultMode), Security.OUTPUT_MODES, "A4 Sheet (4-up Grid)");
    const { fileExt, mimeType } = this.previewMeta;
    const total = this.processFiles.length;

    const blob = new Blob([this.previewBytes], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `TrimLabel_${Security.safeFilePart(tmpl ? tmpl.marketplace : "Label")}_${total}_Labels.${fileExt}`;
    a.click();
    URL.revokeObjectURL(url);

    this.addHistoryEntry({ marketplace: tmpl ? tmpl.marketplace : "Custom", filesCount: total, mode });
  }

  renderProcessFiles() {
    const list = document.getElementById("process-file-list");
    const status = document.getElementById("process-file-status");
    if (!list) return;
    list.textContent = "";
    this.processFiles.forEach((file, idx) => {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.className = "file-name";
      name.textContent = file.name;
      const size = document.createElement("span");
      size.className = "file-size";
      size.textContent = file._labels ? `${file._labels} label${file._labels === 1 ? "" : "s"}` : "…";
      const ico = document.createElement("span");
      ico.className = "file-ico";
      ico.innerHTML = '<svg class="icon icon-sm"><use href="#i-files"/></svg>';
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "file-remove";
      rm.setAttribute("aria-label", `Remove ${file.name}`);
      rm.innerHTML = '<svg class="icon icon-sm"><use href="#i-x"/></svg>';
      rm.addEventListener("click", () => {
        this.processFiles.splice(idx, 1);
        this.excludedUnits.clear();
        this.renderProcessFiles();
      });
      li.append(ico, name, size, rm);
      list.appendChild(li);
    });
    const n = this.processFiles.length;
    if (status) {
      status.textContent = n === 0 ? "No files selected" : `${n} file${n === 1 ? "" : "s"} ready`;
      if (n === 0) {
        const badge = document.getElementById("process-autodetect-badge");
        if (badge) badge.style.display = "none";
      }
    }
    this.updateProcessSummary();
  }

  // Count the labels (pages) in each added file in the background, then refresh the totals
  countLabels(file) {
    if (file._labels !== undefined || file._counting) return;
    file._counting = true;
    file.arrayBuffer()
      .then(buf => pdfjsLib.getDocument({ data: buf, ...PDFJS_SAFE_OPTS }).promise)
      .then(pdf => { file._labels = pdf.numPages; pdf.destroy && pdf.destroy(); })
      .catch(() => { file._labels = 1; })
      .finally(() => { file._counting = false; this.updateProcessSummary(); });
  }

  updateProcessSummary() {
    const labelsEl = document.getElementById("sum-labels");
    if (!labelsEl) return;
    this.processFiles.forEach(f => this.countLabels(f));
    const labels = this.processFiles.reduce((n, f) => n + (f._labels || 0), 0);
    const mode = this.getRadio("process-layout", this.settings.defaultMode);
    const isGrid = mode.startsWith("A4 Sheet");
    const zoomGroup = document.getElementById("process-zoom-group");
    if (zoomGroup) {
      zoomGroup.classList.toggle("is-disabled", !isGrid);
      zoomGroup.querySelectorAll('input[name="process-zoom"]').forEach(r => { r.disabled = !isGrid; });
    }
    const isMeesho = document.getElementById("process-template-select")?.value === "meesho-thermal-default";
    const invGroup = document.getElementById("process-invoice-group");
    const invInput = document.getElementById("process-include-invoice");
    if (invGroup && invInput) {
      invGroup.classList.toggle("is-disabled", !isMeesho);
      invInput.disabled = !isMeesho;
    }
    const extrasCard = document.getElementById("process-extras-card");
    if (extrasCard) extrasCard.hidden = !(isMeesho && window.MeeshoExtras);
    let out, unit;
    if (mode === "PNG ZIP") { out = labels; unit = labels === 1 ? "image" : "images"; }
    else if (mode.startsWith("Thermal")) { out = labels; unit = labels === 1 ? "page" : "pages"; }
    else {
      const per = mode.includes("6-up") ? 6 : mode.includes("2-up") ? 2 : 4;
      out = Math.ceil(labels / per);
      unit = out === 1 ? "sheet" : "sheets";
      unit = `A4 ${unit}`;
    }
    labelsEl.textContent = labels;
    document.getElementById("sum-out").textContent = out;
    document.getElementById("sum-out-label").textContent = unit;
  }

  // History
  bindHistory() {
    document.getElementById("btn-clear-history")?.addEventListener("click", () => {
      this.clearHistory();
    });
  }

  // Settings
  bindSettings() {
    document.getElementById("btn-save-settings")?.addEventListener("click", () => {
      this.saveSettings();
    });
    // Save as soon as an option changes, so ticking/unticking never needs the button
    ["setting-default-mode", "setting-cut-marks", "setting-autodetect"].forEach(id => {
      document.getElementById(id)?.addEventListener("change", () => this.saveSettings());
    });
  }
}

window.app = new App();
