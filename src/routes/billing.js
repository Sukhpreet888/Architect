'use strict';
const router = require('express').Router();
const db = require('../db');
const N = require('../notify');
const B = require('../billing');
const S = require('../services');
const { PLANS, ADDONS } = require('../config');
const { requireOrg, perm } = require('../mw');
const { int, inr } = require('../util');
const storage = require('../storage');
const { single, PROOF_EXT } = require('../upload');

router.use('/billing', requireOrg, perm('billing'));

router.get('/billing', async (req, res) => {
  const org = req.org;
  res.render('billing/index', {
    title: 'Billing & subscription', plan: PLANS[org.plan], limits: S.orgLimits(org), usage: await S.orgUsage(org.id),
    monthly: B.monthlyAmount(org), addons: Object.values(ADDONS),
    history: await db.all('SELECT * FROM billing_events WHERE org_id = ? ORDER BY id DESC LIMIT 50', org.id),
    upiLast: await B.upiLatest(org.id),
  });
});

router.post('/billing/addon', async (req, res) => {
  if (req.pendingPlan) { req.flash('error', 'Add-ons can be bought once your plan has been approved by the administrator.'); return res.redirect('/billing'); }
  const r = await B.buyAddon(req.org, req.body.addon, int(req.body.qty) || 1);
  if (!r.ok) { req.flash('error', r.error); return res.redirect('/billing'); }
  req.flash('success', `${r.description} added — new limits applied. ${inr(r.amount)}/month is added to your next UPI payment.`);
  res.redirect('/billing');
});

router.post('/billing/contact', async (req, res) => {
  const email = String(req.body.billing_email || '').trim().toLowerCase();
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { req.flash('error', 'Enter a valid billing email.'); return res.redirect('/billing'); }
  await db.update('orgs', req.org.id, { billing_email: email || null });
  req.flash('success', 'Billing email updated.');
  res.redirect('/billing');
});

// ---- pay by UPI after the trial: scan QR, pay, upload screenshot -> super admin approves -> plan starts
router.post('/billing/upi-payment', (req, res, next) => {
  if (!req.pendingPlan) return next();
  req.flash('error', 'Your plan is waiting for approval by the administrator. You can change plans once it has been approved.');
  res.redirect('/billing');
}, single('screenshot', PROOF_EXT, { quota: false }), async (req, res) => {
  const planKey = String(req.body.plan || '');
  const back = `/billing/checkout?plan=${encodeURIComponent(planKey)}${B.trialActive(req.org) ? '&pay=1' : ''}`;
  const fail = (m) => { if (req.file) storage.remove(req.file.filename); req.flash('error', m); return res.redirect(back); };
  if (req.uploadError) return fail(req.uploadError);
  const usage = await S.orgUsage(req.org.id);
  const limits = S.orgLimits({ ...req.org, plan: planKey });
  if (PLANS[planKey] && (usage.users > limits.users || usage.projects > limits.projects)) {
    return fail(`The ${PLANS[planKey].name} plan allows ${limits.users} users and ${limits.projects} active projects, but you currently use ${usage.users} users and ${usage.projects} projects.`);
  }
  const reference = String(req.body.reference || '').trim().slice(0, 64);
  const r = await B.submitUpiPayment(req.org, planKey, { reference, file: req.file, userId: req.user.id });
  if (!r.ok) return fail(r.error);
  const payment = await db.get('SELECT * FROM plan_payments WHERE id = ?', r.id);
  await N.upiSubmitted(req.org, payment, req.user);
  req.flash('success', 'Thank you! Your payment screenshot was sent for approval. Your plan starts as soon as it is approved — we will email you.');
  res.redirect('/billing');
});
router.get('/billing/upi-payment/:id/screenshot', async (req, res, next) => {
  const p = await db.get('SELECT * FROM plan_payments WHERE id = ? AND org_id = ?', req.params.id, req.org.id);
  if (!p || !(await storage.send(res, p.proof_name, p.proof_original))) return next(require('../mw').httpError(404, 'Screenshot not found.'));
});

router.post('/billing/cancel', async (req, res) => {
  await db.update('orgs', req.org.id, { plan_status: 'cancelled' });
  await B.record(req.org.id, 'subscription', 'Subscription cancelled', 0, 'ok');
  await N.paymentFailed(await db.get('SELECT * FROM orgs WHERE id = ?', req.org.id), 'Your subscription was cancelled and the workspace is now read-only.');
  req.flash('success', 'Subscription cancelled. Choose a plan any time to re-activate.');
  res.redirect('/billing');
});

module.exports = router;
