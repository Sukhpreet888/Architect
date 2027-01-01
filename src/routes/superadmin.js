'use strict';
/**
 * Platform super admin console. The super admin is not part of any workspace or plan: they manage every
 * organisation (plans, trials, suspension, members) and every user, and approve UPI subscription payments.
 */
const router = require('express').Router();
const db = require('../db');
const N = require('../notify');
const B = require('../billing');
const S = require('../services');
const storage = require('../storage');
const { PLANS, ROLES, isSuperAdmin, superAdminEmails, superAdminHost, superAdminUrl } = require('../config');
const { checkPassword } = require('../util');
const { requireAuth, httpError } = require('../mw');
const { today, addDays, int } = require('../util');

// ---- super admin sign-in: only at SUPER_ADMIN_HOST/superadmin (e.g. archflow.exonis.in/superadmin)
const onSuperAdminHost = (req) => req.hostname === superAdminHost();
const loginPage = (res, status, extra = {}) => res.status(status).render('superadmin/login', { title: 'Super admin sign in', ...extra });
router.get('/superadmin/login', (req, res) => {
  if (!onSuperAdminHost(req)) return res.redirect(superAdminUrl('/superadmin/login'));
  if (isSuperAdmin(req.user)) return res.redirect('/superadmin');
  loginPage(res, 200);
});
router.post('/superadmin/login', async (req, res, next) => {
  if (!onSuperAdminHost(req)) return next(httpError(404, 'Page not found.'));
  const email = String(req.body.email || '').trim().toLowerCase();
  const u = superAdminEmails().includes(email) ? await db.get('SELECT * FROM users WHERE email = ?', email) : null;
  if (!u || !u.email_verified || !checkPassword(req.body.password || '', u.password_hash)) return loginPage(res, 401, { errors: ['Invalid email or password.'], email });
  req.session.userId = u.id;
  req.session.orgId = undefined;
  res.redirect('/superadmin');
});

const requireSuperAdmin = (req, res, next) => {
  if (!req.user) return onSuperAdminHost(req) ? res.redirect('/superadmin/login') : next(httpError(404, 'Page not found.'));
  return requireAuth(req, res, () => (isSuperAdmin(req.user) ? next() : next(httpError(404, 'Page not found.'))));
};
router.use('/superadmin', requireSuperAdmin);

// ---- platform settings: ARCHFLOW's own main domain and organisation sub-addresses
router.get('/superadmin/settings', async (req, res) => {
  const P = require('../platform'); const D = require('../domains');
  let p = await P.load(true);
  // a domain still waiting for DNS is re-checked when the page is opened (at most every 30 seconds)
  if (p.main_domain && (p.main_status !== 'active' || (p.sub_enabled === '1' && p.sub_status !== 'active')) && D.configured()
    && (!p.main_checked_at || Date.parse(p.main_checked_at) < Date.now() - 30000)) p = await P.check();
  const { config } = require('../config');
  res.render('superadmin/settings', {
    title: 'Platform settings', p, domainsOn: D.configured(), builtIn: new URL(config.envAppUrl).hostname, mainUrl: config.appUrl,
    saHost: superAdminHost(), saEnv: !!process.env.SUPER_ADMIN_HOST, subEnv: config.subdomainBase, subBase: D.subBase(),
    records: p.main_records ? JSON.parse(p.main_records) : [], subRecords: p.sub_records ? JSON.parse(p.sub_records) : [],
  });
});
const back = (req, res, r, ok) => { if (r.ok) req.flash('success', ok); else req.flash('error', r.error); res.redirect('/superadmin/settings'); };
router.post('/superadmin/settings/domain', async (req, res) => {
  const r = await require('../platform').connect(req.body.domain);
  back(req, res, r, r.ok ? (r.p.main_status === 'active' ? `${r.p.main_domain} is connected and live.` : `${r.p.main_domain} added. Now create the DNS record shown below.`) : '');
});
router.post('/superadmin/settings/domain/check', async (req, res) => {
  const p = await require('../platform').check();
  const live = p.main_status === 'active' && (p.sub_enabled !== '1' || p.sub_status === 'active');
  back(req, res, live ? { ok: true } : { ok: false, error: p.main_note || p.sub_note || 'Not live yet. DNS changes can take up to 24 hours.' }, `${p.main_domain} is live.`);
});
router.post('/superadmin/settings/domain/remove', async (req, res) => back(req, res, await require('../platform').remove(), 'Main domain removed.'));
router.post('/superadmin/settings/domain/main', async (req, res) => {
  const on = req.body.on === '1';
  const r = await require('../platform').useAsMain(on);
  if (r.ok && on) { req.session = null; return res.redirect(superAdminUrl('/superadmin/login')); } // the super admin now signs in on the new address
  back(req, res, r, on ? 'Main address switched.' : 'Main address switched back to the built-in address.');
});
router.post('/superadmin/settings/subaddresses', async (req, res) => {
  const on = req.body.on === '1';
  back(req, res, await require('../platform').subAddresses(on), on ? 'Organisation sub-addresses switched on. They go live once DNS is ready.' : 'Organisation sub-addresses switched off.');
});

const STATUS_LABEL = { trial: 'Trial', trial_ended: 'Trial ended', active: 'Active', past_due: 'Payment due', cancelled: 'Suspended / cancelled' };

/** Every organisation with its admins, member and project counts and subscription state. */
async function orgRows() {
  const orgs = await db.all('SELECT * FROM orgs ORDER BY id DESC');
  const members = await db.all('SELECT m.org_id, m.role, m.active, u.name, u.email FROM memberships m JOIN users u ON u.id = m.user_id');
  const projects = await db.all("SELECT org_id, COUNT(*) AS c FROM projects WHERE status = 'active' GROUP BY org_id");
  const pc = Object.fromEntries(projects.map((p) => [p.org_id, Number(p.c)]));
  return orgs.map((o) => {
    const ms = members.filter((m) => m.org_id === o.id && m.active);
    const sub = S.subscriptionState(o);
    const state = o.plan_status === 'trial' ? (sub.trialDaysLeft < 0 ? 'trial_ended' : 'trial') : o.plan_status;
    return { ...o, admins: ms.filter((m) => m.role === 'admin'), users: ms.length, projects: pc[o.id] || 0, limits: S.orgLimits(o), sub, state };
  });
}

// ---------------------------------------------------------------- overview
router.get('/superadmin', async (req, res) => {
  const orgs = await orgRows();
  const count = (st) => orgs.filter((o) => o.state === st).length;
  const pending = await db.all("SELECT p.*, o.name AS org_name FROM plan_payments p JOIN orgs o ON o.id = p.org_id WHERE p.status = 'pending' ORDER BY p.id");
  const users = (await db.get('SELECT COUNT(*) AS c FROM users')).c;
  const revenue = (await db.get("SELECT COALESCE(SUM(amount), 0) AS s FROM plan_payments WHERE status = 'approved'")).s;
  res.render('superadmin/index', {
    title: 'Platform overview', orgs, pending, users: Number(users), revenue: Number(revenue), STATUS_LABEL,
    counts: { total: orgs.length, trial: count('trial'), active: count('active'), due: count('past_due') + count('trial_ended'), cancelled: count('cancelled') },
    attention: orgs.filter((o) => ['past_due', 'trial_ended'].includes(o.state) || (o.state === 'trial' && o.sub.trialDaysLeft <= 3)),
  });
});

// ---------------------------------------------------------------- organisations
router.get('/superadmin/orgs', async (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const status = String(req.query.status || '');
  let orgs = await orgRows();
  if (status) orgs = orgs.filter((o) => (status === 'due' ? ['past_due', 'trial_ended'].includes(o.state) : o.state === status));
  if (q) orgs = orgs.filter((o) => o.name.toLowerCase().includes(q) || o.admins.some((a) => a.email.toLowerCase().includes(q)));
  res.render('superadmin/orgs', { title: 'Organisations', orgs, q, status, STATUS_LABEL });
});

async function loadOrg(req, res, next) {
  const org = await db.get('SELECT * FROM orgs WHERE id = ?', req.params.id);
  if (!org) return next(httpError(404, 'Organisation not found.'));
  req.target = org; next();
}

router.get('/superadmin/orgs/:id', loadOrg, async (req, res) => {
  const org = req.target;
  const osub = S.subscriptionState(org);
  res.render('superadmin/org', {
    title: org.name, o: org, osub, state: org.plan_status === 'trial' ? (osub.trialDaysLeft < 0 ? 'trial_ended' : 'trial') : org.plan_status,
    limits: S.orgLimits(org), usage: await S.orgUsage(org.id), monthly: B.monthlyAmount(org), PLANS, ROLES, STATUS_LABEL,
    members: await db.all(`SELECT m.id, m.role, m.active, m.created_at, u.id AS user_id, u.name, u.email, u.email_verified
      FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? ORDER BY m.active DESC, u.name`, org.id),
    projects: await db.all('SELECT id, code, name, type, status, client_name, start_date, end_date FROM projects WHERE org_id = ? ORDER BY id DESC', org.id),
    payments: await db.all('SELECT * FROM plan_payments WHERE org_id = ? ORDER BY id DESC', org.id),
    history: await db.all('SELECT * FROM billing_events WHERE org_id = ? ORDER BY id DESC LIMIT 50', org.id),
  });
});

router.post('/superadmin/orgs/:id/trial', loadOrg, async (req, res) => {
  const org = req.target; const back = `/superadmin/orgs/${org.id}`;
  const days = int(req.body.days);
  if (!(days >= 1 && days <= 90)) { req.flash('error', 'Enter between 1 and 90 days.'); return res.redirect(back); }
  if (org.plan_status === 'active') { req.flash('error', 'This organisation has an active plan — extend the plan instead.'); return res.redirect(back); }
  const from = org.trial_ends_at > today() ? org.trial_ends_at : today();
  const ends = addDays(from, days);
  await db.update('orgs', org.id, { plan_status: 'trial', trial_ends_at: ends, next_billing_date: ends });
  await B.record(org.id, 'subscription', `Free trial extended by ${days} day${days === 1 ? '' : 's'} by the ARCHFLOW team (now ends ${ends})`, 0, 'ok');
  req.flash('success', `Trial extended — it now ends on ${ends}.`);
  res.redirect(back);
});

router.post('/superadmin/orgs/:id/activate', loadOrg, async (req, res) => {
  const org = req.target; const back = `/superadmin/orgs/${org.id}`;
  const plan = PLANS[req.body.plan];
  const months = int(req.body.months);
  if (!plan) { req.flash('error', 'Choose a plan.'); return res.redirect(back); }
  if (!(months >= 1 && months <= 24)) { req.flash('error', 'Enter between 1 and 24 months.'); return res.redirect(back); }
  const update = { plan: plan.key, plan_status: 'active' };
  if (plan.key === 'enterprise') {
    const u = int(req.body.custom_users); const p = int(req.body.custom_projects); const g = int(req.body.custom_storage_gb);
    Object.assign(update, {
      custom_users: u > 0 ? u : (org.custom_users || 50), custom_projects: p > 0 ? p : (org.custom_projects || 200),
      custom_storage_mb: g > 0 ? g * 1024 : (org.custom_storage_mb || 500 * 1024),
    });
  }
  // continuing the same active plan: the new period starts after the current one
  const from = org.plan_status === 'active' && org.plan === plan.key && org.next_billing_date > today() ? org.next_billing_date : today();
  update.next_billing_date = addDays(from, 30 * months);
  await db.update('orgs', org.id, update);
  await B.record(org.id, 'subscription', `${plan.name} plan activated by the ARCHFLOW team for ${months} month${months === 1 ? '' : 's'} (until ${update.next_billing_date})`, 0, 'ok');
  await N.subscriptionActivated(await db.get('SELECT * FROM orgs WHERE id = ?', org.id));
  req.flash('success', `${org.name} is now on the ${plan.name} plan until ${update.next_billing_date}.`);
  res.redirect(back);
});

router.post('/superadmin/orgs/:id/suspend', loadOrg, async (req, res) => {
  const org = req.target;
  await db.update('orgs', org.id, { plan_status: 'cancelled' });
  await B.record(org.id, 'subscription', 'Workspace suspended by the ARCHFLOW team', 0, 'ok');
  req.flash('success', `${org.name} is suspended — the workspace is read-only until a plan is activated or paid.`);
  res.redirect(`/superadmin/orgs/${org.id}`);
});

router.post('/superadmin/orgs/:id/members/:mid', loadOrg, async (req, res) => {
  const org = req.target; const back = `/superadmin/orgs/${org.id}`;
  const m = await db.get('SELECT * FROM memberships WHERE id = ? AND org_id = ?', req.params.mid, org.id);
  if (!m) return res.redirect(back);
  const role = ROLES[req.body.role] ? req.body.role : m.role;
  const active = req.body.active === undefined ? m.active : (req.body.active === '1' ? 1 : 0);
  const others = (await db.get("SELECT COUNT(*) AS c FROM memberships WHERE org_id = ? AND role = 'admin' AND active = 1 AND id <> ?", org.id, m.id)).c;
  if (m.role === 'admin' && m.active && (role !== 'admin' || !active) && Number(others) === 0) {
    req.flash('error', 'Every organisation needs at least one active admin. Make someone else admin first.');
    return res.redirect(back);
  }
  await db.update('memberships', m.id, { role, active });
  const u = await db.get('SELECT name FROM users WHERE id = ?', m.user_id);
  req.flash('success', `${u.name}: ${ROLES[role]}${active ? '' : ' (access removed)'}.`);
  res.redirect(back);
});

// ---------------------------------------------------------------- users & architects
router.get('/superadmin/users', async (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const role = ROLES[req.query.role] ? req.query.role : '';
  const users = await db.all('SELECT id, name, email, email_verified, created_at FROM users ORDER BY id DESC');
  const ms = await db.all('SELECT m.user_id, m.role, m.active, o.id AS org_id, o.name AS org_name FROM memberships m JOIN orgs o ON o.id = m.org_id');
  const admins = superAdminEmails();
  let rows = users.map((u) => ({ ...u, superAdmin: admins.includes(u.email.toLowerCase()), memberships: ms.filter((m) => m.user_id === u.id) }));
  if (role) rows = rows.filter((u) => u.memberships.some((m) => m.role === role && m.active));
  if (q) rows = rows.filter((u) => u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q) || u.memberships.some((m) => m.org_name.toLowerCase().includes(q)));
  res.render('superadmin/users', { title: 'Users & architects', rows, q, role, ROLES });
});

router.post('/superadmin/users/:id/verify', async (req, res) => {
  await db.run('UPDATE users SET email_verified = 1 WHERE id = ?', req.params.id);
  req.flash('success', 'Email marked as verified.');
  res.redirect('/superadmin/users');
});

// ---------------------------------------------------------------- UPI payments
router.get('/superadmin/payments', async (req, res) => {
  const rows = await db.all(`SELECT p.*, o.name AS org_name, o.plan_status, u.name AS submitter_name, u.email AS submitter_email, d.name AS decider_name
    FROM plan_payments p JOIN orgs o ON o.id = p.org_id LEFT JOIN users u ON u.id = p.submitted_by LEFT JOIN users d ON d.id = p.decided_by
    ORDER BY CASE WHEN p.status = 'pending' THEN 0 ELSE 1 END, p.id DESC LIMIT 200`);
  res.render('superadmin/payments', { title: 'UPI payments to approve', rows, PLANS });
});

router.get('/superadmin/payments/:id/screenshot', async (req, res, next) => {
  const p = await db.get('SELECT * FROM plan_payments WHERE id = ?', req.params.id);
  if (!p || !(await storage.send(res, p.proof_name, p.proof_original))) return next(httpError(404, 'Screenshot not found.'));
});

router.post('/superadmin/payments/:id/approve', async (req, res) => {
  const r = await B.approveUpiPayment(Number(req.params.id), req.user.id);
  if (!r.ok) { req.flash('error', r.error); return res.redirect('/superadmin/payments'); }
  const org = await db.get('SELECT * FROM orgs WHERE id = ?', r.payment.org_id);
  await N.upiDecision(org, r.payment);
  req.flash('success', `Approved. ${org.name} is now on the ${PLANS[r.payment.plan].name} plan until ${org.next_billing_date}.`);
  res.redirect('/superadmin/payments');
});

router.post('/superadmin/payments/:id/reject', async (req, res) => {
  const note = String(req.body.note || '').trim().slice(0, 500);
  const r = await B.rejectUpiPayment(Number(req.params.id), req.user.id, note);
  if (!r.ok) { req.flash('error', r.error); return res.redirect('/superadmin/payments'); }
  const org = await db.get('SELECT * FROM orgs WHERE id = ?', r.payment.org_id);
  await N.upiDecision(org, r.payment);
  req.flash('success', `Payment from ${org.name} rejected. They have been emailed.`);
  res.redirect('/superadmin/payments');
});

module.exports = router;
