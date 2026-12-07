import nodemailer, { type Transporter } from 'nodemailer';

import { env } from '@/config/env.js';

/**
 * SMTP delivery for the onboarding email, using the same SYSTEM_* settings as
 * every other system email (password reset, lab referrals). The transporter
 * is created on first use so importing this module never opens a connection.
 */
let transporter: Transporter | null = null;

function getTransporter(): Transporter {
  transporter ??= nodemailer.createTransport({
    host: env.SYSTEM_HOST,
    port: env.SYSTEM_PORT,
    secure: env.SYSTEM_SECURE,
    auth: {
      user: env.SYSTEM_EMAIL,
      pass: env.SYSTEM_APP_PASSWORD,
    },
  });
  return transporter;
}

export interface OnboardingMail {
  to: string;
  fromName: string;
  subject: string;
  html: string;
  text: string;
}

/** Resolves once the SMTP server accepts the message; rejects otherwise. */
export async function sendOnboardingMail(mail: OnboardingMail): Promise<void> {
  const fromName = mail.fromName.replace(/["\r\n]/g, '');
  await getTransporter().sendMail({
    from: `"${fromName}" <${env.SYSTEM_EMAIL}>`,
    to: mail.to,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
  });
}
