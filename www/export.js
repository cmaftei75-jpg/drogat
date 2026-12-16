(function () {
  'use strict';
  const L = {
    ro: { exp: 'Cheltuieli', rev: 'Venituri', open: 'Neplatite', bank: 'Extrase_banca', all: 'Tot anul', q: 'Trimestrul ', report: 'Raport', cols: ['Document', 'Plata', 'Partener / numar', 'Brut', 'Net', 'TVA'], total: 'Total', count: 'inregistrari', nofile: 'fara fisier atasat', note: 'Sume calculate din documentele listate. Cifrele pentru declaratie sunt cele din ecranul Taxe.', basisP: 'Grupare dupa data platii', basisD: 'Grupare dupa data documentului', vatE: 'TVA deductibila', vatR: 'TVA colectata', none: 'Niciun document in aceasta perioada.' },
    de: { exp: 'Ausgaben', rev: 'Einnahmen', open: 'Unbezahlt', bank: 'Kontoauszuege', all: 'Ganzes Jahr', q: 'Quartal ', report: 'Bericht', cols: ['Belegdatum', 'Zahlung', 'Geschäftspartner / Nr.', 'Brutto', 'Netto', 'USt.'], total: 'Summe', count: 'Einträge', nofile: 'ohne Datei', note: 'Summen aus den aufgeführten Belegen. Für die Erklärung gelten die Werte der Steueransicht.', basisP: 'Zuordnung nach Zahlungsdatum', basisD: 'Zuordnung nach Belegdatum', vatE: 'Vorsteuer', vatR: 'Umsatzsteuer', none: 'Keine Belege in diesem Zeitraum.' }
  };
  const db = () => new Promise((ok, no) => { const r = indexedDB.open('accountable-ledger', 1); r.onupgradeneeded = () => { r.result.createObjectStore('state'); r.result.createObjectStore('files'); }; r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  const get = async (store, key) => { const d = await db(); return new Promise((ok, no) => { const q = d.transaction(store).objectStore(store).get(key); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); }); };
  const clean = (s, n) => String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n || 60);
  const money = (c) => (c / 100).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const isDate = (d) => /^\d{4}-\d{2}-\d{2}/.test(d || '');

  // Which date puts a record into a quarter. Unpaid records (payment basis) go to a separate folder by document date.
  function pick(records, o) {
    const out = [];
    for (const r of records) {
      if (!['expense', 'revenue'].includes(r.kind) || r.status === 'draft') continue;
      if (o.section !== 'all' && r.kind !== o.section) continue;
      const paid = r.status === 'paid';
      const open = o.basis === 'payment' && !paid;
      const day = o.basis === 'payment' && paid && isDate(r.paymentDate) ? r.paymentDate : r.date;
      if (!isDate(day) || day.slice(0, 4) !== String(o.year)) continue;
      if (o.quarter && Math.ceil(Number(day.slice(5, 7)) / 3) !== o.quarter) continue;
      out.push({ r, day: day.slice(0, 10), open });
    }
    return out.sort((a, b) => a.day.localeCompare(b.day));
  }
  function amounts(r) {
    const k = window.accAmounts(r);
    return { gross: k.gross, net: k.net, vat: r.kind === 'expense' ? k.credit : k.vat };
  }

  async function makePdf(rows, o, t, title) {
    const { PDFDocument, StandardFonts, rgb } = window.PDFLib;
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica), bold = await pdf.embedFont(StandardFonts.HelveticaBold);
    const safe = (s) => Array.from(String(s == null ? '' : s).replace(/\s+/g, ' ')).map((c) => {
      try { font.encodeText(c); return c; } catch (e) { const b = c.normalize('NFD').replace(/[̀-ͯ]/g, ''); try { font.encodeText(b); return b; } catch (x) { return '?'; } }
    }).join('');
    const W = 842, H = 595, X = [30, 100, 170, 590, 680, 750], R = [0, 0, 0, 665, 740, 812];
    let page, y;
    const text = (s, x, yy, size, f, right) => { const v = safe(s); page.drawText(v, { x: right ? right - (f || font).widthOfTextAtSize(v, size || 9) : x, y: yy, size: size || 9, font: f || font, color: rgb(0.12, 0.1, 0.18) }); };
    const head = () => { t.cols.forEach((c, i) => text(c, X[i], y, 9, bold, R[i] || 0)); y -= 6; page.drawLine({ start: { x: 30, y }, end: { x: 812, y }, thickness: 0.7, color: rgb(0.4, 0.3, 0.7) }); y -= 13; };
    const add = () => { page = pdf.addPage([W, H]); y = H - 40; };
    const room = (n) => { if (y < n) { add(); head(); } };
    add();
    text('Tax Story - ' + title, 30, y, 16, bold); y -= 18;
    if (o.owner) { text(o.owner, 30, y, 9); y -= 13; }
    text((o.basis === 'payment' ? t.basisP : t.basisD) + '  |  ' + new Date().toISOString().slice(0, 10), 30, y, 9); y -= 22;
    if (!rows.length) text(t.none, 30, y, 11);
    const groups = [['expense', false, t.exp], ['revenue', false, t.rev], ['expense', true, t.open + ' - ' + t.exp], ['revenue', true, t.open + ' - ' + t.rev]];
    for (const [kind, open, label] of groups) {
      const g = rows.filter((x) => x.r.kind === kind && x.open === open);
      if (!g.length) continue;
      if (y < 90) add();
      text(label + ' (' + g.length + ' ' + t.count + ')', 30, y, 12, bold); y -= 18; head();
      const sum = { gross: 0, net: 0, vat: 0 };
      for (const x of g) {
        room(40);
        const a = amounts(x.r); sum.gross += a.gross; sum.net += a.net; sum.vat += a.vat;
        let who = [x.r.name, x.r.number].filter(Boolean).join(' / ') + (x.r.fileId ? '' : ' (' + t.nofile + ')');
        who = safe(who); while (who && font.widthOfTextAtSize(who, 9) > 405) who = who.slice(0, -1);
        text(x.r.date || '', X[0], y); text(x.r.status === 'paid' ? x.r.paymentDate || '' : '-', X[1], y); text(who, X[2], y);
        [a.gross, a.net, a.vat].forEach((v, i) => text(money(v), 0, y, 9, font, R[3 + i])); y -= 13;
      }
      room(60);
      y -= 3; text(t.total + (kind === 'expense' ? '  (' + t.cols[5] + ' = ' + t.vatE + ')' : '  (' + t.cols[5] + ' = ' + t.vatR + ')'), X[2], y, 10, bold);
      [sum.gross, sum.net, sum.vat].forEach((v, i) => text(money(v), 0, y, 10, bold, R[3 + i])); y -= 28;
    }
    if (y < 40) add();
    text(t.note, 30, y, 8);
    pdf.getPages().forEach((p, i, a) => { page = p; text((i + 1) + ' / ' + a.length, 0, 18, 8, font, 812); });
    return pdf.save();
  }

  async function run(o, onlyPdf, say) {
    const led = await get('state', 'ledger');
    if (!led || !led.records) throw new Error('Nu există încă date salvate.');
    const t = L[o.lang], rows = pick(led.records, o);
    o.owner = clean([led.profile && (led.profile.company || led.profile.businessName || led.profile.name)].filter(Boolean).join(' '), 90);
    const period = o.quarter ? 'T' + o.quarter : 'an';
    const sec = o.section === 'expense' ? t.exp : o.section === 'revenue' ? t.rev : t.exp + '+' + t.rev;
    const title = sec + ' - ' + (o.quarter ? t.q + o.quarter : t.all) + ' ' + o.year;
    const base = 'TaxStory_' + sec + '_' + o.year + '_' + period;
    say('Creez raportul PDF…');
    const report = await makePdf(rows, o, t, title);
    if (onlyPdf) return window.accSave(base + '.pdf', new Blob([report], { type: 'application/pdf' }), 'application/pdf');
    const zip = new window.JSZip(), used = new Set(), missing = [];
    const unique = (p) => { let n = p, i = 2; while (used.has(n.toLowerCase())) n = p.replace(/(\.[^./]*)?$/, (e) => '_' + i++ + e); used.add(n.toLowerCase()); return n; };
    zip.file(t.report + '.pdf', report);
    const csv = [['Type', 'Group date', 'Document date', 'Payment date', 'Number', 'Name', 'Category', 'Gross', 'Net', 'VAT', 'In cont (banca)', 'Retinut de RHD', 'File']];
    let n = 0, files = 0;
    for (const x of rows) {
      say('Adun fișierele ' + ++n + ' / ' + rows.length);
      const r = x.r, a = amounts(r); let path = '';
      if (r.fileId) {
        const f = await get('files', r.fileId);
        if (f) {
          const ext = (/\.[A-Za-z0-9]{2,5}$/.exec(f.name || '') || [f.type === 'application/pdf' ? '.pdf' : '.jpg'])[0].toLowerCase();
          path = unique([x.open ? t.open : null, r.kind === 'expense' ? t.exp : t.rev, x.day.slice(0, 7), x.day + '_' + (clean(r.name, 40) || 'document') + '_' + money(a.gross) + 'EUR' + ext].filter(Boolean).join('/'));
          zip.file(path, f, { binary: true, compression: 'STORE' }); files++;
        } else missing.push(x.day + ' ' + (r.name || '') + ' ' + money(a.gross));
      }
      csv.push([r.kind, x.day, r.date, r.paymentDate, r.number, r.name, r.category, money(a.gross), money(a.net), money(a.vat), Number.isFinite(r.bankAmount) ? money(r.bankAmount) : '', r.withheldBy ? 'da' : '', path]);
    }
    if (o.section === 'all') for (const tx of led.transactions || []) {
      if (!tx.fileId || !isDate(tx.date) || tx.date.slice(0, 4) !== String(o.year) || (o.quarter && Math.ceil(Number(tx.date.slice(5, 7)) / 3) !== o.quarter)) continue;
      if (used.has('tx:' + tx.fileId)) continue; used.add('tx:' + tx.fileId);
      const f = await get('files', tx.fileId); if (f) { zip.file(unique(t.bank + '/' + (clean(f.name, 80) || 'extras.pdf')), f, { binary: true, compression: 'STORE' }); files++; }
    }
    const cell = (v) => { let s = String(v == null ? '' : v); if (/^[=+@\t]/.test(s) || /^-(?![\d.,]+$)/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
    zip.file('Lista.csv', '﻿' + csv.map((l) => l.map(cell).join(';')).join('\r\n'));
    if (missing.length) zip.file('FISIERE_LIPSA.txt', missing.join('\n'));
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' }, (m) => say('Creez ZIP ' + Math.round(m.percent) + '%'));
    say('Salvez ' + files + ' fișiere…');
    return window.accSave(base + '.zip', blob, 'application/zip');
  }

  window.accExport = async function (tab) {
    if (document.getElementById('tx-export')) return;
    const led = (await get('state', 'ledger').catch(() => null)) || { records: [] };
    const now = new Date().getFullYear();
    const years = [...new Set([now, ...led.records.flatMap((r) => [r.date, r.paymentDate]).filter(isDate).map((d) => Number(d.slice(0, 4)))])].sort((a, b) => b - a);
    const o = { section: tab === 'expenses' ? 'expense' : tab === 'revenues' ? 'revenue' : 'all', year: now, quarter: 0, basis: 'payment', lang: 'de' };
    const box = document.createElement('div'); box.id = 'tx-export';
    box.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(20,14,40,.55);display:flex;align-items:flex-end;justify-content:center';
    const card = document.createElement('div'); card.style.cssText = 'background:#fff;color:#241b33;width:100%;max-width:520px;max-height:90vh;overflow:auto;border-radius:24px 24px 0 0;padding:20px;font-family:inherit';
    box.appendChild(card); document.body.appendChild(box);
    let busy = false;
    const el = (tag, css, txt) => { const e = document.createElement(tag); e.style.cssText = css || ''; if (txt) e.textContent = txt; return e; };
    card.appendChild(el('h3', 'margin:0 0 6px;font-size:19px', 'Export documente (ZIP / PDF)'));
    const info = el('p', 'margin:12px 0;font-size:14px;color:#5c5270');
    const count = () => { const r = pick(led.records, o); info.textContent = r.length + ' înregistrări · ' + r.filter((x) => x.r.fileId).length + ' cu fișier' + (o.basis === 'payment' ? ' · neplătite: ' + r.filter((x) => x.open).length : ''); };
    const row = (label, key, opts) => {
      card.appendChild(el('div', 'font-size:12px;font-weight:700;margin:12px 0 6px', label));
      const line = el('div', 'display:flex;flex-wrap:wrap;gap:8px'); card.appendChild(line);
      const btns = opts.map(([v, name]) => { const b = el('button', '', name); b.type = 'button'; b.onclick = () => { if (busy) return; o[key] = v; paint(); count(); }; line.appendChild(b); return [v, b]; });
      const paint = () => btns.forEach(([v, b]) => { b.style.cssText = 'border-radius:99px;padding:9px 14px;font:inherit;font-size:14px;border:1px solid ' + (o[key] === v ? '#6d3fd1;background:#6d3fd1;color:#fff' : '#d9d3e6;background:#fff;color:#241b33'); });
      paint();
    };
    row('Ce exporți', 'section', [['expense', 'Cheltuieli'], ['revenue', 'Venituri'], ['all', 'Tot']]);
    row('Anul', 'year', years.map((y) => [y, String(y)]));
    row('Perioada', 'quarter', [[1, 'T1'], [2, 'T2'], [3, 'T3'], [4, 'T4'], [0, 'Tot anul']]);
    row('Aranjare după', 'basis', [['payment', 'Data plății'], ['document', 'Data documentului']]);
    row('Limba raportului', 'lang', [['de', 'Deutsch'], ['ro', 'Română']]);
    card.appendChild(info); count();
    const say = (s) => { info.textContent = s; };
    const action = (name, onlyPdf, main) => {
      const b = el('button', 'display:block;width:100%;margin-top:8px;padding:14px;border-radius:14px;font:inherit;font-weight:700;border:1px solid #6d3fd1;' + (main ? 'background:#6d3fd1;color:#fff' : 'background:#fff;color:#6d3fd1'), name);
      b.type = 'button'; b.onclick = async () => { if (busy) return; busy = true; try { const ok = await run({ ...o }, onlyPdf, say); say(ok === false ? 'Nu s-a salvat (anulat sau eroare).' : 'Gata ✓'); } catch (e) { say('Eroare: ' + e.message); } busy = false; };
      card.appendChild(b);
    };
    action('Descarcă ZIP (documente + raport)', false, true);
    action('Doar raportul PDF', true, false);
    const close = el('button', 'display:block;width:100%;margin-top:8px;padding:12px;border:0;background:none;font:inherit;color:#5c5270', 'Închide');
    close.type = 'button'; close.onclick = () => { if (!busy) box.remove(); }; card.appendChild(close);
  };
})();
