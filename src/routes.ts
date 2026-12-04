import { Router } from 'express';

import { allianceCategoriesRouter } from '@/modules/alliances/allianceCategories.routes.js';
import { allianceDoctorsRouter } from '@/modules/alliances/allianceDoctors.routes.js';
import { allianceSpecializationsRouter } from '@/modules/alliances/allianceSpecializations.routes.js';
import { appointmentsRouter } from '@/modules/appointments/appointments.routes.js';
import { authRouter } from '@/modules/auth/auth.routes.js';
import { chatRouter } from '@/modules/chat/chat.routes.js';
import { doctorAvailabilityRouter } from '@/modules/doctor_availability/doctor_availability.routes.js';
import { doctorsRouter } from '@/modules/doctors/doctors.routes.js';
import { feedbackRouter } from '@/modules/feedback/feedback.routes.js';
import { healthRouter } from '@/modules/health/health.routes.js';
import { hospitalBranchesRouter } from '@/modules/hospital_branches/hospital_branches.routes.js';
import { hospitalsRouter } from '@/modules/hospitals/hospitals.routes.js';
import { inventoryRouter } from '@/modules/inventory/inventory.routes.js';
import { labServicesRouter } from '@/modules/lab-services/lab-services.routes.js';
import { labsRouter } from '@/modules/labs/labs.routes.js';
import { labTestsRouter } from '@/modules/labTests/labTests.routes.js';
import { linkedMedicalsRouter } from '@/modules/linked_medicals/linked_medicals.routes.js';
import { referralsRouter } from '@/modules/referrals/referrals.routes.js';
import { masterRouter } from '@/modules/master/master.routes.js';
import { medicineStrengthsRouter } from '@/modules/medicine_strengths/medicine_strengths.routes.js';
import { medicinesRouter } from '@/modules/medicines/medicines.routes.js';
import { notificationsRouter } from '@/modules/notifications/notification.routes.js';
import { ordersRouter } from '@/modules/orders/orders.routes.js';
import { patientsRouter } from '@/modules/patients/patients.routes.js';
import { patientTimelinesRouter } from '@/modules/patient_timelines/patientTimelines.routes.js';
import { medicalRecordsRouter } from '@/modules/medical_records/medicalRecords.routes.js';
import { pharmacyRouter } from '@/modules/pharmacy/pharmacy.routes.js';
import { pharmacyOrdersRouter } from '@/modules/pharmacy_orders/pharmacy_orders.routes.js';
import { prescriptionTemplatesRouter } from '@/modules/prescription_templates/prescription_templates.routes.js';
import { prescriptionsRouter } from '@/modules/prescriptions/prescriptions.routes.js';
import { profileRouter } from '@/modules/profile/profile.routes.js';
import { proxyRouter } from '@/modules/proxy/proxy.routes.js';
import { proxyImage } from '@/modules/proxy/proxy.controller.js';
import { requireAuth } from '@/http/middleware/authenticate.js';
import { requirePermission } from '@/http/middleware/rbac.middleware.js';
import { rbacRouter } from '@/modules/rbac/rbac.routes.js';
import { reviewsRouter } from '@/modules/reviews/reviews.routes.js';
import { settingsRouter } from '@/modules/settings/settings.routes.js';
import { clientPortalsRouter } from '@/modules/client_portals/client_portals.routes.js';
import { labPortalRouter } from '@/modules/lab_portal/lab_portal.routes.js';
import { staffRouter } from '@/modules/staff/staff.routes.js';
import { attendanceRouter } from '@/modules/attendance/attendance.routes.js';
import { uploadRouter } from '@/modules/upload/upload.routes.js';
import supportRouter, { adminSupportRouter } from '@/modules/support/support.routes.js';
import { tenantRouter } from '@/modules/tenant/tenant.routes.js';
import { userAccountsRouter } from '@/modules/user_accounts/user_accounts.routes.js';
import { usersRouter } from '@/modules/users/users.routes.js';

import { createApiRouter } from '@/shared/index.js';

export const apiRouter = createApiRouter();

apiRouter.use('/proxy', proxyRouter);
apiRouter.use('/health', healthRouter);
apiRouter.use('/auth', authRouter);
apiRouter.use('/users', usersRouter);
apiRouter.use('/patient-profile', profileRouter);
apiRouter.use('/appointments', appointmentsRouter);
apiRouter.use('/master', masterRouter);
apiRouter.use('/tenant', tenantRouter);
apiRouter.use('/hospitals', hospitalsRouter);
apiRouter.use('/branches', hospitalBranchesRouter);
apiRouter.use('/doctors', doctorsRouter);
apiRouter.use('/alliances/doctors', allianceDoctorsRouter);
apiRouter.use('/alliance-doctors', allianceDoctorsRouter);
apiRouter.use('/alliances/categories', allianceCategoriesRouter);
apiRouter.use('/alliance-categories', allianceCategoriesRouter);
apiRouter.use('/alliances/specializations', allianceSpecializationsRouter);
apiRouter.use('/alliance-specializations', allianceSpecializationsRouter);
apiRouter.use('/doctor-availability', doctorAvailabilityRouter);
apiRouter.use('/user-accounts', userAccountsRouter);
apiRouter.use('/patients', patientsRouter);
apiRouter.use('/prescriptions', prescriptionsRouter);
apiRouter.use('/prescription-templates', prescriptionTemplatesRouter);
apiRouter.use('/pharmacy', pharmacyRouter);
apiRouter.use('/orders', ordersRouter);
apiRouter.use('/pharmacy-orders', pharmacyOrdersRouter);
apiRouter.use('/chat', chatRouter);
apiRouter.use('/medicines', medicinesRouter);
apiRouter.use('/medicine-strengths', medicineStrengthsRouter);
apiRouter.use('/inventory', inventoryRouter);
apiRouter.use('/labs', labsRouter);
apiRouter.use('/lab-services', labServicesRouter);
apiRouter.use('/lab-tests', labTestsRouter);
apiRouter.use('/linked-medicals', linkedMedicalsRouter);
apiRouter.use('/referrals', referralsRouter);
apiRouter.use('/referral', referralsRouter);
apiRouter.use('/support', supportRouter);
apiRouter.use('/doctor/support', supportRouter);
apiRouter.use('/doctor-support', supportRouter);
apiRouter.use('/articles', supportRouter);
apiRouter.use('/admin/support', adminSupportRouter);
apiRouter.use('/admin/orders', ordersRouter);
apiRouter.use('/patient/feedback', feedbackRouter);

apiRouter.use('/settings', settingsRouter);
apiRouter.use('/rbac', rbacRouter);
apiRouter.use('/roles', rbacRouter);
apiRouter.use('/client-portals', clientPortalsRouter);
apiRouter.use('/lab-portal', labPortalRouter);
apiRouter.use('/', reviewsRouter);
apiRouter.use('/staff', staffRouter);
apiRouter.use('/attendance', attendanceRouter);
apiRouter.use('/admin/patient-timelines', patientTimelinesRouter);
apiRouter.use('/patient-timelines', patientTimelinesRouter);
apiRouter.use('/admin/medical-records', medicalRecordsRouter);
apiRouter.use('/medical-records', medicalRecordsRouter);
apiRouter.use('/upload', uploadRouter);

// Fallback storage routes ensuring legacy storage URLs stream cleanly
// Medical documents: the same login + Medical Records read permission as /:id/file.
apiRouter.use('/medical-records/storage', requireAuth, requirePermission('MEDICAL_RECORDS', 'read', ['PATIENTS']), (req, res) => {
  const rawKey = (req.url || '').replace(/^\//, '').split('?')[0] || '';
  req.query['key'] = decodeURIComponent(rawKey);
  return proxyImage(req, res);
});
apiRouter.use('/staff/storage', (req, res) => {
  const rawKey = (req.url || '').replace(/^\//, '').split('?')[0] || '';
  req.query['key'] = decodeURIComponent(rawKey);
  return proxyImage(req, res);
});


