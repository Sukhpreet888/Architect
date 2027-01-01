'use strict';
const path = require('path');
const fs = require('fs');

const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') process.loadEnvFile(envFile);

const onVercel = !!process.env.VERCEL;
// Vercel functions can only write to /tmp
const DATA_DIR = path.resolve(process.env.DATA_DIR || (onVercel ? '/tmp/archflow' : path.join(__dirname, '..', 'data')));

function defaultAppUrl() {
  if (onVercel && process.env.VERCEL_PROJECT_PRODUCTION_URL) return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  return `http://localhost:${process.env.PORT || 3000}`;
}
function sessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  // Without an explicit secret, derive a stable one from the (secret) database URL so production cookies are not
  // signed with a public default.
  if (process.env.DATABASE_URL) return require('crypto').createHash('sha256').update(`archflow-session:${process.env.DATABASE_URL}`).digest('hex');
  return 'archflow-dev-secret-change-me';
}

const config = {
  onVercel,
  port: Number(process.env.PORT || 3000),
  envAppUrl: (process.env.APP_URL || defaultAppUrl()).replace(/\/$/, ''),
  // Platform settings from the super admin's Platform settings page (loaded by src/platform.js)
  platform: {},
  /** ARCHFLOW's main address: the super admin's live main domain when switched on, else APP_URL. */
  get appUrl() {
    const p = this.platform || {};
    return p.use_as_main === '1' && p.main_status === 'active' && p.main_domain ? `https://${p.main_domain}` : this.envAppUrl;
  },
  set appUrl(v) { this.envAppUrl = String(v).replace(/\/$/, ''); },
  sessionSecret: sessionSecret(),
  cronSecret: process.env.CRON_SECRET || '',
  // "Powered by archflow" link shown on every organisation's pages
  poweredByUrl: process.env.POWERED_BY_URL || 'https://archflow.exonis.in',
  // Custom domains per organisation: registered on this Vercel project through the Vercel API.
  vercel: { token: process.env.VERCEL_TOKEN || '', projectId: process.env.VERCEL_PROJECT_ID || '', teamId: process.env.VERCEL_TEAM_ID || '' },
  // Free sub-address per organisation: <name>.<ORG_SUBDOMAIN_BASE>, e.g. instaarch.archflow.exonis.in (needs a wildcard domain on Vercel)
  subdomainBase: String(process.env.ORG_SUBDOMAIN_BASE || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''),
  dataDir: DATA_DIR,
  // Supabase Postgres connection string (Dashboard → Connect → Session pooler). Empty = embedded local Postgres.
  databaseUrl: process.env.DATABASE_URL || '',
  // Supabase Storage for uploaded drawings/documents and payment proofs. Empty = local disk (DATA_DIR/uploads).
  supabase: {
    url: (process.env.SUPABASE_URL || '').replace(/\/$/, ''),
    serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
    bucket: process.env.SUPABASE_BUCKET || 'archflow-files',
  },
  uploadDir: path.join(DATA_DIR, 'uploads'),
  trialDays: 15,
  reminderIntervalMinutes: Number(process.env.REMINDER_INTERVAL_MINUTES || 60),
  mail: {
    host: process.env.SMTP_HOST || '',
    port: Number(process.env.SMTP_PORT || 587),
    secure: String(process.env.SMTP_SECURE || 'false') === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.MAIL_FROM || 'ARCHFLOW <no-reply@archflow.app>',
    sales: process.env.SALES_EMAIL || 'sales@archflow.app',
  },
  // Subscription payment by UPI after the free trial: customers scan the QR, pay, upload a screenshot,
  // and a super admin approves it. The QR image is public/img/upi-qr.jpg.
  upi: {
    id: process.env.UPI_ID || 'sukhpreet08@ptaxis',
    name: process.env.UPI_NAME || 'SUKHPREET KAUR',
    qr: '/static/img/upi-qr.jpg',
  },
};

/** Platform super admins (approve UPI payments): comma-separated emails in SUPER_ADMIN_EMAILS. */
const superAdminEmails = () => String(process.env.SUPER_ADMIN_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
/** The only host where the super admin may sign in and work: SUPER_ADMIN_HOST (e.g. archflow.exonis.in), else APP_URL's host. */
const superAdminHost = () => String(process.env.SUPER_ADMIN_HOST || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '')
  || new URL(config.appUrl).hostname;
const superAdminUrl = (p = '/superadmin') => {
  const h = superAdminHost();
  const app = new URL(config.appUrl);
  return h === app.hostname ? `${app.origin}${p}` : `https://${h}${p}`;
};
const isSuperAdmin = (user) => !!user && !!user.email_verified && superAdminEmails().includes(String(user.email).toLowerCase());

// ---------------------------------------------------------------- Plans (prices in Indian rupees per month)
const PLANS = {
  solo: { key: 'solo', name: 'Solo', users: 1, projects: 3, storageMb: 2048, price: 1499, blurb: '1 user, 3 projects' },
  studio: { key: 'studio', name: 'Studio', users: 5, projects: 10, storageMb: 10240, price: 5999, blurb: '5 users, 10 projects' },
  professional: { key: 'professional', name: 'Professional', users: 15, projects: 30, storageMb: 51200, price: 14999, blurb: '15 users, 30 projects' },
  enterprise: { key: 'enterprise', name: 'Enterprise', users: null, projects: null, storageMb: null, price: null, blurb: 'Custom users & projects' },
};
// Limits that apply while on trial before a plan is chosen
const TRIAL_LIMITS = { users: 5, projects: 10, storageMb: 10240 };

const ADDONS = {
  users: { key: 'users', name: 'Extra users', unit: 1, label: '+1 user', price: 1199 },
  projects: { key: 'projects', name: 'Extra projects', unit: 5, label: '+5 projects', price: 1999 },
  storage: { key: 'storage', name: 'Extra storage', unit: 10240, label: '+10 GB storage', price: 799 },
};

// ---------------------------------------------------------------- Roles & permissions
const ROLES = {
  admin: 'Admin',
  pm: 'Project Manager',
  lead_architect: 'Lead Architect',
  architect: 'Architect',
  site_engineer: 'Site Engineer',
  accountant: 'Accountant',
};

const PERMS = {
  org_manage: ['admin'],
  billing: ['admin'],
  project_create: ['admin', 'pm', 'lead_architect'],
  project_manage: ['admin', 'pm', 'lead_architect'],
  project_close: ['admin', 'pm'],
  see_all_projects: ['admin', 'pm', 'accountant'],
  phase_submit: ['admin', 'pm', 'lead_architect', 'architect'],
  task_manage: ['admin', 'pm', 'lead_architect', 'architect', 'site_engineer'],
  doc_upload: ['admin', 'pm', 'lead_architect', 'architect', 'site_engineer'],
  doc_restricted: ['admin', 'pm', 'lead_architect'],
  approval_create: ['admin', 'pm', 'lead_architect', 'architect', 'site_engineer'],
  invoice_manage: ['admin', 'pm', 'accountant'],
  payments_view: ['admin', 'pm', 'accountant'],
  construction_manage: ['admin', 'pm', 'site_engineer', 'lead_architect'],
  expenditure_approve: ['admin', 'pm', 'accountant'],
  cost_view: ['admin', 'pm', 'lead_architect', 'site_engineer', 'accountant'],
  cost_record: ['admin', 'pm', 'lead_architect', 'site_engineer', 'accountant'],
  reports_view: ['admin', 'pm', 'lead_architect', 'accountant'],
  financial_reports: ['admin', 'pm', 'accountant'],
};

// ---------------------------------------------------------------- Project classification
const PROJECT_TYPES = {
  residential: { name: 'Residential', subtypes: ['Villa', '2 BHK Apartment', '3 BHK Apartment'] },
  commercial: { name: 'Commercial', subtypes: ['Retail', 'Hospital', 'Restaurant'] },
  mixed_use: { name: 'Mixed-use', subtypes: ['Residential + Commercial', 'Urban Planning'] },
  exterior: { name: 'Exterior', subtypes: ['Facade', 'Landscape', 'Exterior Renovation'] },
};
const AREA_UNITS = { sqft: 'sq ft', sqm: 'sq m', sqyd: 'sq yd', acre: 'acre' };
const SCOPES = { design: 'Design only', design_construction: 'Design + Construction' };

const PRIORITIES = { low: 'Low', medium: 'Medium', high: 'High', urgent: 'Urgent' };
const TASK_STATUSES = { todo: 'To do', in_progress: 'In progress', review: 'In review', done: 'Done' };
const INVOICE_STATUSES = { draft: 'Draft', issued: 'Issued', partial: 'Partial', paid: 'Paid', overdue: 'Overdue', disputed: 'Disputed' };
const PAYMENT_METHODS = { bank_transfer: 'Bank transfer', upi: 'UPI', cheque: 'Cheque', cash: 'Cash', card: 'Card', other: 'Other' };
// Cost categories used by each project's Cost management tab ('contractor' = construction work by contractors)
const EXPENSE_CATEGORIES = { contractor: 'Construction work', labour: 'Labour', material: 'Material', site_supervision: 'Site supervision', equipment: 'Equipment', other: 'Other' };
const APPROVAL_TYPES = { design: 'Design', drawing: 'Drawings', material: 'Material', phase: 'Phase review', other: 'Other' };
const DECISIONS = { approved: 'Approved', revision_required: 'Revision required', rejected: 'Rejected' };

// Invoice reminder schedule (email only). offset = days relative to due date.
const INVOICE_REMINDERS = [
  { key: 'before_3', offset: -3, label: '3 days before due' },
  { key: 'due_0', offset: 0, label: 'On due date' },
  { key: 'after_3', offset: 3, label: '3 days after' },
  { key: 'after_7', offset: 7, label: '7 days after' },
  { key: 'after_15', offset: 15, label: '15 days after' },
];

// Default 10-phase architectural workflow template, in the template DSL.
// "[construction]" marks phases only applicable to Design + Construction scope.
const DEFAULT_TEMPLATE = `Phase: Pre-design & Client Brief
  Subphase: Brief
    Task: Kick-off meeting with client
    Task: Prepare design brief & area programme
    Deliverable: Signed design brief
  Approval: Client sign-off on brief
Phase: Site Analysis & Feasibility
  Subphase: Site study
    Task: Site visit & measurement survey
    Task: Bye-law & zoning analysis
    Deliverable: Site analysis report
Phase: Concept Design
  Subphase: Concept
    Task: Prepare concept options
    Task: Mood boards & references
    Deliverable: Concept presentation
  Approval: Client concept approval
Phase: Schematic Design
  Subphase: Schematics
    Task: Floor plans, sections & elevations
    Task: Preliminary 3D views
    Deliverable: Schematic drawing set
Phase: Design Development
  Subphase: Development
    Task: Structural & MEP coordination
    Task: Material & finish selection
    Deliverable: Design development set
  Approval: Material selection approval
Phase: Statutory Approvals & Permits
  Subphase: Submissions
    Task: Prepare authority submission drawings
    Task: Follow up on permits
    Deliverable: Approved sanction drawings
Phase: Construction Documentation
  Subphase: Working drawings
    Task: Working drawings
    Task: BOQ & specifications
    Deliverable: Good-for-construction (GFC) drawing set
  Approval: GFC drawings approval
Phase: Tendering & Contractor Selection [construction]
  Subphase: Tender
    Task: Prepare tender documents
    Task: Bid evaluation
    Deliverable: Contractor recommendation report
Phase: Construction Administration [construction]
  Subphase: Site
    Task: Periodic site supervision
    Task: Certify contractor bills
    Deliverable: Site inspection reports
Phase: Handover & Closeout
  Subphase: Handover
    Task: Snag list & rectification
    Task: As-built drawings
    Deliverable: Handover documentation
  Approval: Client handover acceptance
`;

module.exports = {
  superAdminEmails, isSuperAdmin, superAdminHost, superAdminUrl,
  config, PLANS, TRIAL_LIMITS, ADDONS, ROLES, PERMS, PROJECT_TYPES, AREA_UNITS, SCOPES, PRIORITIES,
  TASK_STATUSES, INVOICE_STATUSES, PAYMENT_METHODS, EXPENSE_CATEGORIES, APPROVAL_TYPES, DECISIONS,
  INVOICE_REMINDERS, DEFAULT_TEMPLATE,
};
