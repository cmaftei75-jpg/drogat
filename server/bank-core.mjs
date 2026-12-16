// Shared Enable Banking logic (used by bank.mjs for the Node server and by the Netlify function).
// Routes (all under /api/bank/):  status · banks · connect · callback · sync · disconnect
// Env: ENABLE_APP_ID · ENABLE_PRIVATE_KEY (PEM text or path to the .pem) · PUBLIC_URL (https://your-domain)
//      ENABLE_API_BASE (default https://api.enablebanking.com)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const APP_ID = process.env.ENABLE_APP_ID || '';
const API = (process.env.ENABLE_API_BASE || 'https://api.enablebanking.com').replace(/\/+$/, '');
export const PUBLIC_URL_ENV = (process.env.PUBLIC_URL || process.env.URL || '').replace(/\/+$/, '');
// Accepts the PEM in any pasted form: real new lines, literal \\n, or everything squashed on one line / with spaces.
function normalizePem(raw) {
  const t = String(raw).replace(/\\r/g, '').replace(/\\n/g, '\n');
  const m = t.match(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/);
  if (!m) return t;
  const body = m[2].replace(/\s+/g, '');
  return '-----BEGIN ' + m[1] + '-----\n' + (body.match(/.{1,64}/g) || []).join('\n') + '\n-----END ' + m[1] + '-----\n';
}
function loadKey() {
  const k = (process.env.ENABLE_PRIVATE_KEY || '').trim();
  if (!k) return '';
  if (k.includes('BEGIN')) return normalizePem(k);
  try { return normalizePem(fs.readFileSync(k, 'utf8')); } catch { return ''; }
}
const KEY = loadKey();
const b64u = (b) => Buffer.from(b).toString('base64url');

export const bankConfigured = () => !!(APP_ID && KEY);

export function jwt() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'RS256', kid: APP_ID }));
  const body = b64u(JSON.stringify({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat: now, exp: now + 3600 }));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(head + '.' + body), KEY).toString('base64url');
  return head + '.' + body + '.' + sig;
}
export async function eb(method, route, body) {
  const r = await fetch(API + route, { method, headers: { authorization: 'Bearer ' + jwt(), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!r.ok) throw Object.assign(new Error(data.message || data.error || ('Bank API error ' + r.status)), { status: r.status >= 500 ? 502 : r.status });
  return data;
}


// Map one bank transaction to the app's row (same shape as the CSV import).
export function mapTx(t, label) {
  const credit = String(t.credit_debit_indicator || '').toUpperCase() === 'CRDT';
  const raw = Number(t.transaction_amount?.amount);
  if (!Number.isFinite(raw)) return null;
  const cents = Math.round(Math.abs(raw) * 100) * (credit ? 1 : -1);
  const date = String(t.booking_date || t.value_date || t.transaction_date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const payee = String((credit ? t.debtor?.name : t.creditor?.name) || '').trim();
  const reference = [].concat(t.remittance_information || []).join(' ').trim();
  const description = [payee, reference].filter(Boolean).join(' · ') || String(t.bank_transaction_code?.description || t.note || 'Bank transaction');
  const v = (cents / 100).toString();
  return { date, amount: cents, description, counterparty: payee, communication: reference, paymentType: '', account: label, classification: '', fingerprint: date + '|' + v + '|' + description + '|' + label, bankTxId: String(t.transaction_id || t.entry_reference || '') };
}

export async function fetchAll(accountUid, from) {
  const out = []; let key = '';
  for (let i = 0; i < 60; i++) {
    const q = new URLSearchParams({ date_from: from, transaction_status: 'BOOK' });
    if (key) q.set('continuation_key', key);
    const d = await eb('GET', '/accounts/' + encodeURIComponent(accountUid) + '/transactions?' + q);
    out.push(...(d.transactions || []));
    key = d.continuation_key || '';
    if (!key) break;
  }
  return out;
}


// Pulls transactions + balance of ONE linked account (kept small so it fits a short serverless time limit).
export async function syncAccount(c, a, from) {
  const label = c.bank, transactions = [], balances = [];
  for (const t of await fetchAll(a.uid, from)) { const m = mapTx(t, label); if (m) transactions.push(m); }
  const bal = await eb('GET', '/accounts/' + encodeURIComponent(a.uid) + '/balances');
  const pick = (bal.balances || []).find((x) => ['CLBD', 'ITBD', 'XPCD', 'CLAV', 'ITAV'].includes(x.balance_type)) || (bal.balances || [])[0];
  if (pick) balances.push({ account: label, date: String(pick.reference_date || pick.last_change_date_time || new Date().toISOString()).slice(0, 10), opening: null, closing: Math.round(Number(pick.balance_amount?.amount) * 100) });
  return { transactions, balances };
}
