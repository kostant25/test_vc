// server.js — Node 18+, Express
const express = require('express');
const app = express();

const BASE = 'https://test.ooobs.ru/api/v3';
const TOKEN = 'ooobs-task-2026';
const SPAM_STATUS = 'spam';
const SERVICE_CONTACT_THRESHOLD = 3; // контакт у 3+ разных записей => служебный

// ---------- fetch helpers ----------
async function fetchAll(kind) {
  const items = [];
  let page = 1, totalPages = 1;
  do {
    const url = `${BASE}/${kind}?page=${page}`;
    const res = await fetch(url, { headers: { 'X-Auth-Token': TOKEN } });
    if (!res.ok) throw new Error(`${kind} page ${page}: HTTP ${res.status}`);
    const data = await res.json();
    totalPages = data.total_pages || 1;
    if (Array.isArray(data.items)) items.push(...data.items);
    page++;
  } while (page <= totalPages);
  return items;
}

// ---------- normalization ----------
function normPhone(raw) {
  if (!raw) return null;
  let d = String(raw).replace(/\D/g, '');
  if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1);
  if (d.length === 10) d = '7' + d;
  if (d.length === 11 && d[0] === '7') return '+' + d;
  return null;
}
function normEmail(raw) {
  if (!raw) return null;
  const e = String(raw).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return null;
  return e;
}

// ---------- build records ----------
function crmRecord(it) {
  const phones = [normPhone(it.phone)].filter(Boolean);
  const emails = [normEmail(it.email)].filter(Boolean);
  return {
    source: 'crm',
    id: `crm:${it.id}`,
    name: it.name || '',
    phones, emails,
    amount: Number(it.amount) || 0,
    ts: Date.parse(it.updated_at) || 0,
    spam: it.status === SPAM_STATUS,
  };
}
function erpRecord(it) {
  const phones = (it.contacts?.phones || []).map(normPhone).filter(Boolean);
  const emails = (it.contacts?.emails || []).map(normEmail).filter(Boolean);
  return {
    source: 'erp',
    id: `erp:${it.code}`,
    name: it.full_name || '',
    phones, emails,
    amount: Number(it.balance) || 0,
    ts: Date.parse(it.changed) || 0,
    spam: false,
  };
}

// ---------- union-find ----------
function makeUF(n) {
  const p = Array.from({ length: n }, (_, i) => i);
  const find = x => (p[x] === x ? x : (p[x] = find(p[x])));
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) p[b] = a; };
  return { find, union };
}

// ---------- main build ----------
async function buildResult() {
  const [crmItems, erpItems] = await Promise.all([fetchAll('crm'), fetchAll('erp')]);

  const crmRecords = crmItems.map(crmRecord);
  const erpRecords = erpItems.map(erpRecord);

  const stats = {
    crm_fetched: crmRecords.length,
    erp_fetched: erpRecords.length,
    records_dropped: 0,
    duplicates_merged: 0,
    unique_clients: 0,
  };

  // drop spam + records without any valid contact
  const all = [...crmRecords, ...erpRecords];
  const valid = [];
  for (const r of all) {
    if (r.spam) { stats.records_dropped++; continue; }
    if (r.phones.length === 0 && r.emails.length === 0) { stats.records_dropped++; continue; }
    valid.push(r);
  }

  // count contact frequency across DIFFERENT raw records
  const contactCount = new Map(); // contact -> Set(record id)
  for (const r of valid) {
    for (const c of [...r.phones, ...r.emails]) {
      if (!contactCount.has(c)) contactCount.set(c, new Set());
      contactCount.get(c).add(r.id);
    }
  }
  const isService = c => (contactCount.get(c)?.size || 0) >= SERVICE_CONTACT_THRESHOLD;

  // union-find over valid records, only via non-service contacts
  const uf = makeUF(valid.length);
  const byContact = new Map();
  valid.forEach((r, i) => {
    for (const c of [...r.phones, ...r.emails]) {
      if (isService(c)) continue;
      if (!byContact.has(c)) byContact.set(c, []);
      byContact.get(c).push(i);
    }
  });
  for (const idxs of byContact.values()) {
    for (let k = 1; k < idxs.length; k++) uf.union(idxs[0], idxs[k]);
  }

  // group
  const groups = new Map();
  valid.forEach((r, i) => {
    const root = uf.find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(r);
  });

  stats.duplicates_merged = valid.length - groups.size;

  const clients = [];
  for (const group of groups.values()) {
    const phones = new Set(), emails = new Set(), sources = new Set();
    let amount = 0, bestTs = -Infinity, name = '';
    for (const r of group) {
      r.phones.forEach(p => { if (!isService(p)) phones.add(p); });
      r.emails.forEach(e => { if (!isService(e)) emails.add(e); });
      sources.add(r.source);
      amount += r.amount;
      if (r.ts > bestTs) { bestTs = r.ts; name = r.name; }
    }
    clients.push({
      name,
      phones: [...phones].sort(),
      emails: [...emails].sort(),
      amount,
      sources: [...sources].sort(),
    });
  }
  // стабильный порядок — для идемпотентности
  clients.sort((a, b) =>
    (a.name || '').localeCompare(b.name || '') ||
    (a.phones[0] || '').localeCompare(b.phones[0] || '')
  );

  stats.unique_clients = clients.length;
  return { clients, stats };
}

// ---------- routes ----------
let cache = null, cacheAt = 0;
const TTL = 60_000;

app.get('/', async (req, res) => {
  try {
    const now = Date.now();
    if (!cache || now - cacheAt > TTL) {
      cache = await buildResult();
      cacheAt = now;
    }
    res.json(cache);
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log('listening on', port));