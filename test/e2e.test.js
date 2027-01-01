'use strict';
/* End-to-end walk through the ARCHFLOW flow, in-process, against a throwaway database. */
const os = require('os');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'archflow-test-'));
process.env.SMTP_HOST = '';
process.env.DATABASE_URL = ''; // embedded Postgres for tests
process.env.SUPABASE_URL = '';
process.env.BOOTSTRAP_FIRST_USER = '0';
process.env.SUPER_ADMIN_EMAILS = 'owner@archflow.test';
process.env.SUPER_ADMIN_HOST = '127.0.0.1'; // the test server's address; the super admin signs in only here, at /superadmin

const app = require('../src/app');
const db = require('../src/db');
const U = require('../src/util');
const { runReminders } = require('../src/scheduler');

let server; let base;
test.before(async () => {
  await db.ready();
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  process.env.APP_URL = base;
});
test.after(async () => { server.close(); U.setToday(null); await db.end(); });

function client() {
  const jar = new Map();
  async function req(method, url, body, { multipart, json, host } = {}) {
    const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
    if (host) headers['x-forwarded-host'] = host; // simulate a request on an organisation's custom domain
    let payload;
    if (multipart) payload = multipart;
    else if (json) { headers['content-type'] = 'application/json'; headers.accept = 'application/json'; payload = JSON.stringify(json); }
    else if (body) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      const p = new URLSearchParams();
      for (const [k, v] of Object.entries(body)) [].concat(v).forEach((x) => p.append(k, x));
      payload = p.toString();
    }
    const res = await fetch(base + url, { method, headers, body: payload, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    const text = res.headers.get('content-type')?.includes('text') || res.headers.get('content-type')?.includes('json') ? await res.text() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, location: res.headers.get('location'), text, type: res.headers.get('content-type') };
  }
  return { get: (u, o) => req('GET', u, null, o), post: (u, b, o) => req('POST', u, b, o) };
}
const emails = async (where = '1=1', ...a) => await db.all(`SELECT * FROM email_log WHERE ${where} ORDER BY id`, ...a);
const lastId = async () => ((await db.get('SELECT MAX(id) m FROM email_log')).m || 0);

async function signup(c, name, email) {
  let r = await c.post('/register', { name, email, password: 'password123' });
  assert.equal(r.location, '/verify-pending');
  const u = await db.get('SELECT * FROM users WHERE email = ?', email);
  const linkMails = async () => emails('to_email = ? AND subject = ?', email, 'Verify your email for ARCHFLOW');
  let mails = await linkMails();
  assert.equal(mails.length, 1, 'verification email sent to the entered address');
  const linkOf = (m) => m.body_html.match(/href="https?:\/\/[^"]+(\/verify\/[0-9a-f]{32,})"/)[1];
  const link1 = linkOf(mails[0]);
  assert.ok(mails[0].body_html.includes(`href="${require('../src/config').config.appUrl}/verify/`), 'link points at the portal');
  r = await c.get('/verify-pending');
  assert.match(r.text, /verification link/);
  // resend is rate-limited, then issues a fresh link and the old one stops working
  await c.post('/verify/resend', {});
  assert.equal((await linkMails()).length, 1, 'resend blocked during cooldown');
  await db.run('UPDATE users SET verify_sent_at = ? WHERE id = ?', new Date(Date.now() - 61000).toISOString(), u.id);
  await c.post('/verify/resend', {});
  mails = await linkMails();
  assert.equal(mails.length, 2, 'new link sent after cooldown');
  const link2 = linkOf(mails[1]);
  r = await c.get(link1);
  assert.equal((await db.get('SELECT email_verified FROM users WHERE id = ?', u.id)).email_verified, 0, 'old link no longer valid');
  // an expired link is refused
  await db.run('UPDATE users SET verify_expires = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), u.id);
  r = await c.get(link2);
  assert.equal(r.location, '/verify-pending');
  assert.equal((await db.get('SELECT email_verified FROM users WHERE id = ?', u.id)).email_verified, 0, 'expired link refused');
  await db.run('UPDATE users SET verify_expires = ? WHERE id = ?', new Date(Date.now() + 3600000).toISOString(), u.id);
  // clicking the link verifies the account and continues into the portal
  r = await c.get(link2);
  assert.equal(r.location, '/dashboard');
  assert.equal((await db.get('SELECT email_verified FROM users WHERE id = ?', u.id)).email_verified, 1);
  r = await c.get(link2);
  assert.equal(r.location, '/verify-pending', 'link is single-use');
  return u.id;
}

const S = {};
test('ARCHFLOW full flow', async (t) => {
  const admin = client();

  await t.test('register, verify email, create workspace, trial, choose plan', async () => {
    S.adminId = await signup(admin, 'Asha Admin', 'asha@studio.test');
    let r = await admin.get('/dashboard');
    assert.equal(r.location, '/onboarding/workspace');
    r = await admin.post('/onboarding/workspace', { name: 'Studio Asha', currency: 'INR', area_unit: 'sqft', billing_email: 'billing@studio.test' });
    assert.equal(r.location, '/dashboard', 'straight into the app — no card or plan needed during the trial');
    const org = await db.get('SELECT * FROM orgs');
    S.orgId = org.id;
    assert.equal(org.plan_status, 'trial');
    assert.equal(U.daysBetween(U.today(), org.trial_ends_at), 15);
    assert.equal((await db.get('SELECT role FROM memberships WHERE user_id = ?', S.adminId)).role, 'admin');
    r = await admin.get('/dashboard');
    assert.equal(r.status, 200, 'not forced to the plan page during the trial');
    assert.match(r.text, /nothing to pay until/);
    // choose a plan during the trial: nothing to pay, no card form anywhere
    r = await admin.post('/billing/checkout', { plan: 'studio', onboarding: '1' });
    assert.equal(r.location, '/dashboard');
    let o = await db.get('SELECT plan, card_last4, plan_status FROM orgs');
    assert.deepEqual([o.plan, o.card_last4, o.plan_status], ['studio', null, 'trial']);
    for (const page of ['/billing/checkout?plan=studio', '/billing']) {
      r = await admin.get(page);
      assert.doesNotMatch(r.text, /card_number|Card number|CVC/, `no card payment on ${page}`);
    }
    assert.equal((await admin.post('/billing/payment-method', {})).status, 404, 'card route removed');
    r = await admin.get('/dashboard');
    assert.equal(r.status, 200);
    assert.match(r.text, /Organisation dashboard/);
  });

  const pm = client(); const arch = client(); const acct = client(); const site = client();
  await t.test('organisation setup: profile, invites, roles, template version', async () => {
    let r = await admin.post('/org/settings', { name: 'Studio Asha', currency: 'INR', area_unit: 'sqft', invoice_prefix: 'SA', timezone: 'Asia/Kolkata', billing_email: 'billing@studio.test' });
    assert.equal(r.location, '/org/settings');
    for (const [c, email, role, name] of [[pm, 'pm@studio.test', 'pm', 'Priya PM'], [arch, 'arjun@studio.test', 'architect', 'Arjun Architect'], [acct, 'acc@studio.test', 'accountant', 'Anil Accounts'], [site, 'sam@studio.test', 'site_engineer', 'Sam Site']]) {
      r = await admin.post('/org/invite', { email, role, name });
      assert.equal(r.location, '/org/team');
      const inv = await db.get('SELECT * FROM invites WHERE email = ?', email);
      assert.ok((await emails('to_email = ? AND category = ?', email, 'team')).length, 'invite emailed');
      r = await c.post(`/invite/${inv.token}`, { name, password: 'password123' });
      assert.equal(r.location, '/dashboard');
      S[role] = (await db.get('SELECT id FROM users WHERE email = ?', email)).id;
    }
    // plan limit: studio = 5 users
    r = await admin.post('/org/invite', { email: 'six@studio.test', role: 'architect' });
    assert.ok(!await db.get("SELECT 1 FROM invites WHERE email = 'six@studio.test'"), 'user limit enforced');
    // role change emails the user
    r = await admin.post(`/org/members/${S.architect}`, { role: 'lead_architect' });
    assert.ok((await emails("to_email = 'arjun@studio.test' AND subject LIKE '%Lead Architect%'")).length);
    await admin.post(`/org/members/${S.architect}`, { role: 'architect' });
    // accountant cannot create projects
    r = await acct.get('/projects/new');
    assert.equal(r.status, 403);
    // template new version
    const tpl = await db.get('SELECT * FROM templates');
    r = await admin.post('/org/templates', { family_id: tpl.family_id, name: tpl.name, body: `${tpl.body}\nPhase: Post-occupancy Review\n  Task: Client feedback survey`, notes: 'added POE' });
    const v2 = await db.get('SELECT * FROM templates WHERE version = 2');
    assert.ok(v2 && v2.is_current === 1);
    assert.equal((await db.get('SELECT is_current FROM templates WHERE id = ?', tpl.id)).is_current, 0);
    S.templateId = v2.id;
  });

  await t.test('create project (2 steps) and generate workflow', async () => {
    let r = await pm.post('/projects/new/step1', { type: 'residential', subtype: 'Villa', plot_area: '4000', built_up_area: '3200', area_unit: 'sqft' });
    assert.equal(r.location, '/projects/new/step2');
    const start = U.today(); const end = U.addDays(start, 330);
    const before = await lastId();
    r = await pm.post('/projects', { name: 'Villa Serenity', client_name: 'Mr Rao', client_email: 'client@rao.test', start_date: start, end_date: end, scope: 'design_construction', construction_budget: '1000000', manager_id: String(S.pm), template_id: String(S.templateId), members: [String(S.architect), String(S.site_engineer), String(S.accountant)] });
    assert.match(r.location, /^\/projects\/\d+$/);
    S.pid = Number(r.location.split('/').pop());
    const phases = await db.all('SELECT * FROM phases WHERE project_id = ? ORDER BY seq', S.pid);
    assert.equal(phases.length, 11);
    assert.equal(phases[0].status, 'in_progress');
    assert.ok(phases.every((p) => p.status !== 'na'), 'construction scope -> all phases applicable');
    assert.ok((await db.get('SELECT COUNT(*) c FROM tasks WHERE project_id = ?', S.pid)).c >= 20);
    assert.ok((await db.get('SELECT COUNT(*) c FROM deliverables WHERE project_id = ?', S.pid)).c >= 10);
    assert.ok((await db.get("SELECT COUNT(*) c FROM approvals WHERE project_id = ? AND status = 'draft'", S.pid)).c >= 4);
    assert.ok((await emails('id > ? AND category = ?', before, 'project')).length >= 4, 'team emailed');
    r = await pm.get(`/projects/${S.pid}`);
    assert.equal(r.status, 200);
    // design-only project: construction-only phases are left out by default (not created at all)
    await pm.post('/projects/new/step1', { type: 'commercial', subtype: 'Retail', plot_area: '900', area_unit: 'sqm' });
    r = await pm.post('/projects', { name: 'Retail Fitout', scope: 'design', start_date: start, manager_id: String(S.pm) });
    S.pid2 = Number(r.location.split('/').pop());
    const p2 = await db.all('SELECT * FROM phases WHERE project_id = ? ORDER BY seq', S.pid2);
    assert.equal(p2.length, 9);
    assert.ok(!p2.some((p) => /Tendering|Construction Administration/.test(p.name)));
    r = await pm.get(`/projects/${S.pid2}/construction`);
    assert.match(r.text, /module is available for <b>Design \+ Construction<\/b> projects only/);

    // choose exactly which phases a project gets
    r = await pm.get('/projects/new/step2');
    assert.equal(r.location, '/projects/new', 'draft consumed');
    await pm.post('/projects/new/step1', { type: 'exterior', subtype: 'Facade', plot_area: '300', area_unit: 'sqm' });
    r = await pm.get('/projects/new/step2');
    assert.match(r.text, /Project phases/);
    r = await pm.post('/projects', { name: 'Facade only', scope: 'design', start_date: start, manager_id: String(S.pm), phases_submitted: '1' });
    assert.equal(r.location, '/projects/new/step2', 'at least one phase required');
    r = await pm.post('/projects', { name: 'Facade only', scope: 'design', start_date: start, manager_id: String(S.pm), phases_submitted: '1', phases: ['0', '2', '9'] });
    S.pid3 = Number(r.location.split('/').pop());
    let p3 = await db.all('SELECT * FROM phases WHERE project_id = ? ORDER BY seq', S.pid3);
    assert.deepEqual(p3.map((p) => [p.seq, p.name]), [[1, 'Pre-design & Client Brief'], [2, 'Concept Design'], [3, 'Handover & Closeout']]);
    assert.equal(p3[0].status, 'in_progress');
    assert.ok((await db.get('SELECT COUNT(*) c FROM tasks WHERE project_id = ?', S.pid3)).c === 6);

    // manage phases after creation: add a template phase in position 2, add a custom one, remove an untouched one
    r = await pm.get(`/projects/${S.pid3}/phases`);
    assert.match(r.text, /Manage phases/);
    await pm.post(`/projects/${S.pid3}/phases/add`, { template_phase: '1', after_seq: '1' });
    await pm.post(`/projects/${S.pid3}/phases/add`, { name: 'Interior Styling', after_seq: '4' });
    p3 = await db.all('SELECT * FROM phases WHERE project_id = ? ORDER BY seq', S.pid3);
    assert.deepEqual(p3.map((p) => p.name), ['Pre-design & Client Brief', 'Site Analysis & Feasibility', 'Concept Design', 'Handover & Closeout', 'Interior Styling']);
    assert.ok((await db.get('SELECT COUNT(*) c FROM tasks WHERE phase_id = ?', p3[1].id)).c === 2, 'template tasks added');
    // a phase with started work can't be removed
    await db.run("UPDATE tasks SET status = 'in_progress' WHERE phase_id = ?", p3[2].id);
    r = await pm.post(`/projects/${S.pid3}/phases/${p3[2].id}/remove`, {});
    assert.ok(await db.get('SELECT 1 FROM phases WHERE id = ?', p3[2].id), 'blocked: tasks started');
    r = await pm.post(`/projects/${S.pid3}/phases/${p3[3].id}/remove`, {});
    p3 = await db.all('SELECT * FROM phases WHERE project_id = ? ORDER BY seq', S.pid3);
    assert.deepEqual(p3.map((p) => [p.seq, p.name]), [[1, 'Pre-design & Client Brief'], [2, 'Site Analysis & Feasibility'], [3, 'Concept Design'], [4, 'Interior Styling']]);
    // a phase completes automatically when all its tasks are done, and re-opens if a task is re-opened
    const ph1Tasks = await db.all('SELECT * FROM tasks WHERE phase_id = ? ORDER BY id', p3[0].id);
    let b4 = await lastId();
    await pm.post(`/projects/${S.pid3}/tasks/${ph1Tasks[0].id}`, { status: 'done' });
    assert.equal((await db.get('SELECT status FROM phases WHERE id = ?', p3[0].id)).status, 'in_progress', 'one task left');
    r = await pm.post(`/projects/${S.pid3}/tasks/${ph1Tasks[1].id}`, null, { json: { status: 'done' } });
    assert.match(JSON.parse(r.text).messages[0], /completed/);
    assert.equal((await db.get('SELECT status FROM phases WHERE id = ?', p3[0].id)).status, 'completed', 'auto-completed at 100%');
    assert.equal((await db.get('SELECT status FROM phases WHERE id = ?', p3[1].id)).status, 'in_progress', 'next phase started');
    assert.ok((await emails("id > ? AND subject LIKE '%Phase complete: Pre-design%'", b4)).length, 'team emailed');
    r = await pm.get(`/projects/${S.pid3}/phases`);
    assert.match(r.text, /Phases completed<\/div><b>1 of 4<\/b>/);
    await pm.post(`/projects/${S.pid3}/tasks/${ph1Tasks[1].id}`, { status: 'in_progress' });
    assert.equal((await db.get('SELECT status FROM phases WHERE id = ?', p3[0].id)).status, 'in_progress', 're-opened');
    await pm.post(`/projects/${S.pid3}/tasks/${ph1Tasks[1].id}`, { status: 'done' });
    assert.equal((await db.get('SELECT status FROM phases WHERE id = ?', p3[0].id)).status, 'completed');
    r = await pm.get(`/projects/${S.pid3}/phases/${p3[0].id}`);
    assert.match(r.text, /<span class="tick on" aria-hidden="true">✓<\/span> Brief/, 'subphase ticked when all its tasks are done');
    assert.match(r.text, /2\/2 tasks done · completed/);
    assert.doesNotMatch((await pm.get(`/projects/${S.pid3}/tasks/${ph1Tasks[0].id}`)).text, /name="progress"/, 'no progress % entry');
    // the tick box un-ticks a task (status back to To do, progress 0)
    await pm.post(`/projects/${S.pid3}/tasks/${ph1Tasks[0].id}`, { status: 'todo' });
    assert.deepEqual(Object.values(await db.get('SELECT status, progress FROM tasks WHERE id = ?', ph1Tasks[0].id)), ['todo', 0]);
    await pm.post(`/projects/${S.pid3}/tasks/${ph1Tasks[0].id}`, { status: 'done' });
    r = await arch.post(`/projects/${S.pid3}/phases/add`, { name: 'Nope' });
    assert.equal(r.status, 404, 'architect is not on this project / cannot manage phases');
    // keep later plan-limit tests unaffected
    await db.run("UPDATE projects SET status = 'closed' WHERE id = ?", S.pid3);
  });

  await t.test('task management: create, assign, dependency, views, kanban update', async () => {
    const phase1 = await db.get('SELECT * FROM phases WHERE project_id = ? AND seq = 1', S.pid);
    let before = await lastId();
    let r = await pm.post(`/projects/${S.pid}/tasks`, { title: 'Prepare site survey', assignee_id: String(S.architect), phase_id: String(phase1.id), due_date: U.addDays(U.today(), 2), priority: 'high' });
    const t1 = await db.get("SELECT * FROM tasks WHERE title = 'Prepare site survey'");
    assert.ok((await emails("id > ? AND to_email = 'arjun@studio.test' AND subject LIKE '%Task assigned%'", before)).length);
    r = await pm.post(`/projects/${S.pid}/tasks`, { title: 'Draft concept', assignee_id: String(S.architect), depends_on: String(t1.id), due_date: U.addDays(U.today(), 5) });
    const t2 = await db.get("SELECT * FROM tasks WHERE title = 'Draft concept'");
    r = await arch.post(`/projects/${S.pid}/tasks/${t2.id}`, null, { json: { status: 'in_progress' } });
    assert.equal(r.status, 422, 'dependency blocks start');
    before = await lastId();
    r = await arch.post(`/projects/${S.pid}/tasks/${t1.id}`, null, { json: { status: 'done' } });
    assert.equal(r.status, 200);
    assert.ok((await emails("id > ? AND to_email = 'pm@studio.test' AND subject LIKE '%Task updated%'", before)).length, 'manager emailed on update');
    r = await arch.post(`/projects/${S.pid}/tasks/${t2.id}`, null, { json: { status: 'in_progress' } });
    assert.equal(r.status, 200);
    for (const v of ['list', 'kanban', 'calendar']) {
      r = await arch.get(`/projects/${S.pid}/tasks?view=${v}`); assert.equal(r.status, 200);
      r = await arch.get(`/tasks?view=${v}`); assert.equal(r.status, 200);
    }
    S.t2 = t2.id;
  });

  await t.test('documents: upload, new version, history, permissions', async () => {
    const phase1 = await db.get('SELECT * FROM phases WHERE project_id = ? AND seq = 1', S.pid);
    const fd = new FormData();
    fd.append('title', 'Site plan'); fd.append('phase_id', String(phase1.id)); fd.append('task_id', String(S.t2));
    fd.append('file', new Blob(['%PDF-1.4 test']), 'site-plan.pdf');
    let r = await arch.post(`/projects/${S.pid}/documents`, null, { multipart: fd });
    const doc = await db.get("SELECT * FROM documents WHERE title = 'Site plan'");
    assert.ok(doc);
    const fd2 = new FormData(); fd2.append('notes', 'Revised setbacks'); fd2.append('file', new Blob(['%PDF-1.4 v2']), 'site-plan-r2.pdf');
    r = await arch.post(`/projects/${S.pid}/documents/${doc.id}/versions`, null, { multipart: fd2 });
    const vers = await db.all('SELECT * FROM document_versions WHERE document_id = ? ORDER BY version', doc.id);
    assert.deepEqual(vers.map((v) => v.version), [1, 2]);
    r = await pm.get(`/projects/${S.pid}/documents/${doc.id}/versions/${vers[0].id}/download`);
    assert.equal(r.status, 200, 'old revision still downloadable');
    const bad = new FormData(); bad.append('file', new Blob(['x']), 'virus.exe');
    r = await arch.post(`/projects/${S.pid}/documents`, null, { multipart: bad });
    assert.equal((await db.get('SELECT COUNT(*) c FROM documents')).c, 1, 'exe rejected');
    // restricted doc hidden from architect
    const fd3 = new FormData(); fd3.append('title', 'Fee agreement'); fd3.append('restricted', '1'); fd3.append('file', new Blob(['x']), 'fee.pdf');
    await pm.post(`/projects/${S.pid}/documents`, null, { multipart: fd3 });
    const fee = await db.get("SELECT * FROM documents WHERE title = 'Fee agreement'");
    assert.equal(fee.restricted, 1);
    r = await arch.get(`/projects/${S.pid}/documents/${fee.id}`);
    assert.equal(r.status, 404);
    S.docId = doc.id;
    // site photo: upload, shown on dashboard + projects page, served to team members, replaced/removed
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
    let fdp = new FormData(); fdp.append('photo', new Blob([png], { type: 'image/png' }), 'site.png');
    r = await pm.post(`/projects/${S.pid}/photo`, null, { multipart: fdp });
    const withPhoto = await db.get('SELECT photo_name, photo_size FROM projects WHERE id = ?', S.pid);
    assert.ok(withPhoto.photo_name && withPhoto.photo_size === png.length, 'photo saved');
    r = await arch.get(`/projects/${S.pid}/photo`);
    assert.equal(r.status, 200); assert.match(r.type, /image\/png/);
    r = await pm.get('/dashboard'); assert.match(r.text, new RegExp(`/projects/${S.pid}/photo\\?v=`));
    r = await pm.get('/projects'); assert.match(r.text, new RegExp(`/projects/${S.pid}/photo\\?v=`));
    r = await pm.get('/projects?view=list'); assert.match(r.text, /class="thumb"/);
    fdp = new FormData(); fdp.append('photo', new Blob(['not an image'], { type: 'text/plain' }), 'x.png');
    r = await pm.post(`/projects/${S.pid}/photo`, null, { multipart: fdp });
    assert.equal((await db.get('SELECT photo_name FROM projects WHERE id = ?', S.pid)).photo_name, withPhoto.photo_name, 'non-image rejected');
    r = await arch.post(`/projects/${S.pid}/photo/remove`, {});
    assert.equal(r.status, 403, 'only managers change the photo');
    r = await pm.get(`/projects/${S.pid2}`); assert.match(r.text, /Sample image/, 'projects without a photo show a sample image');
  });

  await t.test('phase review: submit, revision required, resubmit, approve -> next phase', async () => {
    const phase1 = await db.get('SELECT * FROM phases WHERE project_id = ? AND seq = 1', S.pid);
    let before = await lastId();
    let r = await arch.post(`/projects/${S.pid}/phases/${phase1.id}/submit-review`, { reviewers: [String(S.pm)], note: 'Brief ready' });
    assert.equal((await db.get('SELECT status FROM phases WHERE id = ?', phase1.id)).status, 'in_review');
    assert.ok((await emails("id > ? AND to_email = 'pm@studio.test' AND subject LIKE '%Review requested%'", before)).length);
    const ap = await db.get("SELECT * FROM approvals WHERE type = 'phase' AND phase_id = ?", phase1.id);
    r = await pm.post(`/projects/${S.pid}/approvals/${ap.id}/decide`, { decision: 'revision_required', comment: 'Add area programme' });
    assert.equal((await db.get('SELECT status FROM approvals WHERE id = ?', ap.id)).status, 'revision_required');
    assert.equal((await db.get('SELECT status FROM phases WHERE id = ?', phase1.id)).status, 'in_progress');
    r = await arch.post(`/projects/${S.pid}/phases/${phase1.id}/submit-review`, { reviewers: [String(S.pm)], note: 'Updated' });
    assert.equal((await db.get('SELECT round FROM approvals WHERE id = ?', ap.id)).round, 2);
    before = await lastId();
    r = await pm.post(`/projects/${S.pid}/approvals/${ap.id}/decide`, { decision: 'approved' });
    assert.equal((await db.get('SELECT status FROM phases WHERE id = ?', phase1.id)).status, 'completed');
    assert.equal((await db.get('SELECT status FROM phases WHERE project_id = ? AND seq = 2', S.pid)).status, 'in_progress');
    assert.ok((await emails("id > ? AND subject LIKE '%Phase complete%'", before)).length);
    assert.equal((await db.get("SELECT COUNT(*) c FROM deliverables WHERE phase_id = ? AND status != 'approved'", phase1.id)).c, 0);
  });

  await t.test('approvals: material approval with two reviewers, reject then resubmit', async () => {
    let r = await arch.post(`/projects/${S.pid}/approvals`, { title: 'Facade stone', type: 'material', document_id: String(S.docId), reviewers: [String(S.pm), String(S.adminId)] });
    const ap = await db.get("SELECT * FROM approvals WHERE title = 'Facade stone'");
    assert.equal(ap.status, 'pending');
    r = await pm.post(`/projects/${S.pid}/approvals/${ap.id}/decide`, { decision: 'approved' });
    assert.equal((await db.get('SELECT status FROM approvals WHERE id = ?', ap.id)).status, 'pending', 'waits for all reviewers');
    r = await admin.post(`/projects/${S.pid}/approvals/${ap.id}/decide`, { decision: 'rejected', comment: 'Too costly' });
    assert.equal((await db.get('SELECT status FROM approvals WHERE id = ?', ap.id)).status, 'rejected');
    r = await arch.post(`/projects/${S.pid}/approvals/${ap.id}/submit`, { reviewers: [String(S.pm), String(S.adminId)], comment: 'Cheaper option' });
    assert.equal((await db.get('SELECT status, round FROM approvals WHERE id = ?', ap.id)).round, 2);
    // pending reminder after 3 days (email only)
    U.setToday(U.addDays(new Date().toISOString().slice(0, 10), 3));
    const before = await lastId();
    await runReminders();
    assert.ok((await emails("id > ? AND subject LIKE '%Reminder: review pending%'", before)).length >= 2);
    U.setToday(null);
    await pm.post(`/projects/${S.pid}/approvals/${ap.id}/decide`, { decision: 'approved' });
    await admin.post(`/projects/${S.pid}/approvals/${ap.id}/decide`, { decision: 'approved' });
    assert.equal((await db.get('SELECT status FROM approvals WHERE id = ?', ap.id)).status, 'approved');
  });

  await t.test('payments: invoice, email reminders schedule, partial & full payment stop reminders', async () => {
    const due = U.addDays(U.today(), -10); // past due so simulated dates stay inside the trial
    let before = await lastId();
    let r = await acct.post('/payments/invoices', { project_id: String(S.pid), milestone: 'Advance 10%', amount: '100000', tax: '18000', due_date: due, action: 'issue' });
    const inv = await db.get('SELECT * FROM invoices');
    assert.equal(inv.status, 'overdue', 'issued past its due date');
    assert.match(inv.number, /^SA-\d{4}-0001$/);
    assert.ok((await emails("id > ? AND to_email = 'client@rao.test' AND subject LIKE 'Invoice%'", before)).length, 'client emailed');
    const at = async (d) => { U.setToday(U.addDays(due, d)); const b = await lastId(); await runReminders(); return await emails('id > ? AND category = ? AND subject LIKE ?', b, 'reminder', `%${inv.number}%`); };
    assert.equal((await at(-5)).length, 0);
    assert.ok((await at(-3)).some((e) => e.to_email === 'client@rao.test'), '3 days before');
    assert.equal((await at(-3)).length, 0, 'not duplicated');
    assert.ok((await at(0)).length, 'on due date');
    U.setToday(U.addDays(due, 1)); await runReminders();
    assert.equal((await db.get('SELECT status FROM invoices WHERE id = ?', inv.id)).status, 'overdue');
    assert.ok((await at(3)).length, '3 days after');
    // partial payment
    U.setToday(null);
    r = await acct.post('/payments/transactions', { invoice_id: String(inv.id), amount: '50000', method: 'bank_transfer', reference: 'UTR1' });
    assert.equal((await db.get('SELECT status FROM invoices WHERE id = ?', inv.id)).status, 'overdue', 'still overdue with balance');
    assert.ok((await at(7)).length, '7 days after continues for balance');
    U.setToday(null);
    r = await acct.post('/payments/transactions', { invoice_id: String(inv.id), amount: '999999', method: 'upi' });
    assert.equal((await db.get('SELECT COUNT(*) c FROM payments')).c, 1, 'overpayment rejected');
    before = await lastId();
    r = await acct.post('/payments/transactions', { invoice_id: String(inv.id), amount: '68000', method: 'upi', reference: 'UPI2' });
    assert.equal((await db.get('SELECT status FROM invoices WHERE id = ?', inv.id)).status, 'paid');
    assert.ok((await emails("id > ? AND to_email = 'client@rao.test' AND subject LIKE 'Payment received%'", before)).length);
    assert.equal((await at(15)).length, 0, 'reminders stop after payment');
    U.setToday(null);
    r = await acct.get('/payments');
    assert.equal(r.status, 200);
    assert.match(r.text, /100%/);
    r = await arch.get('/payments');
    assert.equal(r.status, 403, 'architect cannot see payments');
  });

  await t.test('task due / overdue email reminders to assignee and manager', async () => {
    const task = await db.get('SELECT * FROM tasks WHERE id = ?', S.t2);
    U.setToday(U.addDays(task.due_date, 1));
    const before = await lastId();
    await runReminders();
    const sent = (await emails("id > ? AND subject LIKE '%OVERDUE%Draft concept%'", before)).map((e) => e.to_email);
    assert.ok(sent.includes('arjun@studio.test') && sent.includes('pm@studio.test'));
    U.setToday(null);
  });

  await t.test('construction: budget, expenditure approval, materials reorder alert, site supervision', async () => {
    // ---- Cost management tab
    let before = await lastId();
    let r = await site.post(`/projects/${S.pid}/costs`, { category: 'labour', description: 'Excavation crew', amount: '850000', spent_on: U.today() });
    const exp = await db.get('SELECT * FROM expenditures');
    assert.ok((await emails("id > ? AND subject LIKE '%Expenditure awaiting approval%'", before)).length);
    r = await site.post(`/projects/${S.pid}/costs/${exp.id}`, { decision: 'approve' });
    assert.equal(r.status, 403, 'site engineer cannot approve');
    before = await lastId();
    r = await acct.post(`/projects/${S.pid}/costs/${exp.id}`, { decision: 'approve' });
    assert.equal((await db.get('SELECT status FROM expenditures WHERE id = ?', exp.id)).status, 'approved');
    assert.ok((await emails("id > ? AND subject LIKE '%of budget%'", before)).length, 'budget alert at 80%');
    // per-category budgets + quantity x rate entries (labour, site supervision) + daily totals
    r = await pm.post(`/projects/${S.pid}/costs-budget`, { total: '1000000', budget_labour: '900000', budget_site_supervision: '20000' });
    assert.equal((await db.get("SELECT amount FROM cost_budgets WHERE project_id = ? AND category = 'labour'", S.pid)).amount, 900000);
    r = await site.post(`/projects/${S.pid}/costs`, { category: 'labour', description: 'Masons', qty: '6', unit: 'workers', rate: '900', spent_on: U.today() });
    const lab = await db.get("SELECT * FROM expenditures WHERE description = 'Masons'");
    assert.deepEqual([lab.qty, lab.rate, lab.amount], [6, 900, 5400], 'amount = qty x rate');
    r = await site.post(`/projects/${S.pid}/costs`, { category: 'site_supervision', description: 'Structural engineer visit', amount: '3500', spent_on: U.addDays(U.today(), -1) });
    r = await site.post(`/projects/${S.pid}/costs`, { category: 'labour', description: 'future', amount: '10', spent_on: U.addDays(U.today(), 3) });
    assert.ok(!(await db.get("SELECT 1 FROM expenditures WHERE description = 'future'")), 'no future-dated costs');
    for (const e of await db.all("SELECT id FROM expenditures WHERE status = 'pending'")) await acct.post(`/projects/${S.pid}/costs/${e.id}`, { decision: 'approve' });
    before = await lastId();
    r = await site.post(`/projects/${S.pid}/costs`, { category: 'labour', description: 'Overtime', amount: '50000', spent_on: U.today() });
    const ot = await db.get("SELECT id FROM expenditures WHERE description = 'Overtime'");
    await pm.post(`/projects/${S.pid}/costs/${ot.id}`, { decision: 'approve' });
    assert.ok((await emails("id > ? AND subject LIKE '%Labour cost at 10_\\% of budget%'", before)).length, 'category budget alert');
    r = await pm.get(`/projects/${S.pid}/costs`);
    assert.equal(r.status, 200);
    assert.match(r.text, /Daily cost/);
    assert.match(r.text, /Site supervision/);
    assert.match(r.text, /Masons/);
    r = await pm.get(`/projects/${S.pid}/costs/export?format=xlsx&period=all`);
    assert.match(r.type, /spreadsheetml/);
    r = await pm.get(`/projects/${S.pid}/costs/export?format=pdf`);
    assert.equal(r.type, 'application/pdf');
    r = await arch.get(`/projects/${S.pid}/costs`);
    assert.equal(r.status, 403, 'architects do not see costs');
    r = await pm.get(`/projects/${S.pid2}/costs`);
    assert.equal(r.status, 200, 'cost management also available on design-only projects');
    await site.post(`/projects/${S.pid}/construction/suppliers`, { name: 'UltraCem', email: 'sales@ultracem.test' });
    const sup = await db.get('SELECT * FROM suppliers');
    await site.post(`/projects/${S.pid}/construction/materials`, { name: 'Cement', unit: 'bags', reorder_level: '20', supplier_id: String(sup.id) });
    const mat = await db.get('SELECT * FROM materials');
    await site.post(`/projects/${S.pid}/construction/materials/${mat.id}/txn`, { kind: 'purchase', qty: '100', unit_cost: '400' });
    assert.equal((await db.get('SELECT stock FROM materials')).stock, 100);
    assert.equal((await db.get("SELECT COUNT(*) c FROM expenditures WHERE category = 'material'")).c, 1);
    before = await lastId();
    await site.post(`/projects/${S.pid}/construction/materials/${mat.id}/txn`, { kind: 'consumption', qty: '85' });
    assert.ok((await emails("id > ? AND subject LIKE '%Reorder alert: Cement%'", before)).length);
    const vdate = U.addDays(U.today(), 4);
    await site.post(`/projects/${S.pid}/construction/visits`, { visit_date: vdate, purpose: 'Footing inspection', assigned_to: String(S.site_engineer) });
    const visit = await db.get('SELECT * FROM site_visits');
    U.setToday(U.addDays(vdate, -1)); before = await lastId(); await runReminders(); U.setToday(null);
    assert.ok((await emails("id > ? AND to_email = 'sam@studio.test' AND subject LIKE '%site visit tomorrow%'", before)).length);
    await site.post(`/projects/${S.pid}/construction/visits/${visit.id}`, { report: 'Footings OK; honeycombing at F3' });
    await site.post(`/projects/${S.pid}/construction/issues`, { title: 'Honeycombing at F3', severity: 'high', visit_id: String(visit.id) });
    const issue = await db.get('SELECT * FROM site_issues');
    before = await lastId();
    await site.post(`/projects/${S.pid}/construction/issues/${issue.id}`, { action: 'assign', assignee_id: String(S.site_engineer), due_date: U.addDays(U.today(), 3) });
    assert.ok((await db.get('SELECT task_id FROM site_issues')).task_id);
    assert.ok((await emails("id > ? AND subject LIKE '%Rectify%'", before)).length);
    await site.post(`/projects/${S.pid}/construction/issues/${issue.id}`, { action: 'resolve' });
    r = await pm.get(`/projects/${S.pid}/construction`);
    assert.equal(r.status, 200);
  });

  await t.test('reports: HTML, Excel and PDF exports', async () => {
    for (const u of [`/reports/projects/${S.pid}`, '/reports/organisation', '/reports/financial']) {
      let r = await admin.get(u); assert.equal(r.status, 200);
      r = await admin.get(`${u}?format=xlsx`); assert.match(r.type, /spreadsheetml/); assert.equal(r.text.slice(0, 2).toString(), 'PK');
      r = await admin.get(`${u}?format=pdf`); assert.equal(r.type, 'application/pdf'); assert.equal(r.text.slice(0, 4).toString(), '%PDF');
    }
    const r = await arch.get('/reports/financial');
    assert.equal(r.status, 403);
  });

  await t.test('project closure: checklist blocks, complete pending items, close & archive', async () => {
    let r = await pm.post(`/projects/${S.pid}/closure`, {});
    assert.equal((await db.get('SELECT status FROM projects WHERE id = ?', S.pid)).status, 'active', 'blocked by checklist');
    // complete everything
    await db.run("UPDATE tasks SET status = 'done', progress = 100 WHERE project_id = ?", S.pid);
    await db.run("UPDATE deliverables SET status = 'approved' WHERE project_id = ?", S.pid);
    await db.run("UPDATE expenditures SET status = 'approved' WHERE project_id = ?", S.pid);
    for (const ph of await db.all("SELECT * FROM phases WHERE project_id = ? AND status != 'completed' ORDER BY seq", S.pid)) {
      if (ph.status === 'not_started') await pm.post(`/projects/${S.pid}/phases/${ph.id}/status`, { action: 'start' });
      await pm.post(`/projects/${S.pid}/phases/${ph.id}/status`, { action: 'complete' });
    }
    assert.equal((await db.get("SELECT COUNT(*) c FROM phases WHERE project_id = ? AND status != 'completed'", S.pid)).c, 0);
    r = await pm.get(`/projects/${S.pid}/closure`);
    if (/class="no"/.test(r.text)) console.log(await require('../src/services').closureChecklist(await db.get('SELECT * FROM projects WHERE id = ?', S.pid)));
    assert.doesNotMatch(r.text, /class="no"/);
    const before = await lastId();
    r = await pm.post(`/projects/${S.pid}/closure`, { notes: 'Handed over' });
    const p = await db.get('SELECT * FROM projects WHERE id = ?', S.pid);
    assert.equal(p.status, 'closed');
    assert.match(p.closure_report, /Handed over/);
    assert.ok((await emails("id > ? AND to_email = 'client@rao.test' AND subject LIKE '%Project completed%'", before)).length);
    r = await pm.post(`/projects/${S.pid}/tasks`, { title: 'late' });
    assert.ok(!await db.get("SELECT 1 FROM tasks WHERE title = 'late'"), 'archived project is read-only');
  });

  const owner = client(); // platform super admin (SUPER_ADMIN_EMAILS)
  await t.test('billing: UPI only — trial end, approval, add-on, early renewal, renewal due -> read-only', async () => {
    await signup(owner, 'Platform Owner', 'owner@archflow.test');
    const org = await db.get('SELECT * FROM orgs');
    assert.equal(org.card_last4, null);
    // 3 days before the end: email asking for the UPI payment
    U.setToday(U.addDays(org.trial_ends_at, -3)); let b = await lastId(); await runReminders();
    const rem = await emails("id > ? AND subject LIKE '%trial ends in 3 days — pay by UPI%'", b);
    assert.ok(rem.length && rem[0].body_html.includes('/billing/checkout?plan=studio'));
    // trial over: workspace becomes read-only, admin is sent to the UPI payment page
    U.setToday(U.addDays(org.trial_ends_at, 1)); b = await lastId(); await runReminders();
    assert.equal((await db.get('SELECT plan_status FROM orgs')).plan_status, 'trial');
    assert.ok((await emails("id > ? AND subject LIKE '%trial has ended — pay by UPI%'", b)).length);
    let r = await admin.get('/dashboard');
    assert.equal(r.location, '/billing/checkout?plan=studio', 'admin sent to pay once trial ends');
    r = await admin.get('/billing/checkout?plan=studio');
    assert.match(r.text, /Pay by UPI/);
    assert.match(r.text, /₹5,999/);
    assert.doesNotMatch(r.text, /card_number|Card number/);
    r = await pm.post(`/projects/${S.pid2}/tasks`, { title: 'blocked' });
    assert.equal(r.location, '/billing', 'read-only for everyone until a payment is approved');
    r = await admin.post('/billing/checkout', { plan: 'studio' });
    assert.equal((await db.get('SELECT plan_status FROM orgs')).plan_status, 'trial', 'a plan cannot start after the trial without payment');
    r = await admin.get('/billing/checkout?plan=enterprise');
    assert.match(r.text, /sales@archflow\.app/, 'custom-priced plan: contact sales');
    const pay = async (plan, name) => {
      const fd = new FormData(); fd.append('plan', plan); fd.append('screenshot', new Blob(['PNG']), name);
      await admin.post('/billing/upi-payment', null, { multipart: fd });
      const p = await db.get("SELECT * FROM plan_payments WHERE status = 'pending' ORDER BY id DESC LIMIT 1");
      await owner.post(`/superadmin/payments/${p.id}/approve`, {});
      return p;
    };
    const p1 = await pay('studio', 'studio.png');
    assert.equal(p1.amount, 5999);
    const after = await db.get('SELECT * FROM orgs');
    assert.deepEqual([after.plan_status, after.next_billing_date], ['active', U.addDays(U.today(), 30)]);
    r = await admin.get('/dashboard');
    assert.equal(r.status, 200);
    // add-on applies new limits now and is included in the next UPI payment
    r = await admin.post('/billing/addon', { addon: 'users', qty: '2' });
    assert.equal((await db.get('SELECT extra_users FROM orgs')).extra_users, 2);
    r = await admin.post('/org/invite', { email: 'six@studio.test', role: 'architect' });
    assert.ok(await db.get("SELECT 1 FROM invites WHERE email = 'six@studio.test'"), 'new limit applied');
    // renewal reminder asks for the UPI payment; paying early keeps the remaining days
    U.setToday(U.addDays(after.next_billing_date, -2)); b = await lastId(); await runReminders();
    const ren = await emails("id > ? AND subject LIKE '%renews on%'", b);
    assert.ok(ren.length && ren[0].body_html.includes('Pay by UPI'));
    const p2 = await pay('studio', 'renew.png');
    assert.equal(p2.amount, 5999 + 2 * 1199, 'add-ons included');
    const renewed = await db.get('SELECT * FROM orgs');
    assert.deepEqual([renewed.plan_status, renewed.next_billing_date], ['active', U.addDays(after.next_billing_date, 30)]);
    U.setToday(after.next_billing_date); await runReminders();
    assert.equal((await db.get('SELECT plan_status FROM orgs')).plan_status, 'active', 'paid in advance');
    // next billing date without a payment: paused until the next UPI payment is approved
    U.setToday(renewed.next_billing_date); await runReminders();
    assert.equal((await db.get('SELECT plan_status FROM orgs')).plan_status, 'past_due');
    r = await pm.post(`/projects/${S.pid2}/tasks`, { title: 'blocked' });
    assert.equal(r.location, '/billing', 'read-only when payment is due');
    r = await admin.get('/dashboard');
    assert.equal(r.location, '/billing/checkout?plan=studio');
    await pay('studio', 'renew2.png');
    assert.equal((await db.get('SELECT plan_status FROM orgs')).plan_status, 'active');
    U.setToday(null);
  });

  await t.test('UPI payment after the trial: QR, screenshot upload, super admin approval, renewal', async () => {
    const boss = client(); await signup(boss, 'Ravi Boss', 'ravi@upi.test');
    let r = await boss.post('/onboarding/workspace', { name: 'Ravi Designs', currency: 'INR', area_unit: 'sqft', billing_email: 'ravi@upi.test' });
    const org = await db.get("SELECT * FROM orgs WHERE name = 'Ravi Designs'");
    // no QR during the free trial
    r = await boss.get('/billing/checkout?plan=solo');
    assert.doesNotMatch(r.text, /Pay by UPI/);
    // trial over: admin is sent to choose a plan; checkout shows the QR, UPI ID and amount
    U.setToday(U.addDays(org.trial_ends_at, 1));
    r = await boss.get('/dashboard');
    assert.equal(r.location, '/billing/plans');
    r = await boss.get('/billing/checkout?plan=solo');
    assert.match(r.text, /Pay by UPI/);
    assert.match(r.text, /src="\/static\/img\/upi-qr\.jpg"/);
    assert.match(r.text, /sukhpreet08@ptaxis/);
    assert.match(r.text, /₹1,499/);
    r = await boss.get('/static/img/upi-qr.jpg');
    assert.equal(r.status, 200);
    const upload = (name, body, ref = 'UTR4321') => {
      const fd = new FormData(); fd.append('plan', 'solo'); fd.append('reference', ref);
      if (name) fd.append('screenshot', new Blob([body]), name);
      return boss.post('/billing/upi-payment', null, { multipart: fd });
    };
    // screenshot is required, and only images / PDF are accepted
    await upload(null);
    await upload('notes.exe', 'MZ');
    assert.equal((await db.get('SELECT COUNT(*) c FROM plan_payments WHERE org_id = ?', org.id)).c, 0);
    // submit: waits for approval, workspace stays read-only
    let b = await lastId();
    r = await upload('paid.png', 'PNGDATA');
    assert.equal(r.location, '/billing');
    const pay = await db.get('SELECT * FROM plan_payments WHERE org_id = ?', org.id);
    assert.deepEqual([pay.status, pay.plan, pay.amount, pay.reference, pay.org_id], ['pending', 'solo', 1499, 'UTR4321', org.id]);
    assert.ok((await emails("id > ? AND to_email = 'owner@archflow.test' AND subject LIKE 'UPI payment to approve:%'", b)).length, 'super admin emailed');
    assert.ok((await emails("id > ? AND subject LIKE 'We received your payment screenshot%'", b)).length, 'customer emailed');
    // while waiting: only the selected plan, with the message, on every page
    for (const url of ['/billing/plans', '/billing/checkout?plan=solo', '/billing/checkout?plan=studio', '/onboarding/plan']) {
      assert.equal((await boss.get(url)).location, '/billing', `${url} -> billing while the plan waits for approval`);
    }
    r = await boss.get('/billing');
    assert.match(r.text, /id="selected-plan"/);
    assert.match(r.text, /Your plan will activate once it is approved by the administrator/);
    assert.doesNotMatch(r.text, /Upgrade \/ change plan/, 'no other plans offered');
    assert.doesNotMatch(r.text, /Studio|Professional/, 'other plans not listed');
    for (const url of ['/billing', '/account/password']) {
      assert.match((await boss.get(url)).text, /id="plan-pending"[\s\S]*You have selected the <b>Solo<\/b> plan[\s\S]*It will activate once it is approved by the administrator/, `banner on ${url}`);
    }
    const planBefore = (await db.get('SELECT plan FROM orgs WHERE id = ?', org.id)).plan;
    r = await boss.post('/billing/checkout', { plan: 'studio' });
    assert.equal(r.location, '/billing');
    assert.equal((await db.get('SELECT plan FROM orgs WHERE id = ?', org.id)).plan, planBefore, 'plan cannot be changed while waiting');
    r = await boss.get('/dashboard');
    assert.equal(r.location, '/billing/plans', 'still inactive until approved');
    await upload('again.png', 'PNG');
    assert.equal((await db.get('SELECT COUNT(*) c FROM plan_payments WHERE org_id = ?', org.id)).c, 1, 'one pending payment at a time');
    // only super admins can review
    assert.equal((await boss.get('/superadmin/payments')).status, 404);
    assert.equal((await admin.get('/superadmin/payments')).status, 404);
    r = await owner.get('/superadmin/payments');
    assert.equal(r.status, 200);
    assert.match(r.text, /Ravi Designs/);
    assert.equal((await owner.get(`/superadmin/payments/${pay.id}/screenshot`)).status, 200);
    assert.equal((await boss.get(`/billing/upi-payment/${pay.id}/screenshot`)).status, 200, 'customer can see their own screenshot');
    assert.equal((await admin.get(`/billing/upi-payment/${pay.id}/screenshot`)).status, 404, 'other workspaces cannot');
    // reject with a reason -> emailed, can upload again
    b = await lastId();
    await owner.post(`/superadmin/payments/${pay.id}/reject`, { note: 'Amount not received' });
    assert.equal((await db.get('SELECT status FROM plan_payments WHERE id = ?', pay.id)).status, 'rejected');
    const rej = await emails("id > ? AND subject = 'Your UPI payment could not be approved'", b);
    assert.ok(rej.length && rej[0].body_html.includes('Amount not received'));
    r = await boss.get('/billing/checkout?plan=solo');
    assert.match(r.text, /could not be approved: Amount not received\. Please/);
    // resubmit and approve -> plan starts for 30 days
    await upload('paid2.png', 'PNG2', 'UTR9999');
    const pay2 = await db.get("SELECT * FROM plan_payments WHERE status = 'pending'");
    b = await lastId();
    await owner.post(`/superadmin/payments/${pay2.id}/approve`, {});
    let o = await db.get('SELECT * FROM orgs WHERE id = ?', org.id);
    assert.deepEqual([o.plan, o.plan_status, o.next_billing_date, o.card_last4], ['solo', 'active', U.addDays(U.today(), 30), null]);
    assert.ok((await emails("id > ? AND subject = 'Payment approved — your Solo plan is active'", b)).length);
    r = await boss.get('/dashboard');
    assert.equal(r.status, 200, 'workspace unlocked');
    r = await owner.post(`/superadmin/payments/${pay2.id}/approve`, {});
    assert.equal((await db.get("SELECT COUNT(*) c FROM billing_events WHERE org_id = ? AND description LIKE '%UPI payment approved%'", org.id)).c, 1, 'approved once');
    // next month: payment due, workspace paused, QR shown again
    U.setToday(o.next_billing_date); await runReminders();
    o = await db.get('SELECT * FROM orgs WHERE id = ?', org.id);
    assert.equal(o.plan_status, 'past_due');
    r = await boss.get('/dashboard');
    assert.equal(r.location, '/billing/checkout?plan=solo');
    r = await boss.get('/billing/checkout?plan=solo');
    assert.match(r.text, /Submit payment for approval/);
    U.setToday(null);
  });

  await t.test('end the free trial early: pay by UPI now, plan starts on approval', async () => {
    const early = client(); await signup(early, 'Early Bird', 'early@upi.test');
    await early.post('/onboarding/workspace', { name: 'Early Studio', currency: 'INR', area_unit: 'sqft', billing_email: 'early@upi.test' });
    const org = await db.get("SELECT * FROM orgs WHERE name = 'Early Studio'");
    assert.equal(org.plan_status, 'trial');
    // during the trial the QR is hidden until the admin chooses to pay now
    let r = await early.get('/billing/checkout?plan=solo');
    assert.match(r.text, /End trial &amp; pay now/);
    assert.doesNotMatch(r.text, /upi-qr\.jpg/);
    r = await early.get('/billing/checkout?plan=solo&pay=1');
    assert.match(r.text, /upi-qr\.jpg/);
    assert.match(r.text, /the trial ends and your paid <b>Solo<\/b> plan starts/);
    r = await early.get('/billing/checkout?plan=enterprise&pay=1');
    assert.doesNotMatch(r.text, /upi-qr\.jpg/, 'no QR for custom-priced plans');
    const fd = new FormData(); fd.append('plan', 'solo'); fd.append('screenshot', new Blob(['PNG']), 'early.png');
    r = await early.post('/billing/upi-payment', null, { multipart: fd });
    assert.equal(r.location, '/billing');
    const pay = await db.get('SELECT * FROM plan_payments WHERE org_id = ?', org.id);
    assert.deepEqual([pay.status, pay.amount], ['pending', 1499]);
    assert.equal((await early.get('/billing/checkout?plan=solo')).location, '/billing');
    for (const url of ['/dashboard', '/projects', '/billing']) {
      assert.match((await early.get(url)).text, /id="plan-pending"[\s\S]*It will activate once it is approved by the administrator/, `banner on ${url} during the trial too`);
    }
    assert.doesNotMatch((await early.get('/dashboard')).text, /Free trial:/, 'the approval message replaces the trial banner');
    assert.equal((await db.get('SELECT plan_status FROM orgs WHERE id = ?', org.id)).plan_status, 'trial', 'trial continues until approved');
    await owner.post(`/superadmin/payments/${pay.id}/approve`, {});
    const o = await db.get('SELECT * FROM orgs WHERE id = ?', org.id);
    assert.deepEqual([o.plan, o.plan_status, o.next_billing_date], ['solo', 'active', U.addDays(U.today(), 30)]);
    assert.ok(await db.get("SELECT 1 FROM billing_events WHERE org_id = ? AND description = 'Free trial ended early — paid plan started'", org.id));
    r = await early.get('/dashboard');
    assert.doesNotMatch(r.text, /id="plan-pending"/, 'banner gone once approved');
    assert.equal((await early.get('/billing/plans')).status, 200, 'plans available again after approval');
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.text, /Free trial:/, 'trial banner gone');
    // no trial-ending reminders for a paid workspace
    U.setToday(U.addDays(org.trial_ends_at, -1)); const b = await lastId(); await runReminders();
    assert.equal((await emails("id > ? AND to_email = 'early@upi.test' AND subject LIKE '%trial%'", b)).length, 0);
    U.setToday(null);
  });

  await t.test('super admin cannot reset the password by email; can change it while signed in', async () => {
    const anon = client();
    let b = await lastId();
    await anon.post('/forgot', { email: 'owner@archflow.test' });
    assert.equal((await emails("id > ? AND to_email = 'owner@archflow.test' AND subject LIKE '%password%'", b)).length, 0, 'no reset email for the super admin');
    assert.equal((await db.get("SELECT reset_token FROM users WHERE email = 'owner@archflow.test'")).reset_token, null);
    await anon.post('/forgot', { email: 'early@upi.test' });
    assert.ok((await emails("id > ? AND to_email = 'early@upi.test' AND subject LIKE '%password%'", b)).length, 'other users can still reset');
    // an old reset link for a super admin no longer works
    await db.run("UPDATE users SET reset_token = 'sa-old-token', reset_expires = '2999-01-01 00:00:00' WHERE email = 'owner@archflow.test'");
    let r = await anon.get('/reset/sa-old-token');
    assert.equal(r.location, '/forgot');
    r = await anon.post('/reset/sa-old-token', { password: 'hijacked123' });
    assert.equal(r.location, '/forgot');
    assert.equal((await anon.post('/superadmin/login', { email: 'owner@archflow.test', password: 'hijacked123' })).status, 401);
    // change password while signed in (current password required)
    r = await owner.get('/account/password');
    assert.equal(r.status, 200);
    r = await owner.post('/account/password', { current_password: 'wrong', password: 'newpass123', confirm: 'newpass123' });
    assert.equal(r.status, 422);
    r = await owner.post('/account/password', { current_password: 'password123', password: 'newpass123', confirm: 'newpass124' });
    assert.equal(r.status, 422);
    r = await owner.post('/account/password', { current_password: 'password123', password: 'newpass123', confirm: 'newpass123' });
    assert.equal(r.location, '/dashboard');
    const fresh = client();
    assert.equal((await fresh.post('/superadmin/login', { email: 'owner@archflow.test', password: 'password123' })).status, 401, 'old password rejected');
    r = await fresh.post('/superadmin/login', { email: 'owner@archflow.test', password: 'newpass123' });
    assert.equal(r.location, '/superadmin');
    assert.equal((await fresh.get('/superadmin/payments')).status, 200);

    // the super admin signs in ONLY at <SUPER_ADMIN_HOST>/superadmin
    const anon2 = client();
    r = await anon2.get('/superadmin');
    assert.equal(r.location, '/superadmin/login', 'signed-out visitors get the super admin sign-in page');
    assert.match((await anon2.get('/superadmin/login')).text, /Super admin sign in/);
    assert.equal((await anon2.post('/login', { email: 'owner@archflow.test', password: 'newpass123' })).status, 401, 'normal sign-in refuses the super admin');
    assert.equal((await anon2.post('/superadmin/login', { email: 'pm@studio.test', password: 'password123' })).status, 401, 'only super admin accounts');
    // any other address (organisation domains, sub-addresses, previews): no super admin sign-in, sessions ended
    r = await anon2.get('/superadmin/login', { host: 'projects.studio.test' });
    assert.equal(r.location, require('../src/config').superAdminUrl('/superadmin/login'), 'sent to the super admin address');
    assert.equal((await anon2.post('/superadmin/login', { email: 'owner@archflow.test', password: 'newpass123' }, { host: 'projects.studio.test' })).status, 404);
    assert.equal((await anon2.get('/superadmin', { host: 'projects.studio.test' })).status, 404);
    r = await fresh.get('/superadmin/payments', { host: 'other.example.test' });
    assert.match(r.location, /\/superadmin$/, 'super admin on another address is sent to the super admin address');
    r = await fresh.get('/superadmin/payments');
    assert.equal(r.location, '/superadmin/login', 'and that session was ended');
    await fresh.post('/superadmin/login', { email: 'owner@archflow.test', password: 'newpass123' });
  });

  await t.test('super admin console: outside every plan, manages all organisations and users', async () => {
    // never inside a workspace or plan
    let r = await owner.get('/dashboard');
    assert.equal(r.location, '/superadmin');
    assert.equal((await owner.get('/onboarding/workspace')).location, '/superadmin');
    const before = (await db.get('SELECT COUNT(*) c FROM orgs')).c;
    await owner.post('/onboarding/workspace', { name: 'Should not exist', currency: 'INR', area_unit: 'sqft' });
    assert.equal((await db.get('SELECT COUNT(*) c FROM orgs')).c, before, 'super admin cannot create a workspace');
    assert.equal((await owner.get('/billing')).location, '/superadmin');
    r = await owner.get('/superadmin');
    assert.equal(r.status, 200);
    assert.match(r.text, /Platform overview/);
    assert.match(r.text, /Platform admin/);
    assert.doesNotMatch(r.text, /Free trial:/, 'no trial banner for the super admin');
    // only the super admin can open the console
    for (const c of [admin, pm, client()]) {
      const x = await c.get('/superadmin/orgs');
      assert.ok(x.status === 404 || x.location === '/superadmin/login');
    }
    // organisations
    r = await owner.get('/superadmin/orgs');
    assert.match(r.text, /Ravi Designs/);
    assert.match(r.text, /Early Studio/);
    r = await owner.get('/superadmin/orgs?status=active&q=early');
    assert.match(r.text, /Early Studio/);
    assert.doesNotMatch(r.text, /Ravi Designs/);
    const ravi = await db.get("SELECT * FROM orgs WHERE name = 'Ravi Designs'");
    r = await owner.get(`/superadmin/orgs/${ravi.id}`);
    assert.equal(r.status, 200);
    assert.match(r.text, /ravi@upi\.test/);
    // extend the trial of a lapsed workspace
    await owner.post(`/superadmin/orgs/${ravi.id}/trial`, { days: '7' });
    let o = await db.get('SELECT * FROM orgs WHERE id = ?', ravi.id);
    assert.deepEqual([o.plan_status, o.trial_ends_at], ['trial', U.addDays(ravi.trial_ends_at > U.today() ? ravi.trial_ends_at : U.today(), 7)]);
    // activate a plan for 2 months (e.g. paid offline) -> admins emailed
    let b = await lastId();
    await owner.post(`/superadmin/orgs/${ravi.id}/activate`, { plan: 'studio', months: '2' });
    o = await db.get('SELECT * FROM orgs WHERE id = ?', ravi.id);
    assert.deepEqual([o.plan, o.plan_status, o.next_billing_date], ['studio', 'active', U.addDays(U.today(), 60)]);
    assert.ok((await emails("id > ? AND to_email = 'ravi@upi.test' AND subject LIKE 'Subscription activated%'", b)).length);
    await owner.post(`/superadmin/orgs/${ravi.id}/trial`, { days: '7' });
    assert.equal((await db.get('SELECT plan_status FROM orgs WHERE id = ?', ravi.id)).plan_status, 'active', 'no trial on an active plan');
    // suspend -> read-only for its members
    await owner.post(`/superadmin/orgs/${ravi.id}/suspend`, {});
    assert.equal((await db.get('SELECT plan_status FROM orgs WHERE id = ?', ravi.id)).plan_status, 'cancelled');
    // members: cannot remove the only admin; can change roles / remove access
    const bossM = await db.get("SELECT m.* FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = 'ravi@upi.test'");
    r = await owner.post(`/superadmin/orgs/${ravi.id}/members/${bossM.id}`, { role: 'architect', active: '1' });
    assert.equal((await db.get('SELECT role FROM memberships WHERE id = ?', bossM.id)).role, 'admin', 'last admin kept');
    const pmM = await db.get("SELECT m.* FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? AND m.role = 'pm'", S.orgId);
    await owner.post(`/superadmin/orgs/${S.orgId}/members/${pmM.id}`, { role: 'architect', active: '0' });
    assert.deepEqual(Object.values(await db.get('SELECT role, active FROM memberships WHERE id = ?', pmM.id)), ['architect', 0]);
    await owner.post(`/superadmin/orgs/${S.orgId}/members/${pmM.id}`, { role: 'pm', active: '1' });
    assert.deepEqual(Object.values(await db.get('SELECT role, active FROM memberships WHERE id = ?', pmM.id)), ['pm', 1]);
    // users & architects
    r = await owner.get('/superadmin/users?role=architect');
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.text, /ravi@upi\.test/);
    r = await owner.get('/superadmin/users?q=ravi');
    assert.match(r.text, /ravi@upi\.test/);
    await client().post('/register', { name: 'Not Verified', email: 'unverified@x.test', password: 'password123' });
    const nv = await db.get("SELECT id FROM users WHERE email = 'unverified@x.test'");
    await owner.post(`/superadmin/users/${nv.id}/verify`, {});
    assert.equal((await db.get('SELECT email_verified FROM users WHERE id = ?', nv.id)).email_verified, 1);
  });

  await t.test('custom domain per organisation: add, DNS check, live on its own domain, remove', async () => {
    const D = require('../src/domains');
    const cfg = require('../src/config').config;
    // helpers
    assert.deepEqual(D.normalise('https://Projects.InstaArch.com/login'), { domain: 'projects.instaarch.com' });
    assert.ok(D.normalise('not a domain').error);
    assert.ok(D.normalise('studio.vercel.app').error);
    assert.equal(D.isApex('instaarch.com'), true);
    assert.equal(D.isApex('instaarch.co.in'), true);
    assert.equal(D.isApex('projects.instaarch.co.in'), false);
    assert.equal(D.hostLabel('projects.instaarch.co.in'), 'projects');
    assert.equal(D.hostLabel('a.b.instaarch.com'), 'a.b');
    assert.deepEqual(D.recordsFor('instaarch.com', {}, null), [{ type: 'A', name: '@', value: '76.76.21.21' }]);
    // not switched on yet (no Vercel token): nothing changes
    let r = await admin.post('/org/domain', { domain: 'projects.studio.test' });
    assert.equal((await db.get('SELECT custom_domain FROM orgs WHERE id = ?', S.orgId)).custom_domain, null);
    // switch on with a stubbed Vercel API
    const saved = { ...cfg.vercel }; const realApi = { ...D.api };
    Object.assign(cfg.vercel, { token: 'test-token', projectId: 'prj_test', teamId: 'team_test' });
    const st = { misconfigured: true, calls: [] };
    Object.assign(D.api, {
      add: async (d) => { st.calls.push(['add', d]); return { ok: true, status: 200, json: { name: d, verified: true } }; },
      get: async (d) => { st.calls.push(['get', d]); return { ok: true, status: 200, json: { name: d, verified: true } }; },
      verify: async () => ({ ok: true, status: 200, json: { verified: true } }),
      config: async () => ({ ok: true, status: 200, json: { misconfigured: st.misconfigured } }),
      remove: async (d) => { st.calls.push(['remove', d]); return { ok: true, status: 200, json: {} }; },
    });
    try {
      // only admins can manage it
      assert.equal((await pm.post('/org/domain', { domain: 'projects.studio.test' })).status, 403);
      r = await admin.post('/org/domain', { domain: 'not a domain' });
      assert.equal((await db.get('SELECT custom_domain FROM orgs WHERE id = ?', S.orgId)).custom_domain, null);
      r = await admin.post('/org/domain', { domain: 'https://Projects.Studio.test/' });
      assert.equal(r.location, '/org/settings#domain');
      let o = await db.get('SELECT * FROM orgs WHERE id = ?', S.orgId);
      assert.deepEqual([o.custom_domain, o.domain_status], ['projects.studio.test', 'pending']);
      assert.deepEqual(JSON.parse(o.domain_records), [{ type: 'CNAME', name: 'projects', value: 'cname.vercel-dns.com' }]);
      r = await admin.get('/org/settings');
      assert.match(r.text, /Waiting for DNS/);
      assert.match(r.text, /cname\.vercel-dns\.com/);
      // not live yet: the custom host does not open the workspace
      const visitor = client();
      r = await visitor.get('/', { host: 'projects.studio.test' });
      assert.notEqual(r.location, '/login');
      // another organisation cannot take the same domain
      const ravi = client(); await ravi.post('/login', { email: 'ravi@upi.test', password: 'password123' });
      await ravi.post('/org/domain', { domain: 'projects.studio.test' });
      assert.equal((await db.get("SELECT COUNT(*) c FROM orgs WHERE custom_domain = 'projects.studio.test'")).c, 1);
      // DNS record found -> live; admins emailed
      st.misconfigured = false;
      let b = await lastId();
      r = await admin.post('/org/domain/check', {});
      o = await db.get('SELECT * FROM orgs WHERE id = ?', S.orgId);
      assert.equal(o.domain_status, 'active');
      assert.ok(o.domain_verified_at);
      assert.ok((await emails("id > ? AND subject = 'Your custom domain projects.studio.test is live'", b)).length);
      r = await admin.get('/org/settings');
      assert.match(r.text, /https:\/\/projects\.studio\.test/);
      // on the custom domain: landing goes to sign-in, branded with the organisation's name
      r = await visitor.get('/', { host: 'projects.studio.test' });
      assert.equal(r.location, '/login');
      r = await visitor.get('/login', { host: 'projects.studio.test' });
      assert.match(r.text, new RegExp((await db.get('SELECT name FROM orgs WHERE id = ?', S.orgId)).name));
      // members signing in there land in that organisation
      const viaDomain = client();
      r = await viaDomain.post('/login', { email: 'pm@studio.test', password: 'password123' }, { host: 'projects.studio.test' });
      r = await viaDomain.get('/dashboard', { host: 'projects.studio.test' });
      assert.equal(r.status, 200);
      // email links for this organisation use its domain
      b = await lastId();
      await admin.post('/org/invite', { email: 'seven@studio.test', role: 'architect' });
      const inv = await emails("id > ? AND to_email = 'seven@studio.test'", b);
      assert.ok(inv.length && inv[0].body_html.includes('https://projects.studio.test/invite/'), 'invite link uses the custom domain');
      // a domain already attached to this Vercel project (added in the dashboard) is accepted
      const realAdd = D.api.add;
      D.api.add = async () => ({ ok: false, status: 409, json: { error: { code: 'domain_already_exists' } } });
      r = await admin.post('/org/domain', { domain: 'portal.studio.test' });
      D.api.add = realAdd;
      o = await db.get('SELECT * FROM orgs WHERE id = ?', S.orgId);
      assert.equal(o.custom_domain, 'portal.studio.test');
      // remove
      r = await admin.post('/org/domain/remove', {});
      o = await db.get('SELECT * FROM orgs WHERE id = ?', S.orgId);
      assert.deepEqual([o.custom_domain, o.domain_status], [null, null]);
      assert.deepEqual(st.calls.at(-1), ['remove', 'portal.studio.test']);
      r = await visitor.get('/', { host: 'projects.studio.test' });
      assert.notEqual(r.location, '/login', 'removed domain no longer opens the workspace');
    } finally {
      Object.assign(cfg.vercel, saved); Object.assign(D.api, realApi); D.clearCache();
    }
  });

  await t.test('free sub-address per organisation (name.archflow base)', async () => {
    const D = require('../src/domains');
    const cfg = require('../src/config').config;
    const saved = cfg.subdomainBase;
    cfg.subdomainBase = 'archflow.test'; D.clearCache();
    try {
      // every organisation got a sub-address when it was created
      const o = await db.get('SELECT * FROM orgs WHERE id = ?', S.orgId);
      assert.ok(o.subdomain && /^[a-z0-9-]{3,30}$/.test(o.subdomain), 'sub-address assigned at creation');
      const other = await db.get('SELECT * FROM orgs WHERE id <> ? AND subdomain IS NOT NULL ORDER BY id LIMIT 1', S.orgId);
      assert.ok(other && other.subdomain !== o.subdomain, 'sub-addresses are unique');
      // older organisations without one get it when the admin opens the profile page
      await db.run('UPDATE orgs SET subdomain = NULL WHERE id = ?', S.orgId);
      let r = await admin.get('/org/settings');
      const sub = (await db.get('SELECT subdomain FROM orgs WHERE id = ?', S.orgId)).subdomain;
      assert.ok(sub);
      assert.match(r.text, new RegExp(`https://${sub}\\.archflow\\.test`));
      // the sub-address opens the organisation's sign-in page; the base itself is the main website
      const visitor = client();
      r = await visitor.get('/', { host: `${sub}.archflow.test` });
      assert.equal(r.location, '/login');
      r = await visitor.get('/', { host: 'archflow.test' });
      assert.notEqual(r.location, '/login');
      r = await visitor.get('/', { host: 'nobody-here.archflow.test' });
      assert.notEqual(r.location, '/login', 'unknown sub-address is not an organisation');
      // helpers and validation
      assert.equal(await D.suggestSub('Insta Arch Studio'), 'insta-arch-studio');
      assert.ok(D.normaliseSub('ab').error);
      assert.ok(D.normaliseSub('admin').error);
      assert.ok(D.normaliseSub('-bad').error);
      assert.ok(D.normalise('projects.archflow.test').error, 'sub-addresses cannot be added as an own domain');
      // only admins can change it; taken and invalid names are refused
      assert.equal((await pm.post('/org/subdomain', { subdomain: 'pm-change' })).status, 403);
      await admin.post('/org/subdomain', { subdomain: other.subdomain });
      assert.equal((await db.get('SELECT subdomain FROM orgs WHERE id = ?', S.orgId)).subdomain, sub);
      await admin.post('/org/subdomain', { subdomain: 'admin' });
      assert.equal((await db.get('SELECT subdomain FROM orgs WHERE id = ?', S.orgId)).subdomain, sub);
      r = await admin.post('/org/subdomain', { subdomain: 'Studio-HQ' });
      assert.equal(r.location, '/org/settings#domain');
      assert.equal((await db.get('SELECT subdomain FROM orgs WHERE id = ?', S.orgId)).subdomain, 'studio-hq');
      r = await visitor.get('/', { host: `${sub}.archflow.test` });
      assert.notEqual(r.location, '/login', 'old sub-address stops working');
      r = await visitor.get('/', { host: 'studio-hq.archflow.test' });
      assert.equal(r.location, '/login');
      // members sign in there; email links use the sub-address
      const viaSub = client();
      await viaSub.post('/login', { email: 'pm@studio.test', password: 'password123' }, { host: 'studio-hq.archflow.test' });
      assert.equal((await viaSub.get('/dashboard', { host: 'studio-hq.archflow.test' })).status, 200);
      const b = await lastId();
      await require('../src/email').send({ to: 'eight@studio.test', orgId: S.orgId, subject: 'Sub-address link check', cta: { label: 'Open', url: `${cfg.appUrl}/dashboard` } });
      const sent = await emails("id > ? AND to_email = 'eight@studio.test'", b);
      assert.ok(sent.length && sent[0].body_html.includes('https://studio-hq.archflow.test/dashboard'), 'email links use the sub-address');
    } finally { cfg.subdomainBase = saved; D.clearCache(); }
  });

  await t.test('super admin platform settings: main domain, use as main address, organisation sub-addresses', async () => {
    const D = require('../src/domains');
    const P = require('../src/platform');
    const C = require('../src/config');
    const cfg = C.config;
    let r = await owner.get('/superadmin/settings');
    assert.equal(r.status, 200);
    assert.match(r.text, /Main website address/);
    assert.match(r.text, /Built-in address/);
    for (const c of [admin, pm]) assert.equal((await c.get('/superadmin/settings')).status, 404, 'super admin only');
    assert.equal((await admin.post('/superadmin/settings/domain', { domain: 'x.example.test' })).status, 404);

    const saved = { ...cfg.vercel }; const realApi = { ...D.api }; const builtIn = cfg.appUrl;
    Object.assign(cfg.vercel, { token: 'test-token', projectId: 'prj_test', teamId: 'team_test' });
    const st = { mis: true, ns: ['ns39.domaincontrol.com', 'ns40.domaincontrol.com'], calls: [] };
    Object.assign(D.api, {
      add: async (d) => { st.calls.push(['add', d]); return { ok: true, status: 200, json: { name: d, verified: true } }; },
      get: async (d) => ({ ok: true, status: 200, json: { name: d, verified: true } }),
      verify: async () => ({ ok: true, status: 200, json: { verified: true } }),
      config: async () => ({ ok: true, status: 200, json: { misconfigured: st.mis, nameservers: st.ns } }),
      remove: async (d) => { st.calls.push(['remove', d]); return { ok: true, status: 200, json: {} }; },
    });
    const MAIN = 'archflow.platform.test';
    try {
      r = await owner.post('/superadmin/settings/domain', { domain: `https://${MAIN}/` });
      assert.equal(r.location, '/superadmin/settings');
      let p = await P.load(true);
      assert.deepEqual([p.main_domain, p.main_status], [MAIN, 'pending']);
      assert.deepEqual(JSON.parse(p.main_records), [{ type: 'CNAME', name: 'archflow', value: 'cname.vercel-dns.com' }]);
      assert.match((await owner.get('/superadmin/settings')).text, /Waiting for DNS/);
      // cannot become the main address before it is live
      await owner.post('/superadmin/settings/domain/main', { on: '1' });
      assert.equal((await P.load(true)).use_as_main, undefined);
      assert.equal(cfg.appUrl, builtIn);
      // organisations cannot claim the main domain or an address under it
      assert.ok(D.normalise(`projects.${MAIN}`).error);
      // DNS found -> live
      st.mis = false;
      await owner.post('/superadmin/settings/domain/check', {});
      assert.equal((await P.load(true)).main_status, 'active');
      // sub-addresses: need Vercel nameservers for the wildcard
      await owner.post('/superadmin/settings/subaddresses', { on: '1' });
      assert.ok(st.calls.some(([a, d]) => a === 'add' && d === `*.${MAIN}`), 'wildcard registered on Vercel');
      p = await P.load(true);
      assert.equal(p.sub_status, 'pending');
      assert.ok(JSON.parse(p.sub_records).some((x) => x.type === 'NS' && x.value === 'ns1.vercel-dns.com'));
      assert.equal(D.subBase(), '');
      st.ns = ['ns1.vercel-dns.com', 'ns2.vercel-dns.com'];
      await owner.post('/superadmin/settings/domain/check', {});
      assert.equal((await P.load(true)).sub_status, 'active');
      assert.equal(D.subBase(), MAIN);
      const sub = (await db.get('SELECT subdomain FROM orgs WHERE id = ?', S.orgId)).subdomain;
      const visitor = client();
      assert.equal((await visitor.get('/', { host: `${sub}.${MAIN}` })).location, '/login', 'organisation sub-address works');
      // use as main address: links move, the super admin signs in again
      r = await owner.post('/superadmin/settings/domain/main', { on: '1' });
      assert.equal(r.location, C.superAdminUrl('/superadmin/login'));
      assert.equal(cfg.appUrl, `https://${MAIN}`);
      let b = await lastId();
      await client().post('/forgot', { email: 'pm@studio.test' });
      assert.ok((await emails("id > ? AND to_email = 'pm@studio.test'", b))[0].body_html.includes(`https://${MAIN}/reset/`), 'email links use the main domain');
      assert.equal((await owner.get('/superadmin/settings')).location, '/superadmin/login', 'signed out after the switch');
      await owner.post('/superadmin/login', { email: 'owner@archflow.test', password: 'newpass123' });
      assert.match((await owner.get('/superadmin/settings')).text, /Switch back to/);
      // cannot change or remove while it is the main address
      await owner.post('/superadmin/settings/domain', { domain: 'other.platform.test' });
      await owner.post('/superadmin/settings/domain/remove', {});
      assert.equal((await P.load(true)).main_domain, MAIN);
      // a domain that breaks is dropped as the main address at the next check
      st.mis = true;
      await owner.post('/superadmin/settings/domain/check', {});
      p = await P.load(true);
      assert.deepEqual([p.main_status, p.use_as_main], ['pending', undefined]);
      assert.equal(cfg.appUrl, builtIn, 'back to the built-in address');
      // switch sub-addresses off and remove the domain
      await owner.post('/superadmin/settings/subaddresses', { on: '0' });
      assert.ok(st.calls.some(([a, d]) => a === 'remove' && d === `*.${MAIN}`));
      await owner.post('/superadmin/settings/domain/remove', {});
      p = await P.load(true);
      assert.equal(p.main_domain, undefined);
      assert.equal(D.subBase(), '');
    } finally {
      Object.assign(cfg.vercel, saved); Object.assign(D.api, realApi);
      await P.set({ main_domain: null, main_status: null, use_as_main: null, sub_enabled: null, sub_status: null });
    }
  });

  await t.test('"Powered by archflow" on every organisation page, linking to the ARCHFLOW site', async () => {
    const link = `Powered by <a href="${require('../src/config').config.poweredByUrl}"`;
    for (const url of ['/dashboard', '/projects', '/org/settings']) assert.ok((await admin.get(url)).text.includes(link), `${url} shows Powered by archflow`);
    assert.ok((await pm.get('/dashboard')).text.includes(link));
    assert.ok(!(await owner.get('/superadmin')).text.includes('Powered by'), 'not on the super admin console');
  });

  await t.test('branding: ARCHFLOW logo and tab icon; organisation logo and tab icon', async () => {
    // ARCHFLOW defaults
    let r = await client().get('/login');
    assert.match(r.text, /src="\/static\/brand\/archflow-logo\.png"/, 'sign-in page shows the ARCHFLOW logo');
    assert.match(r.text, /rel="icon" href="\/favicon\.ico"/, 'ARCHFLOW "A" tab icon');
    assert.equal((await client().get('/favicon.ico')).status, 200);
    assert.equal((await client().get('/static/brand/archflow-mark-128.png')).status, 200);
    r = await admin.get('/dashboard');
    assert.match(r.text, /archflow-mark-128\.png/);
    assert.match(r.text, /href="\/favicon\.ico"/);
    // upload: admins only, images only
    const png = () => { const fd = new FormData(); fd.append('file', new Blob([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')], { type: 'image/png' }), 'logo.png'); return fd; };
    assert.equal((await pm.post('/org/branding/logo', null, { multipart: png() })).status, 403);
    const bad = new FormData(); bad.append('file', new Blob(['<svg/>']), 'logo.svg');
    await admin.post('/org/branding/logo', null, { multipart: bad });
    assert.equal((await db.get('SELECT logo_name FROM orgs WHERE id = ?', S.orgId)).logo_name, null, 'SVG refused');
    r = await admin.post('/org/branding/logo', null, { multipart: png() });
    assert.equal(r.location, '/org/settings#branding');
    const fav = new FormData(); fav.append('file', new Blob([Buffer.from('00000100', 'hex')]), 'icon.ico');
    await admin.post('/org/branding/favicon', null, { multipart: fav });
    const o = await db.get('SELECT * FROM orgs WHERE id = ?', S.orgId);
    assert.ok(o.logo_name && o.favicon_name && o.brand_ver);
    // used in the sidebar and browser tab for every member, served publicly
    for (const c of [admin, pm]) {
      r = await c.get('/dashboard');
      assert.ok(r.text.includes(`src="/brand/org/${S.orgId}/logo?v=${o.brand_ver}"`), 'organisation logo in the sidebar');
      assert.ok(r.text.includes(`rel="icon" href="/brand/org/${S.orgId}/favicon?v=${o.brand_ver}"`), 'organisation tab icon');
    }
    assert.equal((await client().get(`/brand/org/${S.orgId}/logo`)).status, 200);
    assert.equal((await client().get(`/brand/org/${S.orgId}/favicon`)).status, 200);
    assert.equal((await client().get(`/brand/org/${S.orgId}/other`)).status, 404);
    // not on the super admin console
    assert.ok(!(await owner.get('/superadmin')).text.includes(`/brand/org/${S.orgId}/`));
    // remove -> back to ARCHFLOW's
    await admin.post('/org/branding/logo/remove', {});
    await admin.post('/org/branding/favicon/remove', {});
    r = await admin.get('/dashboard');
    assert.ok(!r.text.includes(`/brand/org/${S.orgId}/`));
    assert.equal((await client().get(`/brand/org/${S.orgId}/logo`)).status, 404);
  });

  await t.test('every notification is an email', async () => {
    const total = (await db.get('SELECT COUNT(*) c FROM email_log')).c;
    assert.ok(total > 50, `emails logged: ${total}`);
    const r = await admin.get('/org/emails');
    assert.equal(r.status, 200);
  });
});
