import { queryOne } from '@/db/query.js';
import { logger } from '@/lib/logger.js';

import { notificationService } from './notification.service.js';
import { NotificationType } from './notification.types.js';

/**
 * Lab report notifications shared by every place a report is stored: the lab
 * portal, the patient's own upload of a prescribed test, and edits to a
 * medical record. All best effort: never throws, never delays the caller.
 *
 * The doctor's message names neither the patient nor the test, since it can
 * show on a lock screen; opening it goes through the destination check.
 */

/** The doctor who prescribed this lab test, or null for external reports. */
async function prescribingDoctorId(prescriptionLabTestId: string | null | undefined): Promise<string | null> {
  if (!prescriptionLabTestId) return null;
  const row = await queryOne<{ doctor_id: string | null }>(
    `SELECT p.doctor_id::text AS doctor_id
     FROM prescription_lab_tests plt
     JOIN prescriptions p ON p.id = plt.prescription_id
     WHERE plt.id::text = $1
     LIMIT 1`,
    [prescriptionLabTestId],
  );
  return row?.doctor_id ?? null;
}

function warn(err: unknown, reportId: string, who: string): void {
  logger.warn({ err, reportId }, `[Notification] Failed to send lab report notification to ${who}`);
}

/** Tell the prescribing doctor a report for their patient is ready. */
export function notifyDoctorOfLabReport(report: {
  id: string;
  patientId?: string | null | undefined;
  prescriptionLabTestId?: string | null | undefined;
}): void {
  void prescribingDoctorId(report.prescriptionLabTestId)
    .then(doctorId => {
      if (!doctorId) return;
      return notificationService.sendToDoctor(doctorId, {
        type: NotificationType.PATIENT_REPORT_AVAILABLE,
        title: 'Lab Report Ready',
        body: 'A lab report you ordered is ready for review.',
        entityType: 'LAB_REPORT',
        entityId: report.id,
        route: 'LabTests',
        idempotencyKey: `doc_lab_report:${report.id}`,
        data: {
          type: NotificationType.PATIENT_REPORT_AVAILABLE,
          reportId: report.id,
          // An id, not a name: lets the doctor and admin apps open the right patient.
          patientId: report.patientId ?? '',
          screen: 'LabTestDetails',
        },
      });
    })
    .catch((err: unknown) => warn(err, report.id, 'doctor'));
}

/** A lab uploaded a report: tell the patient, and the doctor who ordered it. */
export function notifyLabReportUploaded(report: {
  id: string;
  patientId: string;
  prescriptionLabTestId?: string | null | undefined;
  testName: string;
}): void {
  void Promise.resolve(
    notificationService.sendToPatient(report.patientId, {
      type: NotificationType.LAB_REPORT_AVAILABLE,
      title: 'Lab Report Uploaded',
      body: `Your lab report for "${report.testName}" is now available.`,
      entityType: 'LAB_REPORT',
      entityId: report.id,
      route: 'LabTests',
      idempotencyKey: `lab_report:${report.id}`,
      data: {
        type: NotificationType.LAB_REPORT_AVAILABLE,
        reportId: report.id,
        prescriptionLabTestId: report.prescriptionLabTestId ?? '',
        screen: 'LabTestDetails',
      },
    }),
  ).catch((err: unknown) => warn(err, report.id, 'patient'));
  notifyDoctorOfLabReport(report);
}

/** A stored record was edited: tell the patient once per edit. */
export function notifyLabReportUpdated(report: { id: string; patientId: string; updatedAt?: string | Date | null }): void {
  const version = report.updatedAt ? new Date(report.updatedAt).toISOString() : String(Date.now());
  void Promise.resolve(
    notificationService.sendToPatient(report.patientId, {
      type: NotificationType.LAB_REPORT_UPDATED,
      title: 'Medical Record Updated',
      body: 'One of your medical records has been updated.',
      entityType: 'LAB_REPORT',
      entityId: report.id,
      route: 'LabTests',
      idempotencyKey: `lab_report_updated:${report.id}:${version}`,
      data: { type: NotificationType.LAB_REPORT_UPDATED, reportId: report.id, screen: 'LabTestDetails' },
    }),
  ).catch((err: unknown) => warn(err, report.id, 'patient'));
}
