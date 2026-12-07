import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import puppeteer, { type Page } from "puppeteer";
import { env } from "@/config/env.js";
import { pool } from "@/db/pool.js";
import { s3Service } from "@/modules/s3/s3.service.js";
import { logger } from "@/lib/logger.js";

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/svg+xml",
]);

const ALLOWED_IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".svg",
]);

function getImageMimeTypeForExtension(ext: string): string | null {
  switch (ext.toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".svg":
      return "image/svg+xml";
    default:
      return null;
  }
}

function getUploadsRoot(): string {
  return path.resolve(process.cwd(), "uploads");
}

function isContainedInDir(baseDir: string, targetPath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  return Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveSafeUploadFilePath(candidateKey: string): string | null {
  if (!candidateKey || candidateKey.includes("\0")) return null;
  if (/^[a-zA-Z]:/.test(candidateKey) || candidateKey.startsWith("\\\\")) return null;

  const normalized = candidateKey.replace(/\\/g, "/").replace(/^\/+/, "");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === "." || seg === "..")) {
    return null;
  }

  const stripped = normalized.replace(/^uploads\//i, "");
  if (!stripped) return null;

  const uploadsRoot = getUploadsRoot();
  const candidates = [
    path.resolve(uploadsRoot, stripped),
    path.resolve(uploadsRoot, "uploads", stripped),
  ];

  for (const cand of candidates) {
    if (!isContainedInDir(uploadsRoot, cand)) continue;
    const ext = path.extname(cand).toLowerCase();
    if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) continue;
    if (!fs.existsSync(cand)) continue;
    try {
      const realRoot = fs.realpathSync(uploadsRoot);
      const realFile = fs.realpathSync(cand);
      if (!isContainedInDir(realRoot, realFile)) continue;
      if (fs.statSync(realFile).isFile()) {
        return realFile;
      }
    } catch {
      continue;
    }
  }

  return null;
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal")
  ) {
    return true;
  }
  const ipVersion = net.isIP(lower);
  if (ipVersion === 4) {
    const parts = lower.split(".").map(Number);
    const [a = 0, b = 0] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  } else if (ipVersion === 6) {
    if (lower === "::1" || lower === "::" || lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) {
      return true;
    }
  }
  return false;
}

function isAllowedRemoteImageUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (isPrivateOrLocalHostname(parsed.hostname)) return false;

    const r2Public = env.R2_PUBLIC_URL?.trim();
    if (r2Public) {
      try {
        const r2Origin = new URL(r2Public).origin;
        if (parsed.origin === r2Origin) return true;
      } catch {}
    }

    return (
      parsed.hostname.endsWith(".amazonaws.com") ||
      parsed.hostname.endsWith(".cloudflarestorage.com") ||
      parsed.hostname.endsWith(".r2.dev")
    );
  } catch {
    return false;
  }
}

export async function configureSafePdfPage(page: Page): Promise<void> {
  await page.setJavaScriptEnabled(false);
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    const reqUrl = req.url().toLowerCase();
    if (reqUrl === "about:blank" || reqUrl.startsWith("data:")) {
      void req.continue();
    } else {
      void req.abort("blockedbyclient");
    }
  });
}

export const DEFAULT_STATIC_HTML_TEMPLATE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Annaamalai Cancer Center - Prescription</title>

  <style>
    @page {
      size: A4 portrait;
      margin: 0;
    }

    * {
      box-sizing: border-box;
    }

    html,
    body {
      margin: 0;
      padding: 0;
      width: 210mm;
      min-height: 297mm;
      background: #ffffff;
      font-family: Arial, Helvetica, sans-serif;
      color: #202020;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }

    body {
      font-size: 11px;
    }

    .rx-page {
      position: relative;
      width: 210mm;
      min-height: 297mm;
      background: #fff;
      overflow: hidden;
      padding: 11mm 7.2mm 0;
      display: flex;
      flex-direction: column;
    }

    /* =========================================================
       HEADER
       ========================================================= */

    .rx-header {
      width: 100%;
    }

    .rx-header-row {
      width: 100%;
      min-height: 36mm;
      display: table;
      table-layout: fixed;
    }

    .rx-header-left,
    .rx-header-right {
      display: table-cell;
      vertical-align: middle;
    }

    .rx-header-left {
      width: 46%;
      padding-left: 3mm;
    }

    .rx-header-right {
      width: 54%;
      padding-left: 3mm;
      padding-right: 2mm;
    }

    .rx-logo {
      display: block;
      width: 77mm;
      max-height: 32mm;
      object-fit: contain;
      object-position: left center;
    }

    .rx-doctor-name {
      margin: 0 0 1.2mm;
      font-size: 15px;
      line-height: 1.2;
      font-weight: 700;
      color: #67358f;
      white-space: normal;
      word-wrap: break-word;
      overflow-wrap: break-word;
    }

    .rx-doctor-qualification {
      margin: 0 0 1.2mm;
      font-size: 10.5px;
      line-height: 1.25;
      color: #222;
      font-weight: 600;
      white-space: normal;
      word-wrap: break-word;
    }

    .rx-doctor-specialization {
      margin: 0 0 1.5mm;
      font-size: 10px;
      line-height: 1.25;
      color: #475569;
      font-weight: 500;
      white-space: normal;
      word-wrap: break-word;
    }

    .rx-reg {
      margin: 0;
      font-size: 10.5px;
      line-height: 1.2;
      color: #67358f;
      font-weight: 700;
    }

    .rx-reg-number {
      color: #333;
      font-weight: 500;
    }

    .rx-header-line {
      height: 0.45mm;
      background: #69c9eb;
      width: 100%;
      margin-top: 1mm;
    }

    .rx-tagline {
      text-align: center;
      color: #67358f;
      font-size: 10.2px;
      font-weight: 700;
      line-height: 1.25;
      margin: 5mm 0 0;
      text-transform: uppercase;
    }

    /* =========================================================
       PRESCRIPTION CONTENT
       ========================================================= */

    .rx-content {
      flex: 1;
      width: 100%;
      padding: 9mm 4mm 0;
    }

    .rx-patient-table {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
      margin-bottom: 6mm;
    }

    .rx-patient-table td {
      padding: 1.7mm 0;
      vertical-align: top;
      line-height: 1.3;
      border: 0;
    }

    .rx-patient-table .rx-lbl {
      width: 18%;
      font-weight: 700;
      color: #242424;
      white-space: nowrap;
    }

    .rx-patient-table .rx-val {
      width: 32%;
      color: #222;
      font-weight: 500;
      padding-right: 4mm;
    }

    .rx-patient-table .rx-right {
      width: 18%;
      text-align: left;
      padding-left: 2mm;
    }

    .rx-patient-table .rx-right-val {
      width: 32%;
      padding-right: 0;
    }

    .rx-diag-row {
      width: 100%;
      display: table;
      margin: 2mm 0 4mm;
      line-height: 1.45;
    }

    .rx-diag-label,
    .rx-diag-text {
      display: table-cell;
      vertical-align: top;
    }

    .rx-diag-label {
      width: 18%;
      font-weight: 700;
      white-space: nowrap;
    }

    .rx-diag-text {
      width: 82%;
      padding-left: 2mm;
    }

    .rx-symbol {
      font-family: "Times New Roman", serif;
      font-size: 27px;
      line-height: 1;
      font-weight: 700;
      margin: 2mm 0 2.5mm;
      color: #111;
    }

    /* =========================================================
       MEDICINE TABLE
       The backend should replace {{medicines_table}} with
       the generated HTML table.
       ========================================================= */

    .rx-medicine-table {
      width: 100%;
      border-collapse: collapse;
      margin: 0 0 6mm;
      font-size: 9.5px;
    }

    .rx-medicine-table th {
      border: 0.3mm solid #b8b8b8;
      background: #f5f5f5;
      padding: 2mm 1.5mm;
      text-align: left;
      font-weight: 700;
      color: #222;
    }

    .rx-medicine-table td {
      border: 0.3mm solid #c9c9c9;
      padding: 2mm 1.5mm;
      vertical-align: top;
      line-height: 1.35;
    }

    .rx-medicine-table th:first-child,
    .rx-medicine-table td:first-child {
      width: 7%;
      text-align: center;
    }

    /* =========================================================
       SECTION HEADINGS
       ========================================================= */

    .rx-sec-title {
      font-size: 11px;
      font-weight: 700;
      color: #222;
      margin: 5mm 0 2.5mm;
    }

    .rx-sec-content {
      line-height: 1.5;
      margin-bottom: 3mm;
    }

    .rx-lab-table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 4mm;
      font-size: 9.5px;
    }

    .rx-lab-table th,
    .rx-lab-table td {
      border: 0.3mm solid #c9c9c9;
      padding: 2mm 1.5mm;
      text-align: left;
      vertical-align: top;
    }

    .rx-lab-table th {
      background: #f5f5f5;
      font-weight: 700;
    }

    .rx-advice-list {
      margin: 0;
      padding-left: 5mm;
      line-height: 1.55;
    }

    /* =========================================================
       E-SIGN
       ========================================================= */

    .rx-signature-area {
      width: 100%;
      min-height: 25mm;
      margin-top: 6mm;
      display: flex;
      justify-content: flex-end;
      align-items: flex-end;
    }

    .rx-sig-block {
      width: 55mm;
      text-align: center;
      min-height: 22mm;
    }

    .rx-sig-inner {
      min-height: 22mm;
    }

    .rx-sig-inner img {
      max-width: 43mm;
      max-height: 13mm;
      object-fit: contain;
      display: block;
      margin: 0 auto 1.5mm;
    }

    .rx-sig-name {
      font-size: 10.5px;
      font-weight: 700;
      color: #222;
      margin-top: 1mm;
    }

    .rx-sig-qual,
    .rx-sig-spec {
      font-size: 8.8px;
      color: #444;
      line-height: 1.3;
    }

    /* =========================================================
       FOOTER / LETTERHEAD (1:1 Reference Design)
       ========================================================= */

    .rx-footer {
      position: relative;
      width: 100%;
      margin-top: auto;
      padding-top: 0;
      z-index: 2;
    }

    .rx-footer-content-wrap {
      position: relative;
      width: 100%;
      z-index: 2;
    }

    .rx-footer-line {
      width: 78%;
      height: 0.45mm;
      background: #69c9eb;
      margin-bottom: 2.5mm;
    }

    .rx-members {
      width: 78%;
      min-height: 17mm;
      display: table;
      table-layout: fixed;
      border-bottom: 0.45mm solid #69c9eb;
      padding-bottom: 2.5mm;
      margin-bottom: 3.5mm;
    }

    .rx-member-title,
    .rx-member-one,
    .rx-member-two {
      display: table-cell;
      vertical-align: middle;
    }

    .rx-member-title {
      width: 17%;
      font-size: 11px;
      font-weight: 700;
      color: #111;
      white-space: nowrap;
    }

    .rx-member-one {
      width: 41%;
      border-right: 0.35mm solid #69c9eb;
      padding: 0 3mm 0 2mm;
    }

    .rx-member-two {
      width: 42%;
      padding-left: 4mm;
    }

    .rx-member-group {
      display: flex;
      align-items: center;
      gap: 2.5mm;
    }

    .rx-member-logo {
      height: 14.5mm;
      width: auto;
      max-width: 18mm;
      object-fit: contain;
      flex-shrink: 0;
      display: block;
    }

    .rx-member-text {
      font-size: 9.5px;
      font-weight: 700;
      color: #111;
      line-height: 1.25;
    }

    /* Large Cancer Awareness Ribbon positioned on the far right */
    .rx-ribbon {
      position: absolute;
      right: -8mm;
      bottom: 8mm;
      width: 65mm;
      height: 65mm;
      object-fit: contain;
      object-position: right bottom;
      pointer-events: none;
      z-index: 1;
    }

    .rx-contact {
      width: 78%;
      min-height: 20mm;
      display: table;
      table-layout: fixed;
      margin-bottom: 3mm;
    }

    .rx-contact-left,
    .rx-contact-right {
      display: table-cell;
      vertical-align: middle;
    }

    .rx-contact-left {
      width: 44%;
      padding-right: 2mm;
    }

    .rx-contact-right {
      width: 56%;
      padding-left: 3mm;
    }

    .rx-contact-row {
      display: flex;
      align-items: center;
      gap: 2.2mm;
      margin-bottom: 2mm;
      font-size: 11px;
      font-weight: 700;
      color: #111;
    }

    .rx-contact-row:last-child {
      margin-bottom: 0;
    }

    .rx-contact-row-address {
      display: flex;
      align-items: flex-start;
      gap: 2.2mm;
      font-size: 10.5px;
      font-weight: 700;
      color: #111;
      line-height: 1.35;
    }

    .rx-icon-circle {
      width: 18px;
      height: 18px;
      border-radius: 50%;
      background: #7a2886;
      color: #ffffff;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      margin-top: 1px;
    }

    .rx-icon-circle svg {
      width: 10px;
      height: 10px;
    }

    /* Full-width bottom purple banner */
    .rx-bottom-band {
      position: relative;
      width: calc(100% + 14.4mm);
      margin-left: -7.2mm;
      margin-right: -7.2mm;
      background: #7a2886;
      color: #ffffff;
      display: table;
      table-layout: fixed;
      padding: 3.5mm 7.2mm;
      z-index: 10;
    }

    .rx-bottom-left,
    .rx-bottom-right {
      display: table-cell;
      vertical-align: middle;
    }

    .rx-bottom-left {
      width: 44%;
      border-right: 0.35mm solid rgba(255,255,255,.75);
      padding-right: 6mm;
    }

    .rx-bottom-right {
      width: 56%;
      padding-left: 6mm;
    }

    .rx-bottom-title {
      font-size: 9.8px;
      font-weight: 800;
      letter-spacing: 0.03em;
      margin-bottom: 1.5mm;
      text-transform: uppercase;
      color: #ffffff;
    }

    .rx-bottom-link {
      display: flex;
      align-items: center;
      gap: 2mm;
      font-size: 10px;
      font-weight: 700;
      color: #ffffff;
      text-decoration: none;
    }

    .rx-bottom-link svg {
      flex-shrink: 0;
    }

    .rx-social-row {
      display: flex;
      align-items: center;
      gap: 4mm;
      font-size: 9.5px;
      font-weight: 700;
      color: #ffffff;
    }

    .rx-social-item {
      display: inline-flex;
      align-items: center;
      gap: 1.8mm;
    }

    /* =========================================================
       COMPATIBILITY PLACEHOLDERS
       Keep all existing placeholders in the template even if
       some are not visibly rendered by the letterhead.
       ========================================================= */

    .rx-compatibility-placeholders {
      display: none !important;
    }

    @media print {
      html,
      body {
        width: 210mm;
        min-height: 297mm;
      }

      .rx-page {
        page-break-after: avoid;
        page-break-inside: avoid;
      }

      .rx-footer {
        break-inside: avoid;
      }
    }
  </style>
</head>

<body>

  <div class="rx-page">

    <!-- =======================================================
         HEADER
         ======================================================== -->

    <header class="rx-header">

      <div class="rx-header-row">

        <div class="rx-header-left">
          <!-- Use the existing Annaamalai logo/base64 asset here -->
          <img
            class="rx-logo"
            src="data:image/png;base64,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"
            alt="Annaamalai Cancer Center"
          />
        </div>

        <div class="rx-header-right">
          <div class="rx-doctor-name">
            Dr. {{doctor_name}}
          </div>

          <div class="rx-doctor-qualification">
            {{doctor_qualification}}
          </div>

          <div class="rx-doctor-specialization">
            {{doctor_specialization}}
          </div>

          <div class="rx-reg">
            Reg. No:
            <span class="rx-reg-number">{{doctor_registration_number}}</span>
          </div>
        </div>

      </div>

      <div class="rx-header-line"></div>

      <div class="rx-tagline">
        QUALITY OF LIFE – LIFE AFTER CANCER–HELP YOU TO LIVE BETTER BEYOND CANCER
      </div>

    </header>


    <!-- =======================================================
         MAIN PRESCRIPTION CONTENT
         ======================================================== -->

    <main class="rx-content">

      <!-- Patient details -->
      <table class="rx-patient-table">
        <tr>
          <td class="rx-lbl">Patient Name:</td>
          <td class="rx-val">{{patient_name}}</td>

          <td class="rx-lbl rx-right">Date:</td>
          <td class="rx-val rx-right-val">{{prescription_date}}</td>
        </tr>

        <tr>
          <td class="rx-lbl">Patient ID:</td>
          <td class="rx-val">{{patient_id}}</td>

          <td class="rx-lbl rx-right">Appointment ID:</td>
          <td class="rx-val rx-right-val">{{appointment_id}}</td>
        </tr>

        <tr>
          <td class="rx-lbl">Age / Gender:</td>
          <td class="rx-val">{{patient_age}} / {{patient_gender}}</td>

          <td class="rx-lbl rx-right">Branch:</td>
          <td class="rx-val rx-right-val">{{branch_name}}</td>
        </tr>
      </table>


      <!-- Physical Vitals & Metrics -->
      {{#vitals_section}}
      <div class="rx-vitals-block">
        {{vitals_html}}
      </div>
      {{/vitals_section}}


      <!-- Diagnosis -->
      {{#diagnosis}}
      <div class="rx-diag-row">
        <span class="rx-diag-label">Diagnosis:</span>
        <span class="rx-diag-text">{{diagnosis}}</span>
      </div>
      {{/diagnosis}}


      <!-- Rx symbol -->
      <div class="rx-symbol">℞</div>


      <!-- Prescribed medicines -->
      {{medicines_table}}


      <!-- Lab tests -->
      {{#lab_tests}}
      <div class="rx-sec-title">Lab Tests &amp; Investigations:</div>
      <div class="rx-sec-content">
        {{lab_tests}}
      </div>
      {{/lab_tests}}


      <!-- Additional notes / advice -->
      {{#additional_notes}}
      <div class="rx-sec-title">Advice &amp; Instructions:</div>
      <div class="rx-sec-content">
        {{additional_notes}}
      </div>
      {{/additional_notes}}


      <!-- E-sign -->
      <div class="rx-signature-area">
        <div class="rx-sig-block">
          <div class="rx-sig-inner">
            {{doctor_signature}}

            <div class="rx-sig-name">
              Dr. {{doctor_name}}
            </div>

            <div class="rx-sig-qual">
              {{doctor_qualification}}
            </div>

            <div class="rx-sig-spec">
              {{doctor_specialization}}
            </div>
          </div>
        </div>
      </div>

    </main>


    <!-- =======================================================
         FOOTER / LETTERHEAD
         ======================================================== -->

    <footer class="rx-footer">

      <!-- Large Cancer Awareness Ribbon positioned at far right behind content -->
      <img
        class="rx-ribbon"
        src="data:image/png;base64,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"
        alt=""
      />

      <div class="rx-footer-content-wrap">
        <!-- Top Cyan Line -->
        <div class="rx-footer-line"></div>

        <!-- Membership Row -->
        <div class="rx-members">
          <div class="rx-member-title">
            Member of
          </div>

          <div class="rx-member-one">
            <div class="rx-member-group">
              <img
                class="rx-member-logo"
                src="data:image/png;base64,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"
                alt="AROI"
              />
              <div class="rx-member-text">
                Association of<br />
                Radiation Oncologists<br />
                of India
              </div>
            </div>
          </div>

          <div class="rx-member-two">
            <div class="rx-member-group">
              <img
                class="rx-member-logo"
                src="data:image/png;base64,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"
                alt="IMA"
              />
              <div class="rx-member-text">
                Indian Medical<br />
                Association<br />
                Gandhipuram
              </div>
            </div>
          </div>
        </div>

        <!-- Contact Section -->
        <div class="rx-contact">
          <div class="rx-contact-left">
            <div class="rx-contact-row">
              <span class="rx-icon-circle">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"></path></svg>
              </span>
              <span>{{hospital_phone}}</span>
            </div>

            <div class="rx-contact-row">
              <span class="rx-icon-circle">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="16" x="2" y="4" rx="2"></rect><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"></path></svg>
              </span>
              <span>{{hospital_email}}</span>
            </div>
          </div>

          <div class="rx-contact-right">
            <div class="rx-contact-row-address">
              <span class="rx-icon-circle">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"></path><circle cx="12" cy="10" r="3"></circle></svg>
              </span>
              <span class="rx-address">
                {{hospital_address}}
              </span>
            </div>
          </div>
        </div>
      </div>

      <!-- Solid Purple Bottom Footer -->
      <div class="rx-bottom-band">
        <div class="rx-bottom-left">
          <div class="rx-bottom-title">
            TO KNOW ABOUT:
          </div>
          <a class="rx-bottom-link" href="{{hospital_website}}">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="2" x2="22" y1="12" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>
            <span>{{hospital_website}}</span>
          </a>
        </div>

        <div class="rx-bottom-right">
          <div class="rx-bottom-title">
            Follow us on:
          </div>
          <div class="rx-social-row">
            <div class="rx-social-item">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="20" x="2" y="2" rx="5" ry="5"></rect><path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z"></path><line x1="17.5" x2="17.51" y1="6.5" y2="6.5"></line></svg>
              <span>@drnarendran_oncodocofficial</span>
            </div>
            <div class="rx-social-item">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 17a24.12 24.12 0 0 1 0-10 2 2 0 0 1 1.4-1.4 49.56 49.56 0 0 1 16.2 0A2 2 0 0 1 21.5 7a24.12 24.12 0 0 1 0 10 2 2 0 0 1-1.4 1.4 49.55 49.55 0 0 1-16.2 0A2 2 0 0 1 2.5 17"></path><polygon points="10 15 15 12 10 9 10 15" fill="currentColor"></polygon></svg>
              <span>Dr.Narendran_oncodoc</span>
            </div>
          </div>
        </div>
      </div>

    </footer>


    <!-- =======================================================
         EXISTING PLACEHOLDERS - COMPATIBILITY
         Do not remove these. They can be used by the backend
         even if they are not visually displayed in the design.
         ======================================================== -->

    <div class="rx-compatibility-placeholders">

      <span>{{hospital_name}}</span>
      <span>{{prescription_id}}</span>
      <span>{{appointment_id}}</span>
      <span>{{branch_name}}</span>

    </div>

  </div>

</body>
</html>
`;

export const DEFAULT_ANNAAMALAI_LOGO_BASE64 = "data:image/png;base64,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";

export class PrescriptionTemplatesService {
  /**
   * Resolves an image source (local file, storage key, S3 URL, proxy URL, or remote URL)
   * to a Buffer and MIME type for offline/sandboxed PDF embedding.
   */
  public static async resolveImageBuffer(src: string): Promise<{ buffer: Buffer; mimeType: string } | null> {
    if (!src || typeof src !== "string") return null;
    const cleanSrc = src.trim();
    if (!cleanSrc || cleanSrc === "null" || cleanSrc === "undefined" || cleanSrc.includes("\0")) return null;

    // Never allow file: scheme or local filesystem traversal
    if (/^file:/i.test(cleanSrc)) {
      return null;
    }

    // 1. Data URL (allow raster/SVG image MIME types only)
    if (cleanSrc.startsWith("data:")) {
      const match = cleanSrc.match(/^data:([a-zA-Z0-9/+-]+);base64,(.+)$/s);
      if (match && match[1] && match[2] && ALLOWED_IMAGE_MIME_TYPES.has(match[1].toLowerCase())) {
        return {
          mimeType: match[1].toLowerCase(),
          buffer: Buffer.from(match[2], "base64"),
        };
      }
      return null;
    }

    // 2. Extract key from proxy URL, e.g. /api/proxy/image?key=... or ?url=...
    let target = cleanSrc;
    if (target.includes("/api/proxy/image")) {
      try {
        const parsed = new URL(target, "http://localhost");
        const keyParam = parsed.searchParams.get("key");
        const urlParam = parsed.searchParams.get("url");
        if (keyParam) target = keyParam;
        else if (urlParam) target = urlParam;
      } catch {
        return null;
      }
    }

    if (/^file:/i.test(target) || target.includes("\0")) {
      return null;
    }

    // 3. Extract key from S3/R2 URL or localhost URL
    if (target.startsWith("http://") || target.startsWith("https://")) {
      try {
        const parsed = new URL(target);
        if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
          target = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
        } else if (parsed.hostname.includes("amazonaws.com") || parsed.hostname.includes("cloudflarestorage.com")) {
          target = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
        }
      } catch {
        return null;
      }
    }

    const cleanKey = target.replace(/^\/+/, "");
    if (!cleanKey || cleanKey.includes("..")) {
      return null;
    }

    // 4. Read strictly from contained uploads directory (images only, no traversal or symlinks outside uploads)
    try {
      const uploadsRoot = getUploadsRoot();
      if (s3Service && typeof (s3Service as any).getLocalFilePath === "function") {
        const localPath = (s3Service as any).getLocalFilePath(cleanKey);
        if (
          typeof localPath === "string" &&
          isContainedInDir(uploadsRoot, localPath) &&
          ALLOWED_IMAGE_EXTENSIONS.has(path.extname(localPath).toLowerCase()) &&
          fs.existsSync(localPath)
        ) {
          const realRoot = fs.realpathSync(uploadsRoot);
          const realPath = fs.realpathSync(localPath);
          if (isContainedInDir(realRoot, realPath) && fs.statSync(realPath).isFile()) {
            const mimeType = getImageMimeTypeForExtension(path.extname(realPath));
            if (mimeType) {
              const buffer = await fs.promises.readFile(realPath);
              return { buffer, mimeType };
            }
          }
        }
      }
    } catch {}

    const safeLocalPath = resolveSafeUploadFilePath(cleanKey);
    if (safeLocalPath) {
      const mimeType = getImageMimeTypeForExtension(path.extname(safeLocalPath));
      if (mimeType) {
        const buffer = await fs.promises.readFile(safeLocalPath);
        return { buffer, mimeType };
      }
    }

    // 5. Try S3 getObjectStream if available
    if (!/^[a-zA-Z]:/.test(cleanKey) && !target.startsWith("http://") && !target.startsWith("https://")) {
      try {
        if (s3Service && typeof (s3Service as any).getObjectStream === "function") {
          const { stream, contentType } = await (s3Service as any).getObjectStream(cleanKey);
          const chunks: Buffer[] = [];
          for await (const chunk of stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          if (chunks.length > 0) {
            return { buffer: Buffer.concat(chunks), mimeType: contentType || "image/png" };
          }
        }
      } catch {}
    }

    // 6. Restricted remote fetch fallback (only HTTPS object storage URLs, no local/private SSRF)
    if (isAllowedRemoteImageUrl(cleanSrc)) {
      try {
        const res = await fetch(cleanSrc, { signal: AbortSignal.timeout(5000) });
        if (res.ok) {
          const contentType = (res.headers.get("content-type") || "").split(";")[0]?.trim().toLowerCase() || "";
          if (ALLOWED_IMAGE_MIME_TYPES.has(contentType)) {
            const ab = await res.arrayBuffer();
            return { buffer: Buffer.from(ab), mimeType: contentType };
          }
        }
      } catch {}
    }

    return null;
  }

  /**
   * Scans HTML for <img> tags and converts their sources into Base64 data URLs
   * so that Puppeteer renders all images offline with 0% network dependency,
   * completely eliminating broken image icons in downloaded PDFs.
   */
  public static async inlineImagesForPdf(html: string): Promise<string> {
    if (!html || typeof html !== "string") return "";

    const imgTagRegex = /<img\b([^>]*?)>/gi;
    const matches: Array<{ fullTag: string; attrs: string }> = [];
    let m: RegExpExecArray | null;
    while ((m = imgTagRegex.exec(html)) !== null) {
      matches.push({ fullTag: m[0], attrs: m[1] ?? "" });
    }

    let processedHtml = html;

    for (const { fullTag, attrs } of matches) {
      const srcMatch = attrs.match(/src=["']([^"']*)["']/i);
      const rawSrc = srcMatch && srcMatch[1] ? srcMatch[1].trim() : "";

      const isHospitalLogo =
        attrs.includes("rx-logo") ||
        attrs.includes("rx-logo-img") ||
        /alt=["'][^"']*hospital\s*logo[^"']*["']/i.test(attrs) ||
        /alt=["'][^"']*logo[^"']*["']/i.test(attrs);

      let effectiveBase64 = "";

      if (rawSrc && !rawSrc.includes("{{")) {
        const imgData = await this.resolveImageBuffer(rawSrc);
        if (imgData && imgData.buffer && imgData.buffer.length > 0) {
          effectiveBase64 = `data:${imgData.mimeType};base64,${imgData.buffer.toString("base64")}`;
        }
      }

      // If resolving failed or source was missing/placeholder:
      if (!effectiveBase64) {
        if (isHospitalLogo) {
          effectiveBase64 = DEFAULT_ANNAAMALAI_LOGO_BASE64;
        }
      }

      let newTag = fullTag;
      if (effectiveBase64) {
        if (srcMatch) {
          newTag = newTag.replace(/src=["'][^"']*["']/i, `src="${effectiveBase64}"`);
        } else {
          newTag = newTag.replace(/<img\b/i, `<img src="${effectiveBase64}"`);
        }

        // Enforce aspect ratio and dimensions for hospital logo
        if (isHospitalLogo) {
          if (newTag.includes("style=")) {
            newTag = newTag.replace(/style=["']([^"']*)["']/i, (_m, s: string) => {
              let trimmed = s.trim();
              if (!trimmed.endsWith(";")) trimmed += ";";
              if (!trimmed.includes("object-fit")) trimmed += " object-fit: contain;";
              if (!trimmed.includes("max-height")) trimmed += " max-height: 32mm;";
              if (!trimmed.includes("max-width")) trimmed += " max-width: 77mm;";
              if (!trimmed.includes("display")) trimmed += " display: block;";
              return `style="${trimmed}"`;
            });
          } else {
            newTag = newTag.replace(/<img\b/i, '<img style="max-width: 77mm; max-height: 32mm; width: auto; height: auto; object-fit: contain; object-position: left center; display: block;"');
          }
        }
      } else {
        // If image failed and not hospital logo, omit img tag to prevent broken image icon in PDF
        newTag = `<!-- image omitted: ${escapeHtml(rawSrc)} -->`;
      }

      processedHtml = processedHtml.replace(fullTag, newTag);
    }

    return processedHtml;
  }
  /**
   * Fetches active prescription template from the database with multi-tenant hospital/branch fallback
   */
  public static async getActiveTemplate(
    hospitalId?: string | null,
    branchId?: string | null
  ): Promise<{
    id: string;
    name: string;
    description: string;
    html_content: string;
    layout_config?: any;
    status: string;
    version: number;
    hospital_id?: string | null;
    branch_id?: string | null;
    is_default?: boolean;
    updated_at: string;
  }> {
    try {
      // 1. Check for branch-specific active template
      if (branchId) {
        const branchRes = await pool.query(
          `SELECT id, name, description, html_content, layout_config, status,
                  COALESCE(version, 1)::int as version, hospital_id, branch_id, is_default, updated_at
           FROM prescription_templates
           WHERE branch_id = $1 AND status = 'ACTIVE'
           ORDER BY updated_at DESC
           LIMIT 1`,
          [branchId]
        );
        if (branchRes.rowCount && branchRes.rowCount > 0) {
          return branchRes.rows[0];
        }
      }

      // 2. Check for hospital-specific active template
      if (hospitalId) {
        const hospRes = await pool.query(
          `SELECT id, name, description, html_content, layout_config, status,
                  COALESCE(version, 1)::int as version, hospital_id, branch_id, is_default, updated_at
           FROM prescription_templates
           WHERE hospital_id = $1 AND status = 'ACTIVE'
           ORDER BY updated_at DESC
           LIMIT 1`,
          [hospitalId]
        );
        if (hospRes.rowCount && hospRes.rowCount > 0) {
          return hospRes.rows[0];
        }
      }

      // 3. Fallback to system default template (hospital_id IS NULL or is_default = true)
      const defaultRes = await pool.query(
        `SELECT id, name, description, html_content, layout_config, status,
                COALESCE(version, 1)::int as version, hospital_id, branch_id, is_default, updated_at
         FROM prescription_templates
         WHERE (hospital_id IS NULL OR is_default = true) AND status = 'ACTIVE'
         ORDER BY is_default DESC, updated_at DESC
         LIMIT 1`
      );

      if (defaultRes.rowCount && defaultRes.rowCount > 0) {
        return defaultRes.rows[0];
      }
    } catch (e) {
      // Fallback to static code default
    }

    return {
      id: "default-standard-a4",
      name: "Standard Prescription",
      description: "A4 prescription layout used by doctors.",
      html_content: DEFAULT_STATIC_HTML_TEMPLATE,
      layout_config: null,
      status: "ACTIVE",
      version: 1,
      hospital_id: null,
      branch_id: null,
      is_default: true,
      updated_at: new Date().toISOString(),
    };
  }

  /**
   * Fetches all prescription templates scoped to a hospital or system
   */
  public static async getAllTemplates(options?: {
    hospitalId?: string | null;
    status?: string | null;
    search?: string | null;
  }): Promise<
    Array<{
      id: string;
      name: string;
      description: string;
      html_content: string;
      layout_config?: any;
      status: string;
      version: number;
      hospital_id?: string | null;
      branch_id?: string | null;
      is_default?: boolean;
      created_at: string;
      updated_at: string;
    }>
  > {
    try {
      const { hospitalId, status, search } = options || {};
      const conditions: string[] = [];
      const params: any[] = [];

      if (hospitalId) {
        params.push(hospitalId);
        conditions.push(`(hospital_id = $${params.length} OR hospital_id IS NULL)`);
      }

      if (status) {
        params.push(status);
        conditions.push(`status = $${params.length}`);
      }

      if (search && search.trim()) {
        params.push(`%${search.trim()}%`);
        conditions.push(`(name ILIKE $${params.length} OR description ILIKE $${params.length})`);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

      const res = await pool.query(
        `SELECT id, name, description, html_content, layout_config, status,
                is_default, COALESCE(version, 1)::int as version,
                hospital_id, branch_id, created_at, updated_at
         FROM prescription_templates
         ${whereClause}
         ORDER BY (status = 'ACTIVE') DESC, is_default DESC, updated_at DESC, created_at DESC`,
        params
      );

      if (res.rowCount && res.rowCount > 0) {
        return res.rows;
      }
    } catch (e) {
      // Fallback
    }

    return [
      {
        id: "default-standard-a4",
        name: "Standard Prescription",
        description: "A4 prescription layout used by doctors.",
        html_content: DEFAULT_STATIC_HTML_TEMPLATE,
        layout_config: null,
        status: "ACTIVE",
        version: 1,
        hospital_id: null,
        branch_id: null,
        is_default: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ];
  }

  /**
   * Fetches a single prescription template by ID
   */
  public static async getTemplateById(
    id: string,
    hospitalId?: string | null
  ): Promise<{
    id: string;
    name: string;
    description: string;
    html_content: string;
    layout_config?: any;
    status: string;
    version: number;
    hospital_id?: string | null;
    branch_id?: string | null;
    is_default?: boolean;
    created_at: string;
    updated_at: string;
  } | null> {
    const res = await pool.query(
      `SELECT id, name, description, html_content, layout_config, status,
              is_default, COALESCE(version, 1)::int as version,
              hospital_id, branch_id, created_at, updated_at
       FROM prescription_templates
       WHERE id = $1`,
      [id]
    );

    if (!res.rowCount || res.rowCount === 0) {
      if (id === "default-standard-a4") {
        return {
          id: "default-standard-a4",
          name: "Standard Prescription",
          description: "A4 prescription layout used by doctors.",
          html_content: DEFAULT_STATIC_HTML_TEMPLATE,
          layout_config: null,
          status: "ACTIVE",
          version: 1,
          hospital_id: null,
          branch_id: null,
          is_default: true,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
      }
      return null;
    }

    const row = res.rows[0];
    if (hospitalId && row.hospital_id && row.hospital_id !== hospitalId) {
      throw new Error("Access denied: Template belongs to another hospital.");
    }

    return row;
  }

  /**
   * Creates a new prescription template
   */
  public static async createTemplate(data: {
    name: string;
    description?: string;
    html_content: string;
    layout_config?: any;
    status?: string;
    hospital_id?: string | null;
    branch_id?: string | null;
    is_default?: boolean;
    user_id?: string | null;
  }): Promise<any> {
    const {
      name,
      description = "A4 prescription layout used by doctors.",
      html_content,
      layout_config = null,
      status = "DRAFT",
      hospital_id = null,
      branch_id = null,
      is_default = false,
      user_id = null,
    } = data;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // If marked ACTIVE, deactivate existing active templates for this hospital/branch
      if (status === "ACTIVE") {
        if (hospital_id) {
          await client.query(
            `UPDATE prescription_templates
             SET status = 'ARCHIVED', updated_at = NOW()
             WHERE hospital_id = $1 AND status = 'ACTIVE'`,
            [hospital_id]
          );
        } else {
          await client.query(
            `UPDATE prescription_templates
             SET status = 'ARCHIVED', updated_at = NOW()
             WHERE hospital_id IS NULL AND status = 'ACTIVE'`
          );
        }
      }

      const res = await client.query(
        `INSERT INTO prescription_templates (
          name, description, html_content, layout_config, status,
          version, hospital_id, branch_id, is_default, created_by, updated_by,
          created_at, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $8, $9, $9, NOW(), NOW())
        RETURNING id, name, description, html_content, layout_config, status, version,
                  hospital_id, branch_id, is_default, created_at, updated_at`,
        [name, description, html_content, layout_config, status, hospital_id, branch_id, is_default, user_id]
      );

      await client.query("COMMIT");
      return res.rows[0];
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Saves or updates a prescription template in the database
   */
  public static async saveOrUpdateTemplate(data: {
    id?: string;
    name?: string;
    description?: string;
    html_content: string;
    layout_config?: any;
    status?: string;
    hospital_id?: string | null;
    branch_id?: string | null;
    user_id?: string | null;
  }): Promise<{
    id: string;
    name: string;
    description: string;
    html_content: string;
    layout_config?: any;
    status: string;
    version: number;
    hospital_id?: string | null;
    branch_id?: string | null;
    is_default?: boolean;
    updated_at: string;
  }> {
    const {
      id,
      name = "Standard Prescription",
      description = "A4 prescription layout used by doctors.",
      html_content,
      layout_config = null,
      status = "ACTIVE",
      hospital_id = null,
      branch_id = null,
      user_id = null,
    } = data;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // 1. Update existing template if ID is provided
      if (id && id !== "default-standard-a4") {
        const existing = await client.query(
          "SELECT id, hospital_id, COALESCE(version, 1)::int as version FROM prescription_templates WHERE id = $1",
          [id]
        );
        if (existing.rowCount && existing.rowCount > 0) {
          const targetHospitalId = hospital_id ?? existing.rows[0].hospital_id;
          if (status === "ACTIVE") {
            if (targetHospitalId) {
              await client.query(
                `UPDATE prescription_templates
                 SET status = 'ARCHIVED', updated_at = NOW()
                 WHERE hospital_id = $1 AND status = 'ACTIVE' AND id != $2`,
                [targetHospitalId, id]
              );
            } else {
              await client.query(
                `UPDATE prescription_templates
                 SET status = 'ARCHIVED', updated_at = NOW()
                 WHERE hospital_id IS NULL AND status = 'ACTIVE' AND id != $1`,
                [id]
              );
            }
          }

          const nextVersion = existing.rows[0].version + 1;
          const res = await client.query(
            `UPDATE prescription_templates
             SET name = $1, description = $2, html_content = $3, layout_config = COALESCE($4, layout_config),
                 status = $5, version = $6, hospital_id = COALESCE($7, hospital_id),
                 branch_id = COALESCE($8, branch_id), updated_by = $9, updated_at = NOW()
             WHERE id = $10
             RETURNING id, name, description, html_content, layout_config, status, version,
                       hospital_id, branch_id, is_default, updated_at`,
            [name, description, html_content, layout_config, status, nextVersion, hospital_id, branch_id, user_id, id]
          );

          await client.query("COMMIT");
          return res.rows[0];
        }
      }

      // 2. Look for current active template for this hospital
      const existingActiveQuery = hospital_id
        ? "SELECT id, COALESCE(version, 1)::int as version FROM prescription_templates WHERE hospital_id = $1 AND status = 'ACTIVE' ORDER BY updated_at DESC LIMIT 1"
        : "SELECT id, COALESCE(version, 1)::int as version FROM prescription_templates WHERE hospital_id IS NULL AND status = 'ACTIVE' ORDER BY updated_at DESC LIMIT 1";
      const existingActiveParams = hospital_id ? [hospital_id] : [];
      const existingActive = await client.query(existingActiveQuery, existingActiveParams);

      if (existingActive.rowCount && existingActive.rowCount > 0) {
        const activeId = existingActive.rows[0].id;
        const nextVersion = existingActive.rows[0].version + 1;
        const res = await client.query(
          `UPDATE prescription_templates
           SET name = COALESCE($1, name), description = COALESCE($2, description), html_content = $3,
               layout_config = COALESCE($4, layout_config), status = $5, version = $6,
               updated_by = $7, updated_at = NOW()
           WHERE id = $8
           RETURNING id, name, description, html_content, layout_config, status, version,
                     hospital_id, branch_id, is_default, updated_at`,
          [name, description, html_content, layout_config, status, nextVersion, user_id, activeId]
        );

        await client.query("COMMIT");
        return res.rows[0];
      }

      // 3. Otherwise insert as new
      const res = await client.query(
        `INSERT INTO prescription_templates (
          name, description, html_content, layout_config, status, version,
          hospital_id, branch_id, is_default, created_by, updated_by, created_at, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, 1, $6, $7, false, $8, $8, NOW(), NOW())
        RETURNING id, name, description, html_content, layout_config, status, version,
                  hospital_id, branch_id, is_default, updated_at`,
        [name, description, html_content, layout_config, status, hospital_id, branch_id, user_id]
      );

      await client.query("COMMIT");
      return res.rows[0];
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Activates a template atomically for its assigned hospital
   */
  public static async activateTemplate(id: string, hospitalId?: string | null): Promise<any> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const tplRes = await client.query("SELECT * FROM prescription_templates WHERE id = $1", [id]);
      if (!tplRes.rowCount || tplRes.rowCount === 0) {
        throw new Error("Template not found");
      }
      const tpl = tplRes.rows[0];
      const targetHospitalId = hospitalId ?? tpl.hospital_id;

      if (targetHospitalId) {
        await client.query(
          `UPDATE prescription_templates
           SET status = 'ARCHIVED', updated_at = NOW()
           WHERE hospital_id = $1 AND status = 'ACTIVE' AND id != $2`,
          [targetHospitalId, id]
        );
      } else {
        await client.query(
          `UPDATE prescription_templates
           SET status = 'ARCHIVED', updated_at = NOW()
           WHERE hospital_id IS NULL AND status = 'ACTIVE' AND id != $1`,
          [id]
        );
      }

      const updated = await client.query(
        `UPDATE prescription_templates
         SET status = 'ACTIVE', updated_at = NOW()
         WHERE id = $1
         RETURNING id, name, description, html_content, layout_config, status, version,
                   hospital_id, branch_id, is_default, updated_at`,
        [id]
      );

      await client.query("COMMIT");
      return updated.rows[0];
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Duplicates an existing template as a new DRAFT
   */
  public static async duplicateTemplate(
    id: string,
    hospitalId?: string | null,
    userId?: string | null
  ): Promise<any> {
    let sourceTemplate: any = null;
    if (id === "default-standard-a4") {
      sourceTemplate = {
        name: "Standard Prescription",
        description: "A4 prescription layout used by doctors.",
        html_content: DEFAULT_STATIC_HTML_TEMPLATE,
        layout_config: null,
      };
    } else {
      const res = await pool.query("SELECT * FROM prescription_templates WHERE id = $1", [id]);
      if (!res.rowCount || res.rowCount === 0) {
        throw new Error("Template not found");
      }
      sourceTemplate = res.rows[0];
    }

    const copyName = `${sourceTemplate.name} (Copy)`;
    const newHospitalId = hospitalId ?? sourceTemplate.hospital_id ?? null;

    const insertRes = await pool.query(
      `INSERT INTO prescription_templates (
        name, description, html_content, layout_config, status, version,
        hospital_id, branch_id, is_default, created_by, updated_by, created_at, updated_at
      )
      VALUES ($1, $2, $3, $4, 'DRAFT', 1, $5, $6, false, $7, $7, NOW(), NOW())
      RETURNING id, name, description, html_content, layout_config, status, version,
                hospital_id, branch_id, is_default, created_at, updated_at`,
      [
        copyName,
        sourceTemplate.description,
        sourceTemplate.html_content,
        sourceTemplate.layout_config,
        newHospitalId,
        sourceTemplate.branch_id ?? null,
        userId ?? null,
      ]
    );

    return insertRes.rows[0];
  }

  /**
   * Deletes a template if not the active system default
   */
  public static async deleteTemplate(id: string, hospitalId?: string | null): Promise<boolean> {
    if (id === "default-standard-a4") {
      throw new Error("Cannot delete system default template");
    }

    const res = await pool.query("SELECT * FROM prescription_templates WHERE id = $1", [id]);
    if (!res.rowCount || res.rowCount === 0) {
      return false;
    }

    const tpl = res.rows[0];
    if (tpl.is_default && !tpl.hospital_id) {
      throw new Error("Cannot delete global default template");
    }

    if (hospitalId && tpl.hospital_id && tpl.hospital_id !== hospitalId) {
      throw new Error("Access denied: Template belongs to another hospital.");
    }

    await pool.query("DELETE FROM prescription_templates WHERE id = $1", [id]);
    return true;
  }

  /**
   * Generates a PDF buffer from resolved HTML string using Puppeteer
   */
  public static async generatePdfBuffer(html: string): Promise<Buffer> {
    const inlinedHtml = await this.inlineImagesForPdf(html);

    const browser = await puppeteer.launch({
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
      ],
    });

    try {
      const page = await browser.newPage();
      await configureSafePdfPage(page);
      await page.setContent(inlinedHtml, { waitUntil: "load", timeout: 30000 });
      await new Promise((resolve) => setTimeout(resolve, 80));
      const pdf = await page.pdf({
        format: "A4",
        printBackground: true,
        margin: {
          top: "0mm",
          right: "0mm",
          bottom: "0mm",
          left: "0mm",
        },
      });
      return Buffer.from(pdf);
    } finally {
      await browser.close();
    }
  }

  /**
   * Resolves template placeholders with structured context
   */
  public static renderVitalsHtml(pat?: any): string {
    if (!pat) return "";

    const bp = (pat.blood_pressure || pat.vitals?.blood_pressure || "").trim();
    const bs = (pat.blood_sugar || pat.vitals?.blood_sugar || "").trim();
    const temp = (pat.body_temperature || pat.vitals?.body_temperature || "").trim();
    const bg = (pat.blood_group || pat.vitals?.blood_group || "").trim();

    const heightVal = pat.height_cm ?? pat.vitals?.height_cm;
    const weightVal = pat.weight_kg ?? pat.vitals?.weight_kg;
    const heightStr = heightVal != null && String(heightVal).trim() !== "" ? `${heightVal} cm` : "";
    const weightStr = weightVal != null && String(weightVal).trim() !== "" ? `${weightVal} kg` : "";

    let bmiStr = "";
    if (heightVal && weightVal) {
      const h = typeof heightVal === "number" ? heightVal : parseFloat(String(heightVal));
      const w = typeof weightVal === "number" ? weightVal : parseFloat(String(weightVal));
      if (h > 0 && w > 0) {
        bmiStr = (w / ((h / 100) * (h / 100))).toFixed(1);
      }
    }

    const rawCustom = pat.custom_vitals ?? pat.vitals?.custom_vitals;
    const customItems: Array<{ label: string; value: string }> = [];
    if (Array.isArray(rawCustom)) {
      rawCustom.forEach((item) => {
        if (item && item.label && item.value) {
          customItems.push({ label: String(item.label).trim(), value: String(item.value).trim() });
        }
      });
    } else if (rawCustom && typeof rawCustom === "object") {
      Object.entries(rawCustom).forEach(([key, val]) => {
        if (val != null && String(val).trim()) {
          customItems.push({ label: key.replace(/_/g, " "), value: String(val).trim() });
        }
      });
    }

    const hasAnyVital = Boolean(bp || bs || temp || bg || heightStr || weightStr || bmiStr || customItems.length > 0);
    if (!hasAnyVital) return "";

    const cells: Array<{ label: string; value: string }> = [];
    if (bp) cells.push({ label: "Blood Pressure (BP)", value: bp });
    if (bs) cells.push({ label: "Blood Sugar", value: bs });
    if (temp) cells.push({ label: "Body Temperature", value: temp });
    if (bg) cells.push({ label: "Blood Group", value: bg });
    if (heightStr) cells.push({ label: "Height", value: heightStr });
    if (weightStr) cells.push({ label: "Weight", value: weightStr });
    if (bmiStr) cells.push({ label: "BMI", value: bmiStr });
    customItems.forEach((c) => cells.push({ label: c.label, value: c.value }));

    const rowsHtml: string[] = [];
    const colCount = 4;
    for (let i = 0; i < cells.length; i += colCount) {
      const rowCells = cells.slice(i, i + colCount);
      const tds = rowCells
        .map(
          (c) =>
            `<td style="padding: 1.5mm 2mm; border: 1px solid #e2e8f0; background: #ffffff; vertical-align: top; width: 25%;">
              <div style="font-size: 8.5px; font-weight: 700; color: #64748b; text-transform: uppercase; letter-spacing: 0.3px;">${escapeHtml(c.label)}</div>
              <div style="font-size: 11px; font-weight: 700; color: #0f172a; margin-top: 0.5mm;">${escapeHtml(c.value)}</div>
            </td>`
        )
        .join("");

      const emptyCount = colCount - rowCells.length;
      let emptyTds = "";
      for (let j = 0; j < emptyCount; j++) {
        emptyTds += `<td style="border: 1px solid #e2e8f0; background: #f8fafc; width: 25%;"></td>`;
      }

      rowsHtml.push(`<tr>${tds}${emptyTds}</tr>`);
    }

    return `
      <div class="rx-vitals-container" style="width: 100%; margin: 2mm 0 4mm; border: 1px solid #cbd5e1; border-radius: 4px; overflow: hidden;">
        <div style="background: #f1f5f9; padding: 1.5mm 3mm; border-bottom: 1px solid #cbd5e1; display: table; width: 100%;">
          <span style="font-size: 9px; font-weight: 800; color: #475569; text-transform: uppercase; letter-spacing: 0.5px; display: table-cell; vertical-align: middle;">
            Physical Vitals &amp; Metrics
          </span>
        </div>
        <table style="width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 10.5px;">
          <tbody>
            ${rowsHtml.join("\n")}
          </tbody>
        </table>
      </div>
    `.trim();
  }

  public static resolveTemplate(templateHtml: string, context: any): string {
    if (!templateHtml) return "";

    const hosp = context.hospital ?? {};
    const branch = context.branch ?? {};
    const doc = context.doctor ?? {};
    const pat = context.patient ?? {};
    const rx = context.prescription ?? {};

    let cleanDocName = (doc.name || "").trim();
    if (cleanDocName.toLowerCase().startsWith("dr.")) {
      cleanDocName = cleanDocName.substring(3).trim();
    } else if (cleanDocName.toLowerCase().startsWith("dr ")) {
      cleanDocName = cleanDocName.substring(3).trim();
    }

    const signatureHtml = doc.signature_url
      ? `<img src="${escapeHtml(doc.signature_url)}" alt="Signature" class="rx-sig-img" />`
      : `<div class="rx-sig-art">${escapeHtml(cleanDocName || "Narendran")}</div>`;

    let logoHtml = "";
    const rawHospLogo = hosp.logo_url ? String(hosp.logo_url).trim() : "";
    if (rawHospLogo) {
      logoHtml = `<img src="${escapeHtml(rawHospLogo)}" alt="Hospital Logo" class="rx-logo-img" style="max-width: 77mm; max-height: 32mm; width: auto; height: auto; object-fit: contain; object-position: left center; display: block;" onerror="this.removeAttribute('onerror'); this.src='${DEFAULT_ANNAAMALAI_LOGO_BASE64}';" />`;
    } else if (!hosp.name || hosp.name.toLowerCase().includes("annaamalai")) {
      logoHtml = `<img src="${DEFAULT_ANNAAMALAI_LOGO_BASE64}" alt="Annaamalai Cancer Center Logo" class="rx-logo-img" style="max-width: 77mm; max-height: 32mm; width: auto; height: auto; object-fit: contain; object-position: left center; display: block;" />`;
    } else {
      logoHtml = `<div class="rx-logo-placeholder"><div class="rx-logo-placeholder-name">${escapeHtml(hosp.name || "Hospital")}</div><div class="rx-logo-placeholder-sub">Hospital Letterhead</div></div>`;
    }

    // Format Additional Notes as list items if multiline
    let additionalNotesHtml = rx.additional_notes || rx.general_instructions || "";
    if (additionalNotesHtml && !additionalNotesHtml.includes("<li>")) {
      const lines = additionalNotesHtml.split("\n").map((l: string) => l.trim()).filter(Boolean);
      if (lines.length > 1) {
        additionalNotesHtml = `<ul style="margin: 0; padding-left: 18px;">${lines.map((l: string) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>`;
      } else {
        additionalNotesHtml = escapeHtml(additionalNotesHtml);
      }
    }

    // Medicines Table
    let medicinesTableHtml = '<div style="padding: 6px 0; color: #64748b; font-style: italic; font-size: 11.5px;">No medications prescribed.</div>';
    if (rx.medicines && rx.medicines.length > 0) {
      const rows = rx.medicines
        .map((m: any, index: number) => {
          const timing = m.mealTiming || m.food_instruction || "";
          const instructionsText = [timing, m.instructions].filter(Boolean).join(" • ") || "-";
          const cleanParts = [m.strength, m.dosage]
            .filter(Boolean)
            .map((s: any) => String(s).trim())
            .filter((s: any) => s !== "null" && s !== "undefined" && s !== "-");
          const dosageStr = cleanParts.join(" - ") || m.dosage || m.strength || "-";

          return `
          <tr>
            <td style="width: 28px; text-align: center;">${index + 1}</td>
            <td><strong>${escapeHtml(m.name || m.medicine_name || "")}</strong></td>
            <td>${escapeHtml(dosageStr)}</td>
            <td>${escapeHtml(m.frequency || "-")}</td>
            <td>${escapeHtml(m.duration || "-")}</td>
            <td>${escapeHtml(instructionsText)}</td>
          </tr>
        `.trim();
        })
        .join("\n");

      medicinesTableHtml = `
        <table class="rx-medicine-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Medicine</th>
              <th>Dosage</th>
              <th>Frequency</th>
              <th>Duration</th>
              <th>Instructions</th>
            </tr>
          </thead>
          <tbody>
            ${rows}
          </tbody>
        </table>
      `.trim();
    }

    // Lab Tests Table
    let labTestsHtml = "";
    if (rx.lab_tests && rx.lab_tests.length > 0) {
      const hasAnyLab = rx.lab_tests.some((l: any) => l.lab_name || l.labName);
      const rows = rx.lab_tests
        .map((l: any, index: number) => {
          const name = l.testName || l.test_name || "";
          const inst = l.instructions || "-";
          const labName = l.lab_name || l.labName || "";
          const labAddr = l.lab_address || l.labAddress || l.lab_city || l.labCity || "";
          const labDetails = labName
            ? `<strong>${escapeHtml(labName)}</strong>${labAddr ? `<br/><span style="font-size: 11px; color: #64748b;">${escapeHtml(labAddr)}</span>` : ""}`
            : "-";
          return `
          <tr>
            <td style="width: 28px; text-align: center;">${index + 1}</td>
            <td><strong>${escapeHtml(name)}</strong></td>
            ${hasAnyLab ? `<td>${labDetails}</td>` : ""}
            <td>${escapeHtml(inst)}</td>
          </tr>
        `.trim();
        })
        .join("\n");

      labTestsHtml = `
        <table class="rx-lab-table">
          <thead>
            <tr>
              <th style="width: 28px; text-align: center;">#</th>
              <th>Test Name</th>
              ${hasAnyLab ? `<th>Recommended Diagnostic Lab</th>` : ""}
              <th>Instructions</th>
            </tr>
          </thead>
          <tbody>
            ${rows}
          </tbody>
        </table>
      `.trim();
    }

    const cleanPrescriptionId = String(rx.prescription_id || rx.id || "PRS-2026-00123").replace(/^#/, "");
    const cleanAppointmentId = String(rx.appointment_id || "APT-2026-0789").replace(/^#/, "");

    const vitalsHtml = this.renderVitalsHtml(pat);

    const bpVal = (pat.blood_pressure || pat.vitals?.blood_pressure || "").trim();
    const bsVal = (pat.blood_sugar || pat.vitals?.blood_sugar || "").trim();
    const tempVal = (pat.body_temperature || pat.vitals?.body_temperature || "").trim();
    const bgVal = (pat.blood_group || pat.vitals?.blood_group || "").trim();
    const heightVal = pat.height_cm ?? pat.vitals?.height_cm;
    const weightVal = pat.weight_kg ?? pat.vitals?.weight_kg;
    const heightStr = heightVal != null && String(heightVal).trim() !== "" ? `${heightVal} cm` : "";
    const weightStr = weightVal != null && String(weightVal).trim() !== "" ? `${weightVal} kg` : "";
    let bmiStr = "";
    if (heightVal && weightVal) {
      const h = typeof heightVal === "number" ? heightVal : parseFloat(String(heightVal));
      const w = typeof weightVal === "number" ? weightVal : parseFloat(String(weightVal));
      if (h > 0 && w > 0) {
        bmiStr = (w / ((h / 100) * (h / 100))).toFixed(1);
      }
    }

    const values: Record<string, string> = {
      hospital_name: hosp.name || "Annaamalai Cancer Center",
      hospital_address: hosp.address || "No. 18, Kottivakkam Kuppam Rd, Thiruvalluvar Nagar, Thiruvanmiyur, Chennai, Tamil Nadu - 600 041.",
      hospital_phone: hosp.phone || "+91 84380 56883",
      hospital_email: hosp.email || "narenonco@gmail.com",
      hospital_website: hosp.website || "www.drnarendranoncologist.com",
      hospital_logo: logoHtml,
      HOSPITAL_LOGO: logoHtml,

      branch_name: branch.name || "",
      branch_address: branch.address || "",
      branch_phone: branch.phone || "",

      doctor_name: cleanDocName || doc.name || "S. Narendran",
      doctor_qualification: doc.qualification || "M.D (RT)",
      doctor_specialization: doc.specialization || "Consultant Oncologist.",
      doctor_registration_number: doc.medical_registration_number || doc.registration_number || "106226",
      doctor_phone: doc.phone || hosp.phone || "+91 84380 56883",
      doctor_email: doc.email || hosp.email || "narenonco@gmail.com",
      doctor_clinic_address: doc.clinic_address || hosp.address || "",
      doctor_signature: signatureHtml,

      patient_name: pat.name || "BHARATHI M",
      patient_id: pat.patient_id || "HMS-2026-0456",
      patient_age: pat.age || "28 Years",
      patient_gender: pat.gender || "Female",
      patient_date_of_birth: pat.date_of_birth || "",
      patient_phone: pat.phone || "",
      patient_address: pat.address || "",

      vitals_html: vitalsHtml,
      vitals_table: vitalsHtml,
      vitals_section: vitalsHtml,
      blood_pressure: bpVal,
      blood_sugar: bsVal,
      body_temperature: tempVal,
      blood_group: bgVal,
      patient_height: heightStr,
      patient_weight: weightStr,
      patient_bmi: bmiStr,

      prescription_id: cleanPrescriptionId,
      prescription_date: rx.prescription_date ? formatDate(rx.prescription_date) : formatDate(new Date().toISOString()),
      appointment_id: cleanAppointmentId,
      diagnosis: rx.diagnosis || "General checkup. Follow up as advised.",
      symptoms: rx.symptoms || "",
      clinical_notes: rx.clinical_notes || "",
      additional_notes: additionalNotesHtml,
      additional_instructions: additionalNotesHtml,
      follow_up_date: rx.follow_up_date ? formatDate(rx.follow_up_date) : "",
      follow_up_days: rx.follow_up_days ? String(rx.follow_up_days) : "",
      FOLLOW_UP_DATE: rx.follow_up_date ? formatDate(rx.follow_up_date) : "",
      FOLLOW_UP_DAYS: rx.follow_up_days ? String(rx.follow_up_days) : "",

      medicines_table: medicinesTableHtml,
      lab_tests: labTestsHtml,

      // Uppercase backwards-compatibility aliases
      PATIENT_NAME: pat.name || "BHARATHI M",
      PATIENT_ID: pat.patient_id || "HMS-2026-0456",
      PATIENT_AGE: pat.age || "28 Years",
      PATIENT_GENDER: pat.gender || "Female",
      PATIENT_DATE: rx.prescription_date ? formatDate(rx.prescription_date) : formatDate(new Date().toISOString()),
      DIAGNOSIS: rx.diagnosis || "",
      MEDICINES: medicinesTableHtml,
      medicines: medicinesTableHtml,
      LAB_TESTS: labTestsHtml,
      ADDITIONAL_NOTES: additionalNotesHtml,
      BLOOD_PRESSURE: bpVal,
      BLOOD_SUGAR: bsVal,
      BODY_TEMPERATURE: tempVal,
      BLOOD_GROUP: bgVal,
      VITALS: vitalsHtml,
      vitals: vitalsHtml,
      DOCTOR_NAME: cleanDocName || "S. Narendran",
      DOCTOR_REG_NO: doc.medical_registration_number || "106226",
      DOCTOR_QUALIFICATION: doc.qualification || "M.D (RT)",
      DOCTOR_SPECIALIZATION: doc.specialization || "Consultant Oncologist.",
      E_SIGNATURE: signatureHtml,
      e_signature: signatureHtml,
      E_SIGN: signatureHtml,
      e_sign: signatureHtml,

      ...(context.custom_data || {}),
    };

    let rendered = templateHtml;

    // Header normalization: ensure white-space: nowrap is never applied to doctor credentials and split name/qualifications cleanly
    rendered = rendered.replace(
      /\.rx-doctor-name\s*\{([^}]*?)white-space:\s*nowrap;?/gi,
      '.rx-doctor-name {$1white-space: normal; word-wrap: break-word; overflow-wrap: break-word;'
    );
    rendered = rendered.replace(
      /<div\s+class=["']rx-doctor-name["']>\s*Dr\.\s*\{\{doctor_name\}\},\s*\{\{doctor_qualification\}\}\s*<\/div>\s*<div\s+class=["']rx-doctor-qualification["']>\s*\{\{doctor_specialization\}\}\s*<\/div>/i,
      `<div class="rx-doctor-name">Dr. {{doctor_name}}</div>\n          <div class="rx-doctor-qualification">{{doctor_qualification}}</div>\n          <div class="rx-doctor-specialization">{{doctor_specialization}}</div>`
    );

    // Handle {{#section}}...{{/section}} with loop for nesting
    let prevRendered = "";
    while (rendered !== prevRendered) {
      prevRendered = rendered;
      rendered = rendered.replace(/\{\{#([a-zA-Z0-9_]+)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_match, key, content) => {
        const val = values[key];
        if (val && val.trim() !== "") {
          return content;
        }
        return "";
      });
    }

    // Handle {{field}}
    rendered = rendered.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (match, key) => {
      if (key in values) {
        return values[key] ?? "";
      }
      return match;
    });

    // Automatically inject Physical Vitals & Metrics after patient table if not explicitly placed
    if (vitalsHtml && !rendered.includes("rx-vitals-container")) {
      if (/<table[^>]*class=["'][^"']*rx-patient-table[^"']*["'][^>]*>[\s\S]*?<\/table>/i.test(rendered)) {
        rendered = rendered.replace(
          /(<table[^>]*class=["'][^"']*rx-patient-table[^"']*["'][^>]*>[\s\S]*?<\/table>)/i,
          `$1\n${vitalsHtml}`
        );
      }
    }

    // Strip any unresolved
    rendered = rendered.replace(/\{\{[a-zA-Z0-9_]+\}\}/g, "");

    return rendered;
  }
}

function escapeHtml(str: string): string {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function formatDate(dateStr: string): string {
  if (!dateStr) return "";
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    return d.toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
  } catch {
    return dateStr;
  }
}
