'use strict';
/** Platform super admin: review UPI subscription payments (screenshot) and approve or reject them. */
const router = require('express').Router();
const db = require('../db');
const N = require('../notify');
const B = require('../billing');
const storage = require('../storage');
const { PLANS, isSuperAdmin } = require('../config');
const { requireAuth, httpError } = require('../mw');

const requireSuperAdmin = (req, res, next) => requireAuth(req, res, () => (isSuperAdmin(req.user) ? next() : next(httpError(404, 'Page not found.'))));
router.use('/superadmin', requireSuperAdmin);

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
