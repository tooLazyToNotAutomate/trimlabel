/**
 * MeeshoExtras: everything TrimLabel adds on top of plain Meesho label cropping.
 *
 *   - parseUnits():  reads each label's text (buyer, address, COD/prepaid, courier, AWB, SKU rows)
 *   - runChecks():   flags exact duplicates, possible double orders and risky COD labels.
 *                    It only FLAGS; nothing is ever removed unless the seller clicks Remove.
 *   - decorate():    puts the labels in order (as in PDF / by SKU), skips removed ones and
 *                    prints the thank-you card + store QR card under each label.
 *   - buildPicklist(): a one-page (or more) A4 picklist with SKU quantities.
 *
 * Everything runs in the browser. Labels and customer details never leave the device.
 * Cards are drawn as vector shapes with the standard Helvetica font, so they print sharp.
 */

const MeeshoExtras = (() => {
  const STORAGE_KEY = "trimlabel_meesho_extras_v1";

  const MESSAGES = [
    "Thank you for shopping with us! We hope you loved your purchase. Please rate & review our product on Meesho.",
    "Thank you for your order! Your review means a lot to us.",
    "Loved your product? Please share your feedback on Meesho.",
    "Thank you for supporting a small Indian business!",
    "Packed with care, just for you. Enjoy your purchase!",
    "Happy with your order? Please rate the product on Meesho.",
    "Facing any issue? Please contact us through the Meesho app before leaving a review. We will fix it.",
    "Your rating helps other buyers and helps us grow. Thank you!",
    "Thank you for choosing us. See you again soon!",
    "Please record an unboxing video while opening this parcel. It helps with any return or damage claim.",
    "Aapka order pasand aaya? Meesho par 5 star rating zaroor dein!",
    "Dhanyavaad! Aapki rating se humein aage badhne mein madad milti hai."
  ];

  const STYLES = ["classic", "modern", "minimal"];
  const LAYOUTS = ["split", "combined"];
  const SORTS = ["pdf", "sku"];
  const DEFAULTS = {
    thanks: true, qr: true, style: "modern", layout: "split",
    msg: "0", custom: "", storeName: "", link: "", sort: "pdf", picklist: true
  };
  const CUSTOM_MAX = 140;

  // ---------- settings ----------
  /** Keep only characters the built-in PDF font can print (English letters, digits, common symbols). */
  function pdfSafe(text) {
    return String(text ?? "")
      .replace(/[\u2018\u2019\u02BC]/g, "'").replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2013\u2014]/g, "-").replace(/\u20B9/g, "Rs.").replace(/\u2026/g, "...")
      .replace(/[\r\n\t]+/g, " ")
      .replace(/[^\x20-\x7E\xA0-\xFF]/g, "")
      .replace(/\s{2,}/g, " ").trim();
  }

  /** Accept only http(s) links. "meesho.com/abc" becomes "https://meesho.com/abc". */
  function cleanLink(value) {
    let v = String(value ?? "").trim().slice(0, 300);
    if (!v) return "";
    if (!/^[a-z][a-z0-9+.-]*:/i.test(v)) v = "https://" + v;
    try {
      const u = new URL(v);
      if (u.protocol !== "https:" && u.protocol !== "http:") return "";
      if (!u.hostname.includes(".")) return "";
      return u.href;
    } catch (e) { return ""; }
  }

  function sanitize(s) {
    s = s && typeof s === "object" ? s : {};
    const msg = String(s.msg);
    return {
      thanks: typeof s.thanks === "boolean" ? s.thanks : DEFAULTS.thanks,
      qr: typeof s.qr === "boolean" ? s.qr : DEFAULTS.qr,
      style: STYLES.includes(s.style) ? s.style : DEFAULTS.style,
      layout: LAYOUTS.includes(s.layout) ? s.layout : DEFAULTS.layout,
      msg: msg === "custom" || (/^\d{1,2}$/.test(msg) && +msg < MESSAGES.length) ? msg : DEFAULTS.msg,
      custom: String(s.custom ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, CUSTOM_MAX),
      storeName: String(s.storeName ?? "").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 40),
      link: String(s.link ?? "").replace(/[\u0000-\u001f\u007f\s]/g, "").slice(0, 300),
      sort: SORTS.includes(s.sort) ? s.sort : DEFAULTS.sort,
      picklist: typeof s.picklist === "boolean" ? s.picklist : DEFAULTS.picklist
    };
  }

  function load() {
    try { return sanitize(JSON.parse(Security.storageGet(STORAGE_KEY) || "null")); }
    catch (e) { return sanitize(null); }
  }
  function save(s) { return Security.storageSet(STORAGE_KEY, JSON.stringify(sanitize(s))); }

  function messageText(s) {
    return s.msg === "custom" ? pdfSafe(s.custom) : MESSAGES[+s.msg] || MESSAGES[0];
  }

  // ---------- 1. read the labels ----------
  const lineGroups = items => {
    const rows = [];
    for (const it of [...items].sort((a, b) => b.y - a.y || a.x - b.x)) {
      const r = rows.find(r => Math.abs(r.y - it.y) < 2.5);
      if (r) r.items.push(it); else rows.push({ y: it.y, items: [it] });
    }
    rows.forEach(r => { r.items.sort((a, b) => a.x - b.x); r.text = r.items.map(i => i.s).join(" "); });
    return rows;
  };

  // `it`: text items of ONE label (PDF coordinates, y grows upward); W/H: page size; floorY: lowest y of this label.
  function parseOne(it, W, floorY) {
    const find = re => it.find(i => re.test(i.s));
    const hdr = find(/^Customer Address$/i), und = find(/^If undelivered/i);
    const payItem = find(/^(COD|Prepaid)\b/i);
    const splitX = (payItem ? payItem.x : W * 0.43) - 4;
    const left = it.filter(i => i.x < splitX);
    const cust = hdr && und ? lineGroups(left.filter(i => i.y < hdr.y - 1 && i.y > und.y + 1)).map(r => r.text) : [];
    const ret = und ? lineGroups(left.filter(i => i.y < und.y - 1)).map(r => r.text) : [];
    const name = cust[0] || "";
    const addr = cust.slice(1);
    const last = addr[addr.length - 1] || "";
    const pin = (last.match(/(\d{6})\s*$/) || [])[1] || "";
    const state = (last.match(/,\s*([A-Za-z &]+),\s*\d{6}\s*$/) || [])[1] || "";
    const courierItem = find(/^(Delhivery|Xpress\s*Bees|Valmo|Shadowfax|Ecom\s*Express|Ekart|Amazon\s*Shipping|DTDC|Blue\s*Dart)\b/i);
    const awbItem = it.find(i => /^\d{12,18}$/.test(i.s));

    const skuH = it.find(i => i.s === "SKU");
    const tax = find(/^TAX INVOICE$/i);
    const bottom = tax ? tax.y : floorY;
    const cols = ["SKU", "Size", "Qty", "Color", "Order No."].map(c => (it.find(i => i.s === c && skuH && Math.abs(i.y - skuH.y) < 3) || {}).x);
    const products = [];
    if (skuH && cols.every(c => c != null)) {
      for (const r of lineGroups(it.filter(i => i.y < skuH.y - 2 && i.y > bottom + 2))) {
        const cell = k => r.items.filter(i => i.x >= cols[k] - 3 && (k === 4 || i.x < cols[k + 1] - 3)).map(i => i.s).join(" ");
        const p = { sku: cell(0), size: cell(1), qty: parseInt(cell(2), 10) || 1, color: cell(3), order: cell(4) };
        if (p.sku && p.order) products.push(p);
      }
    }
    return {
      name, addr, pin, state,
      cod: !!payItem && /^COD/i.test(payItem.s),
      courier: courierItem ? courierItem.s.replace(/\s+/g, " ") : "Other",
      awb: awbItem ? awbItem.s : "",
      returnName: ret[0] || "",
      products
    };
  }

  /**
   * Parse every label unit, in the same order cropPDF() creates them.
   * cropSpec: a rect, or an array with one rect / array of rects per page (normalized, y=0 top).
   */
  async function parseUnits(arrayBuffer, cropSpec) {
    const units = [];
    let pdf = null;
    try {
      pdf = await pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer.slice(0)), isEvalSupported: false, enableXfa: false }).promise;
      for (let p = 1; p <= pdf.numPages; p++) {
        const page = await pdf.getPage(p);
        const vp = page.getViewport({ scale: 1 });
        const tc = await page.getTextContent();
        const items = tc.items.filter(i => i.str && i.str.trim()).map(i => ({ s: i.str.trim(), x: i.transform[4], y: i.transform[5] }));
        const entry = Array.isArray(cropSpec) ? cropSpec[p - 1] : cropSpec;
        const rects = (Array.isArray(entry) ? entry : [entry]).filter(Boolean);
        for (const r of rects) {
          // Read down to the next label on the page (or the page end) so details are found even when the invoice is cropped off
          const below = rects.map(o => o.y0).filter(y => y > r.y0 + 0.01);
          const y1 = below.length ? Math.min(...below) : 1;
          const top = vp.height * (1 - r.y0) + 2, floor = vp.height * (1 - y1) - 2;
          const mine = items.filter(i => i.y <= top && i.y >= floor);
          try { units.push(parseOne(mine, vp.width, floor)); } catch (e) { units.push(null); }
        }
      }
    } catch (e) {
      console.warn("Meesho label reading skipped:", e);
    } finally {
      if (pdf && pdf.destroy) pdf.destroy();
    }
    return units;
  }

  // ---------- 2. checks (flag only) ----------
  const PIN_STATE = {
    1: /delhi|haryana|punjab|himachal|jammu|kashmir|chandigarh|ladakh/i, 2: /uttar pradesh|uttarakhand/i,
    3: /rajasthan|gujarat|daman|dadra/i, 4: /maharashtra|madhya pradesh|chhattisgarh|goa/i,
    5: /andhra|telangana|karnataka/i, 6: /tamil|kerala|puducherry|pondicherry|lakshadweep/i,
    7: /bengal|odisha|orissa|assam|arunachal|manipur|meghalaya|mizoram|nagaland|tripura|sikkim|andaman/i,
    8: /bihar|jharkhand/i
  };
  const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

  /** labels: array (one per unit, may contain null). Returns flags with 0-based unit indexes. */
  function runChecks(labels) {
    const flags = [];
    const L = labels.map((l, unit) => l && { ...l, unit }).filter(Boolean);
    const groups = keyFn => {
      const m = new Map();
      L.forEach(l => { const k = keyFn(l); if (k) m.set(k, [...(m.get(k) || []), l]); });
      return [...m.values()].filter(g => g.length > 1);
    };
    const seen = new Set();
    const dupKey = g => g.map(l => l.unit).join(",");
    groups(l => l.awb).forEach(g => {
      seen.add(dupKey(g));
      flags.push({ id: "dup-awb-" + g[0].awb, type: "Exact duplicate", level: "red", name: g[0].name, units: g.map(l => l.unit),
        why: [`Same AWB ${g[0].awb} printed ${g.length} times`, "Usually the same PDF was added twice"] });
    });
    groups(l => l.products[0] && l.products[0].order).forEach(g => {
      if (seen.has(dupKey(g))) return;
      seen.add(dupKey(g));
      flags.push({ id: "dup-ord-" + g[0].products[0].order, type: "Exact duplicate", level: "red", name: g[0].name, units: g.map(l => l.unit),
        why: [`Same order no. ${g[0].products[0].order} on ${g.length} labels`] });
    });
    groups(l => l.name && l.pin ? norm(l.name) + "|" + l.pin : "").forEach(g => {
      const orders = new Set(g.map(l => l.products[0] && l.products[0].order));
      if (orders.size < 2 || seen.has(dupKey(g))) return;
      flags.push({ id: "dbl-" + norm(g[0].name) + g[0].pin, type: "Possible double order", level: "amber", name: g[0].name, units: g.map(l => l.unit),
        why: [`${g.length} different orders for the same buyer and pincode (${g[0].pin})`,
          g.every(l => l.cod) ? "All are COD" : "Could be a real repeat buyer"] });
    });
    // Risky COD: strong signals only (score 3+), so normal rural addresses are not flagged
    for (const l of L.filter(l => l.cod)) {
      const why = []; let score = 0;
      const streetLines = l.addr.slice(0, -1);
      const street = streetLines.join(" ");
      if (streetLines[0] && norm(streetLines[0]) === norm(l.name)) { score += 2; why.push("Address line 1 is just the buyer's name"); }
      if (!/\d/.test(street)) { score += 1; why.push("No house or door number"); }
      if (street.replace(/\s+/g, " ").length < 20) { score += 1; why.push("Very short address"); }
      if (/\b[6-9]\d{9}\b/.test(street)) { score += 1; why.push("Phone number typed into the address"); }
      const re = PIN_STATE[l.pin[0]];
      if (re && l.state && !re.test(l.state)) { score += 2; why.push(`Pincode ${l.pin} does not belong to ${l.state}`); }
      if (score >= 3) flags.push({ id: "cod-" + l.unit + "-" + norm(l.name), type: "Risky COD", level: "red", name: l.name, units: [l.unit], why });
    }
    return flags;
  }

  // ---------- 3. drawing (pdf-lib) ----------
  const STAR = "M 10 0 L 12.9 6.9 L 20 7.6 L 14.6 12.3 L 16.2 19.5 L 10 15.7 L 3.8 19.5 L 5.4 12.3 L 0 7.6 L 7.1 6.9 Z";
  const STORE_ICON = "M4 9 L5.5 4 L18.5 4 L20 9 M4 9 C4 12.6 9.3 12.6 9.3 9 C9.3 12.6 14.7 12.6 14.7 9 C14.7 12.6 20 12.6 20 9 M5 12 L5 20 L19 20 L19 12 M10 20 L10 15 L14 15 L14 20";
  const CARD_H = { classic: 140, modern: 126, "modern-compact": 90, "classic-compact": 90, minimal: 58 };
  const rr = (w, h, r) => `M ${r} 0 L ${w - r} 0 Q ${w} 0 ${w} ${r} L ${w} ${h - r} Q ${w} ${h} ${w - r} ${h} L ${r} ${h} Q 0 ${h} 0 ${h - r} L 0 ${r} Q 0 0 ${r} 0 Z`;
  const topBar = (w, h, r) => `M ${r} 0 L ${w - r} 0 Q ${w} 0 ${w} ${r} L ${w} ${h} L 0 ${h} L 0 ${r} Q 0 0 ${r} 0 Z`;

  function wrap(text, font, size, maxW) {
    const out = []; let line = "";
    for (const w of String(text).split(/\s+/).filter(Boolean)) {
      const t = line ? line + " " + w : w;
      if (font.widthOfTextAtSize(t, size) > maxW && line) { out.push(line); line = w; } else line = t;
    }
    if (line) out.push(line);
    return out;
  }
  /** Wrap text, shrinking the font until it fits in maxLines. */
  function fit(text, font, size, maxW, maxLines, minSize = 7) {
    let s = size, lines = wrap(text, font, s, maxW);
    while (lines.length > maxLines && s > minSize) { s -= 0.5; lines = wrap(text, font, s, maxW); }
    return { lines: lines.slice(0, maxLines), size: s, lh: s * 1.25 };
  }
  function oneLine(text, font, size, maxW) {
    let s = size;
    while (font.widthOfTextAtSize(text, s) > maxW && s > 6) s -= 0.5;
    return s;
  }

  function painter(pg, f) {
    const { rgb } = PDFLib;
    const K = rgb(0, 0, 0), W = rgb(1, 1, 1);
    const P = {
      K, W,
      text: (s, x, yTop, font, size, color = K) => { if (s) pg.drawText(s, { x, y: yTop - size * 0.8, size, font, color }); },
      centered(lines, cx, yTop, font, size, lh, color = K) { lines.forEach((s, i) => P.text(s, cx - font.widthOfTextAtSize(s, size) / 2, yTop - i * lh, font, size, color)); },
      left(lines, x, yTop, font, size, lh, color = K) { lines.forEach((s, i) => P.text(s, x, yTop - i * lh, font, size, color)); },
      stars(x, yTop, size, gap, color = K) { for (let i = 0; i < 5; i++) pg.drawSvgPath(STAR, { x: x + i * (size + gap), y: yTop, scale: size / 20, color }); },
      starsW: (size, gap) => 5 * size + 4 * gap,
      box(x, yTop, w, h, { r = 0, dash, bw = 1.6, fill } = {}) {
        pg.drawSvgPath(rr(w, h, r), { x, y: yTop, borderColor: K, borderWidth: bw, borderDashArray: dash, color: fill });
      },
      fillPath(path, x, yTop, color = K) { pg.drawSvgPath(path, { x, y: yTop, color }); },
      icon(x, yTop, scale) { pg.drawSvgPath(STORE_ICON, { x, y: yTop, scale, borderColor: K, borderWidth: 1.5 }); },
      vline(x, y1, y2, dash) { pg.drawLine({ start: { x, y: y1 }, end: { x, y: y2 }, thickness: 1.4, color: K, dashArray: dash }); },
      hline(x1, x2, y, dash) { pg.drawLine({ start: { x: x1, y }, end: { x: x2, y }, thickness: 1.3, color: K, dashArray: dash }); },
      qr(x, yTop, size, link) {
        const q = qrcode(0, "M"); q.addData(link); q.make();
        const n = q.getModuleCount(), m = size / (n + 2);
        for (let r = 0; r < n; r++) {
          let c = 0;
          while (c < n) {
            if (q.isDark(r, c)) {
              let e = c; while (e < n && q.isDark(r, e)) e++;
              pg.drawRectangle({ x: x + (c + 1) * m, y: yTop - (r + 2) * m, width: (e - c) * m, height: m + 0.05, color: K });
              c = e;
            } else c++;
          }
        }
      }
    };
    return P;
  }

  /** Draw the cards into area {x, yTop, w}. c = {message, storeName, link, showThanks, showQr}. */
  function drawCards(pg, f, area, style, layout, c) {
    const P = painter(pg, f), { reg, bold } = f;
    const { x, yTop, w } = area, gap = 10;
    const T = c.showThanks, Q = c.showQr;
    if (!T && !Q) return;
    const both = T && Q;
    if (!both) layout = "split";

    // Message with 5 big stars under it, centred vertically in the given box body
    const msgStars = (bx, top, bw, bh, o = {}) => {
      const { font = bold, size = 12, lines = 3, min = 8, star = 18, sgap = 5, color = P.K, center = false, padX = 12 } = o;
      const sw = P.starsW(star, sgap), space = 7, maxW = Math.min(bw, 440) - padX * 2;
      // Shrink the text until text + stars leave at least 6pt above and below
      let sz = size, t = fit(c.message, font, sz, maxW, lines, min);
      while (t.lines.length * t.lh + space + star > bh - 12 && sz > min) { sz -= 0.5; t = fit(c.message, font, sz, maxW, lines, min); }
      const blockH = t.lines.length * t.lh + space + star;
      const ty = top - Math.max(4, (bh - blockH) / 2);
      const sy = ty - t.lines.length * t.lh - space;
      if (center) {
        P.centered(t.lines, bx + bw / 2, ty, font, t.size, t.lh, color);
        P.stars(bx + bw / 2 - sw / 2, sy, star, sgap, color);
      } else {
        P.left(t.lines, bx + padX, ty, font, t.size, t.lh, color);
        P.stars(bx + padX, sy, star, sgap, color);
      }
    };
    // Store name + heading on the left, QR on the right (compact cards)
    const storeBlock = (bx, top, tw, bh, heading, hs, ns) => {
      const head = fit(heading, bold, hs, tw, 2, 8);
      const n = fit(c.storeName, reg, ns, tw, 2, 8);
      const blockH = head.lines.length * head.lh + 4 + n.lines.length * n.lh;
      const ty = top - Math.max(4, (bh - blockH) / 2);
      P.left(head.lines, bx, ty, bold, head.size, head.lh);
      P.left(n.lines, bx, ty - head.lines.length * head.lh - 4, reg, n.size, n.lh);
    };

    if (style === "modern-compact") {
      // Short Modern strip for 6 per sheet: the label gets more room, the QR stays scannable
      const H = CARD_H["modern-compact"], bar = 20, qs = H - 8;
      if (layout === "split") {
        const cw = both ? (w - gap) / 2 : w;
        if (T) {
          P.box(x, yTop, cw, H, { r: 8 });
          P.fillPath(topBar(cw, bar, 8), x, yTop);
          P.text("Thank you!", x + 10, yTop - 4.5, bold, 13, P.W);
          msgStars(x, yTop - bar, cw, H - bar, { size: 11, lines: 3, star: 15, sgap: 4, padX: 10 });
        }
        if (Q) {
          const rx = both ? x + cw + gap : x;
          P.box(rx, yTop, cw, H, { r: 8 });
          P.qr(rx + cw - qs - 4, yTop - 4, qs, c.link);
          storeBlock(rx + 10, yTop, cw - qs - 26, H, "Visit our Meesho store", 13, 12);
        }
      } else {
        const lw = w * 0.58;
        P.box(x, yTop, w, H, { r: 10 });
        P.fillPath(`M 10 0 L ${lw} 0 L ${lw} ${H} L 10 ${H} Q 0 ${H} 0 ${H - 10} L 0 10 Q 0 0 10 0 Z`, x, yTop);
        P.text("Thank you!", x + 12, yTop - 6, bold, 14, P.W);
        msgStars(x, yTop - 24, lw, H - 24, { size: 10.5, lines: 3, star: 14, sgap: 4, color: P.W });
        storeBlock(x + lw + 10, yTop, w - lw - qs - 26, H, "Visit our Meesho store", 12, 11);
        P.qr(x + w - qs - 4, yTop - 4, qs, c.link);
      }
    } else if (style === "classic-compact") {
      // Short Classic strip for 6 per sheet
      const H = CARD_H["classic-compact"], qs = H - 10;
      if (layout === "split") {
        const lw = both ? w * 0.46 : w;
        if (T) {
          P.box(x, yTop, lw, H, { dash: [4, 3] });
          msgStars(x, yTop, lw, H, { size: 11.5, lines: 3, star: 15, sgap: 4, center: true, padX: 8 });
        }
        if (Q) {
          const rx = both ? x + lw + gap : x, rw = both ? w - lw - gap : w;
          P.box(rx, yTop, rw, H, { r: 10 });
          P.qr(rx + rw - qs - 5, yTop - 5, qs, c.link);
          storeBlock(rx + 12, yTop, rw - qs - 30, H, "Check our Meesho store", 14, 12);
        }
      } else {
        P.box(x, yTop, w, H, { r: 10, dash: [4, 3] });
        const lw = w * 0.54;
        msgStars(x, yTop, lw, H, { size: 11, lines: 3, star: 14, sgap: 4, center: true, padX: 8 });
        P.vline(x + lw, yTop - 10, yTop - H + 10, [4, 3]);
        storeBlock(x + lw + 12, yTop, w - lw - qs - 30, H, "Check our Meesho store", 13, 11);
        P.qr(x + w - qs - 5, yTop - 5, qs, c.link);
      }
    } else if (style === "classic") {
      const H = CARD_H.classic;
      if (layout === "split") {
        const lw = both ? w * 0.38 : w;
        if (T) {
          P.box(x, yTop, lw, H, { dash: [4, 3] });
          msgStars(x, yTop, lw, H, { size: 12, lines: 6, min: 7, star: 16, sgap: 4, center: true, padX: 10 });
        }
        if (Q) {
          const rx = both ? x + lw + gap : x, rw = both ? w - lw - gap : w, qs = 112;
          P.box(rx, yTop, rw, H, { r: 12 });
          const cy = yTop - (H - 92) / 2, maxT = rw - qs - 40;
          P.icon(rx + 16, cy, 1.2);
          P.text("Check our", rx + 16, cy - 34, bold, 16); P.text("Meesho store", rx + 16, cy - 53, bold, 16);
          P.text(c.storeName, rx + 16, cy - 76, reg, oneLine(c.storeName, reg, 12, maxT));
          P.qr(rx + rw - qs - 12, yTop - (H - qs) / 2, qs, c.link);
        }
      } else {
        P.box(x, yTop, w, H, { r: 12, dash: [4, 3] });
        const lw = w * 0.52;
        msgStars(x, yTop, lw, H, { size: 12, lines: 6, min: 7, star: 16, sgap: 4, center: true, padX: 14 });
        P.vline(x + lw, yTop - 14, yTop - H + 14, [4, 3]);
        const rx = x + lw + 14, qs = 104, cy = yTop - (H - 80) / 2;
        P.icon(rx, cy, 1.05);
        P.text("Check our", rx, cy - 30, bold, 14); P.text("Meesho store", rx, cy - 47, bold, 14);
        P.text(c.storeName, rx, cy - 67, reg, oneLine(c.storeName, reg, 10.5, w - lw - qs - 40));
        P.qr(x + w - qs - 12, yTop - (H - qs) / 2, qs, c.link);
      }
    } else if (style === "modern") {
      const H = CARD_H.modern, bar = 24;
      if (layout === "split") {
        const cw = both ? (w - gap) / 2 : w;
        if (T) {
          P.box(x, yTop, cw, H, { r: 10 });
          P.fillPath(topBar(cw, bar, 10), x, yTop);
          P.text("Thank you!", x + 12, yTop - 6, bold, 13, P.W);
          msgStars(x, yTop - bar, cw, H - bar, { font: reg, size: 11.5, lines: 4, star: 19, sgap: 5 });
        }
        if (Q) {
          const rx = both ? x + cw + gap : x;
          P.box(rx, yTop, cw, H, { r: 10 });
          P.fillPath(topBar(cw, bar, 10), rx, yTop);
          P.text("Visit our Meesho store", rx + 12, yTop - 6, bold, 13, P.W);
          const qs = H - bar - 12, tw = cw - qs - 30;
          P.qr(rx + cw - qs - 8, yTop - bar - 6, qs, c.link);
          const n = fit(c.storeName, bold, 13, tw, 2, 9);
          P.left(n.lines, rx + 12, yTop - bar - 18, bold, n.size, n.lh + 1);
          const s = fit("Scan for new arrivals and more products", reg, 10, tw, 3);
          P.left(s.lines, rx + 12, yTop - bar - 26 - n.lines.length * (n.lh + 1), reg, s.size, s.lh);
        }
      } else {
        const lw = w * 0.56;
        P.box(x, yTop, w, H, { r: 12 });
        P.fillPath(`M 12 0 L ${lw} 0 L ${lw} ${H} L 12 ${H} Q 0 ${H} 0 ${H - 12} L 0 12 Q 0 0 12 0 Z`, x, yTop);
        P.text("Thank you!", x + 16, yTop - 12, bold, 17, P.W);
        msgStars(x, yTop - 32, lw, H - 32, { font: reg, size: 11.5, lines: 3, star: 18, sgap: 5, color: P.W, padX: 16 });
        const qs = 104, rx = x + lw + 14, tw = w - lw - qs - 34;
        P.text("Scan to visit our store", rx, yTop - 30, reg, oneLine("Scan to visit our store", reg, 10.5, tw));
        const n = fit(c.storeName, bold, 13, tw, 2, 9);
        P.left(n.lines, rx, yTop - 48, bold, n.size, n.lh + 1);
        P.text("on Meesho", rx, yTop - 54 - n.lines.length * (n.lh + 1), reg, 10.5);
        P.qr(x + w - qs - 10, yTop - (H - qs) / 2, qs, c.link);
      }
    } else {
      const H = CARD_H.minimal, sw = P.starsW(12, 2.5);
      if (layout === "split") {
        const lw = both ? w * 0.6 : w;
        if (T) {
          P.box(x, yTop, lw, H, { r: 5, dash: [3, 2.5], bw: 1.3 });
          P.stars(x + 10, yTop - (H - 12) / 2, 12, 2.5);
          const t = fit(c.message, reg, 10, lw - sw - 30, 4, 6.5);
          P.left(t.lines, x + sw + 20, yTop - (H - t.lines.length * t.lh) / 2, reg, t.size, t.lh);
        }
        if (Q) {
          const rx = both ? x + lw + gap : x, rw = both ? w - lw - gap : w, tw = rw - H - 10;
          P.box(rx, yTop, rw, H, { r: 5, bw: 1.3 });
          P.qr(rx + 4, yTop - 4, H - 8, c.link);
          P.text("Scan for our Meesho store", rx + H + 2, yTop - 18, reg, oneLine("Scan for our Meesho store", reg, 10, tw));
          P.text(c.storeName, rx + H + 2, yTop - 32, bold, oneLine(c.storeName, bold, 10.5, tw));
        }
      } else {
        P.hline(x, x + w, yTop, [3, 2.5]); P.hline(x, x + w, yTop - H, [3, 2.5]);
        P.stars(x + 4, yTop - (H - 12) / 2, 12, 2.5);
        const qs = H - 8, nameW = 140, tw = w - sw - qs - nameW - 30;
        const t = fit(c.message, reg, 10, tw, 4, 6.5);
        P.left(t.lines, x + sw + 14, yTop - (H - t.lines.length * t.lh) / 2, reg, t.size, t.lh);
        const nx = x + w - qs - 8, ns = oneLine(c.storeName, bold, 10, nameW);
        P.text("Our Meesho store", nx - reg.widthOfTextAtSize("Our Meesho store", 9.5) - 6, yTop - 20, reg, 9.5);
        P.text(c.storeName, nx - bold.widthOfTextAtSize(c.storeName, ns) - 6, yTop - 33, bold, ns);
        P.qr(nx, yTop - 4, qs, c.link);
      }
    }
  }

  // ---------- 4. order + decorate ----------
  const skuOf = l => (l && l.products[0] ? l.products[0].sku : "\uffff").toLowerCase();
  const isMulti = l => !!l && (l.products.length > 1 || l.products.some(p => p.qty > 1));

  /**
   * croppedBuffers: cropped PDFs (one per file). labels: one entry per unit (may be null).
   * opts: { settings, mode, exclude:Set<originalUnit>, fallbackStore }
   * Returns { bytes, order } where order[i] = original unit index of output page i,
   * or null when there is nothing left to print.
   */
  async function decorate(croppedBuffers, labels, opts) {
    const { PDFDocument, StandardFonts } = PDFLib;
    const s = sanitize(opts.settings);
    const out = await PDFDocument.create();
    const f = { reg: await out.embedFont(StandardFonts.Helvetica), bold: await out.embedFont(StandardFonts.HelveticaBold) };

    // Flatten units and remember where each came from
    const units = [];
    for (const bytes of croppedBuffers) {
      const doc = await PDFDocument.load(bytes);
      for (let i = 0; i < doc.getPageCount(); i++) units.push({ doc, i, unit: units.length });
    }
    let order = units.map(u => u.unit).filter(u => !(opts.exclude && opts.exclude.has(u)));
    if (s.sort === "sku") {
      order.sort((a, b) => (isMulti(labels[a]) - isMulti(labels[b])) ||
        skuOf(labels[a]).localeCompare(skuOf(labels[b]), "en", { sensitivity: "base", numeric: true }) || a - b);
    }
    if (order.length === 0) return null;

    const link = cleanLink(s.link);
    const storeName = pdfSafe(s.storeName) || pdfSafe(opts.fallbackStore) || "Our store";
    const content = { message: messageText(s) || MESSAGES[0], storeName, link, showThanks: s.thanks, showQr: s.qr && !!link };
    // Thermal 3x5 is small: slim strip. A4 6 per sheet: compact Modern so the label prints bigger.
    const sixUp = /6-up/.test(String(opts.mode || ""));
    const baseStyle = opts.mode === "Thermal 3x5" ? "minimal" : s.style;
    const withCards = content.showThanks || content.showQr;

    for (const idx of order) {
      const u = units[idx];
      const [emb] = await out.embedPdf(u.doc, [u.i]);
      const w = emb.width, h = emb.height;
      // Tall labels (with invoice) are height-limited on 6 per sheet, so a shorter strip makes them print bigger
      const compact = sixUp && h / w > 0.8 && (baseStyle === "modern" || baseStyle === "classic");
      const style = compact ? baseStyle + "-compact" : baseStyle;
      const cardH = withCards ? CARD_H[style] : 0;
      const gapTop = withCards ? (compact ? 6 : 12) : 0, padBot = withCards ? 2 : 0;
      const pg = out.addPage([w, h + gapTop + cardH + padBot]);
      pg.drawPage(emb, { x: 0, y: gapTop + cardH + padBot, width: w, height: h });
      if (withCards) drawCards(pg, f, { x: 4, yTop: cardH + padBot, w: w - 8 }, style, s.layout, content);
    }
    return { bytes: await out.save(), order };
  }

  // ---------- 5. picklist ----------
  async function buildPicklist(labels, flags, opts = {}) {
    const { PDFDocument, StandardFonts, rgb } = PDFLib;
    const out = await PDFDocument.create();
    const f = { reg: await out.embedFont(StandardFonts.Helvetica), bold: await out.embedFont(StandardFonts.HelveticaBold) };
    const { reg, bold } = f;
    const L = labels.filter(Boolean);
    const store = pdfSafe(opts.storeName);
    const W = 595.28, H = 841.89, M = 40;
    let pg = out.addPage([W, H]), P = painter(pg, f), y = H - 42;
    const newPage = () => { pg = out.addPage([W, H]); P = painter(pg, f); y = H - 42; };

    P.text("Picklist", M, y, bold, 24);
    const dt = new Date();
    P.text(`Meesho${store ? " · " + store : ""} · ${dt.toLocaleDateString("en-IN")} ${dt.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })} · ${opts.sort === "sku" ? "labels sorted by SKU" : "labels in PDF order"}`.replace(/[^\x20-\x7E\xA0-\xFF]/g, ""), M, y - 28, reg, 10.5);
    pg.drawLine({ start: { x: M, y: y - 44 }, end: { x: W - M, y: y - 44 }, thickness: 2, color: P.K });
    y -= 60;

    const items = L.reduce((a, l) => a + l.products.reduce((s, p) => s + p.qty, 0), 0);
    const cod = L.filter(l => l.cod).length;
    const toCheck = flags.length;
    const stats = [[items, "items to pick"], [L.length, "labels"], [cod, "COD"], [L.length - cod, "Prepaid"], [toCheck, "to check"]];
    stats.forEach(([v, l], i) => { const bx = M + i * 104; P.box(bx, y, 96, 46, { r: 6, bw: 1.2 }); P.text(String(v), bx + 10, y - 8, bold, 20); P.text(l, bx + 10, y - 32, reg, 9.5); });
    y -= 66;

    const groups = new Map();
    L.forEach(l => l.products.forEach(p => {
      const k = [p.sku, p.size, p.color].join("|");
      const g = groups.get(k) || { sku: pdfSafe(p.sku), size: pdfSafe(p.size), color: pdfSafe(p.color), qty: 0, orders: 0 };
      g.qty += p.qty; g.orders++; groups.set(k, g);
    }));
    const rows = [...groups.values()].sort((a, b) => a.sku.localeCompare(b.sku, "en", { sensitivity: "base", numeric: true }));
    const cx = [M, M + 22, 300, 380, 458, 508];
    const header = () => {
      pg.drawRectangle({ x: M, y: y - 20, width: W - 2 * M, height: 20, color: P.K });
      ["", "SKU", "Size", "Colour", "Qty", "Orders"].forEach((h, i) => P.text(h, cx[i] + 4, y - 5, bold, 10.5, P.W));
      y -= 20;
    };
    header();
    for (const r of rows) {
      if (y < 70) { newPage(); header(); }
      P.box(M + 6, y - 6, 10, 10, { bw: 1 });
      P.text(r.sku, cx[1] + 4, y - 6, bold, oneLine(r.sku, bold, 11, cx[2] - cx[1] - 10));
      P.text(r.size, cx[2] + 4, y - 6, reg, oneLine(r.size, reg, 11, cx[3] - cx[2] - 8));
      P.text(r.color, cx[3] + 4, y - 6, reg, oneLine(r.color, reg, 11, cx[4] - cx[3] - 8));
      P.text(String(r.qty), cx[4] + 4, y - 5, bold, 13);
      P.text(String(r.orders), cx[5] + 4, y - 6, reg, 11);
      y -= 24;
      pg.drawLine({ start: { x: M, y: y + 2 }, end: { x: W - M, y: y + 2 }, thickness: 0.5, color: rgb(0.7, 0.7, 0.7) });
    }
    P.text(`${rows.length} SKU line${rows.length === 1 ? "" : "s"}`, cx[1] + 4, y - 6, bold, 11);
    P.text(String(items), cx[4] + 4, y - 5, bold, 13);
    P.text(String(L.length), cx[5] + 4, y - 6, bold, 11);
    y -= 34;

    const multi = L.filter(isMulti);
    if (multi.length) {
      if (y < 110) newPage();
      P.text(`Orders with 2 or more items (${multi.length})`, M, y, bold, 12); y -= 18;
      for (const l of multi) {
        if (y < 60) newPage();
        P.text(pdfSafe(`${l.products[0].order} · ` + l.products.map(p => `${p.sku} x ${p.qty}`).join(", ")), M + 8, y, reg, 10); y -= 15;
      }
      y -= 10;
    }

    if (y < 90) newPage();
    const couriers = {};
    L.forEach(l => { couriers[l.courier] = (couriers[l.courier] || 0) + 1; });
    P.box(M, y, W - 2 * M, 34, { bw: 1.2 });
    const cText = pdfSafe("By courier:  " + Object.entries(couriers).map(([c, n]) => `${c} ${n}`).join("   ·   "));
    P.text(cText, M + 10, y - 12, bold, oneLine(cText, bold, 11, W - 2 * M - 20));
    y -= 52;

    if (flags.length) {
      if (y < 90) newPage();
      P.text("Needs a look (nothing was removed automatically)", M, y, bold, 12); y -= 18;
      for (const fl of flags) {
        if (y < 60) newPage();
        P.text(pdfSafe(`${fl.type}${fl.name ? " · " + fl.name : ""} · label ${fl.units.map(u => u + 1).join(", ")}`), M, y, bold, 10.5); y -= 14;
        const why = pdfSafe(fl.why.join(" · "));
        P.text(why, M + 12, y, reg, oneLine(why, reg, 9.5, W - 2 * M - 12)); y -= 18;
      }
    }
    return out.save();
  }

  return { MESSAGES, STYLES, LAYOUTS, DEFAULTS, CUSTOM_MAX, load, save, sanitize, cleanLink, pdfSafe, messageText,
    parseUnits, runChecks, decorate, buildPicklist };
})();

window.MeeshoExtras = MeeshoExtras;
