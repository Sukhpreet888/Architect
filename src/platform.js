'use strict';
/**
 * Platform settings managed by the super admin (Platform settings page), stored in archflow.platform_settings:
 *  - main domain (e.g. archflow.exonis.in): registered on the Vercel project, checked like an organisation domain,
 *    and — once live and switched on — used as ARCHFLOW's main address (APP_URL) and the super admin address;
 *  - free organisation sub-addresses under the main domain (wildcard *.<main domain> on Vercel).
 * Values are cached for 30 seconds per server instance. Environment variables (APP_URL, ORG_SUBDOMAIN_BASE,
 * SUPER_ADMIN_HOST) still work and SUPER_ADMIN_HOST always wins, as an emergency way back in.
 */
const db = require('./db');
const { config } = require('./config');
const D = require('./domains');

let loadedAt = 0;
async function load(force = false) {
  if (!force && Date.now() - loadedAt < 30000) return config.platform;
  const p = {};
  for (const r of await db.all('SELECT key, value FROM archflow.platform_settings')) p[r.key] = r.value;
  config.platform = p;
  loadedAt = Date.now();
  D.clearCache();
  return p;
}
async function set(patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined) await db.run('DELETE FROM archflow.platform_settings WHERE key = ?', k);
    else {
      await db.run(`INSERT INTO archflow.platform_settings (key, value) VALUES (?, ?)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, k, String(v));
    }
  }
  return await load(true);
}
const MAIN_KEYS = ['main_domain', 'main_status', 'main_records', 'main_note', 'main_checked_at', 'main_verified_at', 'main_added_at', 'use_as_main'];
const SUB_KEYS = ['sub_enabled', 'sub_status', 'sub_records', 'sub_note', 'sub_checked_at'];
const clearKeys = (keys) => Object.fromEntries(keys.map((k) => [k, null]));
const vercelNs = (ns) => (ns || []).length > 0 && ns.every((n) => /vercel-dns\.com\.?$/i.test(n));
const VERCEL_NS = ['ns1.vercel-dns.com', 'ns2.vercel-dns.com'];

/** Ask Vercel whether the main domain (and, when switched on, the wildcard for sub-addresses) is live. */
async function check() {
  const p = await load(true);
  const d = p.main_domain;
  if (!d) return p;
  const now = new Date().toISOString();
  const patch = { main_checked_at: now };
  let cfg = null;
  try {
    let pd = await D.api.get(d);
    if (pd.ok && pd.json && pd.json.verified === false) { const v = await D.api.verify(d); if (v.ok) pd = v; }
    const c = await D.api.config(d);
    cfg = c.ok ? c.json : null;
    if (!pd.ok) patch.main_note = D.apiError(pd);
    else {
      patch.main_records = JSON.stringify(D.recordsFor(d, pd.json, cfg));
      const live = pd.json.verified !== false && !!cfg && cfg.misconfigured === false;
      patch.main_status = live ? 'active' : 'pending';
      patch.main_note = live ? null : 'Record not found yet.';
      if (live && p.main_status !== 'active') patch.main_verified_at = now;
      if (!live) patch.use_as_main = null; // never keep a broken address as the main address
    }
  } catch (e) {
    patch.main_note = 'Could not reach the domain service. We will try again.';
  }
  if (p.sub_enabled === '1') {
    patch.sub_checked_at = now;
    try {
      let wd = await D.api.get(`*.${d}`);
      if (wd.ok && wd.json && wd.json.verified === false) { const v = await D.api.verify(`*.${d}`); if (v.ok) wd = v; }
      const recs = [];
      const onVercelNs = vercelNs(cfg && cfg.nameservers);
      if (!onVercelNs) VERCEL_NS.forEach((ns) => recs.push({ type: 'NS', name: `${d.split('.').slice(-2).join('.')} (at your registrar)`, value: ns }));
      for (const v of (wd.ok && wd.json && wd.json.verification) || []) recs.push({ type: v.type, name: D.hostLabel(v.domain), value: v.value });
      const live = wd.ok && wd.json.verified !== false && onVercelNs;
      patch.sub_status = live ? 'active' : 'pending';
      patch.sub_records = JSON.stringify(recs);
      patch.sub_note = live ? null : !wd.ok ? D.apiError(wd) : !onVercelNs ? 'The domain does not use Vercel nameservers yet.' : 'Ownership not confirmed yet.';
    } catch (e) {
      patch.sub_note = 'Could not reach the domain service. We will try again.';
    }
  }
  return await set(patch);
}

/** Add or change the main domain. */
async function connect(input) {
  if (!D.configured()) return { ok: false, error: 'Add VERCEL_TOKEN, VERCEL_PROJECT_ID and VERCEL_TEAM_ID in Vercel first.' };
  const p = await load(true);
  if (p.use_as_main === '1') return { ok: false, error: 'Switch off "Use as main address" before changing the domain.' };
  let d = String(input || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').split(/[/?#]/)[0].replace(/:\d+$/, '').replace(/\.$/, '');
  if (!/^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d)) return { ok: false, error: `"${d || input}" is not a valid domain name.` };
  if (d.endsWith('.vercel.app') || d.endsWith('.vercel.sh')) return { ok: false, error: 'Use a domain you own, not a Vercel address.' };
  if (await db.get('SELECT id FROM orgs WHERE custom_domain = ? OR custom_domain LIKE ?', d, `%.${d}`)) return { ok: false, error: 'An organisation already uses this domain (or an address under it). Remove it from that organisation first.' };
  if (d === p.main_domain) return { ok: true, p: await check() };
  let r = await D.api.add(d);
  if (!r.ok) {
    const existing = await D.api.get(d).catch(() => ({ ok: false }));
    if (existing.ok && existing.json && (!existing.json.projectId || existing.json.projectId === config.vercel.projectId)) r = existing;
    else return { ok: false, error: D.apiError(r) };
  }
  if (p.main_domain) await removeFromVercel(p.main_domain, p.sub_enabled === '1');
  await set({ ...clearKeys([...MAIN_KEYS, ...SUB_KEYS]), main_domain: d, main_status: 'pending', main_added_at: new Date().toISOString(),
    main_records: JSON.stringify(D.recordsFor(d, r.json, null)) });
  return { ok: true, p: await check() };
}
async function removeFromVercel(d, withWildcard) {
  if (withWildcard) await D.api.remove(`*.${d}`).catch(() => {});
  await D.api.remove(d).catch(() => {});
}
async function remove() {
  const p = await load(true);
  if (!p.main_domain) return { ok: true };
  if (p.use_as_main === '1') return { ok: false, error: 'Switch off "Use as main address" before removing the domain.' };
  if (D.configured()) await removeFromVercel(p.main_domain, p.sub_enabled === '1');
  await set(clearKeys([...MAIN_KEYS, ...SUB_KEYS]));
  return { ok: true };
}
/** Use the live main domain as ARCHFLOW's main address (emails, sign-in, super admin) — or go back to the built-in one. */
async function useAsMain(on) {
  const p = await load(true);
  if (on && p.main_status !== 'active') return { ok: false, error: 'The domain must be live (Active) before it can become the main address.' };
  await set({ use_as_main: on ? '1' : null });
  return { ok: true };
}
/** Switch free organisation sub-addresses (<name>.<main domain>) on or off. */
async function subAddresses(on) {
  const p = await load(true);
  if (!p.main_domain) return { ok: false, error: 'Add the main domain first.' };
  if (on) {
    if (!D.configured()) return { ok: false, error: 'Add VERCEL_TOKEN, VERCEL_PROJECT_ID and VERCEL_TEAM_ID in Vercel first.' };
    const r = await D.api.add(`*.${p.main_domain}`);
    if (!r.ok) {
      const existing = await D.api.get(`*.${p.main_domain}`).catch(() => ({ ok: false }));
      if (!existing.ok) return { ok: false, error: D.apiError(r) };
    }
    await set({ sub_enabled: '1', sub_status: 'pending' });
    await check();
  } else {
    if (D.configured()) await D.api.remove(`*.${p.main_domain}`).catch(() => {});
    await set(clearKeys(SUB_KEYS));
  }
  return { ok: true };
}

module.exports = { load, set, check, connect, remove, useAsMain, subAddresses, VERCEL_NS };
