/**
 * One-time welcome (onboarding) email.
 *
 * Mirrors passwordResetEmail.ts (same header, card and footer) so every
 * system email reads as one brand. It carries the sign-in username, the
 * public portal address and, for an account an administrator created with a
 * password, that initial password (see onboardingCredential.ts). It never
 * carries a token, OTP or reset link.
 */

export type OnboardingRoleCategory = 'admin' | 'doctor' | 'patient' | 'staff';

export type OnboardingLoginMethod = 'password' | 'otp';

export interface OnboardingEmailOptions {
  name?: string | null;
  /** Raw role as stored (e.g. SUPER_ADMIN, DOCTOR, Receptionist). */
  role?: string | null;
  /** The email, username or mobile number the user signs in with. */
  loginIdentifier?: string | null;
  loginMethod?: OnboardingLoginMethod;
  /** The initial password an administrator set, when it is still current. */
  initialPassword?: string | null;
  portalUrl: string;
  supportEmail?: string | null;
  hospitalName?: string | null;
  hospitalSubtext?: string | null;
  logoUrl?: string | null;
}

interface RoleContent {
  label: string;
  intro: string;
  features: string[];
}

const DEFAULT_HOSPITAL_NAME = 'Dr. Narendran HMS';
const DEFAULT_SUBTEXT = 'Clinical Management & Practitioner Portal';

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function clean(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Collapse the many stored role spellings into the four audiences we write for. */
export function onboardingRoleCategory(role: string | null | undefined): OnboardingRoleCategory {
  const normalized = (role ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['super_admin', 'admin', 'master_admin', 'system_administrator', 'tenant_admin'].includes(normalized)) {
    return 'admin';
  }
  if (normalized === 'doctor') return 'doctor';
  if (normalized === 'patient') return 'patient';
  return 'staff';
}

function roleLabel(role: string | null | undefined, category: OnboardingRoleCategory): string {
  if (category === 'admin') {
    return (role ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_') === 'SUPER_ADMIN'
      ? 'Super Administrator'
      : 'Administrator';
  }
  if (category === 'doctor') return 'Doctor';
  if (category === 'patient') return 'Patient';
  const raw = clean(role);
  if (!raw) return 'Staff Member';
  return raw
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/\b\w/g, c => c.toUpperCase());
}

export function onboardingRoleContent(role: string | null | undefined): RoleContent {
  const category = onboardingRoleCategory(role);
  const label = roleLabel(role, category);
  switch (category) {
    case 'admin':
      return {
        label,
        intro: 'As an administrator you oversee the hospital’s day-to-day operations from one place.',
        features: [
          'Manage doctors, staff, patients and branches',
          'Configure roles and module permissions for your team',
          'Monitor appointments, attendance and clinical activity',
          'Review reports, ratings and network partners (labs and medicals)',
        ],
      };
    case 'doctor':
      return {
        label,
        intro: 'As a doctor you have your schedule and your patients’ records at hand.',
        features: [
          'View today’s schedule and manage your appointments',
          'Access patient timelines and medical records',
          'Create and manage prescriptions',
          'Track your attendance and patient reviews',
        ],
      };
    case 'patient':
      return {
        label,
        intro: 'As a patient you can manage your care with us online.',
        features: [
          'Book and track your appointments',
          'View your prescriptions and medicine reminders',
          'Access your medical records and visit history',
          'Stay in touch with your care team',
        ],
      };
    case 'staff':
      return {
        label,
        intro: 'Your administrator has set up your access based on your role.',
        features: [
          'Use the modules your role has been granted from the navigation menu',
          'Work with appointments, patients and records as permitted',
          'Ask your administrator if you need access to another module',
        ],
      };
  }
}

function resolved(options: OnboardingEmailOptions) {
  const hospitalName = clean(options.hospitalName) ?? DEFAULT_HOSPITAL_NAME;
  return {
    recipientName: clean(options.name) ?? 'Valued User',
    hospitalName,
    subtext: clean(options.hospitalSubtext) ?? DEFAULT_SUBTEXT,
    identifier: clean(options.loginIdentifier),
    method: options.loginMethod ?? 'password',
    // Not trimmed: a password is used exactly as set.
    password:
      options.loginMethod !== 'otp' && typeof options.initialPassword === 'string' && options.initialPassword.length > 0
        ? options.initialPassword
        : null,
    portalUrl: options.portalUrl.trim(),
    supportEmail: clean(options.supportEmail),
    content: onboardingRoleContent(options.role),
  };
}

export function onboardingEmailSubject(hospitalName?: string | null): string {
  return `Welcome to ${clean(hospitalName) ?? DEFAULT_HOSPITAL_NAME}`;
}

export const CHANGE_PASSWORD_STEP =
  'After you sign in, replace the initial password with one only you know: choose “Forgot password” on the sign-in page and follow the steps.';

function signInSteps(method: OnboardingLoginMethod, identifier: string | null, hasPassword: boolean): string[] {
  if (method === 'otp') {
    return [
      'Open the app or sign-in page',
      identifier ? `Enter your registered mobile number: ${identifier}` : 'Enter your registered mobile number',
      'Enter the one-time code we send to that number',
    ];
  }
  if (hasPassword) {
    return [
      'Open the sign-in page using the button below',
      identifier ? `Enter your username: ${identifier}` : 'Enter your username shown above',
      'Enter the initial password shown above',
      CHANGE_PASSWORD_STEP,
    ];
  }
  return [
    'Open the sign-in page using the button below',
    identifier
      ? `Sign in with your email or username: ${identifier}`
      : 'Sign in with your registered email or username',
    'Enter the password provided by your administrator. If you do not have it, choose “Forgot password” on the sign-in page.',
  ];
}

function introLine(hospitalName: string, hasPassword: boolean): string {
  const platform = `${hospitalName} is our hospital management platform that brings appointments, clinical records, prescriptions and hospital operations together in one secure place.`;
  return hasPassword
    ? `An account has been created for you. ${platform} Your sign-in details are below.`
    : `Your account is active and you have just signed in for the first time. ${platform}`;
}

export function generateOnboardingEmailHtml(options: OnboardingEmailOptions): string {
  const r = resolved(options);
  const currentYear = new Date().getFullYear();
  const safePortal = escapeHtml(r.portalUrl);
  const logoUrl = clean(options.logoUrl);

  const logoHtml = logoUrl
    ? `<table cellpadding="0" cellspacing="0" border="0" style="background-color: #ffffff; border-radius: 12px; box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15); border: 1px solid rgba(255, 255, 255, 0.3);">
        <tr>
          <td align="center" valign="middle" style="width: 52px; height: 52px; padding: 4px;">
            <img src="${escapeHtml(logoUrl)}" alt="${escapeHtml(r.hospitalName)} Logo" width="44" height="44" style="display: block; width: 44px; height: 44px; max-width: 44px; max-height: 44px; object-fit: contain; border-radius: 8px; border: 0;" />
          </td>
        </tr>
      </table>`
    : `<table cellpadding="0" cellspacing="0" border="0" style="background-color: rgba(255, 255, 255, 0.16); border-radius: 12px; border: 1px solid rgba(255, 255, 255, 0.25);">
        <tr>
          <td align="center" valign="middle" style="width: 50px; height: 50px; font-size: 24px; text-align: center; line-height: 50px;">
            🏥
          </td>
        </tr>
      </table>`;

  const featureRows = r.content.features
    .map(
      feature => `<tr>
                  <td valign="top" style="width: 22px; padding: 4px 0; color: #16a34a; font-size: 14px; font-weight: 700;">&#10003;</td>
                  <td style="padding: 4px 0 4px 6px; font-size: 13.5px; line-height: 1.5; color: #334155;">${escapeHtml(feature)}</td>
                </tr>`,
    )
    .join('');

  const stepRows = signInSteps(r.method, r.identifier, r.password !== null)
    .map(
      (step, index) => `<tr>
                  <td valign="top" style="width: 26px; padding: 4px 0;">
                    <span style="display: inline-block; width: 20px; height: 20px; line-height: 20px; border-radius: 9999px; background-color: #dbeafe; color: #1d4ed8; font-size: 11px; font-weight: 700; text-align: center;">${String(index + 1)}</span>
                  </td>
                  <td style="padding: 4px 0 4px 6px; font-size: 13px; line-height: 1.5; color: #334155;">${escapeHtml(step)}</td>
                </tr>`,
    )
    .join('');

  const credentialRow = (label: string, value: string, mono: boolean) => `<tr>
                  <td valign="top" style="width: 130px; padding: 6px 0; font-size: 12.5px; font-weight: 600; color: #64748b;">${escapeHtml(label)}</td>
                  <td style="padding: 6px 0; font-size: 13.5px; line-height: 1.4; color: #0f172a; word-break: break-all;${mono ? " font-family: 'SFMono-Regular', Menlo, Consolas, monospace; font-weight: 700;" : ''}">${value}</td>
                </tr>`;
  const credentialsHtml =
    r.password !== null
      ? `<!-- Sign-in details -->
              <p style="margin: 0 0 8px 0; font-size: 14px; font-weight: 700; color: #0f172a;">
                Your sign-in details
              </p>
              <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; margin: 0 0 12px 0;">
                <tr>
                  <td style="padding: 12px 20px;">
                    <table width="100%" cellpadding="0" cellspacing="0" border="0">
                ${credentialRow('Login URL', `<a href="${safePortal}" style="color: #2563eb; text-decoration: underline;">${safePortal}</a>`, false)}
                ${r.identifier ? credentialRow('Username', escapeHtml(r.identifier), true) : ''}
                ${credentialRow('Initial password', escapeHtml(r.password), true)}
                    </table>
                  </td>
                </tr>
              </table>
              <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: #fffbeb; border: 1px solid #fde68a; border-radius: 10px; margin: 0 0 24px 0;">
                <tr>
                  <td style="padding: 12px 16px; font-size: 12.5px; line-height: 1.5; color: #92400e;">
                    <strong>Please change this password after your first sign-in.</strong> Choose “Forgot password” on the sign-in page to set a new one only you know. Do not share or forward this email.
                  </td>
                </tr>
              </table>
`
      : '';

  const securityNote =
    r.password !== null
      ? '<strong>Keep your account safe.</strong> This email contains your initial password: keep it private and change the password once you have signed in. We will never ask you for your password or one-time code by email or phone.'
      : '<strong>Keep your account safe.</strong> We will never ask for your password or one-time code by email or phone. If you did not sign in yourself, reset your password from the sign-in page and contact support.';

  const footerNote =
    r.password !== null
      ? 'This is an automated message sent once when your account was created.'
      : 'This is an automated message sent once when your account is first used.';

  const supportLine = r.supportEmail
    ? `Need help getting started? Contact our support team at <a href="mailto:${escapeHtml(r.supportEmail)}" style="color: #2563eb; text-decoration: underline;">${escapeHtml(r.supportEmail)}</a> or speak to your hospital administrator.`
    : 'Need help getting started? Contact your hospital administrator or the support desk.';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(onboardingEmailSubject(r.hospitalName))}</title>
  <style>
    @media only screen and (max-width: 600px) {
      .ob-pad { padding-left: 20px !important; padding-right: 20px !important; }
      .ob-cta a { display: block !important; }
    }
  </style>
</head>
<body style="margin: 0; padding: 0; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b; -webkit-font-smoothing: antialiased;">
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: #f1f5f9; padding: 36px 12px;">
    <tr>
      <td align="center">
        <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 600px; background-color: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(15, 23, 42, 0.08); border: 1px solid #e2e8f0;">

          <!-- Header -->
          <tr>
            <td class="ob-pad" style="background: linear-gradient(135deg, #0f172a 0%, #1e3a8a 60%, #0284c7 100%); padding: 28px 36px; text-align: left;">
              <table width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td valign="middle" style="width: 58px; padding-right: 16px;">
                    ${logoHtml}
                  </td>
                  <td valign="middle">
                    <span style="display: inline-block; font-size: 10.5px; text-transform: uppercase; letter-spacing: 1.2px; background-color: rgba(255, 255, 255, 0.16); color: #ffffff; padding: 3px 10px; border-radius: 9999px; font-weight: 700; margin-bottom: 6px;">
                      👋 Welcome Aboard
                    </span>
                    <h1 style="margin: 0 0 2px 0; font-size: 21px; font-weight: 800; color: #ffffff; letter-spacing: -0.3px; line-height: 1.25;">
                      ${escapeHtml(r.hospitalName)}
                    </h1>
                    <p style="margin: 0; font-size: 13px; color: #93c5fd; font-weight: 500; line-height: 1.3;">
                      ${escapeHtml(r.subtext)}
                    </p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td class="ob-pad" style="padding: 36px 36px 28px 36px;">
              <h2 style="margin: 0 0 16px 0; font-size: 18px; font-weight: 700; color: #0f172a;">
                Welcome to ${escapeHtml(r.hospitalName)}
              </h2>

              <p style="margin: 0 0 14px 0; font-size: 14.5px; line-height: 1.6; color: #334155;">
                Hello <strong>${escapeHtml(r.recipientName)}</strong>,
              </p>

              <p style="margin: 0 0 14px 0; font-size: 14px; line-height: 1.6; color: #475569;">
                ${escapeHtml(introLine(r.hospitalName, r.password !== null))}
              </p>

              <!-- Role -->
              <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: #eff6ff; border: 1px solid #bfdbfe; border-radius: 12px; margin: 8px 0 24px 0;">
                <tr>
                  <td style="padding: 16px 20px;">
                    <p style="margin: 0 0 4px 0; font-size: 11.5px; font-weight: 700; color: #1d4ed8; text-transform: uppercase; letter-spacing: 0.5px;">
                      Your role: ${escapeHtml(r.content.label)}
                    </p>
                    <p style="margin: 0 0 10px 0; font-size: 13px; line-height: 1.5; color: #334155;">
                      ${escapeHtml(r.content.intro)}
                    </p>
                    <table width="100%" cellpadding="0" cellspacing="0" border="0">
                ${featureRows}
                    </table>
                  </td>
                </tr>
              </table>

              ${credentialsHtml}<!-- Sign-in instructions -->
              <p style="margin: 0 0 8px 0; font-size: 14px; font-weight: 700; color: #0f172a;">
                How to sign in
              </p>
              <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom: 8px;">
                ${stepRows}
              </table>

              <!-- CTA -->
              <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin: 24px 0 24px 0;">
                <tr>
                  <td align="center" class="ob-cta">
                    <table cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        <td align="center" style="border-radius: 10px; background: linear-gradient(135deg, #1d4ed8 0%, #2563eb 100%); box-shadow: 0 4px 14px rgba(37, 99, 235, 0.35);">
                          <a href="${safePortal}" target="_blank" style="display: inline-block; padding: 14px 34px; font-size: 14.5px; font-weight: 700; color: #ffffff; text-decoration: none; border-radius: 10px; letter-spacing: 0.2px;">
                            Go to ${escapeHtml(r.hospitalName)} &rarr;
                          </a>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <div style="background-color: #f8fafc; border: 1px dashed #cbd5e1; border-radius: 10px; padding: 14px 16px; margin-bottom: 24px;">
                <p style="margin: 0 0 6px 0; font-size: 11.5px; font-weight: 600; color: #64748b; text-transform: uppercase; letter-spacing: 0.5px;">
                  If the button does not work, open this address in your browser:
                </p>
                <p style="margin: 0; font-size: 11.5px; line-height: 1.4; color: #2563eb; word-break: break-all;">
                  <a href="${safePortal}" style="color: #2563eb; text-decoration: underline;">${safePortal}</a>
                </p>
              </div>

              <!-- Security & support -->
              <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top: 1px solid #f1f5f9; padding-top: 20px;">
                <tr>
                  <td valign="top" style="width: 22px; padding-top: 2px;">
                    <span style="font-size: 14px;">🛡️</span>
                  </td>
                  <td style="padding-left: 8px;">
                    <p style="margin: 0 0 10px 0; font-size: 12px; line-height: 1.5; color: #64748b;">
                      ${securityNote}
                    </p>
                    <p style="margin: 0; font-size: 12px; line-height: 1.5; color: #64748b;">
                      ${supportLine}
                    </p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td class="ob-pad" style="background-color: #f8fafc; border-top: 1px solid #e2e8f0; padding: 24px 36px; text-align: center;">
              <p style="margin: 0 0 6px 0; font-size: 12px; font-weight: 700; color: #334155;">
                ${escapeHtml(r.hospitalName)}
              </p>
              <p style="margin: 0 0 10px 0; font-size: 11px; line-height: 1.5; color: #94a3b8;">
                Advanced Oncology, Cardiology & Multi-Specialty Clinical Platform
              </p>
              <p style="margin: 0; font-size: 10.5px; line-height: 1.4; color: #94a3b8;">
                ${footerNote} Please do not reply directly to this email.<br/>
                &copy; ${String(currentYear)} ${escapeHtml(r.hospitalName)}. All rights reserved.
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/** Plain-text fallback for clients that do not render HTML. */
export function generateOnboardingEmailText(options: OnboardingEmailOptions): string {
  const r = resolved(options);
  const hasPassword = r.password !== null;
  const steps = signInSteps(r.method, r.identifier, hasPassword)
    .map((step, index) => `  ${String(index + 1)}. ${step}`)
    .join('\n');
  const features = r.content.features.map(feature => `  - ${feature}`).join('\n');
  const support = r.supportEmail
    ? `Need help? Contact support at ${r.supportEmail} or speak to your hospital administrator.`
    : 'Need help? Contact your hospital administrator or the support desk.';

  return `${onboardingEmailSubject(r.hospitalName)}

Hello ${r.recipientName},

${introLine(r.hospitalName, hasPassword)}
${
  hasPassword
    ? `
Your sign-in details:
  Login URL:        ${r.portalUrl}
${r.identifier ? `  Username:         ${r.identifier}\n` : ''}  Initial password: ${r.password ?? ''}

Please change this password after your first sign-in: choose "Forgot password" on the sign-in page to set a new one only you know. Do not share or forward this email.
`
    : ''
}
Your role: ${r.content.label}
${r.content.intro}
${features}

How to sign in:
${steps}

Open ${r.hospitalName}: ${r.portalUrl}

${
  hasPassword
    ? 'Keep your account safe: this email contains your initial password. Keep it private and change the password once you have signed in. We will never ask you for your password or one-time code by email or phone.'
    : 'Keep your account safe: we will never ask for your password or one-time code by email or phone. If you did not sign in yourself, reset your password from the sign-in page and contact support.'
}

${support}

--
${r.hospitalName}
${r.subtext}
`;
}
