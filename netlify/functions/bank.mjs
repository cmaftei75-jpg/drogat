// Bank connection as a Netlify Function (read-only PSD2 through Enable Banking).
// Routes under /api/bank/: status · banks · connect · callback · sync · disconnect
// Env (Netlify → Site configuration → Environment variables):
//   ENABLE_APP_ID · ENABLE_PRIVATE_KEY (the whole .pem text) · ACCESS_TOKEN (a long secret you invent; the app sends it)
// PUBLIC_URL is optional: Netlify provides the site address itself.
import crypto from 'node:crypto';
import { getStore } from '@netlify/blobs';
import { bankConfigured, PUBLIC_URL_ENV, eb, syncAccount } from '../../server/bank-core.mjs';

const j = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const fail = (msg, status = 400) => j({ error: msg }, status);
const safe = (id) => String(id || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || 'default';
const esc = (x) => String(x || '').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
const page = (q, detail) => new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Accountable</title><body style="font-family:system-ui;text-align:center;padding:48px 24px"><h2>' + (q === 'ok' ? 'Banca a fost conectată ✓' : 'Autorizarea nu a reușit') + '</h2><p>' + (q === 'ok' ? 'Poți închide această pagină și te întorci în aplicația Accountable.' : 'Închide pagina, revino în aplicație și încearcă din nou.') + '</p>' + (q !== 'ok' && detail ? '<p style="color:#666;font-size:14px;word-break:break-word">Motiv: ' + esc(detail) + '</p>' : '') + '</body>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// The Android app calls this from another origin (https://localhost), so CORS must allow its headers.
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, x-access-token, x-account-id', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-max-age': '86400' };
export default async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const res = await handle(req);
  for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
  return res;
};
async function handle(req) {
  const url = new URL(req.url);
  const sub = url.pathname.replace(/^\/api\/bank\/?/, '').replace(/\/+$/, '');
  // Strong consistency: with the default (eventual) reads a callback seconds after `connect` could still see old data.
  const store = getStore({ name: 'bank', consistency: 'strong' });
  const base = PUBLIC_URL_ENV || url.origin;
  const read = async (id) => (await store.get('u-' + id, { type: 'json' })) || { connections: [], pending: {} };
  const write = (id, d) => store.setJSON('u-' + id, d);
  try {
    if (sub === 'callback' && req.method === 'GET') {
      // The bank sends the browser here: no token header, the owner is found through `state`.
      const state = (url.searchParams.get('state') || '').replace(/[^a-f0-9]/g, ''), code = url.searchParams.get('code') || '';
      const owner = state ? await store.get('s-' + state, { type: 'text' }) : null;
      const bad = (why) => page('error', why);
      const err = url.searchParams.get('error'), errDesc = url.searchParams.get('error_description');
      if (err) return bad(err + (errDesc ? ': ' + errDesc : ''));
      if (!code) return bad('Banca nu a trimis niciun cod de autorizare.');
      if (!owner) return bad('Cererea a expirat sau a fost deja folosită. Pornește din nou conectarea din aplicație.');
      const st = await read(owner), p = st.pending[state];
      if (!p) return bad('Cererea a expirat sau a fost deja folosită. Pornește din nou conectarea din aplicație.');
      delete st.pending[state];
      let s;
      try { s = await eb('POST', '/sessions', { code }); } catch (e) { return bad(e.message || 'Eroare la crearea sesiunii bancare.'); }
      st.connections = st.connections.filter((c) => c.bank !== p.bank);
      st.connections.push({ id: s.session_id, bank: p.bank, country: p.country, validUntil: p.validUntil, linkedAt: new Date().toISOString(), accounts: (s.accounts || []).map((a) => ({ uid: a.uid, name: a.name || a.account_id?.iban || p.bank, iban: a.account_id?.iban || '', currency: a.currency || 'EUR' })) });
      await write(owner, st);
      await store.delete('s-' + state);
      return p.native ? page('ok') : new Response(null, { status: 302, headers: { location: base + '/?bank=ok' } });
    }
    // Everything else needs the access code (only you know it): without it anybody could read your bank.
    const need = process.env.ACCESS_TOKEN || '';
    if (!need) return fail('ACCESS_TOKEN is not set on the server.', 501);
    if (!same(req.headers.get('x-access-token') || '', need)) return fail('Wrong or missing access code.', 401);
    const id = safe(req.headers.get('x-account-id'));
    if (sub === 'status') {
      const d = await read(id);
      return j({ configured: bankConfigured(), publicUrl: base, connections: d.connections.map((c) => ({ id: c.id, bank: c.bank, country: c.country, accounts: c.accounts.length, validUntil: c.validUntil, linkedAt: c.linkedAt })) });
    }
    if (!bankConfigured()) return fail('Bank connection is not configured on the server (ENABLE_APP_ID / ENABLE_PRIVATE_KEY).', 501);
    if (sub === 'banks' && req.method === 'GET') {
      const country = (url.searchParams.get('country') || 'DE').toUpperCase().slice(0, 2);
      const d = await eb('GET', '/aspsps?country=' + country);
      return j({ banks: (d.aspsps || []).map((b) => ({ name: b.name, country: b.country, logo: b.logo || '', business: (b.psu_types || []).includes('business') })) });
    }
    if (sub === 'connect' && req.method === 'POST') {
      const b = await req.json().catch(() => ({}));
      if (!b.bank || !b.country) return fail('Choose a bank.');
      const state = crypto.randomBytes(16).toString('hex');
      const validUntil = new Date(Date.now() + 90 * 864e5).toISOString();
      const d = await eb('POST', '/auth', { access: { valid_until: validUntil }, aspsp: { name: b.bank, country: b.country }, state, redirect_url: base + '/api/bank/callback', psu_type: b.business ? 'business' : 'personal', language: 'de' });
      const st = await read(id);
      st.pending[state] = { bank: b.bank, country: b.country, validUntil, at: Date.now(), native: !!b.native };
      for (const k of Object.keys(st.pending)) if (Date.now() - st.pending[k].at > 36e5) delete st.pending[k];
      await write(id, st);
      await store.set('s-' + state, id);
      return j({ url: d.url, state });
    }
    if (sub === 'sync' && req.method === 'POST') {
      const b = await req.json().catch(() => ({}));
      const from = /^\d{4}-\d{2}-\d{2}$/.test(b.from || '') ? b.from : new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
      const st = await read(id);
      if (!st.connections.length) return fail('No bank connected.', 404);
      const transactions = [], balances = [], errors = [];
      for (const c of st.connections) {
        if (b.conn && c.id !== b.conn) continue;
        for (let n = 0; n < c.accounts.length; n++) {
          if (Number.isInteger(b.idx) && b.idx !== n) continue;
          try { const r = await syncAccount(c, c.accounts[n], from); transactions.push(...r.transactions); balances.push(...r.balances); } catch (e) { errors.push(c.bank + ': ' + e.message); }
        }
      }
      return j({ transactions, balances, errors });
    }
    if (sub === 'disconnect' && req.method === 'POST') {
      const b = await req.json().catch(() => ({}));
      const st = await read(id); st.connections = st.connections.filter((c) => c.id !== b.id); await write(id, st);
      return j({ ok: true });
    }
    return fail('Not found', 404);
  } catch (e) {
    return fail(e.message || 'Server error', e.status || 500);
  }
};
export const config = { path: '/api/bank/*' };
