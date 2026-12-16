// Onlogist logic for Accountable: reads the 4 Onlogist PDFs locally (no AI, no cost)
// and works out what really reached the bank. Pure functions, used by onlogist.js.
(function (root) {
  'use strict';
  const AMT = '(-?\\d{1,3}(?:\\.\\d{3})*,\\d{2}|-?\\d+,\\d{2})';
  const toC = (s) => Math.round(parseFloat(String(s).replace(/\./g, '').replace(',', '.')) * 100);
  const iso = (d) => { const m = /(\d{2})\.(\d{2})\.(\d{4})/.exec(d || ''); return m ? m[3] + '-' + m[2] + '-' + m[1] : ''; };
  const lastAmt = (re, txt) => { let m, out = null; const g = new RegExp(re.source, 'gm'); while ((m = g.exec(txt))) out = m; return out; };

  // ---------- text from a PDF, one entry per visual line, left to right ----------
  async function pdfLines(lib, data) {
    const doc = await lib.getDocument({ data, isEvalSupported: false }).promise, out = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const tc = await (await doc.getPage(p)).getTextContent(), rows = [];
      for (const it of tc.items) {
        if (!it.str || !it.str.trim()) continue;
        const y = Math.round(it.transform[5] / 3);
        let r = rows.find((q) => Math.abs(q.y - y) <= 1);
        if (!r) { r = { y, items: [] }; rows.push(r); }
        r.items.push([it.transform[4], it.str]);
      }
      rows.sort((a, b) => b.y - a.y).forEach((r) => { r.items.sort((a, b) => a[0] - b[0]); out.push(r.items.map((i) => i[1]).join(' ').replace(/\s+/g, ' ').trim()); });
    }
    try { doc.destroy(); } catch (e) { /* ignore */ }
    return out;
  }

  // ---------- which of the 4 documents is it ----------
  function classify(lines) {
    const t = lines.join('\n');
    if (/A ?U ?S ?Z ?A ?H ?L ?U ?N ?G/.test(t) && new RegExp('Auszahlung\\s+EUR\\s+' + AMT).test(t)) return 'payout';
    if (/Provision/.test(t) && /\b[A-Z]\d{2}-\d{3,}/.test(t) && /Fahrt-Preis|Provisionsforderung/.test(t)) return 'commission';
    if (/\bVS-\d{2}-\d+/.test(t) && /(Gesamtbeitrag|Versicherungsbest|Rechnungs.bersicht)/.test(t)) return 'insurance';
    if (/Gesamt inkl\. ?USt\./.test(t) && /Rechnungsnummer/.test(t) && !/Provision/.test(t)) return 'invoice';
    return '';
  }

  // ---------- commission invoice (ONLOGIST GmbH, V26-...) ----------
  function parseCommission(lines) {
    const t = lines.join('\n');
    const hl = lines.find((l) => /^[A-Z]\d{2}-\d{3,}\s+\d{2}\.\d{2}\.\d{4}$/.test(l)) || '';
    const no = (/^([A-Z]\d{2}-\d{3,})/.exec(hl) || /\b(V\d{2}-\d{3,})\b/.exec(t) || [])[1] || '';
    const date = iso(hl) || iso((lines.find((l) => l.includes(no) && /\d{2}\.\d{2}\.\d{4}/.test(l)) || ''));
    const net = lastAmt(new RegExp('Gesamt \\(Netto\\)\\s+' + AMT), t), vat = lastAmt(new RegExp('zzgl\\.\\s*19\\s*%\\s*USt\\.\\s+' + AMT), t);
    const gross = lastAmt(new RegExp('(?:^|\\s)Gesamt\\s+' + AMT + '\\s*€?\\s*$'), t);
    const rows = [];
    const rowRe = new RegExp('^(\\d{1,3})\\s+(.*?)\\s+' + AMT + '\\s*€\\s*(?:(\\S+)\\s+)?' + AMT + '\\s*€\\s*$');
    lines.forEach((l, i) => {
      const m = rowRe.exec(l);
      if (!m || /Gesamt|Zwischensumme|Betrag/.test(l)) return;
      let desc = m[2]; for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) { if (rowRe.test(lines[j]) || /Gesamt|Zwischensumme|Rabatt/.test(lines[j])) break; desc += ' ' + lines[j]; }
      const trip = (/#\s*(\d{5,9})/.exec(desc) || [])[1] || '';
      const d = (/(\d{2}\.\d{2}\.\d{4})/.exec(desc) || [])[1] || '';
      rows.push({ trip, inv: (m[4] || '').trim(), price: toC(m[3]), net: toC(m[5]), date: iso(d), desc: desc.replace(/\s+/g, ' ').trim() });
    });
    // "Abzüglich Rabatt": a refunded commission. Take it off the row it matches, else spread it.
    const rab = lastAmt(new RegExp('Rabatt\\s+' + AMT), t);
    if (rab && rows.length) {
      let left = Math.abs(toC(rab[1]));
      const hit = rows.find((x) => x.net === left);
      if (hit) { hit.net = 0; left = 0; }
      else { const tot = rows.reduce((a, x) => a + x.net, 0) || 1, cut = left; rows.forEach((x, i) => { const c = i === rows.length - 1 ? left : Math.round(cut * x.net / tot); x.net -= c; left -= c; }); }
    }
    const r = { type: 'commission', number: no, date, net: net ? toC(net[1]) : null, vat: vat ? toC(vat[1]) : null, gross: gross ? toC(gross[1]) : null, rows };
    if (r.gross == null && r.net != null && r.vat != null) r.gross = r.net + r.vat;
    // gross per trip, rounded so the rows add up to the invoice total exactly
    let g = rows.map((x) => Math.round(x.net * 1.19));
    const diff = (r.gross || 0) - g.reduce((a, b) => a + b, 0);
    if (g.length && Math.abs(diff) <= g.length * 2) { const k = g.indexOf(Math.max(...g)); g[k] += diff; }
    rows.forEach((x, i) => { x.gross = g[i]; });
    r.ok = !!(r.number && r.date && r.gross && rows.length && rows.reduce((a, x) => a + x.gross, 0) === r.gross);
    return r;
  }

  // ---------- insurance (ERGO via GGW, VS-26-...) ----------
  function parseInsurance(lines) {
    const t = lines.join('\n');
    const no = (/\b(VS-\d{2}-\d+)\b/.exec(t) || [])[1] || '';
    const dl = lines.find((l) => l.includes(no) && /\d{2}\.\d{2}\.\d{4}/.test(l)) || '';
    const date = iso(dl) || iso((/Datum[^\d]*(\d{2}\.\d{2}\.\d{4})/.exec(t) || [])[1]);
    const tot = new RegExp('Gesamtbeitrag\\s+' + AMT).exec(t);
    const rows = [];
    const rowRe = new RegExp('^(\\d{6,9})\\s+(\\d{2}\\.\\d{2}\\.\\d{4})\\s+(.*?)\\s+' + AMT + '\\s*€\\s*$');
    const seen = new Set();
    lines.forEach((l, i) => {
      const m = rowRe.exec(l);
      if (!m || seen.has(m[1])) return; seen.add(m[1]);
      let desc = m[3]; if (lines[i + 1] && !rowRe.test(lines[i + 1]) && !/Gesamtbeitrag/.test(lines[i + 1])) desc += ' ' + lines[i + 1];
      rows.push({ trip: m[1], gross: toC(m[4]), date: iso(m[2]), desc: (m[2] + ' ' + desc).replace(/GBH-ONL-\S*/g, '').replace(/\s+/g, ' ').trim() });
    });
    const r = { type: 'insurance', number: no, date, gross: tot ? toC(tot[1]) : null, rows };
    if (r.gross == null && rows.length) r.gross = rows.reduce((a, x) => a + x.gross, 0);
    r.ok = !!(r.number && r.date && r.gross && rows.length && rows.reduce((a, x) => a + x.gross, 0) === r.gross);
    return r;
  }

  // ---------- your own invoice (Service provider invoice) ----------
  function parseInvoice(lines) {
    const t = lines.join('\n');
    const hi = lines.findIndex((l) => /^Rechnungsnummer\b/.test(l));
    let number = '', date = '';
    for (let i = Math.max(0, hi); i < Math.min(lines.length, hi + 4); i++) { const m = /^([A-Za-z0-9][A-Za-z0-9\-\/_.]*)\s+(\d{2}\.\d{2}\.\d{4})$/.exec(lines[i]); if (m) { number = m[1]; date = iso(m[2]); break; } }
    // recipient = first line of the address block just before "Rechnungsnummer"
    let name = '';
    const head = lines.slice(0, hi > 0 ? hi : 25), own = /Maftei|Kaiserstr|76437|Rastatt|Gesch.ftsf|Steuernr|VAT ID|^Deutschland$/i;
    for (let k = head.length - 1; k >= 0; k--) {
      if (/^\d{5}\s+\S/.test(head[k]) && !own.test(head[k])) {
        const c = [head[k - 2], head[k - 1]].filter(Boolean).filter((x) => !own.test(x));
        name = c.length === 2 && /\d/.test(c[1]) ? c[0] : c[c.length - 1] || ''; break;
      }
    }
    const net = lastAmt(new RegExp('Gesamt \\(Netto\\)\\s+' + AMT), t), gross = lastAmt(new RegExp('Gesamt inkl\\. ?USt\\.\\s+' + AMT), t);
    let vat = 0, vm; const vre = new RegExp('zzgl\\.\\s*(\\d{1,2})\\s*%\\s*USt\\.(?:\\s+[A-Za-zÄÖÜäöüß]+)?\\s+' + AMT, 'g'); const rates = {};
    while ((vm = vre.exec(t))) { vat += toC(vm[2]); rates[vm[1]] = 1; }
    // positions: any line that ends with "19 % 70,00 €"
    const items = [], ire = new RegExp('^(.*?)\\s*(\\d{1,2})\\s*%\\s+' + AMT + '\\s*€\\s*$');
    lines.forEach((l, i) => {
      const m = ire.exec(l); if (!m || /USt\.|Gesamt|Zwischensumme/.test(l)) return;
      let d = m[1].replace(/^\d{1,3}\s+/, ''); for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) { if (ire.test(lines[j]) || /Gesamt|Zwischensumme|^\d{1,3}\s+\d{2}\.\d{2}/.test(lines[j]) || /^Kostenstelle/.test(lines[j])) break; d += ' ' + lines[j]; }
      const rate = Number(m[2]), n = toC(m[3]);
      items.push({ description: d.replace(/\s+/g, ' ').trim(), net: n, vatRate: rate, gross: Math.round(n * (1 + rate / 100)) });
    });
    const r = { type: 'invoice', number, date, name: name.trim(), net: net ? toC(net[1]) : null, vat, gross: gross ? toC(gross[1]) : null, items };
    const dg = (r.gross || 0) - items.reduce((a, x) => a + x.gross, 0);
    if (items.length && Math.abs(dg) <= items.length * 2) { const k = items.reduce((b, x, i) => (x.gross > items[b].gross ? i : b), 0); items[k].gross += dg; }
    r.trips = [...new Set((t.match(/Fahrt\s*#\s*(\d{5,9})/g) || []).map((x) => x.replace(/\D/g, '')))];
    r.plate = ((/Kennzeichen:\s*([A-ZÄÖÜ]{1,3}-[A-Z]{1,2}\s?\d{1,4})/.exec(t) || [])[1] || '').trim();
    r.km = (/\((\d{1,4}) ?km\)/.exec(t) || [])[1] || '';
    r.route = ((/Fahrt\s*#\d+[^)]*\):\s*(.*?)\s*\(\d{1,4} ?km\)/.exec(lines.join(' ')) || [])[1] || '').replace(/\d{1,2}\s*%\s*[\d.,]+\s*€/g, '').replace(/\s*\(Buyback\)/, '').replace(/\s+/g, ' ').trim();
    r.vatRate = Object.keys(rates).length === 1 ? Number(Object.keys(rates)[0]) : 19;
    r.ok = !!(r.number && r.date && r.gross && r.net != null && r.net + r.vat === r.gross && items.length && items.reduce((a, x) => a + x.gross, 0) === r.gross);
    return r;
  }

  // ---------- RHD Auszahlung ----------
  function parsePayout(lines) {
    const txt = lines.join('\n');
    const mPay = new RegExp('Auszahlung\\s+EUR\\s+' + AMT).exec(txt);
    const mDate = /Datum:\s*(\d{2}\.\d{2}\.\d{4})/.exec(txt) || /(\d{2}\.\d{2}\.\d{4})\s+Auszahlung\s+EUR/.exec(txt);
    if (!mPay || !mDate) return null;
    const mNo = /Auszahlung:\s*(\d+\s*\/\s*\d{4})/.exec(txt);
    const credits = [], debits = [], endAmt = new RegExp(AMT + '\\s*$');
    let started = false;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/Abrechnungsvorg/i.test(l)) { started = true; continue; }
      if (!started) continue;
      if (/^\d{2}\.\d{2}\.\d{4}\s+Auszahlung\s+EUR/.test(l)) break;
      let m = new RegExp('^\\d{8,}\\s*\\(([^)]+)\\)\\s.*?' + AMT + '\\s*$').exec(l);
      if (m) { credits.push({ no: m[1].trim(), amount: toC(m[2]) }); continue; }
      m = /^\d{2}\.\d{2}\.\d{4}\s+Verrechnung\s+(\S+)\s+(\S+)/.exec(l);
      if (m) {
        let a = l.match(endAmt);
        for (let j = i + 1; !a && j < Math.min(lines.length, i + 4); j++) { if (/^\d{2}\.\d{2}\.\d{4}/.test(lines[j])) break; if (new RegExp('^' + AMT + '$').test(lines[j])) a = lines[j].match(endAmt); }
        if (a) debits.push({ type: /provision/i.test(m[1]) ? 'commission' : /versicher/i.test(m[1]) ? 'insurance' : 'other', label: m[1], ref: m[2], amount: toC(a[1]) });
        continue;
      }
      m = new RegExp('^\\d{2}\\.\\d{2}\\.\\d{4}\\s+(.+?)\\s+' + AMT + '\\s*$').exec(l);
      if (m && !/Zwischensumme|Rechnungsausgang|Auszahlung|gem.ß/i.test(l)) debits.push({ type: 'other', label: m[1], ref: '', amount: toC(m[2]) });
    }
    const payout = toC(mPay[1]), calc = credits.reduce((s, c) => s + c.amount, 0) - debits.reduce((s, d) => s + d.amount, 0);
    return { type: 'payout', number: mNo ? mNo[1].replace(/\s/g, '') : '', date: iso(mDate[1]), payout, credits, debits, calc, ok: calc === payout && credits.length > 0 };
  }

  function parse(lines) {
    const type = classify(lines);
    if (type === 'payout') return parsePayout(lines) || { type: '', reason: 'Auszahlung necitibil' };
    if (type === 'commission') return parseCommission(lines);
    if (type === 'insurance') return parseInsurance(lines);
    if (type === 'invoice') return parseInvoice(lines);
    return { type: '' };
  }

  // ---------- links in the ledger: which commission / insurance belongs to which invoice ----------
  const normNo = (s) => { s = String(s == null ? '' : s).replace(/\s+/g, '').toUpperCase(); return /^\d+$/.test(s) ? String(Number(s)) : s; };
  const tripsOf = (r) => {
    const t = [r.tripId, r.description, r.notes, ...(Array.isArray(r.items) ? r.items.map((i) => i.description) : [])].join(' ');
    const extra = Array.isArray(r.onlTrips) ? r.onlTrips : [];
    const s = new Set((t.match(/(?:Fahrt\s*#\s*|Auftragsnr\.?\s*)(\d{5,9})/g) || []).map((x) => x.replace(/\D/g, '')));
    if (/^\d{5,9}$/.test(String(r.tripId || ''))) s.add(String(r.tripId)); extra.forEach((x) => s.add(String(x)));
    return s;
  };
  const isCommission = (r) => r.kind === 'expense' && (r.documentType === 'backendInvoice' || /^[A-Z]\d{2}-\d+/i.test(r.number || '')) && /onlogist/i.test(r.name || '');
  const isInsurance = (r) => r.kind === 'expense' && r.taxTreatment === 'insurance' && (/^VS-\d{2}-/i.test(r.number || '') || /ERGO|GGW/i.test(r.name || ''));
  const isFee = (r) => r.kind === 'expense' && r.onlPayoutNo && r.documentType === 'factoringInvoice';

  // Returns Map(recordId -> patch) with the derived fields: bankAmount / bankParts on invoices,
  // withheldBy / withheldFor on the expenses. Nothing else is ever changed.
  function compute(records) {
    const revs = records.filter((r) => r.kind === 'revenue' && r.status !== 'draft');
    const byNo = new Map(), byTrip = new Map();
    revs.forEach((r) => { const k = normNo(r.number); if (k) { if (!byNo.has(k)) byNo.set(k, []); byNo.get(k).push(r); } tripsOf(r).forEach((t) => { if (!byTrip.has(t)) byTrip.set(t, []); byTrip.get(t).push(r); }); });
    const parts = new Map(), held = new Map();
    const add = (rev, e, kind, amount, approx) => { if (!parts.has(rev.id)) parts.set(rev.id, []); parts.get(rev.id).push({ id: e.id, kind, number: e.number || '', amount, ...(approx ? { approx: true } : {}) }); if (!held.has(e.id)) held.set(e.id, new Set()); held.get(e.id).add(rev.id); };
    const pick = (inv, trip) => {
      const a = inv ? byNo.get(normNo(inv)) || [] : [];
      if (a.length === 1) return a[0];
      if (a.length > 1) return a.find((r) => trip && tripsOf(r).has(trip)) || null;
      const b = trip ? byTrip.get(trip) || [] : [];
      return b.length === 1 ? b[0] : null;
    };
    for (const e of records) {
      const kind = isCommission(e) ? 'commission' : isInsurance(e) ? 'insurance' : isFee(e) ? 'fee' : '';
      if (!kind) continue;
      const gross = Math.abs(Math.round(Number(e.gross) || 0));
      if (kind === 'fee') {
        const rs = revs.filter((r) => r.onlPayoutNo === e.onlPayoutNo); const tot = rs.reduce((a, r) => a + r.gross, 0);
        let left = gross; rs.forEach((r, i) => { const a = i === rs.length - 1 ? left : Math.round(gross * r.gross / (tot || 1)); left -= a; add(r, e, 'fee', a); });
        continue;
      }
      let rows = Array.isArray(e.onlRows) && e.onlRows.length ? e.onlRows.filter((x) => x.gross) : null, approx = false;
      if (rows && !rows.length) continue;
      if (!rows) { const ts = [...tripsOf(e)]; if (ts.length === 1) rows = [{ trip: ts[0], gross }]; else if (ts.length > 1) { approx = true; let left = gross; rows = ts.map((t, i) => { const a = i === ts.length - 1 ? left : Math.round(gross / ts.length); left -= a; return { trip: t, gross: a }; }); } }
      let done = false;
      if (rows) {
        const hits = rows.map((x) => pick(x.inv, x.trip));
        if (hits.every(Boolean)) { rows.forEach((x, i) => add(hits[i], e, kind, x.gross, approx)); done = true; }
        else if (hits.some(Boolean)) { // partly matched: book what matches, the rest stays a normal expense
          rows.forEach((x, i) => hits[i] && add(hits[i], e, kind, x.gross, approx)); done = true;
        }
      }
      if (!done && e.paymentRevenueId) { const r = revs.find((x) => x.id === e.paymentRevenueId); if (r) add(r, e, kind, gross, false); }
    }
    const out = new Map();
    const same = (a, b) => JSON.stringify(a == null ? null : a) === JSON.stringify(b == null ? null : b);
    for (const r of revs) {
      const p = parts.get(r.id) || null, bank = p ? r.gross - p.reduce((a, x) => a + x.amount, 0) : undefined;
      if (!same(r.bankAmount, bank) || !same(r.bankParts, p)) out.set(r.id, { bankAmount: bank, bankParts: p || undefined });
    }
    for (const e of records) {
      if (e.kind !== 'expense') continue;
      const h = held.get(e.id), w = h ? 'RHD' : undefined, f = h ? [...h] : undefined;
      if (!same(e.withheldBy, w) || !same(e.withheldFor, f)) out.set(e.id, { ...(out.get(e.id) || {}), withheldBy: w, withheldFor: f });
    }
    return out;
  }

  const api = { pdfLines, classify, parse, parseCommission, parseInsurance, parseInvoice, parsePayout, compute, normNo, tripsOf, isCommission, isInsurance, toC, iso };
  root.OnlCore = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
