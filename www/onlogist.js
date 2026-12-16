(function () {
  'use strict';
  // Curse Onlogist: upload the 4 PDFs of a ride at once, book them straight into Încasări / Cheltuieli,
  // and show what really reached the bank. Uses window.OnlCore (onl-core.js) for parsing and maths.
  const C = window.OnlCore;
  const BASE = (document.currentScript && document.currentScript.src) || location.href;
  const VER = 2; // bump to re-read the Onlogist PDFs already in the ledger

  // ---------- storage (same database as the app; files only under UUID keys so backups stay valid) ----------
  const db = () => new Promise((ok, no) => { const r = indexedDB.open('accountable-ledger', 1); r.onupgradeneeded = () => { r.result.createObjectStore('state'); r.result.createObjectStore('files'); }; r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  const tx = async (store, mode, fn) => { const d = await db(); return new Promise((ok, no) => { const t = d.transaction(store, mode), q = fn(t.objectStore(store)); t.oncomplete = () => ok(q && q.result); t.onerror = () => no(t.error); }); };
  const getFile = (k) => tx('files', 'readonly', (s) => s.get(k));
  const putFile = (k, f) => tx('files', 'readwrite', (s) => s.put(f, k));

  // ---------- small helpers ----------
  const eur = (c) => ((Number(c) || 0) / 100).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
  const num = (c) => ((Number(c) || 0) / 100).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dmy = (d) => (/^\d{4}-\d{2}-\d{2}/.test(d || '') ? d.slice(8, 10) + '.' + d.slice(5, 7) + '.' + d.slice(0, 4) : '');
  const MON = ['ianuarie', 'februarie', 'martie', 'aprilie', 'mai', 'iunie', 'iulie', 'august', 'septembrie', 'octombrie', 'noiembrie', 'decembrie'];
  const el = (tag, css, txt) => { const e = document.createElement(tag); if (css) e.style.cssText = css; if (txt != null) e.textContent = txt; return e; };
  const btn = (txt, css, fn) => { const b = el('button', 'font:inherit;border-radius:12px;padding:10px 14px;border:1px solid #d9d3e6;background:#fff;color:#241b33;font-size:14px;' + (css || ''), txt); b.type = 'button'; b.onclick = fn; return b; };
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => ((Math.random() * 16) | 0).toString(16)));
  const sha = async (f) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await f.arrayBuffer()))).map((x) => x.toString(16).padStart(2, '0')).join('');
  const recs = () => (Array.isArray(window.__accRecs) ? window.__accRecs : []);
  const amounts = (r) => (window.accAmounts ? window.accAmounts(r) : { gross: r.gross, net: r.gross, vat: 0 });
  const partNet = (p) => (p.kind === 'insurance' ? p.amount : Math.round(p.amount / 1.19));
  const partName = { commission: 'Comision Onlogist', insurance: 'Asigurare ERGO', fee: 'Taxă RHD' };

  let lib = null;
  async function pdfjs() { if (!lib) { lib = await import(new URL('./vendor/pdfjs/pdf.min.mjs', BASE).href); lib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.min.mjs', BASE).href; } return lib; }
  const readPdf = async (f) => C.parse(await C.pdfLines(await pdfjs(), new Uint8Array(await f.arrayBuffer())));

  // ---------- styles for the patched list rows and this screen ----------
  const css = el('style'); css.textContent = `
.onl-amount{display:flex;flex-direction:column;align-items:flex-end}
.onl-amount .onl-lbl{font-size:11px;color:#1b6e34;font-weight:700;text-transform:uppercase;letter-spacing:.03em}
.onl-amount strong{color:#1b6e34}
.onl-badge{display:inline-block;align-self:flex-start;width:auto;margin-top:4px;font-size:11px;padding:2px 7px;border-radius:99px;background:#efe9fb;color:#5b34b5;font-weight:600}
.onl-hero{margin-top:4px;font-size:15px;font-weight:650;opacity:.95}
.onl-cta{display:flex;flex-direction:column;align-items:flex-start;gap:2px;width:100%;margin:0 0 14px;padding:14px 16px;border-radius:18px;border:0;background:linear-gradient(135deg,#6d3fd1,#8758e9);color:#fff;font:inherit;text-align:left;cursor:pointer;box-shadow:0 6px 18px rgba(109,63,209,.25)}
.onl-cta b{font-size:16px}.onl-cta span{font-size:13px;opacity:.9}
#tx-onl details>summary{list-style:none;cursor:pointer}#tx-onl details>summary::-webkit-details-marker{display:none}
`;
  document.head.appendChild(css);

  // ---------- 1. keep derived fields up to date (bank amount on invoices, "reținut de RHD" on expenses) ----------
  let lastSeen = null, busyFix = false;
  function apply(patches) {
    if (!patches.size || !window.__accSetRecs) return;
    window.__accSetRecs((prev) => prev.map((r) => (patches.has(r.id) ? { ...r, ...patches.get(r.id) } : r)));
  }
  function recompute() {
    const r = recs(); if (!r.length || r === lastSeen) return; lastSeen = r;
    try { apply(C.compute(r)); } catch (e) { console.warn('onlogist compute', e); }
  }
  setInterval(recompute, 800);

  // ---------- 2. read once the Onlogist PDFs already in the ledger (exact amounts per ride) ----------
  const needsRead = (r) => r.fileId && (r.onlV || 0) < VER && /\.pdf$/i.test(r.fileName || '') && (C.isCommission(r) || C.isInsurance(r) || (r.kind === 'revenue' && r.documentType === 'serviceProviderInvoice'));
  let migr = { running: false, done: 0, total: 0 };
  async function migrate() {
    if (migr.running || !window.__accSetRecs) return;
    const todo = recs().filter(needsRead); if (!todo.length) return;
    migr = { running: true, done: 0, total: todo.length };
    let batch = new Map();
    const flush = () => { if (batch.size) { apply(batch); batch = new Map(); } };
    for (const r of todo) {
      let p = { onlV: VER };
      try {
        const f = await getFile(r.fileId);
        if (f) {
          const d = await readPdf(f);
          if (d.type === 'commission' || d.type === 'insurance') {
            p.onlRows = d.rows.map((x) => ({ trip: x.trip || '', inv: x.inv || '', gross: x.gross }));
            p.onlPdf = { number: d.number, gross: d.gross, date: d.date, ok: !!d.ok };
            if (!String(r.number || '').trim() && d.number) p.number = d.number;
          } else if (d.type === 'invoice') {
            p.onlTrips = d.trips; p.onlPdf = { number: d.number, gross: d.gross, date: d.date, name: d.name, ok: !!d.ok };
            if (!String(r.tripId || '').trim() && d.trips[0]) p.tripId = d.trips[0];
          }
        }
      } catch (e) { p.onlErr = String(e.message || e).slice(0, 120); }
      batch.set(r.id, p); migr.done++;
      if (batch.size >= 10) flush();
      paint();
    }
    flush(); migr.running = false; paint();
  }
  const waitApp = setInterval(() => { if (window.__accSetRecs && recs().length) { clearInterval(waitApp); setTimeout(migrate, 1500); } }, 1000);

  // ---------- 3. import: all PDFs of one or more rides at once ----------
  const sameNo = (a, b) => C.normNo(a) && C.normNo(a) === C.normNo(b);
  const blank = { number: '', name: '', date: '', dueDate: '', paymentDate: '', deliveryDate: '', vatDate: '', gross: 0, vatRate: 19, professionalUse: 100, status: 'paid', category: '', description: '', notes: '', tripId: '', unitId: '', plate: '', route: '', km: '', taxTreatment: 'standard', confidence: 100, invoiceReference: '', clientAddress: '', clientVatId: '', documentType: '', items: [], isCreditNote: false, routingNotice: '', extractionReview: null };

  async function buildPlan(files, say) {
    const docs = [], unknown = [];
    let i = 0;
    for (const f of files) {
      say('Citesc ' + ++i + ' / ' + files.length + ': ' + f.name);
      try {
        const hash = await sha(f), d = await readPdf(f);
        if (!d.type) { unknown.push(f.name); continue; }
        if (docs.some((x) => x.hash === hash)) continue;
        docs.push({ file: f, hash, d });
      } catch (e) { unknown.push(f.name + ' (' + (e.message || e) + ')'); }
    }
    const all = recs(), plan = { docs, unknown, add: [], patch: new Map(), files: [], notes: [], payouts: [] };
    const payouts = docs.filter((x) => x.d.type === 'payout');
    const payoutFor = (invNo) => payouts.find((p) => p.d.credits.some((c) => sameNo(c.no, invNo)));
    const find = (x, kind) => all.find((r) => r.fileHash === x.hash) || all.find((r) => r.kind === kind && sameNo(r.number, x.d.number) && (kind === 'revenue' ? true : C.isCommission(r) || C.isInsurance(r)));
    const fileId = new Map();
    const fid = (x) => { if (!fileId.has(x.hash)) { const id = uuid(); fileId.set(x.hash, id); plan.files.push([id, x.file]); } return fileId.get(x.hash); };

    for (const x of docs.filter((y) => y.d.type === 'invoice')) {
      const d = x.d, ex = find(x, 'revenue'), po = payoutFor(d.number);
      if (!d.ok) plan.notes.push('Factura ' + (d.number || x.file.name) + ': n-am putut verifica toate sumele, verifică după import.');
      if (ex) {
        x.rec = ex; x.state = 'există deja';
        if (ex.gross !== d.gross) plan.notes.push('Factura ' + d.number + ': în aplicație ' + eur(ex.gross) + ', pe PDF ' + eur(d.gross) + '. N-am schimbat nimic, verifică.');
        if (po) {
          const p = { onlPayout: { no: po.d.number, date: po.d.date, amount: po.d.payout, fileId: fid(po) } };
          if (ex.status !== 'paid' || !ex.paymentDate) Object.assign(p, { status: 'paid', paymentDate: po.d.date });
          else if (ex.paymentDate !== po.d.date) plan.notes.push('Factura ' + d.number + ': în aplicație e plătită la ' + dmy(ex.paymentDate) + ', Auszahlung e din ' + dmy(po.d.date) + '. Am lăsat data ta.');
          plan.patch.set(ex.id, { ...(plan.patch.get(ex.id) || {}), ...p });
        }
        continue;
      }
      const rec = { ...blank, id: uuid(), kind: 'revenue', documentType: 'serviceProviderInvoice', number: d.number, name: d.name || 'Client', date: d.date, gross: d.gross, vatRate: d.vatRate, netTotal: d.net, vatAmount: d.vat,
        items: d.items.map((it) => ({ description: it.description, gross: it.gross, vatRate: it.vatRate })), tripId: d.trips[0] || '', plate: d.plate, route: d.route, km: d.km, category: '',
        status: po ? 'paid' : 'unpaid', paymentDate: po ? po.d.date : '', fileId: fid(x), fileHash: x.hash, fileName: x.file.name, onlTrips: d.trips, onlV: VER, onlPdf: { number: d.number, gross: d.gross, date: d.date, name: d.name, ok: !!d.ok },
        ...(po ? { onlPayout: { no: po.d.number, date: po.d.date, amount: po.d.payout, fileId: fid(po) } } : {}) };
      x.rec = rec; x.state = 'nou'; plan.add.push(rec);
    }
    for (const x of docs.filter((y) => y.d.type === 'commission' || y.d.type === 'insurance')) {
      const d = x.d, kind = d.type, ex = find(x, 'expense');
      if (!d.ok) plan.notes.push((kind === 'commission' ? 'Comision ' : 'Asigurare ') + (d.number || x.file.name) + ': sumele pe rânduri nu dau totalul, verifică.');
      const rows = d.rows.map((r) => ({ trip: r.trip || '', inv: r.inv || '', gross: r.gross }));
      const po = payouts.find((p) => p.d.debits.some((b) => sameNo(b.ref, d.number))) || payouts.find((p) => rows.some((r) => r.inv && p.d.credits.some((c) => sameNo(c.no, r.inv))));
      if (ex) {
        x.rec = ex; x.state = 'există deja';
        if (Math.abs(ex.gross) !== d.gross) plan.notes.push(d.number + ': în aplicație ' + eur(Math.abs(ex.gross)) + ', pe PDF ' + eur(d.gross) + '. Corectează suma în Cheltuieli.');
        plan.patch.set(ex.id, { ...(plan.patch.get(ex.id) || {}), onlRows: rows, onlV: VER, onlPdf: { number: d.number, gross: d.gross, date: d.date, ok: !!d.ok }, ...(!String(ex.number || '').trim() ? { number: d.number } : {}) });
        continue;
      }
      const com = kind === 'commission';
      const rec = { ...blank, id: uuid(), kind: 'expense', documentType: com ? 'backendInvoice' : 'insuranceInvoice', number: d.number, name: com ? 'ONLOGIST GmbH' : 'ERGO Versicherung AG', date: d.date, gross: d.gross,
        vatRate: com ? 19 : 0, taxTreatment: com ? 'standard' : 'insurance', category: com ? 'Commissions' : 'Business Insurances', status: 'paid', paymentDate: po ? po.d.date : d.date,
        description: d.rows.map((r) => r.desc + (com ? ' · Provision netto ' + num(Math.round(r.gross / 1.19)) + ' €' : ' · ' + num(r.gross) + ' €')).join('\n'), tripId: (d.rows[0] && d.rows[0].trip) || '',
        ...(com ? { netTotal: d.net, vatAmount: d.vat } : {}), fileId: fid(x), fileHash: x.hash, fileName: x.file.name, onlRows: rows, onlV: VER, onlPdf: { number: d.number, gross: d.gross, date: d.date, ok: !!d.ok } };
      x.rec = rec; x.state = 'nou'; plan.add.push(rec);
    }
    for (const p of payouts) {
      const d = p.d, pid = fid(p);
      plan.payouts.push({ ...d, fileId: pid, fileName: p.file.name });
      if (!d.ok) plan.notes.push('Auszahlung ' + d.number + ': ' + eur(d.calc) + ' calculat ≠ ' + eur(d.payout) + ' plătit. Verifică PDF-ul.');
      for (const c of d.credits) {
        const inv = docs.find((y) => y.d.type === 'invoice' && sameNo(y.d.number, c.no)) || null;
        const ex = inv ? null : all.find((r) => r.kind === 'revenue' && sameNo(r.number, c.no));
        if (!inv && !ex) plan.notes.push('Auszahlung ' + d.number + ' conține factura ' + c.no + ', care nu e nici în aplicație, nici printre fișierele alese.');
        if (ex) {
          const q = { onlPayout: { no: d.number, date: d.date, amount: d.payout, fileId: pid } };
          if (ex.status !== 'paid' || !ex.paymentDate) Object.assign(q, { status: 'paid', paymentDate: d.date });
          plan.patch.set(ex.id, { ...(plan.patch.get(ex.id) || {}), ...q });
        }
      }
      // anything RHD keeps that is not commission or insurance (e.g. Ankaufsgebühren) becomes an expense
      d.debits.filter((b) => b.type === 'other').forEach((b) => {
        if (all.some((r) => r.onlPayoutNo === d.number && r.documentType === 'factoringInvoice' && r.description === b.label)) return;
        plan.add.push({ ...blank, id: uuid(), kind: 'expense', documentType: 'factoringInvoice', name: 'RHD Rechnungsstelle AG', number: 'Auszahlung ' + d.number, date: d.date, paymentDate: d.date, gross: b.amount, vatRate: 19, category: 'Commissions', description: b.label, fileId: pid, fileHash: p.hash, fileName: p.file.name, onlPayoutNo: d.number, routingNotice: 'Taxă citită automat din Auszahlung: verifică dacă are TVA 19%.' });
        plan.notes.push('Auszahlung ' + d.number + ': „' + b.label + '” ' + eur(b.amount) + ' adăugat la Cheltuieli (taxă RHD). Verifică TVA-ul.');
      });
      plan.add.filter((r) => r.kind === 'revenue' && d.credits.some((c) => sameNo(c.no, r.number))).forEach((r) => { r.onlPayoutNo = d.number; });
      all.filter((r) => r.kind === 'revenue' && d.credits.some((c) => sameNo(c.no, r.number))).forEach((r) => plan.patch.set(r.id, { ...(plan.patch.get(r.id) || {}), onlPayoutNo: d.number }));
    }
    if (!docs.some((x) => x.d.type === 'invoice') && !payouts.length) plan.notes.push('N-ai ales nicio factură de-a ta (Service provider invoice). Comisionul și asigurarea se leagă de factură când o încarci.');
    // preview of the ledger after import
    const after = all.map((r) => (plan.patch.has(r.id) ? { ...r, ...plan.patch.get(r.id) } : r)).concat(plan.add);
    const der = C.compute(after);
    plan.after = after.map((r) => (der.has(r.id) ? { ...r, ...der.get(r.id) } : r));
    return plan;
  }

  async function commit(plan) {
    for (const [id, f] of plan.files) await putFile(id, f); // files first, so a backup never misses one
    const add = plan.add, patch = plan.patch;
    window.__accSetRecs((prev) => prev.map((r) => (patch.has(r.id) ? { ...r, ...patch.get(r.id) } : r)).concat(add));
    lastSeen = null;
  }

  // ---------- 4. groups = one RHD transfer (same payment date) ----------
  function groups(all) {
    const revs = all.filter((r) => r.kind === 'revenue' && Array.isArray(r.bankParts) && r.bankParts.length);
    const m = new Map();
    revs.forEach((r) => { const k = r.status === 'paid' && r.paymentDate ? r.paymentDate : 'neplatit'; if (!m.has(k)) m.set(k, []); m.get(k).push(r); });
    return [...m.entries()].map(([date, rs]) => {
      rs.sort((a, b) => String(a.number).localeCompare(String(b.number)));
      const t = { gross: 0, bank: 0, revNet: 0, revVat: 0, costNet: 0, costVat: 0 };
      rs.forEach((r) => { const a = amounts(r); t.gross += r.gross; t.bank += r.bankAmount; t.revNet += a.net; t.revVat += a.vat; r.bankParts.forEach((p) => { const n = partNet(p); t.costNet += n; t.costVat += p.amount - n; }); });
      const po = rs.map((r) => r.onlPayout).filter(Boolean), pays = [...new Map(po.map((p) => [p.no, p])).values()];
      return { date, rs, t, vatDue: t.revVat - t.costVat, profit: t.revNet - t.costNet, payouts: pays };
    }).sort((a, b) => b.date.localeCompare(a.date));
  }

  // ---------- 5. PDF for the tax office (one transfer) ----------
  async function imageToJpeg(file) { const bmp = await createImageBitmap(file), c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height; const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0); const b = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.88)); return new Uint8Array(await b.arrayBuffer()); }
  async function makePdf(g, withDocs, say) {
    const { PDFDocument, StandardFonts, rgb } = window.PDFLib, all = recs(), byId = new Map(all.map((r) => [r.id, r]));
    const pdf = await PDFDocument.create(), font = await pdf.embedFont(StandardFonts.Helvetica), bold = await pdf.embedFont(StandardFonts.HelveticaBold);
    const safe = (s) => Array.from(String(s == null ? '' : s).replace(/\s+/g, ' ')).map((c) => { try { font.encodeText(c); return c; } catch (e) { const b = c.normalize('NFD').replace(/[̀-ͯ]/g, ''); try { font.encodeText(b); return b; } catch (x) { return '?'; } } }).join('');
    const W = 595, H = 842, M = 40, ink = rgb(0.12, 0.1, 0.2), red = rgb(0.7, 0.15, 0.1), green = rgb(0.1, 0.45, 0.2); let page, y;
    const add = () => { page = pdf.addPage([W, H]); y = H - 50; };
    const T = (s, x, size, f, right, col) => { const v = safe(s), ff = f || font; page.drawText(v, { x: right ? right - ff.widthOfTextAtSize(v, size || 9.5) : x, y, size: size || 9.5, font: ff, color: col || ink }); };
    const rule = () => page.drawLine({ start: { x: M, y: y + 3 }, end: { x: W - M, y: y + 3 }, thickness: 0.6, color: rgb(0.55, 0.45, 0.8) });
    const room = (n) => { if (y < n) add(); };
    const cut = (s, w, sz) => { s = safe(s); while (s && font.widthOfTextAtSize(s, sz || 9) > w) s = s.slice(0, -1); return s; };
    const wrap = (s, size, max) => { const out = []; let cur = ''; for (const w of safe(s).split(' ')) { const t = cur ? cur + ' ' + w : w; if (font.widthOfTextAtSize(t, size) > max && cur) { out.push(cur); cur = w; } else cur = t; } if (cur) out.push(cur); return out; };
    const para = (s, size) => wrap(s, size || 9.5, W - 2 * M).forEach((ln) => { room(50); T(ln, M, size); y -= (size || 9.5) + 4; });
    const X = { a: M, b: 300, net: 400, vat: 465, gross: W - M };
    add();
    T('Abrechnungsnachweis Onlogist / RHD', M, 19, bold); y -= 20;
    T('Zahlungseingang am ' + dmy(g.date) + (g.payouts.length ? '  (Auszahlung ' + g.payouts.map((p) => p.no).join(', ') + ')' : ''), M, 11, bold); y -= 14;
    T('Maftei Catalin-Petrica | Kaiserstr. 2, 76437 Rastatt | USt-IdNr. DE461004215 | Ist-Besteuerung', M, 8.5); y -= 12;
    T('Erstellt am ' + dmy(new Date().toISOString().slice(0, 10)) + ' mit Accountable', M, 8); y -= 22;
    para('Die RHD Rechnungsstelle AG (Factoring der Plattform Onlogist) hat die abgetretenen Forderungen bezahlt und dabei die Provision der Plattform und die Versicherungspraemie direkt verrechnet. Diese Kosten wurden nicht separat vom Konto bezahlt. Auf dem Konto ist nur der Auszahlungsbetrag eingegangen.', 9);
    y -= 8;
    T('Berechnung je Rechnung', M, 12, bold); y -= 17;
    T('Beleg', X.a, 9, bold); T('Nr.', X.b, 9, bold); T('Netto', 0, 9, bold, X.net); T('USt', 0, 9, bold, X.vat); T('Brutto', 0, 9, bold, X.gross); y -= 5; rule(); y -= 12;
    for (const r of g.rs) {
      const a = amounts(r); room(110);
      T(cut('Ausgangsrechnung an ' + r.name, 222), X.a, 9, bold); T(cut(r.number, 90), X.b, 9, bold); T(num(a.net), 0, 9, font, X.net); T(num(a.vat), 0, 9, font, X.vat); T(num(r.gross), 0, 9, bold, X.gross); y -= 12;
      for (const p of r.bankParts) {
        const n = partNet(p), e = byId.get(p.id) || {};
        const label = p.kind === 'commission' ? '- Provision ONLOGIST GmbH' : p.kind === 'insurance' ? '- Versicherung ERGO (Versicherungsteuer)' : '- Gebuehr RHD Rechnungsstelle AG';
        T(cut(label, 250), X.a + 6, 9); T(cut(p.number || e.number || '', 90), X.b, 9); T(num(-n), 0, 9, font, X.net); T(num(n - p.amount === 0 ? 0 : -(p.amount - n)), 0, 9, font, X.vat); T(num(-p.amount), 0, 9, font, X.gross); y -= 12;
      }
      T('= Auszahlungsanteil', X.a + 6, 9, bold); T(num(r.bankAmount), 0, 9, bold, X.gross, green); y -= 16;
    }
    rule(); y -= 12;
    T('Summe Rechnungen brutto', X.a, 10); T(num(g.t.gross), 0, 10, font, X.gross); y -= 13;
    T('Summe verrechnet (Provision, Versicherung, Gebuehren)', X.a, 10); T(num(-(g.t.gross - g.t.bank)), 0, 10, font, X.gross); y -= 13;
    T('Auf dem Konto eingegangen (berechnet)', X.a, 10.5, bold); T(num(g.t.bank), 0, 10.5, bold, X.gross); y -= 13;
    g.payouts.forEach((p) => { const ok = p.amount === g.t.bank; T('Auszahlung laut RHD-Beleg ' + p.no, X.a, 10); T(num(p.amount) + (g.payouts.length === 1 ? (ok ? '  OK' : '  PRUEFEN') : ''), 0, 10, bold, X.gross, g.payouts.length === 1 ? (ok ? green : red) : ink); y -= 13; });
    y -= 12; room(170);
    T('Umsatzsteuer (Ist-Besteuerung, Zufluss am ' + dmy(g.date) + ')', M, 12, bold); y -= 17;
    const row = (a, v, b) => { T(a, M, 9.5, b ? bold : font); T(num(v), 0, 9.5, b ? bold : font, X.gross); y -= 14; };
    row('Vereinnahmte Umsatzsteuer aus den Ausgangsrechnungen', g.t.revVat); row('Vorsteuer aus Provision / Gebuehren', -g.t.costVat); rule(); y -= 10; row('Zahllast aus diesen Belegen', g.vatDue, true); y -= 10;
    T('Ergebnis', M, 12, bold); y -= 17;
    row('Betriebseinnahmen netto', g.t.revNet); row('Betriebsausgaben netto (Provision, Versicherung, Gebuehren)', -g.t.costNet); rule(); y -= 10; row('Gewinn vor sonstigen Kosten', g.profit, true);
    para('Kontrolle: Gewinn ' + num(g.profit) + ' + Zahllast ' + num(g.vatDue) + ' = ' + num(g.profit + g.vatDue) + ' EUR = Zahlungseingang ' + num(g.t.bank) + ' EUR.', 9);
    y -= 10; room(120); T('Belegverzeichnis', M, 12, bold); y -= 15;
    const files = [], seen = new Set();
    const addDoc = (title, fileId, date) => { if (!fileId || seen.has(fileId)) return; seen.add(fileId); files.push([title, fileId]); room(50); T(cut(title, 330), M, 9); T(dmy(date), 0, 9, font, W - M); y -= 12; };
    g.payouts.forEach((p) => addDoc('Auszahlungsbeleg RHD ' + p.no, p.fileId, p.date));
    g.rs.forEach((r) => { addDoc('Ausgangsrechnung ' + r.number + ' (' + r.name + ')', r.fileId, r.date); r.bankParts.forEach((p) => { const e = byId.get(p.id); if (e) addDoc((p.kind === 'commission' ? 'Provisionsrechnung ' : p.kind === 'insurance' ? 'Versicherung ' : 'RHD ') + (e.number || ''), e.fileId, e.date); }); });
    y -= 10; para('Automatisch erstellte Aufstellung. Massgeblich sind die Originalbelege' + (withDocs ? ' (als Anlagen beigefuegt).' : '.'), 8);
    if (withDocs) {
      let n = 0;
      for (const [title, id] of files) {
        say && say('Adaug documentele ' + ++n + ' / ' + files.length);
        const f = await getFile(id); if (!f) continue;
        const sep = pdf.addPage([W, H]); sep.drawText('Anlage ' + n, { x: M, y: 760, size: 22, font: bold, color: ink }); sep.drawText(safe(title).slice(0, 80), { x: M, y: 732, size: 12, font, color: ink });
        try {
          if (f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '')) { const src = await PDFDocument.load(await f.arrayBuffer(), { ignoreEncryption: true }); (await pdf.copyPages(src, src.getPageIndices())).forEach((q) => pdf.addPage(q)); }
          else { const img = await pdf.embedJpg(await imageToJpeg(f)), s = Math.min(515 / img.width, 760 / img.height, 1), pg = pdf.addPage([W, H]); pg.drawImage(img, { x: M, y: 800 - img.height * s, width: img.width * s, height: img.height * s }); }
        } catch (e) { sep.drawText('Datei konnte nicht eingebettet werden.', { x: M, y: 700, size: 10, font, color: red }); }
      }
    }
    pdf.getPages().forEach((pg, i, a) => { pg.drawText((i + 1) + ' / ' + a.length, { x: W - M - 20, y: 22, size: 8, font, color: ink }); });
    return pdf.save();
  }

  // ---------- 6. the screen ----------
  let root = null, state = { busy: '', msg: '', plan: null, open: {} };
  function paint() { if (root && document.body.contains(root)) render(); }
  function open() {
    if (document.getElementById('tx-onl')) return;
    root = el('div', 'position:fixed;inset:0;z-index:99998;background:#f7f5fb;color:#241b33;overflow:auto;padding:16px 16px 100px;font-family:inherit;padding-top:max(16px,env(safe-area-inset-top))');
    root.id = 'tx-onl'; document.body.appendChild(root); state = { busy: '', msg: '', plan: null, open: {} }; render(); migrate();
  }
  const say = (m) => { state.busy = m; render(); };
  function line(label, amount, sub, opt) {
    opt = opt || {};
    const r = el('div', 'padding:7px 0;border-bottom:1px solid #eee9f6');
    const top = el('div', 'display:flex;justify-content:space-between;gap:10px;font-size:14.5px' + (opt.bold ? ';font-weight:700' : ''));
    top.append(el('span', '', label), el('span', 'font-weight:600;white-space:nowrap' + (opt.color ? ';color:' + opt.color : ''), amount)); r.appendChild(top);
    if (sub) r.appendChild(el('div', 'font-size:12.5px;margin-top:2px;color:' + (opt.bad ? '#b3261e' : '#5c5270'), sub));
    return r;
  }
  function invoiceBlock(r, byId) {
    const box = el('div', 'margin:8px 0 4px'), a = amounts(r);
    box.appendChild(line('Factura ' + r.number + ' · ' + r.name, eur(r.gross), 'net ' + eur(a.net) + ' + TVA ' + eur(a.vat) + ' · din ' + dmy(r.date)));
    (r.bankParts || []).forEach((p) => {
      const e = byId.get(p.id) || {}, n = partNet(p), mis = e.onlPdf && e.onlPdf.gross != null && Math.abs(e.gross) !== e.onlPdf.gross;
      const sub = p.kind === 'insurance' ? 'fără TVA (Versicherungssteuer, nu se recuperează)' : 'net ' + eur(n) + ' + TVA ' + eur(p.amount - n) + ' (TVA se recuperează)';
      box.appendChild(line('− ' + partName[p.kind] + ' ' + (p.number || e.number || ''), eur(p.amount), (p.approx ? '≈ împărțit egal între curse · ' : '') + sub + (mis ? ' · ⚠ în Cheltuieli e ' + eur(Math.abs(e.gross)) + ', pe PDF ' + eur(e.onlPdf.gross) : ''), { bad: !!(mis || p.approx) }));
    });
    box.appendChild(line('= Intrat în cont', eur(r.bankAmount), '', { bold: true, color: '#1b6e34' }));
    return box;
  }
  function groupCard(g, byId) {
    const c = el('details', 'background:#fff;border-radius:16px;margin-bottom:10px;border:1px solid #e6e1f0;overflow:hidden');
    c.open = !!state.open[g.date]; c.ontoggle = () => { state.open[g.date] = c.open; };
    const s = el('summary', 'padding:13px 14px;display:flex;justify-content:space-between;align-items:center;gap:10px');
    const l = el('div', ''); l.append(el('div', 'font-size:12.5px;color:#5c5270', (g.date === 'neplatit' ? 'Încă neplătite' : 'Plătit ' + dmy(g.date)) + ' · ' + g.rs.length + (g.rs.length === 1 ? ' factură' : ' facturi')), el('div', 'font-size:12.5px;color:#5c5270', 'brut ' + eur(g.t.gross)));
    const rgt = el('div', 'text-align:right'); rgt.append(el('div', 'font-size:11px;font-weight:700;color:#1b6e34;text-transform:uppercase', 'în cont'), el('div', 'font-size:19px;font-weight:750;color:#1b6e34', eur(g.t.bank)));
    s.append(l, rgt); c.appendChild(s);
    const body = el('div', 'padding:0 14px 14px');
    g.rs.forEach((r) => body.appendChild(invoiceBlock(r, byId)));
    g.payouts.forEach((p) => { const ok = p.amount === g.t.bank; body.appendChild(el('div', 'margin-top:8px;font-size:13.5px;font-weight:700;color:' + (ok || g.payouts.length > 1 ? '#1b6e34' : '#b3261e'), g.payouts.length > 1 ? 'Auszahlung ' + p.no + ': ' + eur(p.amount) : ok ? '✔ Auszahlung ' + p.no + ': ' + eur(p.amount) + ' = calculat. Se potrivește exact.' : '⚠ Auszahlung ' + p.no + ': ' + eur(p.amount) + ' ≠ calculat ' + eur(g.t.bank) + '. Lipsește un document?')); });
    if (!g.payouts.length && g.date !== 'neplatit') body.appendChild(el('div', 'margin-top:6px;font-size:12.5px;color:#5c5270', 'Fără Auszahlung atașat. Compară cu extrasul: în ' + dmy(g.date) + ' ar trebui să vezi ' + eur(g.t.bank) + ' de la RHD.'));
    const t = el('div', 'margin-top:10px;padding:10px;border-radius:12px;background:#f3effb;font-size:13.5px;line-height:1.65');
    t.append(el('div', '', 'TVA colectat: ' + eur(g.t.revVat)), el('div', '', 'TVA recuperat (comision): ' + eur(g.t.costVat)), el('div', 'font-weight:700', 'TVA de plată din aceste documente: ' + eur(g.vatDue)), el('div', '', 'Câștig înainte de alte costuri: ' + eur(g.profit)), el('div', 'font-size:12px;color:#5c5270', 'Control: ' + eur(g.profit) + ' + ' + eur(g.vatDue) + ' = ' + eur(g.profit + g.vatDue) + (g.profit + g.vatDue === g.t.bank ? ' = în cont ✔' : '')));
    body.appendChild(t);
    const row = el('div', 'display:flex;gap:8px;flex-wrap:wrap;margin-top:12px');
    const save = async (withDocs) => {
      try { say(withDocs ? 'Creez dosarul complet…' : 'Creez fișa…'); const b = await makePdf(g, withDocs, say); await window.accSave((withDocs ? 'Dosar_Onlogist_' : 'Fisa_Onlogist_') + g.date + '.pdf', new Blob([b], { type: 'application/pdf' }), 'application/pdf'); state.busy = ''; render(); }
      catch (e) { state.busy = ''; state.msg = 'Nu am putut crea PDF-ul: ' + (e.message || e); render(); }
    };
    row.append(btn('📄 Fișă pentru Finanzamt', 'background:#6d3fd1;color:#fff;border-color:#6d3fd1;font-weight:700', () => save(false)), btn('📚 Dosar cu documentele', 'font-weight:700', () => save(true)));
    body.appendChild(row); c.appendChild(body); return c;
  }
  function planView(plan) {
    const box = el('div', 'background:#fff;border-radius:16px;padding:14px;margin-bottom:14px;border:2px solid #6d3fd1');
    box.appendChild(el('div', 'font-size:17px;font-weight:750;margin-bottom:4px', 'Verifică înainte să pun în contabilitate'));
    const cnt = (t) => plan.docs.filter((x) => x.d.type === t).length;
    box.appendChild(el('div', 'font-size:13px;color:#5c5270;margin-bottom:8px', 'Am citit: ' + cnt('invoice') + ' facturi ale tale, ' + cnt('commission') + ' comisioane, ' + cnt('insurance') + ' asigurări, ' + cnt('payout') + ' Auszahlung.'));
    const byId = new Map(plan.after.map((r) => [r.id, r]));
    const touched = new Set(plan.docs.map((x) => x.rec && x.rec.id).filter(Boolean));
    plan.patch.forEach((v, k) => touched.add(k));
    const revs = plan.after.filter((r) => r.kind === 'revenue' && (touched.has(r.id) || (r.bankParts || []).some((p) => touched.has(p.id))));
    revs.forEach((r) => { const st = plan.add.includes(plan.add.find((a) => a.id === r.id)) ? 'nouă → Încasări' : 'există deja'; box.appendChild(el('div', 'margin-top:8px;font-size:12px;font-weight:700;color:#6d3fd1', 'Factura ' + r.number + ': ' + st + (r.status === 'paid' ? ' · plătită ' + dmy(r.paymentDate) : ' · neplătită (lipsește Auszahlung)'))); if (r.bankParts) box.appendChild(invoiceBlock(r, byId)); else box.appendChild(line('Factura ' + r.number + ' · ' + r.name, eur(r.gross), 'Nu am găsit comisionul/asigurarea ei.', { bad: true })); });
    const lonely = plan.docs.filter((x) => (x.d.type === 'commission' || x.d.type === 'insurance') && x.rec && !(byId.get(x.rec.id) || {}).withheldBy);
    lonely.forEach((x) => box.appendChild(line((x.d.type === 'commission' ? 'Comision ' : 'Asigurare ') + x.d.number + (x.state === 'nou' ? ' (nou → Cheltuieli)' : ' (există deja)'), eur(x.d.gross), 'Factura ta pentru această cursă nu e încă în aplicație, așa că rămâne cheltuială normală până o încarci.', { bad: true })));
    plan.payouts.forEach((p) => { const sum = plan.after.filter((r) => r.kind === 'revenue' && p.credits.some((c) => sameNo(c.no, r.number))).reduce((a, r) => a + (Number.isFinite(r.bankAmount) ? r.bankAmount : r.gross), 0); const ok = sum === p.payout; box.appendChild(el('div', 'margin-top:10px;font-size:14px;font-weight:700;color:' + (ok ? '#1b6e34' : '#b3261e'), (ok ? '✔ ' : '⚠ ') + 'Auszahlung ' + p.number + ' din ' + dmy(p.date) + ': ' + eur(p.payout) + (ok ? ' = calculat. Se potrivește exact.' : ' ≠ calculat ' + eur(sum) + '.'))); });
    if (plan.unknown.length) box.appendChild(el('div', 'margin-top:10px;font-size:13px;color:#b3261e;white-space:pre-wrap', 'Nu sunt documente Onlogist (încarcă-le normal cu +):\n' + plan.unknown.join('\n')));
    if (plan.notes.length) box.appendChild(el('div', 'margin-top:10px;font-size:13px;color:#8a5a00;background:#fff6e0;border-radius:10px;padding:8px;white-space:pre-wrap', plan.notes.join('\n')));
    const nNew = plan.add.length, nUpd = plan.patch.size;
    const row = el('div', 'display:flex;gap:8px;flex-wrap:wrap;margin-top:12px');
    if (nNew || nUpd) row.appendChild(btn('✔ Pune în contabilitate (' + nNew + ' noi' + (nUpd ? ', ' + nUpd + ' actualizate' : '') + ')', 'background:#1b6e34;color:#fff;border-color:#1b6e34;font-weight:700;flex:1', async () => { try { say('Salvez…'); await commit(plan); state.plan = null; state.busy = ''; state.msg = '✔ Gata: ' + nNew + ' documente noi' + (nUpd ? ', ' + nUpd + ' actualizate' : '') + '.'; setTimeout(render, 900); render(); } catch (e) { state.busy = ''; state.msg = 'Nu am putut salva: ' + (e.message || e); render(); } }));
    else row.appendChild(el('div', 'font-size:13.5px;color:#5c5270', 'Totul e deja în aplicație, nu am nimic nou de pus.'));
    row.appendChild(btn('Anulează', '', () => { state.plan = null; render(); }));
    box.appendChild(row); return box;
  }
  function checks(all) {
    const out = [];
    all.forEach((r) => {
      const p = r.onlPdf; if (!p) return;
      if (p.gross != null && Math.abs(r.gross) !== p.gross) out.push({ r, text: (r.kind === 'revenue' ? 'Factura ' : '') + (r.number || p.number) + ': în aplicație ' + eur(Math.abs(r.gross)) + ', pe PDF ' + eur(p.gross), fix: { gross: r.gross < 0 ? -p.gross : p.gross } });
    });
    return out;
  }
  function render() {
    if (!root) return;
    const sc = root.scrollTop, all = recs(), byId = new Map(all.map((r) => [r.id, r]));
    root.textContent = '';
    const top = el('div', 'display:flex;justify-content:space-between;align-items:center;margin-bottom:6px');
    top.append(el('h2', 'margin:0;font-size:22px', '🚗 Curse Onlogist'), btn('Închide', '', () => { root.remove(); root = null; })); root.appendChild(top);
    root.appendChild(el('p', 'margin:0 0 12px;font-size:13px;color:#5c5270', 'Alege toate PDF-urile cursei odată (factura ta, comision, asigurare, Factoring/Auszahlung), chiar și de la mai multe curse. Le citesc aici pe telefon, fără AI, și le pun singur la Încasări și Cheltuieli.'));
    const inp = el('input'); inp.type = 'file'; inp.accept = 'application/pdf,.pdf'; inp.multiple = true; inp.style.display = 'none'; inp.id = 'tx-onl-file';
    inp.onchange = async () => { const f = [...inp.files]; inp.value = ''; if (!f.length) return; try { state.msg = ''; const p = await buildPlan(f, say); state.plan = p; } catch (e) { state.msg = 'Eroare la citire: ' + (e.message || e); } state.busy = ''; render(); root.scrollTop = 0; };
    root.append(inp, btn('＋ Încarcă documentele cursei (toate odată)', 'width:100%;padding:16px;background:#6d3fd1;color:#fff;border-color:#6d3fd1;font-weight:700;font-size:16px;margin-bottom:12px', () => inp.click()));
    if (state.busy) root.appendChild(el('div', 'padding:10px;border-radius:12px;background:#f3effb;margin-bottom:10px;font-size:14px', state.busy));
    if (state.msg) root.appendChild(el('div', 'padding:10px;border-radius:12px;margin-bottom:10px;font-size:14px;white-space:pre-wrap;background:' + (/^✔/.test(state.msg) ? '#e7f5ec;color:#1b6e34' : '#fdecea;color:#b3261e'), state.msg));
    if (migr.running) root.appendChild(el('div', 'padding:10px;border-radius:12px;background:#fff6e0;margin-bottom:10px;font-size:13px', 'Citesc o singură dată documentele Onlogist deja încărcate (' + migr.done + ' / ' + migr.total + '), ca să calculez exact ce a intrat în cont…'));
    if (state.plan) { root.appendChild(planView(state.plan)); root.scrollTop = sc; return; }
    const gs = groups(all), year = String(new Date().getFullYear());
    if (!gs.length) { root.appendChild(el('p', 'color:#5c5270;font-size:14px', migr.running ? 'Aștept să termin de citit documentele…' : 'Nicio cursă Onlogist cu comision sau asigurare legate încă.')); root.scrollTop = sc; return; }
    const tot = gs.reduce((a, g) => ({ gross: a.gross + g.t.gross, bank: a.bank + g.t.bank, vat: a.vat + g.vatDue }), { gross: 0, bank: 0, vat: 0 });
    const sum = el('div', 'background:#fff;border-radius:16px;padding:14px;margin-bottom:12px;border:1px solid #e6e1f0;font-size:14px;line-height:1.7');
    sum.append(el('div', 'font-weight:700', 'Toate cursele Onlogist (' + gs.reduce((a, g) => a + g.rs.length, 0) + ' facturi)'), el('div', '', 'Brut facturat: ' + eur(tot.gross)), el('div', '', 'Reținut de RHD (comision, asigurare, taxe): ' + eur(tot.gross - tot.bank)), el('div', 'font-weight:750;color:#1b6e34;font-size:16px', 'Intrat în cont: ' + eur(tot.bank)), el('div', '', 'TVA de plată din ele: ' + eur(tot.vat)));
    root.appendChild(sum);
    const ck = checks(all);
    if (ck.length) {
      const w = el('div', 'background:#fff6e0;border-radius:16px;padding:12px;margin-bottom:12px;font-size:13.5px');
      w.appendChild(el('div', 'font-weight:700;margin-bottom:4px', '⚠ Sume diferite față de PDF (' + ck.length + ')'));
      ck.forEach((c) => { const r = el('div', 'display:flex;justify-content:space-between;align-items:center;gap:8px;padding:5px 0;border-top:1px solid #f1e3bb'); r.append(el('span', '', c.text), btn('Corectează', 'padding:6px 10px;font-size:13px', () => { apply(new Map([[c.r.id, c.fix]])); setTimeout(render, 900); })); w.appendChild(r); });
      root.appendChild(w);
    }
    let lastM = '';
    gs.forEach((g) => {
      const m = g.date === 'neplatit' ? 'Neplătite' : MON[Number(g.date.slice(5, 7)) - 1] + ' ' + g.date.slice(0, 4);
      if (m !== lastM) { lastM = m; const ms = gs.filter((x) => (x.date === 'neplatit' ? 'Neplătite' : MON[Number(x.date.slice(5, 7)) - 1] + ' ' + x.date.slice(0, 4)) === m); const h = el('div', 'display:flex;justify-content:space-between;margin:16px 2px 8px;font-weight:700;font-size:15px;text-transform:capitalize'); h.append(el('span', '', m), el('span', 'color:#1b6e34', eur(ms.reduce((a, x) => a + x.t.bank, 0)))); root.appendChild(h); }
      root.appendChild(groupCard(g, byId));
    });
    void year; root.scrollTop = sc;
  }
  window.accOnlogist = open;
  window.__onlTest = { buildPlan, groups, makePdf, commit };

  // menu entry, next to the other add-ons
  new MutationObserver(() => {
    const m = document.querySelector('.menu-list');
    if (m && !m.querySelector('.tx-onl-entry')) {
      const b = el('button', '', '🚗 Curse Onlogist'); b.className = 'tx-onl-entry'; b.type = 'button'; b.onclick = open;
      const n = m.querySelector('.tx-notes-entry'), prof = m.querySelector('.menu-profile');
      m.insertBefore(b, n ? n.nextSibling : prof ? prof.nextSibling : m.firstChild);
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
