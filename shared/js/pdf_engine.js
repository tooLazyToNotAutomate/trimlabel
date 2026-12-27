/**
 * PDFEngine: Client-side PDF processing using the "crop by translation" technique.
 *
 * CROP APPROACH:
 *   Creates a new page with exact crop dimensions, embeds source page with negative
 *   offset so desired region aligns to (0,0). Content outside new page bounds is
 *   automatically clipped by the PDF spec — invoice is never visible in output.
 *
 * GRID LAYOUT:
 *   Divides the sheet into equal cells with healthy margins and gutters so cut marks
 *   never touch labels. Each label is scaled per-page to fit wholly inside its slot
 *   without clipping, centered in its cell, and optionally enlarged via a hard-clamped
 *   zoom factor so it never clips or overlaps neighbours.
 */

const PAPER_SIZES_PT = {
  "A4":          [595.28, 841.89],
  "Thermal 3x5": [216.0,  360.0],
  "Thermal 4x6": [288.0,  432.0]
};

class PDFEngine {

  /**
   * Detect per-page Meesho crop rects using pdf.js vector geometry + text positions.
   * By default (`includeInvoice: true`), keeps the whole unit (shipping label + TAX INVOICE
   * down to the bottom border of the final invoice box) and trims only outer blank margins.
   * When `includeInvoice: false`, crops right at the bottom border of the Product Details box
   * just above the grey "TAX INVOICE" bar.
   */
  static async detectMeeshoCropRects(arrayBuffer, fallbackRect, options = {}) {
    if (typeof pdfjsLib === "undefined") return fallbackRect;
    const includeInvoice = options.includeInvoice !== false;
    let pdf = null;
    try {
      const data = new Uint8Array(arrayBuffer.slice(0));
      pdf = await pdfjsLib.getDocument({ data, isEvalSupported: false, enableXfa: false }).promise;
      const perPage = [];

      for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
        const page = await pdf.getPage(pageNum);
        const vp = page.getViewport({ scale: 1.0 });
        const tc = await page.getTextContent();
        const lines = PDFEngine._groupTextLines(tc.items, vp);
        const vectors = await PDFEngine._extractPageVectors(page, vp);

        const taxLines = lines
          .filter(l => /\btax\s*invoice\b/i.test(l.text) && l.topY > vp.height * 0.12)
          .sort((a, b) => a.topY - b.topY);
        const anchorLines = lines
          .filter(l => /customer\s*address|prepaid\s*:|cash\s*on\s*delivery|\bcod\b/i.test(l.text));

        const rects = [];
        for (let k = 0; k < taxLines.length; k++) {
          const taxTopY = taxLines[k].topY;
          const prevEnd = k === 0 ? 0 : taxLines[k - 1].topY + 20;
          const bandAnchors = anchorLines.filter(a => a.topY >= prevEnd && a.topY < taxTopY - 20);
          const minAnchorTop = bandAnchors.length > 0
            ? Math.min(...bandAnchors.map(a => a.topY))
            : null;

          // Locate the grey TAX INVOICE bar near taxTopY
          const greyBar = vectors.filledBars.find(b =>
            b.y0 >= prevEnd && b.y0 <= taxTopY + 4 && b.y1 >= taxTopY - 2 &&
            b.rgb && b.rgb[0] > 180 && b.rgb[0] < 252
          );

          // Top outer border of the label
          const topStrokeCandidates = vectors.hStrokes.filter(s =>
            s.len >= vp.width * 0.5 &&
            s.yTop >= prevEnd && s.yTop < taxTopY - 50 &&
            (minAnchorTop === null || s.yTop <= minAnchorTop + 2)
          );

          let y0Pt;
          if (topStrokeCandidates.length > 0) {
            const topEdge = Math.min(...topStrokeCandidates.map(s => s.yTop));
            y0Pt = Math.max(0, topEdge - 3);
          } else if (minAnchorTop !== null) {
            y0Pt = Math.max(0, minAnchorTop - 9);
          } else if (k === 0) {
            y0Pt = fallbackRect.y0 * vp.height;
          } else {
            continue;
          }

          let y1Pt;
          if (includeInvoice) {
            // Whole unit: find the bottom border of the final invoice box below TAX INVOICE
            const nextUnitAnchor = anchorLines
              .filter(a => a.topY > taxTopY + 30)
              .sort((a, b) => a.topY - b.topY)[0];
            const nextLimit = nextUnitAnchor ? nextUnitAnchor.topY - 12 : vp.height;

            const invHStrokes = vectors.hStrokes.filter(s =>
              s.len >= vp.width * 0.4 &&
              s.y0 > taxTopY + 15 && s.yBot <= nextLimit
            );
            const invVStrokes = vectors.vStrokes.filter(s =>
              (s.xLeft < vp.width * 0.15 || s.xRight > vp.width * 0.85) &&
              s.y1 > taxTopY + 15 && s.y1 <= nextLimit
            );
            const invTextLines = lines.filter(l =>
              l.baselineY > taxTopY + 10 && l.baselineY <= nextLimit
            );

            const bottomCandidates = [
              ...invHStrokes.map(s => s.yBot),
              ...invVStrokes.map(s => s.y1),
              ...invTextLines.map(l => l.baselineY + 6)
            ];
            if (bottomCandidates.length > 0) {
              y1Pt = Math.min(vp.height, Math.max(...bottomCandidates) + 3);
            } else {
              y1Pt = Math.min(vp.height, vp.height * 0.96);
            }
          } else {
            // Label-only: bottom outer edge of the Product Details box border
            const botSearchMax = (greyBar ? greyBar.y0 : taxTopY) + 4;
            const botSearchMin = greyBar ? greyBar.y0 - 8 : taxTopY - 15;
            const botStrokes = vectors.hStrokes.filter(s =>
              s.len >= vp.width * 0.15 &&
              s.y0 >= prevEnd && s.y0 <= taxTopY &&
              s.y0 >= botSearchMin && s.y0 <= botSearchMax
            );

            if (botStrokes.length > 0) {
              y1Pt = Math.min(vp.height * 0.99, Math.max(...botStrokes.map(s => s.yBot)));
            } else if (greyBar) {
              y1Pt = Math.min(vp.height * 0.99, greyBar.y0 + 2);
            } else {
              y1Pt = Math.min(vp.height * 0.99, taxTopY - 2);
            }
          }

          // Left & right outer borders (with 3pt clean white padding)
          const leftStrokes = vectors.vStrokes.filter(s =>
            s.xLeft < vp.width * 0.15 && s.y1 > y0Pt + 20 && s.y0 < y1Pt - 10
          );
          const rightVStrokes = vectors.vStrokes.filter(s =>
            s.xRight > vp.width * 0.85 && s.y1 > y0Pt + 20 && s.y0 < y1Pt + 2
          );
          const rightHStrokes = vectors.hStrokes.filter(s =>
            s.len >= vp.width * 0.5 && s.x1 > vp.width * 0.85 && s.y0 >= y0Pt && s.y1 <= y1Pt + 1
          );

          const leftEdge = leftStrokes.length > 0
            ? Math.min(...leftStrokes.map(s => s.xLeft))
            : null;
          const rightCandidates = [
            ...rightVStrokes.map(s => s.xRight),
            ...rightHStrokes.map(s => s.x1)
          ];
          const rightEdge = rightCandidates.length > 0 ? Math.max(...rightCandidates) : null;

          const x0Pt = leftEdge !== null ? Math.max(0, leftEdge - 3) : fallbackRect.x0 * vp.width;
          const x1Pt = rightEdge !== null ? Math.min(vp.width, rightEdge + 3) : fallbackRect.x1 * vp.width;

          const x0 = x0Pt / vp.width;
          const y0 = y0Pt / vp.height;
          const x1 = x1Pt / vp.width;
          const y1 = y1Pt / vp.height;

          if (y1 - y0 >= 0.10 && x1 - x0 >= 0.20) {
            rects.push({ x0, y0, x1, y1 });
          }
        }

        perPage.push(rects.length > 0 ? rects : fallbackRect);
      }

      return perPage;
    } catch (e) {
      return fallbackRect;
    } finally {
      if (pdf && pdf.destroy) pdf.destroy();
    }
  }

  /**
   * Extract horizontal/vertical stroked borders and wide filled bars in screen coordinates (Y=0 top).
   */
  static async _extractPageVectors(page, viewport) {
    const hStrokes = [];
    const vStrokes = [];
    const filledBars = [];
    if (!pdfjsLib || !pdfjsLib.OPS || typeof page.getOperatorList !== "function") {
      return { hStrokes, vStrokes, filledBars };
    }

    const OPS = pdfjsLib.OPS;
    const strokeOps = new Set([
      OPS.stroke, OPS.closeStroke, OPS.fillStroke, OPS.eoFillStroke,
      OPS.closeFillStroke, OPS.closeEOFillStroke
    ].filter(v => v !== undefined));
    const fillOps = new Set([
      OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke,
      OPS.closeFillStroke, OPS.closeEOFillStroke
    ].filter(v => v !== undefined));

    const opList = await page.getOperatorList();
    const stack = [];
    let ctm = [1, 0, 0, 1, 0, 0];
    let lw = 1;
    let fillRgb = null;

    for (let i = 0; i < opList.fnArray.length; i++) {
      const fn = opList.fnArray[i];
      const args = opList.argsArray[i];

      if (fn === OPS.save) {
        stack.push({ ctm: [...ctm], lw, fillRgb });
      } else if (fn === OPS.restore) {
        const s = stack.pop();
        if (s) { ctm = s.ctm; lw = s.lw; fillRgb = s.fillRgb; }
      } else if (fn === OPS.transform && Array.isArray(args) && args.length === 6) {
        ctm = pdfjsLib.Util.transform(ctm, args);
      } else if (fn === OPS.paintFormXObjectBegin) {
        stack.push({ ctm: [...ctm], lw, fillRgb });
        if (Array.isArray(args?.[0]) && args[0].length === 6) {
          ctm = pdfjsLib.Util.transform(ctm, args[0]);
        }
      } else if (fn === OPS.paintFormXObjectEnd) {
        const s = stack.pop();
        if (s) { ctm = s.ctm; lw = s.lw; fillRgb = s.fillRgb; }
      } else if (fn === OPS.setLineWidth && Array.isArray(args)) {
        lw = args[0];
      } else if (fn === OPS.setFillRGBColor && args) {
        fillRgb = [args[0], args[1], args[2]];
      } else if (fn === OPS.setFillGray && args) {
        const g = Math.round(args[0] * 255);
        fillRgb = [g, g, g];
      } else if (fn === OPS.constructPath && Array.isArray(args)) {
        const nextFn = opList.fnArray[i + 1];
        const mm = args[2];
        if (!mm || mm.length !== 4) continue;

        const full = pdfjsLib.Util.transform(viewport.transform, ctm);
        const p1 = pdfjsLib.Util.applyTransform([mm[0], mm[2]], full);
        const p2 = pdfjsLib.Util.applyTransform([mm[1], mm[3]], full);
        const x0 = Math.min(p1[0], p2[0]);
        const x1 = Math.max(p1[0], p2[0]);
        const y0 = Math.min(p1[1], p2[1]);
        const y1 = Math.max(p1[1], p2[1]);
        const w = x1 - x0;
        const h = y1 - y0;
        const effLw = lw * Math.hypot(full[0], full[1]);

        if (fillOps.has(nextFn) && w >= viewport.width * 0.5 && h >= 8 && h <= 45) {
          filledBars.push({ x0, y0, x1, y1, w, h, rgb: fillRgb });
        }

        if (strokeOps.has(nextFn)) {
          if (w >= viewport.width * 0.15 && h <= 3) {
            hStrokes.push({
              x0, x1, y0, y1, len: w,
              yTop: y0 - effLw / 2,
              yBot: y1 + effLw / 2
            });
          } else if (h >= viewport.height * 0.04 && w <= 3) {
            vStrokes.push({
              x0, x1, y0, y1, len: h,
              xLeft: x0 - effLw / 2,
              xRight: x1 + effLw / 2
            });
          } else if (w >= viewport.width * 0.4 && h >= viewport.height * 0.10 && h <= viewport.height * 0.65) {
            // Single stroked outer box
            hStrokes.push({ x0, x1, y0, y1: y0, len: w, yTop: y0 - effLw / 2, yBot: y0 + effLw / 2 });
            hStrokes.push({ x0, x1, y0: y1, y1, len: w, yTop: y1 - effLw / 2, yBot: y1 + effLw / 2 });
            vStrokes.push({ x0, x1: x0, y0, y1, len: h, xLeft: x0 - effLw / 2, xRight: x0 + effLw / 2 });
            vStrokes.push({ x0: x1, x1, y0, y1, len: h, xLeft: x1 - effLw / 2, xRight: x1 + effLw / 2 });
          }
        }
      }
    }

    return { hStrokes, vStrokes, filledBars };
  }

  /** Group pdf.js text items into horizontal lines with screen-space topY (Y=0 top). */
  static _groupTextLines(items, viewport) {
    const tokens = [];
    for (const item of items) {
      if (!item.str || !item.str.trim()) continue;
      const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
      const baselineY = tx[5];
      const h = item.height || 10;
      tokens.push({ x: tx[4], baselineY, topY: baselineY - h, str: item.str });
    }
    tokens.sort((a, b) => a.baselineY - b.baselineY || a.x - b.x);

    const lines = [];
    for (const tok of tokens) {
      const last = lines[lines.length - 1];
      if (last && Math.abs(tok.baselineY - last.baselineY) <= 3) {
        last.text += " " + tok.str.trim();
        last.topY = Math.min(last.topY, tok.topY);
      } else {
        lines.push({ baselineY: tok.baselineY, topY: tok.topY, text: tok.str.trim() });
      }
    }
    return lines;
  }

  /**
   * Crop all pages of a PDF using normalized rect { x0, y0, x1, y1 } (0=top, 1=bottom),
   * or an array of per-page rects (each entry a rect or array of rects).
   * Returns a Uint8Array of a new PDF containing ONLY the cropped label regions.
   */
  static async cropPDF(arrayBuffer, cropRectOrPerPage) {
    const { PDFDocument } = PDFLib;
    const srcDoc = await PDFDocument.load(arrayBuffer);
    const outDoc = await PDFDocument.create();

    const srcPageCount = srcDoc.getPageCount();
    if (srcPageCount > Security.MAX_PAGES_PER_PDF) {
      throw new Error("PDF has too many pages");
    }

    for (let i = 0; i < srcPageCount; i++) {
      const srcPage = srcDoc.getPages()[i];
      const { width: srcW, height: srcH } = srcPage.getSize();
      const entry = Array.isArray(cropRectOrPerPage) ? cropRectOrPerPage[i] : cropRectOrPerPage;
      const rects = Array.isArray(entry) ? entry : [entry];

      for (const cropRectNorm of rects) {
        if (!cropRectNorm) continue;
        const cropX       = cropRectNorm.x0 * srcW;
        const cropW       = (cropRectNorm.x1 - cropRectNorm.x0) * srcW;
        const cropH       = (cropRectNorm.y1 - cropRectNorm.y0) * srcH;
        const cropYBottom = (1 - cropRectNorm.y1) * srcH;

        const newPage = outDoc.addPage([cropW, cropH]);
        const [embedded] = await outDoc.embedPdf(srcDoc, [i]);
        newPage.drawPage(embedded, {
          x: -cropX,
          y: -cropYBottom,
          width:  srcW,
          height: srcH
        });
      }
    }

    return await outDoc.save();
  }

  /**
   * Embed pages from croppedPdfBytesList into outDoc while tracking 0-based unitIndex
   * and skipping any index in skipUnits.
   */
  static async _collectEmbeddedPages(outDoc, croppedPdfBytesList, skipUnits = null) {
    const items = [];
    let unitIndex = 0;
    for (const pdfBytes of croppedPdfBytesList) {
      const srcDoc = await PDFLib.PDFDocument.load(pdfBytes);
      for (let i = 0; i < srcDoc.getPageCount(); i++) {
        const idx = unitIndex++;
        if (skipUnits && skipUnits.has(idx)) continue;
        const [embedded] = await outDoc.embedPdf(srcDoc, [i]);
        items.push({ embedded, unitIndex: idx });
      }
    }
    return items;
  }

  /**
   * Export: Thermal output — 1 label per page, fitted to thermal paper dimensions.
   * Rotates wide landscape labels 90 deg when doing so gives a larger print on the roll.
   */
  static async exportThermal(croppedPdfBytesList, labelSize = "Thermal 3x5", options = {}) {
    const { PDFDocument, degrees } = PDFLib;
    const outDoc = await PDFDocument.create();
    const [targetW, targetH] = PAPER_SIZES_PT[labelSize] || PAPER_SIZES_PT["Thermal 3x5"];
    const items = await PDFEngine._collectEmbeddedPages(outDoc, croppedPdfBytesList, options.skipUnits || null);
    if (items.length === 0) return options.withMeta ? { bytes: null, placements: [], sheetInfo: null } : null;

    const placements = [];
    for (const { embedded, unitIndex } of items) {
      const { width: embW, height: embH } = embedded;

      const scaleNormal = Math.min(targetW / embW, targetH / embH);
      const scaleRot    = Math.min(targetW / embH, targetH / embW);
      const rotate90    = scaleRot > scaleNormal + 1e-4;
      const scale       = rotate90 ? scaleRot : scaleNormal;

      const drawW   = (rotate90 ? embH : embW) * scale;
      const drawH   = (rotate90 ? embW : embH) * scale;
      const offsetX = (targetW - drawW) / 2;
      const offsetY = (targetH - drawH) / 2;

      const newPage = outDoc.addPage([targetW, targetH]);
      if (rotate90) {
        newPage.drawPage(embedded, {
          x: offsetX + drawW,
          y: offsetY,
          width: embW * scale,
          height: embH * scale,
          rotate: degrees(90)
        });
      } else {
        newPage.drawPage(embedded, { x: offsetX, y: offsetY, width: drawW, height: drawH });
      }
      placements.push([{
        unitIndex,
        xNorm: offsetX / targetW,
        yNorm: 1 - (offsetY + drawH) / targetH,
        wNorm: drawW / targetW,
        hNorm: drawH / targetH
      }]);
    }

    const bytes = await outDoc.save();
    return options.withMeta
      ? { bytes, placements, sheetInfo: { pageW: targetW, pageH: targetH, rows: 1, cols: 1 } }
      : bytes;
  }

  /**
   * Pick optimal sheet orientation, grid (rows x cols vs cols x rows), and optional
   * 90-degree label rotation to maximize Fit scale within equal full-sheet cells;
   * ties favor upright and requested shape.
   */
  static _chooseGridLayout(labelW, labelH, rows, cols, paperName, cellPad = 10) {
    const [bW, bH] = PAPER_SIZES_PT[paperName] || PAPER_SIZES_PT["A4"];
    const pW = Math.min(bW, bH), pH = Math.max(bW, bH);
    const lW = Math.max(bW, bH), lH = Math.min(bW, bH);

    const orientations = [[pW, pH], [lW, lH]];
    const shapes = rows === cols ? [[rows, cols]] : [[rows, cols], [cols, rows]];
    const rotations = [false, true];

    // Order preference: upright (rotate90=false) first, then requested (rows, cols) first.
    // Any strictly larger scale (> 1e-4) wins; ties keep the earlier preferred candidate.
    let best = null;
    for (const rotate90 of rotations) {
      for (const [gRows, gCols] of shapes) {
        for (const [pageW, pageH] of orientations) {
          const cellW = pageW / gCols;
          const cellH = pageH / gRows;
          const effW = rotate90 ? labelH : labelW;
          const effH = rotate90 ? labelW : labelH;
          const scale = Math.min((cellW - cellPad * 2) / effW, (cellH - cellPad * 2) / effH);

          if (!best || scale > best.scale + 1e-4) {
            best = { pageW, pageH, rows: gRows, cols: gCols, cellW, cellH, rotate90, scale };
          }
        }
      }
    }
    return best;
  }

  /**
   * Export: Equal-cell grid layout with full-sheet cutting lines.
   *
   * The sheet is divided into equal cells (pageW / cols × pageH / rows) so cutting lines
   * sit at exact k/cols and k/rows fractions of the paper. Each label is scaled individually
   * to fit wholly inside its cell with clear padding (`fitPad = 10pt` at Fit; hard-capped at
   * `minSafePad = 6pt` per sheet so zoomed labels never touch or cross cutting lines).
   */
  static async exportGrid(
    croppedPdfBytesList,
    rows         = 2,
    cols         = 2,
    paperName    = "A4",
    drawCutMarks = true,
    zoom         = 1.0,
    options      = {}
  ) {
    const { PDFDocument, rgb, degrees } = PDFLib;
    const outDoc = await PDFDocument.create();

    const allItems = await PDFEngine._collectEmbeddedPages(outDoc, croppedPdfBytesList, options.skipUnits || null);
    if (allItems.length === 0) return options.withMeta ? { bytes: null, placements: [], sheetInfo: null } : null;

    const fitPad     = 10; // Fit padding inside each cell edge (20pt label-to-label across cut lines)
    const minSafePad = 6;  // Hard minimum clearance from every cutting line / page edge (>= 12pt gap)

    const maxW = Math.max(...allItems.map(item => item.embedded.width));
    const maxH = Math.max(...allItems.map(item => item.embedded.height));
    const layout = PDFEngine._chooseGridLayout(maxW, maxH, rows, cols, paperName, fitPad);

    const safeZoom = (typeof zoom === "number" && Number.isFinite(zoom))
      ? Math.max(0.5, Math.min(2.0, zoom))
      : 1.0;

    const labelsPerPage = layout.rows * layout.cols;
    const totalSheets   = Math.ceil(allItems.length / labelsPerPage);
    const placements    = [];
    let batchMaxZoom    = Infinity;
    let clamped         = false;

    for (let sheetIdx = 0; sheetIdx < totalSheets; sheetIdx++) {
      const sheet = outDoc.addPage([layout.pageW, layout.pageH]);
      const chunk = allItems.slice(
        sheetIdx * labelsPerPage,
        (sheetIdx + 1) * labelsPerPage
      );
      const sheetPlacements = [];

      // Compute per-item Fit and MaxSafe scales, then hard-cap zoom per sheet
      const itemMetrics = chunk.map(({ embedded, unitIndex }) => {
        const effW = layout.rotate90 ? embedded.height : embedded.width;
        const effH = layout.rotate90 ? embedded.width  : embedded.height;
        const fitScale = Math.min(
          (layout.cellW - fitPad * 2) / effW,
          (layout.cellH - fitPad * 2) / effH
        );
        const maxSafeScale = Math.min(
          (layout.cellW - minSafePad * 2) / effW,
          (layout.cellH - minSafePad * 2) / effH
        );
        return { embedded, unitIndex, effW, effH, fitScale, maxSafeScale, maxRatio: maxSafeScale / fitScale };
      });

      const sheetMaxZoom = Math.min(...itemMetrics.map(m => m.maxRatio));
      batchMaxZoom = Math.min(batchMaxZoom, sheetMaxZoom);
      const appliedZoom = options.uncappedZoom ? safeZoom : Math.min(safeZoom, sheetMaxZoom);
      if (safeZoom > sheetMaxZoom + 1e-4) clamped = true;

      itemMetrics.forEach(({ embedded, unitIndex, effW, effH, fitScale, maxSafeScale }, idx) => {
        const r = Math.floor(idx / layout.cols);
        const c = idx % layout.cols;

        // Equal cell origin — bottom-left in PDF coordinate space
        const cellX = c * layout.cellW;
        const cellY = (layout.rows - 1 - r) * layout.cellH;

        const rawScale = fitScale * appliedZoom;
        const scale = options.uncappedZoom ? rawScale : Math.min(rawScale, maxSafeScale);
        const drawW = effW * scale;
        const drawH = effH * scale;

        // Center label within equal cell
        const labelX = cellX + (layout.cellW - drawW) / 2;
        const labelY = cellY + (layout.cellH - drawH) / 2;

        if (layout.rotate90) {
          sheet.drawPage(embedded, {
            x: labelX + drawW,
            y: labelY,
            width:  embedded.width  * scale,
            height: embedded.height * scale,
            rotate: degrees(90)
          });
        } else {
          sheet.drawPage(embedded, { x: labelX, y: labelY, width: drawW, height: drawH });
        }

        sheetPlacements.push({
          unitIndex,
          xNorm: labelX / layout.pageW,
          yNorm: 1 - (labelY + drawH) / layout.pageH,
          wNorm: drawW / layout.pageW,
          hNorm: drawH / layout.pageH
        });
      });

      if (drawCutMarks) {
        PDFEngine._drawCutGrid(sheet, layout.pageW, layout.pageH, layout.rows, layout.cols, rgb(0.62, 0.65, 0.72));
      }

      placements.push(sheetPlacements);
    }

    const bytes = await outDoc.save();
    const maxSafeZoomPct = Math.floor(batchMaxZoom * 1000) / 10;
    return options.withMeta
      ? {
          bytes,
          placements,
          sheetInfo: {
            pageW: layout.pageW,
            pageH: layout.pageH,
            rows: layout.rows,
            cols: layout.cols,
            fitPad,
            minSafePad,
            maxSafeZoom: batchMaxZoom,
            maxSafeZoomPct,
            clamped
          }
        }
      : bytes;
  }

  /**
   * Draws thin dashed full-sheet cutting lines at exact k/cols and k/rows fractions
   * plus tiny solid edge ticks so guillotine/scissor cuts align cleanly without touching labels.
   */
  static _drawCutGrid(page, pageW, pageH, rows, cols, lineColor) {
    const tickLen = 6;
    const tickColor = PDFLib.rgb(0.45, 0.48, 0.56);

    for (let c = 1; c < cols; c++) {
      const x = (c / cols) * pageW;
      page.drawLine({
        start: { x, y: tickLen },
        end: { x, y: pageH - tickLen },
        thickness: 0.45,
        color: lineColor,
        dashArray: [4, 4]
      });
      page.drawLine({ start: { x, y: 0 }, end: { x, y: tickLen }, thickness: 0.6, color: tickColor });
      page.drawLine({ start: { x, y: pageH - tickLen }, end: { x, y: pageH }, thickness: 0.6, color: tickColor });
    }

    for (let r = 1; r < rows; r++) {
      const y = (r / rows) * pageH;
      page.drawLine({
        start: { x: tickLen, y },
        end: { x: pageW - tickLen, y },
        thickness: 0.45,
        color: lineColor,
        dashArray: [4, 4]
      });
      page.drawLine({ start: { x: 0, y }, end: { x: tickLen, y }, thickness: 0.6, color: tickColor });
      page.drawLine({ start: { x: pageW - tickLen, y }, end: { x: pageW, y }, thickness: 0.6, color: tickColor });
    }
  }

  /** Draws L-shaped cut marks at all four corners of a rectangle */
  static _drawCutMarks(page, x, y, w, h, color) {
    const len = 5, t = 0.4;
    // Top-Left
    page.drawLine({ start:{x: x - len, y: y + h}, end:{x: x,       y: y + h      }, thickness:t, color });
    page.drawLine({ start:{x: x,       y: y + h}, end:{x: x,       y: y + h + len}, thickness:t, color });
    // Top-Right
    page.drawLine({ start:{x: x + w,   y: y + h}, end:{x: x+w+len, y: y + h      }, thickness:t, color });
    page.drawLine({ start:{x: x + w,   y: y + h}, end:{x: x + w,   y: y + h + len}, thickness:t, color });
    // Bottom-Left
    page.drawLine({ start:{x: x - len, y: y    }, end:{x: x,       y: y          }, thickness:t, color });
    page.drawLine({ start:{x: x,       y: y    }, end:{x: x,       y: y - len    }, thickness:t, color });
    // Bottom-Right
    page.drawLine({ start:{x: x + w,   y: y    }, end:{x: x+w+len, y: y          }, thickness:t, color });
    page.drawLine({ start:{x: x + w,   y: y    }, end:{x: x + w,   y: y - len    }, thickness:t, color });
  }

  /**
   * Export: Convert cropped PDF pages to crisp PNG images and bundle in a ZIP file.
   */
  static async exportPNGZip(croppedPdfBytesList, prefix = "Label", options = {}) {
    if (!window.JSZip) throw new Error("JSZip library not loaded");
    const zip = new JSZip();
    const folder = zip.folder("Cropped_Labels");
    const skipUnits = options.skipUnits || null;
    let unitIndex = 0;
    let count = 0;

    for (let docIdx = 0; docIdx < croppedPdfBytesList.length; docIdx++) {
      const pdfBytes = croppedPdfBytesList[docIdx];
      const pdf = await pdfjsLib.getDocument({ data: pdfBytes.slice(0), isEvalSupported: false, enableXfa: false }).promise;
      try {
        for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
          const idx = unitIndex++;
          if (skipUnits && skipUnits.has(idx)) continue;
          count++;
          const page = await pdf.getPage(pageNum);
          const viewport = page.getViewport({ scale: 2.0 }); // 2x crisp rendering
          const canvas = document.createElement("canvas");
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          const ctx = canvas.getContext("2d");
          await page.render({ canvasContext: ctx, viewport }).promise;

          const dataUrl = canvas.toDataURL("image/png");
          const base64Data = dataUrl.replace(/^data:image\/png;base64,/, "");
          const padNum = String(count).padStart(3, '0');
          folder.file(`${prefix}_${padNum}.png`, base64Data, { base64: true });
        }
      } finally {
        if (pdf && pdf.destroy) pdf.destroy();
      }
    }

    return await zip.generateAsync({ type: "uint8array" });
  }
}

window.PDFEngine = PDFEngine;

