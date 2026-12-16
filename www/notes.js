(function () {
  'use strict';
  const db = () => new Promise((ok, no) => { const r = indexedDB.open('accountable-ledger', 1); r.onupgradeneeded = () => { r.result.createObjectStore('state'); r.result.createObjectStore('files'); }; r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  const tx = async (store, mode, fn) => { const d = await db(); return new Promise((ok, no) => { const t = d.transaction(store, mode), q = fn(t.objectStore(store)); t.oncomplete = () => ok(q && q.result); t.onerror = () => no(t.error); }); };
  const KEY = 'notes-data'; // stored in the files store so the normal backup carries it
  const load = async () => { const f = await tx('files', 'readonly', (s) => s.get(KEY)); if (!f) return []; try { return JSON.parse(await f.text()); } catch (e) { return []; } };
  const save = (n) => tx('files', 'readwrite', (s) => s.put(new File([JSON.stringify(n)], 'notes.json', { type: 'application/json' }), KEY));
  const putFile = (id, f) => tx('files', 'readwrite', (s) => s.put(f, 'notefile:' + id));
  const getFile = (id) => tx('files', 'readonly', (s) => s.get('notefile:' + id));
  const delFile = (id) => tx('files', 'readwrite', (s) => s.delete('notefile:' + id));
  const today = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const money = (c) => (c / 100).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
  const el = (tag, css, txt) => { const e = document.createElement(tag); if (css) e.style.cssText = css; if (txt != null) e.textContent = txt; return e; };
  const btn = (txt, css, fn) => { const b = el('button', 'font:inherit;border-radius:12px;padding:9px 13px;border:1px solid #d9d3e6;background:#fff;color:#241b33;' + (css || ''), txt); b.type = 'button'; b.onclick = fn; return b; };

  async function open() {
    if (document.getElementById('tx-notes')) return;
    let notes = await load(), showDone = false;
    const root = el('div', 'position:fixed;inset:0;z-index:99998;background:#f7f5fb;color:#241b33;overflow:auto;padding:16px 16px 90px;font-family:inherit');
    root.id = 'tx-notes'; document.body.appendChild(root);
    const persist = () => save(notes);
    const kindName = { expense: 'Cheltuială', revenue: 'Încasare', info: 'Doar evidență' };
    const parseEuro = (v) => { const x = parseFloat(String(v).replace(/\s/g, '').replace(/\.(?=\d{3}\b)/g, '').replace(',', '.')); return isFinite(x) ? Math.round(x * 100) : 0; };
    const online = () => navigator.onLine !== false;
    // Reads receipts one at a time in the background; a failed or offline read never loses the photo.
    let busy = false;
    async function readQueue() {
      if (busy) return; busy = true;
      try {
        for (;;) {
          const n = notes.find((x) => x.file && x.status === 'pending');
          if (!n) break;
          if (!online() || !window.accRead) { n.msg = 'Fără semnal: citesc când revine netul.'; await persist(); break; }
          n.status = 'reading'; n.msg = 'Citesc bonul…'; render();
          try {
            const f = await getFile(n.id), recs = await window.accRead(f, () => {});
            const r = recs && recs.find((x) => ['expense', 'revenue'].includes(x.kind)) || (recs && recs[0]);
            if (!r) { n.status = 'failed'; n.msg = 'Nu am putut citi bonul. Completează tu datele; poza e salvată.'; }
            else {
              n.status = 'read'; n.msg = '';
              n.data = { type: ['expense', 'revenue'].includes(r.kind) ? r.kind : 'info', name: r.name || '', number: r.number || '', date: (r.date || '').slice(0, 10), gross: Math.round(Number(r.gross) || 0), vatRate: r.vatRate != null ? r.vatRate : 19, category: r.category || '', paid: r.status === 'paid', paymentDate: (r.paymentDate || '').slice(0, 10) };
            }
          } catch (err) { n.status = online() ? 'failed' : 'pending'; n.msg = online() ? 'Citirea a eșuat (' + (err.message || err) + '). Poza e salvată, poți completa manual sau apăsa „Citește din nou”.' : 'Fără semnal: citesc când revine netul.'; if (!online()) { await persist(); break; } }
          await persist(); render();
        }
      } finally { busy = false; }
    }
    window.addEventListener('online', readQueue);
    async function addFiles(files) {
      for (const f of files) {
        const n = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), text: '', date: today(), done: false, file: f.name, status: 'pending', msg: 'În așteptare pentru citire…', data: { type: 'expense', name: '', number: '', date: today(), gross: 0, vatRate: 19, category: '', paid: true, paymentDate: today() } };
        await putFile(n.id, f); notes.unshift(n);
      }
      await persist(); render(); readQueue();
    }
    async function toLedger(n, kind) {
      const f = await getFile(n.id); if (!f || !window.accOpen) return;
      const d = n.data || {}, fid = crypto.randomUUID();
      await tx('files', 'readwrite', (s) => s.put(f, fid));
      const rec = { name: d.name, number: d.number, date: d.date || today(), gross: d.gross || 0, vatRate: d.vatRate, category: d.category || undefined, status: d.paid ? 'paid' : 'unpaid', paymentDate: d.paid ? (d.paymentDate || d.date || today()) : '', fileId: fid, fileName: f.name || n.file, description: n.text || '' };
      Object.keys(rec).forEach((k) => rec[k] === undefined && delete rec[k]);
      n.done = true; n.sent = kind === 'expense' ? 'Cheltuieli' : 'Încasări'; await persist();
      root.remove(); window.accOpen(kind, rec);
    }
    async function render() {
      const scroll = root.scrollTop;
      root.textContent = '';
      const top = el('div', 'display:flex;justify-content:space-between;align-items:center;margin-bottom:6px');
      top.appendChild(el('h2', 'margin:0;font-size:22px', 'Notițe'));
      top.appendChild(btn('Închide', '', () => root.remove()));
      root.appendChild(top);
      root.appendChild(el('p', 'margin:0 0 12px;font-size:13px;color:#5c5270', 'Fă poza la repezeală. Aplicația citește bonul, dar nu-l pune în contabilitate până nu-i spui tu. Notițele nu merg la chat sau la exporturi.'));
      const cam = el('input'); cam.type = 'file'; cam.accept = 'image/*'; cam.setAttribute('capture', 'environment'); cam.style.display = 'none';
      const gal = el('input'); gal.type = 'file'; gal.accept = 'image/*,application/pdf'; gal.multiple = true; gal.style.display = 'none';
      cam.onchange = () => { const f = [...cam.files]; cam.value = ''; if (f.length) addFiles(f); };
      gal.onchange = () => { const f = [...gal.files]; gal.value = ''; if (f.length) addFiles(f); };
      const quick = el('div', 'display:flex;gap:8px;margin-bottom:10px');
      quick.append(btn('📷 Fă poză', 'flex:1;padding:16px;background:#6d3fd1;color:#fff;border-color:#6d3fd1;font-weight:700;font-size:16px', () => cam.click()), btn('🖼 Galerie / PDF', 'flex:1;padding:16px;font-weight:700;font-size:16px', () => gal.click()), cam, gal);
      root.appendChild(quick);
      const box = el('div', 'background:#fff;border-radius:16px;padding:12px;margin-bottom:14px;border:1px solid #e6e1f0');
      const ta = el('textarea', 'width:100%;box-sizing:border-box;min-height:56px;border:1px solid #d9d3e6;border-radius:10px;padding:10px;font:inherit;font-size:15px'); ta.placeholder = 'Notiță scrisă (fără poză), ex: plătit 45 € motorină';
      const add = btn('Adaugă notița', 'width:100%;margin-top:8px;font-weight:700', async () => {
        if (!ta.value.trim()) return;
        notes.unshift({ id: Date.now().toString(36), text: ta.value.trim(), date: today(), done: false, file: '' }); await persist(); render();
      });
      box.append(ta, add); root.appendChild(box);
      const open = notes.filter((n) => !n.done), done = notes.filter((n) => n.done);
      root.appendChild(el('div', 'font-weight:700;margin:6px 0', 'De rezolvat (' + open.length + ')'));
      if (!open.length) root.appendChild(el('p', 'color:#5c5270;font-size:14px', 'Nimic de rezolvat.'));
      open.sort((a, b) => a.date.localeCompare(b.date)).forEach((n) => root.appendChild(card(n)));
      const tg = btn((showDone ? '▾ ' : '▸ ') + 'Rezolvate (' + done.length + ')', 'border:0;background:none;padding:10px 0;font-weight:700', () => { showDone = !showDone; render(); });
      root.appendChild(tg); if (showDone) done.forEach((n) => root.appendChild(card(n)));
      root.scrollTop = scroll;
    }
    function field(label, input) { const w = el('label', 'display:flex;flex-direction:column;font-size:12px;color:#5c5270;gap:3px;flex:1;min-width:120px'); w.append(label, input); return w; }
    function inp(type, val, on, css) { const i = el('input', 'border:1px solid #d9d3e6;border-radius:10px;padding:9px;font:inherit;font-size:15px;color:#241b33;' + (css || '')); i.type = type; i.value = val; i.onchange = () => on(i.value); return i; }
    function card(n) {
      const c = el('div', 'background:#fff;border-radius:16px;padding:12px;margin-bottom:10px;border:1px solid #e6e1f0;' + (n.done ? 'opacity:.75' : ''));
      c.appendChild(el('div', 'font-size:12px;color:#5c5270', n.date + (n.file ? ' · 📎 ' + n.file : '') + (n.sent ? ' · trimis la ' + n.sent : '')));
      if (n.text) c.appendChild(el('div', 'font-size:15px;margin:6px 0;white-space:pre-wrap', n.text));
      if (n.msg) c.appendChild(el('div', 'font-size:13px;margin:6px 0;color:' + (n.status === 'failed' ? '#b3261e' : '#5c5270'), n.msg));
      if (n.file && n.data && n.status !== 'reading' && n.status !== 'pending') {
        const d = n.data, g = el('div', 'display:flex;flex-wrap:wrap;gap:8px;margin:8px 0');
        const sel = el('select', 'border:1px solid #d9d3e6;border-radius:10px;padding:9px;font:inherit;font-size:15px;color:#241b33;background:#fff');
        Object.entries(kindName).forEach(([v, t]) => { const o = el('option', '', t); o.value = v; if (d.type === v) o.selected = true; sel.appendChild(o); });
        sel.onchange = async () => { d.type = sel.value; await persist(); render(); };
        const st = el('select', 'border:1px solid #d9d3e6;border-radius:10px;padding:9px;font:inherit;font-size:15px;color:#241b33;background:#fff');
        [['1', 'Plătit'], ['0', 'Neplătit']].forEach(([v, t]) => { const o = el('option', '', t); o.value = v; if ((d.paid ? '1' : '0') === v) o.selected = true; st.appendChild(o); });
        st.onchange = async () => { d.paid = st.value === '1'; if (d.paid && !d.paymentDate) d.paymentDate = d.date || today(); await persist(); render(); };
        g.append(field('Tip', sel), field('Furnizor / client', inp('text', d.name, async (v) => { d.name = v; await persist(); })), field('Data documentului', inp('date', d.date, async (v) => { d.date = v; await persist(); })), field('Total € (brut)', inp('text', d.gross ? (d.gross / 100).toFixed(2).replace('.', ',') : '', async (v) => { d.gross = parseEuro(v); await persist(); })), field('Stare', st));
        if (d.paid) g.appendChild(field('Data plății', inp('date', d.paymentDate || '', async (v) => { d.paymentDate = v; await persist(); })));
        c.appendChild(g);
      }
      const row = el('div', 'display:flex;gap:8px;flex-wrap:wrap;margin-top:8px'); c.appendChild(row);
      if (n.file) {
        const d = n.data || {};
        if (d.type === 'expense') row.appendChild(btn('→ Trimite la Cheltuieli', 'background:#6d3fd1;color:#fff;border-color:#6d3fd1;font-weight:700', () => toLedger(n, 'expense')));
        else if (d.type === 'revenue') row.appendChild(btn('→ Trimite la Încasări', 'background:#6d3fd1;color:#fff;border-color:#6d3fd1;font-weight:700', () => toLedger(n, 'revenue')));
        row.appendChild(btn('Vezi poza', '', async () => { const f = await getFile(n.id); if (f) window.open(URL.createObjectURL(f), '_blank'); }));
        if (n.status === 'failed' || n.status === 'read') row.appendChild(btn('Citește din nou', '', () => { n.status = 'pending'; n.msg = 'În așteptare pentru citire…'; persist(); render(); readQueue(); }));
      }
      row.appendChild(btn(n.done ? 'Redeschide' : '✓ Rezolvat', '', async () => { n.done = !n.done; await persist(); render(); }));
      const del = btn('Șterge', 'color:#b3261e;border-color:#e8b4b0', () => {
        row.textContent = ''; row.appendChild(el('span', 'align-self:center;font-weight:700', n.file ? 'Sigur? Se șterge și poza din notițe.' : 'Sigur?'));
        row.appendChild(btn('Da, șterge', 'background:#b3261e;color:#fff;border-color:#b3261e', async () => { notes = notes.filter((x) => x.id !== n.id); if (n.file) await delFile(n.id); await persist(); render(); }));
        row.appendChild(btn('Nu', '', render));
      });
      row.appendChild(del); return c;
    }
    notes.forEach((n) => { if (n.status === 'reading') n.status = 'pending'; });
    render(); readQueue();
  }
  window.accNotes = open;

  // Floating-free entry: add a "Notițe" button at the top of the app menu whenever it opens.
  const obs = new MutationObserver(() => {
    const m = document.querySelector('.menu-list');
    if (m && !m.querySelector('.tx-notes-entry')) {
      const b = el('button', '', '');
      b.className = 'tx-notes-entry'; b.type = 'button';
      b.textContent = '📝 Notițe (doar ale mele)';
      b.onclick = open;
      const prof = m.querySelector('.menu-profile');
      m.insertBefore(b, prof ? prof.nextSibling : m.firstChild);
    }
  });
  obs.observe(document.documentElement, { childList: true, subtree: true });
})();
