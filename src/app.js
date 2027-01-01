'use strict';
const path = require('path');
const express = require('express');
const cookieSession = require('cookie-session');
const db = require('./db');
const C = require('./config');
const U = require('./util');
const S = require('./services');

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Changes with every deploy, so browsers fetch new CSS instead of a cached copy.
const ASSET_VER = (process.env.VERCEL_GIT_COMMIT_SHA || String(Date.now())).slice(0, 12);
app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: '1h' }));
app.get('/favicon.ico', (req, res) => res.set('Cache-Control', 'public, max-age=86400').sendFile(path.join(__dirname, '..', 'public', 'favicon.ico')));

// ---- health check (add ?db=1 to also check the database connection)
app.get('/health', async (req, res) => {
  const out = { ok: true, database: db.driver(), storage: require('./storage').useSupabase ? 'supabase' : 'local', email: C.config.mail.host ? 'smtp' : 'log-only' };
  if (req.query.smtp) { const v = await require('./email').verifyTransport(); out.smtp = !v.configured ? 'not configured' : v.ok ? 'ok' : `error: ${v.error}`; }
  if (req.query.db) {
    try { await db.get('SELECT 1 AS one'); out.db = 'ok'; } catch (e) { console.error('[health] database error:', e.message); out.ok = false; out.db = 'error — see function logs'; }
  }
  res.status(out.ok ? 200 : 503).json(out);
});

// ---- email reminder job, triggered by Vercel Cron (vercel.json) or any external scheduler
app.get('/cron/reminders', async (req, res) => {
  if (C.config.cronSecret && req.get('authorization') !== `Bearer ${C.config.cronSecret}`) return res.status(401).json({ error: 'unauthorized' });
  await require('./platform').load();
  const result = await require('./scheduler').runReminders();
  console.log('[cron] reminder emails:', JSON.stringify(result));
  res.json(result);
});

// ---- on Vercel the app needs a real database; the embedded one would be wiped on every cold start
app.use((req, res, next) => {
  if (C.config.onVercel && !C.config.databaseUrl) {
    return res.status(503).type('html').send('<h1>ARCHFLOW setup needed</h1><p>Add the <code>DATABASE_URL</code> environment variable (Supabase connection string) in your Vercel project settings, then redeploy.</p>');
  }
  next();
});
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(express.json({ limit: '1mb' }));
app.use(cookieSession({
  name: 'archflow', keys: [C.config.sessionSecret], maxAge: 14 * 24 * 3600 * 1000, sameSite: 'lax', httpOnly: true,
  secure: C.config.appUrl.startsWith('https://'),
}));

// CSRF defence: state-changing requests from a browser must originate from this site.
app.use((req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const src = req.get('origin') || req.get('referer');
  if (!src) return next();
  try { if (new URL(src).host === req.get('host')) return next(); } catch { /* fallthrough */ }
  res.status(403).send('Cross-site request blocked');
});

// flash messages + view helpers
app.use((req, res, next) => {
  req.flash = (type, msg) => { req.session.flash = [...(req.session.flash || []), { type, msg }]; };
  res.locals.flash = req.session.flash || [];
  req.session.flash = undefined;
  Object.assign(res.locals, {
    assetVer: ASSET_VER,
    U, C, icon: require('./icons').icon, logo: require('./icons').logo, wordmark: require('./icons').wordmark, fmtDate: U.fmtDate, fmtBytes: U.fmtBytes, inr: U.inr, esc: U.esc, path: req.path, query: req.query,
    // site photo for a project, or an illustration matching its type when none has been uploaded yet
    projectPhoto: (p) => {
      if (p && p.photo_name) return { url: `/projects/${p.id}/photo?v=${encodeURIComponent(p.photo_name.slice(0, 13))}`, uploaded: true };
      const sub = String((p && p.subtype) || '').toLowerCase();
      const img = /villa/.test(sub) ? 'villa' : /bhk|apartment/.test(sub) ? 'apartment'
        : p && p.type === 'commercial' ? 'commercial' : p && p.type === 'mixed_use' ? 'apartment' : p && p.type === 'exterior' ? 'villa' : 'residential';
      return { url: `/static/img/${img}.jpg`, uploaded: false };
    },
    badge: (st, label) => {
      const cls = { completed: 'green', approved: 'green', paid: 'green', done: 'green', active: 'green', resolved: 'green', sent: 'green',
        in_progress: 'blue', issued: 'blue', in_review: 'blue', review: 'blue', pending: 'amber', submitted: 'blue', scheduled: 'blue', trial: 'blue', logged: 'blue',
        partial: 'amber', revision_required: 'amber', draft: '', disputed: 'amber', open: 'amber', high: 'amber', past_due: 'red', queued: 'amber',
        overdue: 'red', rejected: 'red', urgent: 'red', critical: 'red', failed: 'red', cancelled: '', closed: '' }[st] ?? '';
      const text = label || String(st || '').replace(/_/g, ' ');
      return `<span class="badge${cls ? ` b-${cls}` : ''}">${U.esc(text.charAt(0).toUpperCase() + text.slice(1))}</span>`;
    },
    title: 'ARCHFLOW', domainOrg: null, user: null, isSuperAdmin: false, org: null, role: null, can: () => false, sub: null,
  });
  next();
});

// platform settings (main domain, sub-addresses) set by the super admin; cached for 30 seconds
app.use(async (req, res, next) => { await require('./platform').load(); next(); });

// requests on an organisation's own domain (e.g. projects.yourfirm.com) open that organisation
app.use(async (req, res, next) => {
  req.domainOrg = await require('./domains').orgForHost(req.hostname);
  res.locals.domainOrg = req.domainOrg;
  next();
});

// load session user / organisation / role
app.use(async (req, res, next) => {
  const uid = req.session.userId;
  if (!uid) return next();
  const user = await db.get('SELECT id, name, email, email_verified FROM users WHERE id = ?', uid);
  if (!user) { req.session = null; return next(); }
  req.user = user; res.locals.user = user;
  res.locals.isSuperAdmin = C.isSuperAdmin(user);
  if (res.locals.isSuperAdmin) {
    // the super admin works only at SUPER_ADMIN_HOST (e.g. archflow.exonis.in/superadmin), never on another address
    if (req.hostname !== C.superAdminHost()) { req.session = null; return res.redirect(C.superAdminUrl('/superadmin')); }
    return next(); // the platform super admin works outside every workspace and plan
  }
  let m = req.domainOrg && await db.get('SELECT * FROM memberships WHERE user_id = ? AND org_id = ? AND active = 1', uid, req.domainOrg.id);
  if (!m) m = req.session.orgId && await db.get('SELECT * FROM memberships WHERE user_id = ? AND org_id = ? AND active = 1', uid, req.session.orgId);
  if (!m) m = await db.get('SELECT * FROM memberships WHERE user_id = ? AND active = 1 ORDER BY id LIMIT 1', uid);
  if (m) {
    req.session.orgId = m.org_id;
    req.org = await db.get('SELECT * FROM orgs WHERE id = ?', m.org_id);
    req.role = m.role;
    req.can = (p) => S.can(req.role, p);
    req.sub = S.subscriptionState(req.org);
    req.pendingPlan = await require('./billing').upiPending(req.org.id);
    Object.assign(res.locals, { org: req.org, role: req.role, can: req.can, sub: req.sub, pendingPlan: req.pendingPlan,
      money: (n) => U.fmtMoney(n, req.org.currency),
      orgs: await db.all('SELECT o.id, o.name FROM memberships m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = ? AND m.active = 1', uid) });
  }
  next();
});

app.use(require('./routes/public'));
app.use(require('./routes/auth'));
app.use(require('./routes/onboarding'));
app.use(require('./routes/org'));
app.use(require('./routes/billing'));
app.use(require('./routes/superadmin'));
app.use(require('./routes/dashboard'));
app.use(require('./routes/projects'));
app.use(require('./routes/tasks'));
app.use(require('./routes/documents'));
app.use(require('./routes/approvals'));
app.use(require('./routes/payments'));
app.use(require('./routes/construction'));
app.use(require('./routes/costs'));
app.use(require('./routes/reports'));
app.use(require('./routes/closure'));

app.use((req, res) => res.status(404).render('error', { title: 'Not found', code: 404, message: 'The page you are looking for does not exist.' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.code === '22P02' || err.code === '22003') err = Object.assign(new Error('Not found.'), { status: 404 }); // malformed id in URL
  if (err.status && err.status < 500) return res.status(err.status).render('error', { title: 'Error', code: err.status, message: err.message });
  console.error(err);
  res.status(500).render('error', { title: 'Error', code: 500, message: 'Something went wrong. Please try again.' });
});

module.exports = app;
