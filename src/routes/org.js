'use strict';
const router = require('express').Router();
const db = require('../db');
const N = require('../notify');
const S = require('../services');
const { ROLES, config } = require('../config');
const D = require('../domains');
const { requireOrg, perm, httpError } = require('../mw');
const { token, isEmail, parseTemplate, int } = require('../util');

router.use('/org', requireOrg);

// ---- organisation profile & preferences
router.get('/org/settings', perm('org_manage'), async (req, res) => {
  let org = await D.ensureSub(req.org); // organisations created before sub-addresses existed get one now
  // a domain waiting for DNS is re-checked when the page is opened (at most every 30 seconds)
  if (org.domain_status === 'pending' && D.configured() && (!org.domain_checked_at || Date.parse(org.domain_checked_at) < Date.now() - 30000)) {
    org = await D.check(org);
    if (org.domain_status === 'active') { D.clearCache(); await N.domainActive(org); }
  }
  const addedBy = org.domain_added_by ? await db.get('SELECT name FROM users WHERE id = ?', org.domain_added_by) : null;
  res.render('org/settings', {
    title: 'Organisation profile & preferences', o: org, addedBy, domainsOn: D.configured(), subOn: D.subdomainsOn(), subHost: D.subHost(org), subBase: D.subBase(),
    records: org.domain_records ? JSON.parse(org.domain_records) : [], platformHost: new URL(config.appUrl).hostname,
  });
});

// ---- branding: logo + browser tab icon (public, so sign-in pages on the organisation's domain can show them)
const upload = require('../upload');
const storage = require('../storage');
const BRAND = { logo: { exts: ['.png', '.jpg', '.jpeg', '.webp'], label: 'Logo' }, favicon: { exts: ['.png', '.ico', '.jpg', '.jpeg', '.webp'], label: 'Tab icon' } };
router.get('/brand/org/:id/:kind', async (req, res, next) => {
  const k = BRAND[req.params.kind] ? req.params.kind : null;
  const o = k && await db.get(`SELECT ${k}_name AS name FROM orgs WHERE id = ?`, int(req.params.id));
  if (!o || !o.name || !(await storage.sendInline(res, o.name))) return next(httpError(404, 'Not found.'));
});
for (const [kind, b] of Object.entries(BRAND)) {
  router.post(`/org/branding/${kind}`, perm('org_manage'), upload.single('file', b.exts, { quota: false }), async (req, res) => {
    if (req.uploadError) req.flash('error', req.uploadError);
    else if (!req.file) req.flash('error', `Choose an image for the ${b.label.toLowerCase()}.`);
    else if (req.file.size > 2 * 1048576) { await storage.remove(req.file.filename); req.flash('error', `${b.label} must be 2 MB or smaller.`); }
    else {
      const old = req.org[`${kind}_name`];
      await db.update('orgs', req.org.id, { [`${kind}_name`]: req.file.filename, brand_ver: String(Date.now()) });
      if (old) await storage.remove(old);
      D.clearCache();
      req.flash('success', `${b.label} updated.`);
    }
    res.redirect('/org/settings#branding');
  });
  router.post(`/org/branding/${kind}/remove`, perm('org_manage'), async (req, res) => {
    const old = req.org[`${kind}_name`];
    if (old) { await db.update('orgs', req.org.id, { [`${kind}_name`]: null, brand_ver: String(Date.now()) }); await storage.remove(old); D.clearCache(); }
    req.flash('success', `${b.label} removed — the ARCHFLOW ${kind === 'logo' ? 'logo' : 'tab icon'} is used instead.`);
    res.redirect('/org/settings#branding');
  });
}

// ---- free ARCHFLOW sub-address
router.post('/org/subdomain', perm('org_manage'), async (req, res) => {
  const r = await D.setSub(req.org, req.body.subdomain);
  if (!r.ok) req.flash('error', r.error); else req.flash('success', `Your ARCHFLOW address is now ${r.name}.${D.subBase()}.`);
  res.redirect('/org/settings#domain');
});

// ---- custom domain
router.post('/org/domain', perm('org_manage'), async (req, res) => {
  const r = await D.connect(req.org, req.body.domain, req.user.id);
  if (!r.ok) req.flash('error', r.error);
  else if (r.org.domain_status === 'active') { D.clearCache(); await N.domainActive(r.org); req.flash('success', `${r.org.custom_domain} is connected and live.`); }
  else req.flash('success', `${r.org.custom_domain} added. Now create the DNS record shown below.`);
  res.redirect('/org/settings#domain');
});
router.post('/org/domain/check', perm('org_manage'), async (req, res) => {
  if (!req.org.custom_domain) return res.redirect('/org/settings#domain');
  const was = req.org.domain_status;
  const org = await D.check(req.org);
  if (org.domain_status === 'active') {
    D.clearCache();
    if (was !== 'active') await N.domainActive(org);
    req.flash('success', `${org.custom_domain} is live.`);
  } else req.flash('error', org.domain_note || 'The DNS record was not found yet. DNS changes can take up to 24 hours.');
  res.redirect('/org/settings#domain');
});
router.post('/org/domain/remove', perm('org_manage'), async (req, res) => {
  const name = req.org.custom_domain;
  const r = await D.disconnect(req.org);
  D.clearCache();
  if (!r.ok) req.flash('error', r.error); else req.flash('success', `${name} removed. Your workspace is still available at ${new URL(config.appUrl).hostname}.`);
  res.redirect('/org/settings#domain');
});
router.post('/org/settings', perm('org_manage'), async (req, res) => {
  const b = req.body;
  if (!String(b.name || '').trim()) { req.flash('error', 'Name is required.'); return res.redirect('/org/settings'); }
  await db.update('orgs', req.org.id, {
    name: b.name.trim(), address: b.address, phone: b.phone, website: b.website, currency: b.currency || 'INR',
    timezone: b.timezone || 'Asia/Kolkata', area_unit: b.area_unit || 'sqft', invoice_prefix: (b.invoice_prefix || 'INV').toUpperCase().slice(0, 8),
    billing_email: b.billing_email,
  });
  req.flash('success', 'Organisation profile saved.');
  res.redirect('/org/settings');
});

// ---- team members, invitations, roles
router.get('/org/team', async (req, res) => {
  res.render('org/team', {
    title: 'Team & roles', members: await S.orgMembers(req.org.id), limits: S.orgLimits(req.org), usage: await S.orgUsage(req.org.id),
    invites: await db.all('SELECT * FROM invites WHERE org_id = ? AND accepted_at IS NULL ORDER BY id DESC', req.org.id),
  });
});
router.post('/org/invite', perm('org_manage'), async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const role = req.body.role;
  if (!isEmail(email) || !ROLES[role]) { req.flash('error', 'Enter a valid email and role.'); return res.redirect('/org/team'); }
  const existing = await db.get('SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? AND u.email = ? AND m.active = 1', req.org.id, email);
  if (existing) { req.flash('error', `${email} is already a member.`); return res.redirect('/org/team'); }
  const usage = await S.orgUsage(req.org.id); const limits = S.orgLimits(req.org);
  if (usage.users + usage.pendingInvites >= limits.users) {
    await N.usageLimitReached(req.org, 'users');
    req.flash('error', `Your plan allows ${limits.users} users. Upgrade or buy a user add-on to invite more.`);
    return res.redirect('/org/team');
  }
  await db.run('DELETE FROM invites WHERE org_id = ? AND email = ? AND accepted_at IS NULL', req.org.id, email);
  const inv = { org_id: req.org.id, email, name: req.body.name, role, token: token(), invited_by: req.user.id };
  await db.insert('invites', inv);
  await N.invite(req.org, inv, req.user);
  req.flash('success', `Invitation emailed to ${email}.`);
  res.redirect('/org/team');
});
router.post('/org/invites/:id/resend', perm('org_manage'), async (req, res) => {
  const inv = await db.get('SELECT * FROM invites WHERE id = ? AND org_id = ? AND accepted_at IS NULL', req.params.id, req.org.id);
  if (inv) { await N.invite(req.org, inv, req.user); req.flash('success', `Invitation re-sent to ${inv.email}.`); }
  res.redirect('/org/team');
});
router.post('/org/invites/:id/revoke', perm('org_manage'), async (req, res) => {
  await db.run('DELETE FROM invites WHERE id = ? AND org_id = ? AND accepted_at IS NULL', req.params.id, req.org.id);
  req.flash('success', 'Invitation revoked.');
  res.redirect('/org/team');
});
router.post('/org/members/:uid', perm('org_manage'), async (req, res, next) => {
  const m = await db.get('SELECT * FROM memberships WHERE org_id = ? AND user_id = ?', req.org.id, req.params.uid);
  if (!m) return next(httpError(404, 'Member not found.'));
  const admins = (await db.get("SELECT COUNT(*) c FROM memberships WHERE org_id = ? AND role = 'admin' AND active = 1", req.org.id)).c;
  const losingAdmin = m.role === 'admin' && m.active && (req.body.action === 'deactivate' || (req.body.role && req.body.role !== 'admin'));
  if (losingAdmin && admins <= 1) { req.flash('error', 'The organisation needs at least one active Admin.'); return res.redirect('/org/team'); }
  const user = await S.userById(m.user_id);
  if (req.body.action === 'deactivate') {
    await db.run('UPDATE memberships SET active = 0 WHERE id = ?', m.id);
    req.flash('success', `${user.name} deactivated.`);
  } else if (req.body.action === 'activate') {
    const usage = await S.orgUsage(req.org.id);
    if (usage.users >= S.orgLimits(req.org).users) { req.flash('error', 'User limit reached for your plan.'); return res.redirect('/org/team'); }
    await db.run('UPDATE memberships SET active = 1 WHERE id = ?', m.id);
    req.flash('success', `${user.name} re-activated.`);
  } else if (ROLES[req.body.role] && req.body.role !== m.role) {
    await db.run('UPDATE memberships SET role = ? WHERE id = ?', req.body.role, m.id);
    await N.roleChanged(req.org, user, req.body.role);
    req.flash('success', `${user.name} is now ${ROLES[req.body.role]}.`);
  }
  res.redirect('/org/team');
});

// ---- project templates (phases, subphases, tasks, deliverables, approvals) with versions
router.get('/org/templates', async (req, res) => {
  await S.ensureDefaultTemplate(req.org.id, req.user.id);
  const all = await db.all('SELECT t.*, u.name author FROM templates t LEFT JOIN users u ON u.id = t.created_by WHERE t.org_id = ? ORDER BY t.family_id, t.version DESC', req.org.id);
  res.render('org/templates', { title: 'Project templates', templates: all });
});
router.get('/org/templates/new', perm('project_manage'), async (req, res) => {
  const base = req.query.from ? await db.get('SELECT * FROM templates WHERE id = ? AND org_id = ?', req.query.from, req.org.id) : null;
  res.render('org/template-edit', { title: 'New template', tpl: { name: base ? `${base.name} (copy)` : '', body: base ? base.body : '' }, isNew: true, parsed: null });
});
router.get('/org/templates/:id', async (req, res, next) => {
  const tpl = await db.get('SELECT * FROM templates WHERE id = ? AND org_id = ?', req.params.id, req.org.id);
  if (!tpl) return next(httpError(404, 'Template not found.'));
  const versions = await db.all('SELECT t.*, u.name author FROM templates t LEFT JOIN users u ON u.id = t.created_by WHERE t.family_id = ? ORDER BY version DESC', tpl.family_id);
  res.render('org/template-edit', { title: tpl.name, tpl, versions, isNew: false, parsed: parseTemplate(tpl.body) });
});
router.post('/org/templates', perm('project_manage'), async (req, res) => {
  const name = String(req.body.name || '').trim();
  const { errors } = parseTemplate(req.body.body);
  if (!name) errors.unshift('Template name is required.');
  const familyId = int(req.body.family_id);
  if (errors.length) {
    return res.status(422).render('org/template-edit', { title: 'Template', tpl: { ...req.body, family_id: familyId }, isNew: !familyId, errors, parsed: null });
  }
  const id = await db.tx(async () => {
    if (familyId) {
      const fam = await db.get('SELECT MAX(version) v FROM templates WHERE family_id = ? AND org_id = ?', familyId, req.org.id);
      if (!fam || fam.v == null) throw httpError(404, 'Template not found.');
      await db.run('UPDATE templates SET is_current = 0 WHERE family_id = ?', familyId);
      return await db.insert('templates', { org_id: req.org.id, family_id: familyId, name, version: fam.v + 1, body: req.body.body, notes: req.body.notes, created_by: req.user.id });
    }
    const nid = await db.insert('templates', { org_id: req.org.id, name, version: 1, body: req.body.body, notes: req.body.notes, created_by: req.user.id });
    await db.run('UPDATE templates SET family_id = ? WHERE id = ?', nid, nid);
    return nid;
  });
  req.flash('success', familyId ? 'New template version saved for future projects.' : 'Template saved.');
  res.redirect(`/org/templates/${id}`);
});

// ---- email log (audit of every notification / reminder email)
router.get('/org/emails', perm('org_manage'), async (req, res) => {
  const cat = req.query.category;
  const rows = cat
    ? await db.all('SELECT id, to_email, subject, category, status, error, created_at FROM email_log WHERE org_id = ? AND category = ? ORDER BY id DESC LIMIT 300', req.org.id, cat)
    : await db.all('SELECT id, to_email, subject, category, status, error, created_at FROM email_log WHERE org_id = ? ORDER BY id DESC LIMIT 300', req.org.id);
  res.render('org/emails', { title: 'Email log', rows, cat });
});
router.get('/org/emails/:id', perm('org_manage'), async (req, res, next) => {
  const row = await db.get('SELECT * FROM email_log WHERE id = ? AND org_id = ?', req.params.id, req.org.id);
  if (!row) return next(httpError(404, 'Email not found.'));
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
  res.type('html').send(row.body_html);
});
router.post('/org/reminders/run', perm('org_manage'), async (req, res) => {
  const r = await require('../scheduler').runReminders();
  req.flash('success', `Reminder run complete — ${r.total} email(s) sent.`);
  res.redirect('/org/emails');
});

module.exports = router;
