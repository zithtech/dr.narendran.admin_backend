import { firstFilled, type PagedListSpec, textSort } from '@/shared/index.js';

/** Pharmacy orders with their patient, latest payment and medicines. */
export const ORDER_LIST_SELECT = `
  SELECT
    po.id::text as id,
    COALESCE(po.order_number, po.id::text) as order_number,
    COALESCE(po.total_amount, 535)::numeric as total_amount,
    COALESCE(po.medicine_cost, 520)::numeric as medicine_cost,
    COALESCE(po.delivery_charge, 15)::numeric as delivery_charge,
    LOWER(COALESCE(po.status, 'placed')) as status,
    COALESCE(pay.status, po.payment_status, 'pending') as raw_payment_status,
    COALESCE(po.delivery_address, '3/119 Chetpet Road, Adyar, Chennai - 600020') as delivery_address,
    po.created_at,
    COALESCE(po.updated_at, po.created_at) as updated_at,
    p.id as patient_id,
    p.name as patient_name,
    p.phone as patient_phone,
    p.email as patient_email,
    COALESCE(
      (
        SELECT json_agg(
          COALESCE(m.medicine_name, poi.medicine_name, 'Medicine')
        )
        FROM pharmacy_order_items poi
        LEFT JOIN medicines m ON m.id = poi.medicine_id
        WHERE poi.order_id::text = po.id::text
      ),
      '[]'::json
    ) as medicines_preview
  FROM pharmacy_orders po
  LEFT JOIN patients p ON (p.id = po.patient_id OR p.user_account_id = po.user_id OR p.user_id = po.user_id)
  LEFT JOIN LATERAL (
    SELECT status
    FROM payments
    WHERE entity_type = 'PHARMACY_ORDER'
      AND (entity_id = po.id::text OR order_id = po.order_number)
    ORDER BY created_at DESC
    LIMIT 1
  ) pay ON true`;

/** The same names as normalizeStatus and normalizePaymentStatus in the service. */
const STATUS = `CASE TRIM(r.status)
  WHEN 'in_progress' THEN 'processing'
  WHEN 'prepared' THEN 'packed'
  WHEN 'out for delivery' THEN 'out_for_delivery'
  WHEN 'shipped' THEN 'out_for_delivery'
  WHEN 'dispatched' THEN 'out_for_delivery'
  WHEN 'canceled' THEN 'cancelled'
  WHEN 'rejected' THEN 'cancelled'
  ELSE TRIM(r.status) END`;
const PAYMENT = `CASE LOWER(TRIM(r.raw_payment_status))
  WHEN 'success' THEN 'paid' WHEN 'paid' THEN 'paid' WHEN 'refunded' THEN 'refunded'
  WHEN 'failed' THEN 'failed' WHEN 'user_dropped' THEN 'failed' ELSE 'pending' END`;
const MEDICINES =
  "(SELECT STRING_AGG(v, ', ') FROM json_array_elements_text(r.medicines_preview) v)";

/** The Orders table; a patient login only sees its own orders. */
export const orderListSpec = (patientUserId: string | null): PagedListSpec => ({
  base: `${ORDER_LIST_SELECT}
    WHERE ($1::text IS NULL OR po.patient_id::text = $1 OR po.user_id::text = $1
           OR p.user_account_id::text = $1 OR p.user_id::text = $1)`,
  params: [patientUserId],
  search: ['r.order_number', 'r.patient_name', 'r.patient_phone', MEDICINES, 'r.delivery_address'],
  facets: { status: STATUS, payment: PAYMENT },
  sorts: {
    order_number: textSort('r.order_number'),
    contact: textSort(firstFilled('r.patient_phone', 'r.patient_email')),
    items: 'GREATEST(json_array_length(r.medicines_preview), 1)',
    amount: 'r.total_amount',
    payment_status: PAYMENT,
    status: STATUS,
    delivery: textSort('r.delivery_address'),
    date: 'r.created_at',
  },
  orderBy: 'r.created_at DESC',
});
