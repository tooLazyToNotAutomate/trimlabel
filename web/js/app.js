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
    for (let i = 0; i < this.processFiles.length; i++) {
      const file = this.processFiles[i];
      const invKey = tmpl.id === "meesho-thermal-default" ? String(includeInvoice) : "na";
      const cacheKey = `${this.fileKey(file)}|${tmpl.id}|${invKey}`;
      let cropped = this.croppedCache.get(cacheKey);
      if (!cropped) {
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
        this.croppedCache.set(cacheKey, cropped);
      }
      buffers.push(cropped);
    }
    return buffers;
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

      if (mode === "PNG ZIP") {
        await this._renderPngPreview(croppedBuffers, tmpl, seq);
        return;
      }

      let result;
      if (mode.startsWith("Thermal")) {
        result = await PDFEngine.exportThermal(croppedBuffers, mode, {
          skipUnits: this.excludedUnits,
          withMeta: true
        });
      } else {
        let rows = 2, cols = 2;
        if (mode.includes("6-up")) { rows = 2; cols = 3; }
        else if (mode.includes("2-up")) { rows = 2; cols = 1; }
        result = await PDFEngine.exportGrid(croppedBuffers, rows, cols, "A4", cutMarks, zoom, {
          skipUnits: this.excludedUnits,
          withMeta: true
        });
      }
      if (seq !== this._previewSeq) return;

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
          rmBtn.setAttribute("aria-label", `Remove label ${p.unitIndex + 1} from output`);
          rmBtn.textContent = "×";
          const leftPct = Math.min(97.5, Math.max(3, (p.xNorm + p.wNorm) * 100));
          const topPct = Math.min(96, Math.max(2.5, p.yNorm * 100));
          rmBtn.style.left = `${leftPct.toFixed(2)}%`;
          rmBtn.style.top = `${topPct.toFixed(2)}%`;
          rmBtn.addEventListener("click", () => {
            this.excludedUnits.add(p.unitIndex);
            this.refreshPreview();
          });
          wrap.appendChild(rmBtn);
        });

        const caption = document.createElement("div");
        caption.className = "preview-sheet-caption";
        caption.textContent = `Sheet ${pageNum} of ${totalSheets}`;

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

  async _renderPngPreview(croppedBuffers, tmpl, seq) {
    const sheetsEl = document.getElementById("preview-sheets");
    const dlBtn = document.getElementById("btn-preview-download");
    const subtitle = document.getElementById("preview-subtitle");
    if (sheetsEl) sheetsEl.textContent = "";

    const zipBytes = await PDFEngine.exportPNGZip(
      croppedBuffers,
      Security.safeFilePart(tmpl.marketplace),
      { skipUnits: this.excludedUnits }
    );
    if (seq !== this._previewSeq) return;
    this.previewBytes = zipBytes;

    let unitIndex = 0;
    const cards = [];
    for (const pdfBytes of croppedBuffers) {
      const pdf = await pdfjsLib.getDocument({ data: pdfBytes.slice(0), ...PDFJS_SAFE_OPTS }).promise;
      try {
        for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
          const idx = unitIndex++;
          if (this.excludedUnits.has(idx)) continue;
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
