'use strict';
/**
 * Subscription billing. There is no card payment: after the free trial customers pay by UPI (scan the QR,
 * upload the "payment successful" screenshot) and a super admin approves it, which starts the plan.
 */
const db = require('./db');
const { PLANS, ADDONS } = require('./config');
const { today, addDays } = require('./util');

function monthlyAmount(org) {
  const plan = PLANS[org.plan];
  const base = plan && plan.price ? plan.price : 0;
  const addons = (org.extra_users || 0) * ADDONS.users.price
    + ((org.extra_projects || 0) / ADDONS.projects.unit) * ADDONS.projects.price
    + ((org.extra_storage_mb || 0) / ADDONS.storage.unit) * ADDONS.storage.price;
  return Math.round((base + addons) * 100) / 100;
}

async function record(orgId, kind, description, amount, status) {
  await db.insert('billing_events', { org_id: orgId, kind, description, amount, status });
}

const trialActive = (org) => org.plan_status === 'trial' && org.trial_ends_at >= today();

/**
 * Choose a plan during the free trial (nothing is paid yet). After the trial a plan only starts when a
 * UPI payment for it is approved by a super admin (see approveUpiPayment).
 */
async function activatePlan(org, planKey, custom = {}) {
  const plan = PLANS[planKey];
  if (!plan) return { ok: false, error: 'Unknown plan.' };
  if (!trialActive(org)) return { ok: false, error: 'Your free trial has ended — pay by UPI and upload the payment screenshot to activate the plan.' };
  const update = { plan: planKey, plan_status: 'trial', next_billing_date: org.trial_ends_at };
  if (planKey === 'enterprise') {
    update.custom_users = custom.users || 50; update.custom_projects = custom.projects || 200; update.custom_storage_mb = (custom.storageGb || 500) * 1024;
  }
  await db.update('orgs', org.id, update);
  await record(org.id, 'subscription', `${plan.name} plan selected — pay by UPI when the trial ends`, 0, 'ok');
  return { ok: true, amount: 0, inTrial: true };
}

/** The billing date has arrived: the workspace pauses until the next UPI payment is approved. */
async function chargeRenewal(org) {
  const amount = monthlyAmount(org);
  if (amount > 0) {
    await db.update('orgs', org.id, { plan_status: 'past_due' });
    await record(org.id, 'renewal', `${PLANS[org.plan].name} plan renewal — awaiting UPI payment`, amount, 'due');
    return { ok: false, error: 'Your monthly subscription is due. Pay by UPI and upload the payment screenshot to continue.', amount };
  }
  await db.update('orgs', org.id, { plan_status: 'active', next_billing_date: addDays(org.next_billing_date || today(), 30) });
  return { ok: true, amount };
}

// ---------------------------------------------------------------- UPI payments (QR + screenshot, approved by a super admin)
const upiPending = async (orgId) => await db.get("SELECT * FROM plan_payments WHERE org_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1", orgId);
const upiLatest = async (orgId) => await db.get('SELECT * FROM plan_payments WHERE org_id = ? ORDER BY id DESC LIMIT 1', orgId);

/** Record a submitted UPI payment (screenshot already stored). The plan starts only when a super admin approves it. */
async function submitUpiPayment(org, planKey, { reference, file, userId }) {
  const plan = PLANS[planKey];
  if (!plan || !plan.price) return { ok: false, error: 'Choose a plan with a fixed monthly price to pay by UPI.' };
  if (!file) return { ok: false, error: 'Upload the payment screenshot.' };
  if (await upiPending(org.id)) return { ok: false, error: 'A payment is already waiting for approval.' };
  const amount = monthlyAmount({ ...org, plan: planKey });
  const id = await db.insert('plan_payments', {
    org_id: org.id, plan: planKey, amount, method: 'upi', reference: reference || null,
    proof_name: file.filename, proof_original: file.originalname, proof_size: file.size || 0, submitted_by: userId,
  });
  await record(org.id, 'payment', `${plan.name} plan — UPI payment submitted for approval`, amount, 'pending');
  return { ok: true, id, amount };
}

/** Super admin approves: the plan starts now and runs for 30 days. */
async function approveUpiPayment(paymentId, adminId) {
  return await db.tx(async () => {
    const p = await db.get('SELECT * FROM plan_payments WHERE id = ? FOR UPDATE', paymentId);
    if (!p || p.status !== 'pending') return { ok: false, error: 'This payment has already been decided.' };
    const plan = PLANS[p.plan];
    const org = await db.get('SELECT * FROM orgs WHERE id = ?', p.org_id);
    // paid early for the next month of the same, still-active plan: the new month starts after the current one
    const from = org.plan_status === 'active' && org.plan === p.plan && org.next_billing_date > today() ? org.next_billing_date : today();
    await db.update('orgs', p.org_id, { plan: p.plan, plan_status: 'active', next_billing_date: addDays(from, 30) });
    await db.update('plan_payments', p.id, { status: 'approved', decided_by: adminId, decided_at: new Date().toISOString() });
    if (org.plan_status === 'trial' && org.trial_ends_at >= today()) await record(p.org_id, 'subscription', 'Free trial ended early — paid plan started', 0, 'ok');
    await record(p.org_id, 'subscription', `${plan.name} plan activated — UPI payment approved`, p.amount, 'paid');
    return { ok: true, payment: { ...p, status: 'approved' } };
  });
}

async function rejectUpiPayment(paymentId, adminId, note) {
  return await db.tx(async () => {
    const p = await db.get('SELECT * FROM plan_payments WHERE id = ? FOR UPDATE', paymentId);
    if (!p || p.status !== 'pending') return { ok: false, error: 'This payment has already been decided.' };
    await db.update('plan_payments', p.id, { status: 'rejected', note: note || null, decided_by: adminId, decided_at: new Date().toISOString() });
    await record(p.org_id, 'payment', `${PLANS[p.plan].name} plan — UPI payment not approved`, p.amount, 'failed');
    return { ok: true, payment: { ...p, status: 'rejected', note: note || null } };
  });
}

/** Add-ons apply straight away and are included in the next monthly UPI payment. */
async function buyAddon(org, key, qty) {
  const a = ADDONS[key];
  if (!a || !(qty >= 1)) return { ok: false, error: 'Invalid add-on.' };
  if (!org.plan) return { ok: false, error: 'Choose a plan first.' };
  const amount = a.price * qty;
  const col = key === 'users' ? 'extra_users' : key === 'projects' ? 'extra_projects' : 'extra_storage_mb';
  await db.run(`UPDATE orgs SET ${col} = ${col} + ? WHERE id = ?`, a.unit * qty, org.id);
  await record(org.id, 'addon', `${a.name} ${a.label} ×${qty} — added to your monthly UPI payment`, amount, 'ok');
  return { ok: true, amount, description: `${a.name} ×${qty}` };
}

module.exports = {
  trialActive, monthlyAmount, activatePlan, chargeRenewal, buyAddon, record,
  upiPending, upiLatest, submitUpiPayment, approveUpiPayment, rejectUpiPayment,
};
