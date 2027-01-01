'use strict';
const router = require('express').Router();
const db = require('../db');
const N = require('../notify');
const B = require('../billing');
const S = require('../services');
const { PLANS, config, isSuperAdmin } = require('../config');
const { requireAuth, requireOrg, perm } = require('../mw');
const { addDays, today, int, fmtDate, inr } = require('../util');

// the platform super admin manages all organisations and never creates or joins one
router.use('/onboarding', (req, res, next) => (req.user && isSuperAdmin(req.user) ? res.redirect('/superadmin') : next()));
router.get('/onboarding/workspace', requireAuth, (req, res) => {
  res.render('onboarding/workspace', { title: 'Create your workspace', form: { billing_email: req.user.email } });
});
router.post('/onboarding/workspace', requireAuth, async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(422).render('onboarding/workspace', { title: 'Create your workspace', form: req.body, errors: ['Organisation name is required.'] });
  const orgId = await db.tx(async () => {
    const id = await db.insert('orgs', {
      name, phone: req.body.phone, address: req.body.address, currency: req.body.currency || 'INR',
      area_unit: req.body.area_unit || 'sqft', billing_email: req.body.billing_email || req.user.email,
      plan_status: 'trial', trial_ends_at: addDays(today(), config.trialDays),
    });
    await db.update('orgs', id, { subdomain: await require('../domains').suggestSub(name, id) }); // free sub-address, e.g. instaarch.archflow.exonis.in
    await db.insert('memberships', { org_id: id, user_id: req.user.id, role: 'admin' }); // first user = Organisation Admin
    await S.ensureDefaultTemplate(id, req.user.id);
    return id;
  });
  req.session.orgId = orgId;
  await N.workspaceCreated(await db.get('SELECT * FROM orgs WHERE id = ?', orgId), req.user);
  req.flash('success', `Workspace created. Your ${config.trialDays}-day free trial is active — nothing to pay until it ends.`);
  res.redirect('/dashboard');
});

// ---- plan selection & checkout (shared by onboarding and billing upgrades)
/** A plan was chosen and paid for; it is waiting for approval, so the other plans are not offered. */
const awaitingApproval = (req, res, next) => {
  if (!req.pendingPlan) return next();
  if (req.method === 'POST') req.flash('error', 'Your plan is waiting for approval by the administrator. You can change plans once it has been approved.');
  res.redirect('/billing');
};
router.get(['/onboarding/plan', '/billing/plans'], requireOrg, perm('billing'), awaitingApproval, (req, res) => {
  res.render('billing/plans', { title: 'Select a subscription plan', plans: Object.values(PLANS), onboarding: req.path.startsWith('/onboarding') });
});
router.get('/billing/checkout', requireOrg, perm('billing'), awaitingApproval, async (req, res) => {
  const plan = PLANS[req.query.plan];
  if (!plan) return res.redirect('/billing/plans');
  const usage = await S.orgUsage(req.org.id);
  const upiLast = await B.upiLatest(req.org.id);
  res.render('billing/checkout', {
    title: `Checkout — ${plan.name}`, plan, usage, onboarding: req.query.onboarding === '1',
    upi: config.upi, upiLast, upiAmount: B.monthlyAmount({ ...req.org, plan: plan.key }),
  });
});
router.post('/billing/checkout', requireOrg, perm('billing'), awaitingApproval, async (req, res) => {
  const plan = PLANS[req.body.plan];
  const onboarding = req.body.onboarding === '1';
  const fail = (msg) => { req.flash('error', msg); return res.redirect(`/billing/checkout?plan=${req.body.plan}${onboarding ? '&onboarding=1' : ''}`); };
  if (!plan) return fail('Choose a plan.');
  const usage = await S.orgUsage(req.org.id);
  const custom = { users: int(req.body.custom_users), projects: int(req.body.custom_projects), storageGb: int(req.body.custom_storage_gb) };
  const limits = S.orgLimits({ ...req.org, plan: plan.key, custom_users: custom.users, custom_projects: custom.projects, custom_storage_mb: custom.storageGb && custom.storageGb * 1024 });
  if (usage.users > limits.users || usage.projects > limits.projects) {
    return fail(`The ${plan.name} plan allows ${limits.users} users and ${limits.projects} active projects, but you currently use ${usage.users} users and ${usage.projects} projects.`);
  }
  if (!B.trialActive(req.org)) {
    if (!plan.price) return fail(`Contact ${config.mail.sales} to activate the ${plan.name} plan.`);
    return fail(`Your free trial has ended. Pay ${inr(B.monthlyAmount({ ...req.org, plan: plan.key }))} by UPI and upload the payment screenshot to activate the ${plan.name} plan.`);
  }
  const result = await B.activatePlan(req.org, plan.key, custom);
  if (!result.ok) return fail(result.error);
  await N.subscriptionActivated(await db.get('SELECT * FROM orgs WHERE id = ?', req.org.id));
  req.flash('success', `${plan.name} plan selected — nothing to pay until your trial ends on ${fmtDate(req.org.trial_ends_at)}, then pay by UPI. New limits applied.`);
  res.redirect(onboarding ? '/dashboard' : '/billing');
});

router.post('/switch-org', requireAuth, async (req, res) => {
  const m = await db.get('SELECT * FROM memberships WHERE user_id = ? AND org_id = ? AND active = 1', req.user.id, req.body.org_id);
  if (m) req.session.orgId = m.org_id;
  res.redirect('/dashboard');
});

module.exports = router;
