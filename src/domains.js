'use strict';
/**
 * Custom domains per organisation (e.g. projects.instaarch.com), served by the same Vercel project.
 * The domain is registered on the Vercel project through the Vercel REST API; Vercel then checks DNS and
 * issues the HTTPS certificate. Needs VERCEL_TOKEN, VERCEL_PROJECT_ID and VERCEL_TEAM_ID (see .env.example).
 */
const db = require('./db');
const { config } = require('./config');

const API = 'https://api.vercel.com';
const DEFAULT_CNAME = 'cname.vercel-dns.com';
const DEFAULT_A = '76.76.21.21';
// two-level public suffixes common for our customers (an apex domain under them has 3 labels)
const TWO_LEVEL = ['co.in', 'net.in', 'org.in', 'firm.in', 'gen.in', 'ind.in', 'co.uk', 'org.uk', 'com.au', 'net.au', 'co.nz', 'com.sg', 'co.ae', 'com.my'];

const configured = () => !!(config.vercel.token && config.vercel.projectId);

/** Normalise user input to a bare lowercase host name, or return { error }. */
function normalise(input) {
  let d = String(input || '').trim().toLowerCase();
  d = d.replace(/^[a-z]+:\/\//, '').split(/[/?#]/)[0].replace(/:\d+$/, '').replace(/\.$/, '');
  if (!d) return { error: 'Enter a domain, for example projects.yourfirm.com.' };
  if (!/^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d)) return { error: `"${d}" is not a valid domain name.` };
  const own = new URL(config.appUrl).hostname;
  const b = subBase();
  const main = (config.platform || {}).main_domain;
  if ((main && (d === main || d.endsWith(`.${main}`))) || d === own || d.endsWith('.vercel.app') || d.endsWith('.vercel.sh') || d === 'localhost' || (b && (d === b || d.endsWith(`.${b}`)))) return { error: 'Use a domain your firm owns, not an ARCHFLOW or Vercel address.' };
  return { domain: d };
}

/** Is this the apex (root) of the domain, e.g. instaarch.com rather than projects.instaarch.com? */
function isApex(d) {
  const labels = d.split('.');
  return labels.length === 2 || (labels.length === 3 && TWO_LEVEL.includes(labels.slice(1).join('.')));
}
/** The host part to type at the DNS provider ("projects" for projects.instaarch.com, "@" for the apex). */
function hostLabel(d) {
  const labels = d.split('.');
  const rootLen = labels.length >= 3 && TWO_LEVEL.includes(labels.slice(-2).join('.')) ? 3 : 2;
  return labels.length <= rootLen ? '@' : labels.slice(0, labels.length - rootLen).join('.');
}

// ---------------------------------------------------------------- Vercel API (replaceable in tests)
async function call(method, p, body) {
  const q = config.vercel.teamId ? `${p.includes('?') ? '&' : '?'}teamId=${encodeURIComponent(config.vercel.teamId)}` : '';
  const res = await fetch(`${API}${p}${q}`, {
    method, headers: { Authorization: `Bearer ${config.vercel.token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(8000),
  });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, json };
}
const pid = () => encodeURIComponent(config.vercel.projectId);
const api = {
  add: (d) => call('POST', `/v10/projects/${pid()}/domains`, { name: d }),
  get: (d) => call('GET', `/v9/projects/${pid()}/domains/${encodeURIComponent(d)}`),
  verify: (d) => call('POST', `/v9/projects/${pid()}/domains/${encodeURIComponent(d)}/verify`),
  config: (d) => call('GET', `/v6/domains/${encodeURIComponent(d)}/config`),
  remove: (d) => call('DELETE', `/v9/projects/${pid()}/domains/${encodeURIComponent(d)}`),
};

const apiError = (r) => {
  const code = r.json && r.json.error && r.json.error.code;
  if (code === 'domain_already_in_use' || code === 'domain_taken' || r.status === 409) return 'This domain is already connected to another website. Remove it there first, or use a different subdomain.';
  if (code === 'invalid_domain') return 'This domain name is not valid.';
  if (r.status === 401 || r.status === 403) return 'Custom domains are not set up correctly on our side yet. Please contact ARCHFLOW support.';
  return (r.json && r.json.error && r.json.error.message) || 'The domain service did not respond. Please try again in a minute.';
};

/** DNS records the customer must create, from Vercel's answer (falls back to Vercel's standard values). */
function recordsFor(d, projectDomain, cfg) {
  const out = [];
  const cname = (cfg && cfg.recommendedCNAME && cfg.recommendedCNAME[0] && cfg.recommendedCNAME[0].value) || DEFAULT_CNAME;
  const ipv4 = (cfg && cfg.recommendedIPv4 && cfg.recommendedIPv4[0] && [].concat(cfg.recommendedIPv4[0].value)[0]) || DEFAULT_A;
  if (isApex(d)) out.push({ type: 'A', name: '@', value: ipv4 });
  else out.push({ type: 'CNAME', name: hostLabel(d), value: String(cname).replace(/\.$/, '') });
  // proof of ownership, only when Vercel asks for it (the domain is used elsewhere on Vercel)
  for (const v of (projectDomain && projectDomain.verification) || []) out.push({ type: v.type, name: hostLabel(v.domain), value: v.value });
  return out;
}

/** Ask Vercel whether the domain is ready; store the result on the org. Returns the fresh org row. */
async function check(org) {
  if (!org.custom_domain) return org;
  const d = org.custom_domain;
  const now = new Date().toISOString();
  let status = org.domain_status; let note = ''; let records = org.domain_records;
  try {
    let pd = await api.get(d);
    if (pd.ok && pd.json && pd.json.verified === false) { const v = await api.verify(d); if (v.ok) pd = v; }
    const cfg = await api.config(d);
    if (!pd.ok) note = apiError(pd);
    else {
      records = JSON.stringify(recordsFor(d, pd.json, cfg.ok ? cfg.json : null));
      const live = pd.json.verified !== false && cfg.ok && cfg.json && cfg.json.misconfigured === false;
      status = live ? 'active' : 'pending';
      note = live ? '' : 'Record not found yet.';
    }
  } catch (e) {
    note = 'Could not reach the domain service. We will try again.';
  }
  await db.update('orgs', org.id, { domain_status: status, domain_checked_at: now, domain_note: note || null, domain_records: records,
    ...(status === 'active' && org.domain_status !== 'active' ? { domain_verified_at: now } : {}) });
  return await db.get('SELECT * FROM orgs WHERE id = ?', org.id);
}

/** Connect a domain to an organisation (replacing any previous one). */
async function connect(org, input, userId) {
  if (!configured()) return { ok: false, error: 'Custom domains are not switched on yet. Please contact ARCHFLOW support.' };
  const n = normalise(input);
  if (n.error) return { ok: false, error: n.error };
  const d = n.domain;
  if (d === org.custom_domain) return { ok: true, org: await check(org) };
  const other = await db.get('SELECT id FROM orgs WHERE custom_domain = ? AND id <> ?', d, org.id);
  if (other) return { ok: false, error: 'This domain is already used by another ARCHFLOW organisation.' };
  let r = await api.add(d);
  if (!r.ok) {
    // already attached to THIS project (e.g. added in the Vercel dashboard): use it as it is
    const existing = await api.get(d).catch(() => ({ ok: false }));
    if (existing.ok && existing.json && (!existing.json.projectId || existing.json.projectId === config.vercel.projectId)) r = existing;
    else return { ok: false, error: apiError(r) };
  }
  if (org.custom_domain) await api.remove(org.custom_domain).catch(() => {});
  const records = JSON.stringify(recordsFor(d, r.json, null));
  await db.update('orgs', org.id, {
    custom_domain: d, domain_status: 'pending', domain_added_at: new Date().toISOString(), domain_added_by: userId,
    domain_records: records, domain_verified_at: null, domain_note: null,
  });
  return { ok: true, org: await check(await db.get('SELECT * FROM orgs WHERE id = ?', org.id)) };
}

async function disconnect(org) {
  if (!org.custom_domain) return { ok: true };
  if (configured()) {
    const r = await api.remove(org.custom_domain).catch(() => ({ ok: false, status: 0 }));
    if (!r.ok && r.status !== 404) return { ok: false, error: apiError(r) };
  }
  await db.update('orgs', org.id, { custom_domain: null, domain_status: null, domain_records: null, domain_note: null, domain_verified_at: null, domain_checked_at: null, domain_added_at: null, domain_added_by: null });
  return { ok: true };
}

// ---------------------------------------------------------------- free sub-addresses (<name>.<base>)
const RESERVED = new Set(['www', 'app', 'api', 'admin', 'superadmin', 'super', 'mail', 'email', 'smtp', 'static', 'cdn', 'assets', 'files',
  'help', 'support', 'docs', 'blog', 'status', 'billing', 'pay', 'login', 'signup', 'register', 'auth', 'dashboard', 'archflow', 'test', 'demo', 'staging', 'dev']);
/** Base of organisation sub-addresses: ORG_SUBDOMAIN_BASE, else the super admin's main domain once its wildcard is live. */
function subBase() {
  if (config.subdomainBase) return config.subdomainBase;
  const p = config.platform || {};
  return p.sub_enabled === '1' && p.sub_status === 'active' && p.main_status === 'active' && p.main_domain ? p.main_domain : '';
}
const subdomainsOn = () => !!subBase();
const subHost = (org) => (subBase() && org && org.subdomain ? `${org.subdomain}.${subBase()}` : null);

/** Validate an organisation's chosen sub-address name; returns { name } or { error }. */
function normaliseSub(input) {
  const n = String(input || '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!/^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$/.test(n) || n.includes('--')) return { error: 'Use 3–30 letters, numbers or single hyphens (not at the start or end).' };
  if (RESERVED.has(n)) return { error: `"${n}" is reserved. Please choose another name.` };
  return { name: n };
}
/** Suggest a free name from the organisation name: "Insta Arch Studio" -> "insta-arch-studio" (then -2, -3, ...). */
async function suggestSub(name, exceptOrgId = 0) {
  let base = String(name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 26).replace(/-+$/, '');
  if (base.length < 3) base = `${base || 'org'}-studio`.replace(/^-/, '');
  if (RESERVED.has(base)) base = `${base}-studio`;
  for (let i = 1; i < 500; i += 1) {
    const cand = i === 1 ? base : `${base}-${i}`;
    if (!await db.get('SELECT id FROM orgs WHERE subdomain = ? AND id <> ?', cand, exceptOrgId)) return cand;
  }
  return `${base}-${Date.now() % 100000}`;
}
/** Give the organisation a sub-address if it has none yet. Returns the (fresh) org row. */
async function ensureSub(org) {
  if (!org || org.subdomain) return org;
  await db.update('orgs', org.id, { subdomain: await suggestSub(org.name, org.id) });
  return await db.get('SELECT * FROM orgs WHERE id = ?', org.id);
}
async function setSub(org, input) {
  if (!subdomainsOn()) return { ok: false, error: 'ARCHFLOW sub-addresses are not switched on yet.' };
  const n = normaliseSub(input);
  if (n.error) return { ok: false, error: n.error };
  if (n.name === org.subdomain) return { ok: true, name: n.name };
  if (await db.get('SELECT id FROM orgs WHERE subdomain = ? AND id <> ?', n.name, org.id)) return { ok: false, error: `${n.name}.${subBase()} is already taken. Please choose another name.` };
  await db.update('orgs', org.id, { subdomain: n.name });
  clearCache();
  return { ok: true, name: n.name };
}

/** Primary app hosts that never belong to an organisation. */
function isPlatformHost(host) {
  const own = new URL(config.appUrl).hostname;
  return !host || host === own || host === 'localhost' || host === '127.0.0.1' || host.endsWith('.vercel.app')
    || (subBase() && (host === subBase() || host === `www.${subBase()}`));
}

/** The organisation whose ACTIVE custom domain is this host (cached briefly). */
const cache = new Map();
async function orgForHost(host) {
  host = String(host || '').toLowerCase();
  if (isPlatformHost(host)) return null;
  const c = cache.get(host);
  if (c && c.at > Date.now() - 60000) return c.org;
  let org = null;
  const base = subBase();
  if (base && host.endsWith(`.${base}`)) {
    const label = host.slice(0, -(base.length + 1));
    if (!label.includes('.')) org = await db.get('SELECT id, name, custom_domain, subdomain, logo_name, favicon_name, brand_ver FROM orgs WHERE subdomain = ?', label) || null;
  } else {
    org = await db.get("SELECT id, name, custom_domain, subdomain, logo_name, favicon_name, brand_ver FROM orgs WHERE custom_domain = ? AND domain_status = 'active'", host) || null;
  }
  cache.set(host, { org, at: Date.now() });
  return org;
}
const clearCache = () => cache.clear();

/** Base URL for links in an organisation's emails: its live own domain, else its sub-address, else the platform address. */
const baseUrlFor = (org) => {
  if (org && org.custom_domain && org.domain_status === 'active') return `https://${org.custom_domain}`;
  if (subHost(org)) return `https://${subHost(org)}`;
  return config.appUrl;
};

module.exports = { subBase, apiError, subdomainsOn, subHost, normaliseSub, suggestSub, ensureSub, setSub, api, configured, normalise, isApex, hostLabel, recordsFor, check, connect, disconnect, orgForHost, clearCache, isPlatformHost, baseUrlFor };
