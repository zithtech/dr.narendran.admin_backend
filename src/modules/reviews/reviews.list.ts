import { countWhere, type PagedListSpec } from '@/shared/index.js';

import { doctorKeys, maskPatientName, REVIEW_PATIENT_JOIN, REVIEW_PATIENT_NAME } from './reviews.repository.js';

const average = (column: string) => `COALESCE(ROUND(AVG(${column})::numeric, 1), 0)`;
const THIS_MONTH = `date_trunc('month', r."createdAt" AT TIME ZONE {{tz}}::text)
  = date_trunc('month', NOW() AT TIME ZONE {{tz}}::text)`;

/**
 * The signed-in doctor's own reviews (My Ratings & Reviews). Only active reviews, as on the
 * doctor's public page: hidden and flagged ones and their moderation stay with the clinic.
 * `doctorId` comes from the session, never from the request.
 */
export const doctorOwnReviewsSpec = (doctorId: string): PagedListSpec => ({
  base: `
    SELECT
      r.id,
      r.appointment_id AS "appointmentId",
      r.rating,
      r.review_comment AS "comment",
      r.communication_rating AS "communicationRating",
      r.experience_rating AS "experienceRating",
      r.professionalism_rating AS "professionalismRating",
      r.waiting_time_rating AS "waitingTimeRating",
      r.satisfaction_rating AS "satisfactionRating",
      r.created_at AS "createdAt",
      r.updated_at AS "updatedAt",
      a.scheduled_start AS "appointmentDate",
      a.token_number AS "tokenNumber",
      ${REVIEW_PATIENT_NAME} AS "patientNameRaw"
    FROM doctor_reviews r
    LEFT JOIN appointments a ON a.id = r.appointment_id
    ${REVIEW_PATIENT_JOIN}
    WHERE r.status = 'ACTIVE'
      AND r.doctor_id = ANY(${doctorKeys('$1')})`,
  params: [doctorId],
  // Not the patient's name: the page shows it masked, and a search on it would unmask it.
  search: ['r."comment"', 'r."tokenNumber"'],
  facets: { rating: 'r.rating::text' },
  date: 'r."createdAt"',
  monthFacet: null,
  sorts: {
    date: 'r."createdAt"',
    rating: 'r.rating',
    visit: 'r."appointmentDate"',
  },
  orderBy: 'r."createdAt" DESC',
  key: 'r.id',
  stats: {
    average: average('r.rating'),
    thisMonth: countWhere(THIS_MONTH),
    star5: countWhere('r.rating = 5'),
    star4: countWhere('r.rating = 4'),
    star3: countWhere('r.rating = 3'),
    star2: countWhere('r.rating = 2'),
    star1: countWhere('r.rating = 1'),
    communication: average('r."communicationRating"'),
    experience: average('r."experienceRating"'),
    professionalism: average('r."professionalismRating"'),
    waitingTime: average('r."waitingTimeRating"'),
    satisfaction: average('r."satisfactionRating"'),
  },
});

/** Rows of that list as the page gets them: the patient's name masked, never in full. */
export function formatDoctorOwnReview(row: Record<string, unknown>): Record<string, unknown> {
  const { patientNameRaw, ...rest } = row;
  return { ...rest, patientName: maskPatientName(patientNameRaw as string | null) };
}
