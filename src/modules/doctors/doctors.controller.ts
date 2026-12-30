 
import type { Request, Response } from 'express';

import { pool } from '@/db/pool.js';
import { BadRequestError } from '@/http/errors.js';
import { toAppError } from '@/http/toAppError.js';
import {
  pagedListAfterDelete,
  pagedRowAfterEdit,
  sendPagedList,
  wantsPagedList,
} from '@/shared/index.js';

import { listOnboardingStatuses } from '../onboarding/onboardingEmail.service.js';
import { withOnboardingSort } from '../onboarding/onboardingSort.js';
import { doctorListSpec, doctorLocationListSpec } from './doctors.list.js';
import { doctorSchema, doctorSettingsUpdateSchema } from './doctors.schema.js';
import { doctorsService, signProfileUrl } from './doctors.service.js';

export const CURRENT_TERMS_VERSION = 'v1.0';

/**
 * After an edit from the Doctors table (it sends its view, `paged=true`): the row as the table
 * shows it (null when it left the view), the view's figures and the row's onboarding email
 * status, so the table loads neither again. Each is left out on failure: the table then loads it.
 */
async function doctorTableAfterEdit(req: Request, id: string) {
  if (!wantsPagedList(req)) return {};
  const [list, onboarding] = await Promise.all([
    withOnboardingSort(req, doctorListSpec, 'doctors')
      .then((spec) => pagedRowAfterEdit(req, spec, id))
      .then(async (change) => {
        if (!change?.row) return change;
        const [row] = await doctorsService.completeDoctors(pool, [change.row]);
        return { ...change, row: row ?? null };
      })
      .catch(() => null),
    listOnboardingStatuses('doctors', id).then(
      (items) => items[0] ?? null,
      () => null,
    ),
  ]);
  return { ...(list ? { list } : {}), ...(onboarding ? { onboarding } : {}) };
}

/** The Doctors table's page after a delete, its rows completed as the list sends them. */
async function doctorPageAfterDelete(req: Request) {
  try {
    const spec = await withOnboardingSort(req, doctorListSpec, 'doctors');
    const page = await pagedListAfterDelete(req, spec);
    if (!page) return null;
    return { ...page, data: await doctorsService.completeDoctors(pool, page.data) };
  } catch {
    return null;
  }
}

export const DoctorsController = {
  async getMe(req: Request, res: Response) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const client = await pool.connect();
      try {
        const userRes = await client.query('SELECT username FROM user_accounts WHERE id = $1', [req.user.id]);
        const username = userRes.rows[0]?.username;

        // Then get the doctor record
        const { rows } = await client.query(
          'SELECT * FROM doctors WHERE user_account_id = $1 OR phone = $2 LIMIT 1',
          [req.user.id, username]
        );

        let doctor = rows[0];

        // Fetch from doctor_profiles as a fallback/merge
        const profileRes = await client.query('SELECT * FROM doctor_profiles WHERE user_id = $1', [req.user.id]);
        const profileRecord = profileRes.rows[0];

        if (!doctor && !profileRecord) {
          if (req.user.role === 'doctor') {
            res.json({
              id: req.user.id,
              name: username || 'Doctor',
              phone: username,
              terms_accepted: false,
              terms_accepted_at: null,
              terms_version: null,
              current_terms_version: CURRENT_TERMS_VERSION,
              requires_terms_acceptance: true,
            });
            return;
          }
          res.status(404).json({ error: 'Doctor not found' });
          return;
        }

        if (!doctor && profileRecord) {
          let specialtyName = profileRecord.specialty || profileRecord.specialty_id;
          if (profileRecord.specialty_id) {
            const sp = await client.query('SELECT name FROM specialties WHERE id = $1', [profileRecord.specialty_id]);
            if (sp.rows.length) specialtyName = sp.rows[0].name;
          }

          // Construct a doctor-like object from profileRecord
          doctor = {
            id: req.user.id,
            name: profileRecord.full_name,
            phone: profileRecord.contact_phone || username,
            email: profileRecord.contact_email,
            qualification: profileRecord.qualifications,
            medical_registration_number: profileRecord.registration_number,
            clinic_address: profileRecord.clinic_address,
            years_of_experience: profileRecord.experience_years,
            specialization: specialtyName,
            clinic_name: profileRecord.clinic_name,
            profile_image_url: profileRecord.profile_image_url || null,
            gender: profileRecord.gender || null,
          };
        } else if (doctor && profileRecord) {
          let specialtyName = profileRecord.specialty || profileRecord.specialty_id;
          if (profileRecord.specialty_id) {
            const sp = await client.query('SELECT name FROM specialties WHERE id = $1', [profileRecord.specialty_id]);
            if (sp.rows.length) specialtyName = sp.rows[0].name;
          }

          let hospitalName = '';
          if (doctor.hospital_id) {
            const hosp = await client.query('SELECT name FROM hospitals WHERE id = $1', [doctor.hospital_id]);
            if (hosp.rows.length) hospitalName = hosp.rows[0].name;
          }

          // Merge both
          doctor = {
            ...doctor,
            name: profileRecord.full_name || doctor.name,
            qualification: doctor.qualification || profileRecord.qualifications,
            medical_registration_number: doctor.medical_registration_number || profileRecord.registration_number,
            clinic_address: doctor.clinic_address || profileRecord.clinic_address,
            years_of_experience: doctor.years_of_experience || profileRecord.experience_years,
            specialization: doctor.specialization || specialtyName,
            clinic_name: profileRecord.clinic_name || hospitalName,
            profile_image_url: doctor.profile_image_url || profileRecord.profile_image_url || null,
            gender: doctor.gender || profileRecord.gender || null,
          };
        } else if (doctor && !profileRecord) {
          let hospitalName = '';
          if (doctor.hospital_id) {
            const hosp = await client.query('SELECT name FROM hospitals WHERE id = $1', [doctor.hospital_id]);
            if (hosp.rows.length) hospitalName = hosp.rows[0].name;
          }
          doctor.clinic_name = hospitalName;
        }

        const isAccepted = Boolean(doctor.terms_accepted);
        const termsVersion = doctor.terms_version || null;
        const requiresTerms = !isAccepted || termsVersion !== CURRENT_TERMS_VERSION;

        if (doctor?.profile_image_url) {
          doctor.profile_image_url = await signProfileUrl(doctor.profile_image_url);
        }

        res.json({
          ...doctor,
          terms_accepted: isAccepted,
          terms_accepted_at: doctor.terms_accepted_at || null,
          terms_version: termsVersion,
          current_terms_version: CURRENT_TERMS_VERSION,
          requires_terms_acceptance: requiresTerms,
        });
      } finally {
        client.release();
      }
    } catch (err: any) {
      res.status(500).json({ error: 'Failed to fetch doctor profile' });
    }
  },

  async updateMe(req: Request, res: Response) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const data = req.body;
      const client = await pool.connect();
      try {
        const userRes = await client.query('SELECT username FROM user_accounts WHERE id = $1', [req.user.id]);
        const username = userRes.rows[0]?.username;

        const { rows } = await client.query(
          'SELECT * FROM doctors WHERE user_account_id = $1 OR phone = $2 LIMIT 1',
          [req.user.id, username]
        );
        const doctor = rows[0];
        if (!doctor) {
          res.status(404).json({ error: 'Doctor not found' });
          return;
        }

        const name = data.fullName || data.name || doctor.name;
        const email = data.contactEmail || data.email || doctor.email;
        const phone = data.contactPhone || data.phone || doctor.phone;
        const specialization = data.specialtyId || data.specialization || doctor.specialization;
        const qualification = data.qualifications || data.qualification || doctor.qualification;
        const medical_registration_number = data.registrationNumber || data.medical_registration_number || doctor.medical_registration_number;
        const address_line_1 = data.address_line_1 || data.addressLine1 || doctor.address_line_1;
        const address_line_2 = data.address_line_2 || data.addressLine2 || doctor.address_line_2;
        const city = data.city || doctor.city;
        const state = data.state || doctor.state;
        const pincode = data.pincode || doctor.pincode;
        const clinic_address =
          data.clinicAddress ||
          data.clinic_address ||
          doctor.clinic_address ||
          [address_line_1, address_line_2, city, state, pincode].filter(Boolean).join(', ');
        const years_of_experience = data.experienceYears !== undefined ? data.experienceYears : (data.years_of_experience || data.yearsOfExperience || doctor.years_of_experience);
        const profile_image_url = data.profile_image_url !== undefined ? data.profile_image_url : (data.profileImageUrl !== undefined ? data.profileImageUrl : doctor.profile_image_url);
        const podcast_url = data.podcast_url !== undefined ? data.podcast_url : (data.podcastUrl !== undefined ? data.podcastUrl : doctor.podcast_url);
        const gender = data.gender !== undefined ? data.gender : doctor.gender;

        const updated = await doctorsService.updateDoctor({
          id: doctor.id,
          hospital_id: doctor.hospital_id,
          branch_id: doctor.branch_id,
          name,
          phone,
          email,
          specialization,
          status: doctor.status || 'ACTIVE',
          user_account_id: doctor.user_account_id || req.user.id,
          qualification,
          medical_registration_number,
          clinic_address,
          address_line_1,
          address_line_2,
          city,
          state,
          pincode,
          years_of_experience,
          profile_image_url,
          podcast_url,
          gender,
        });

        // Also sync profile_image_url and details to doctor_profiles if exists
        try {
          await client.query(
            `UPDATE doctor_profiles 
             SET profile_image_url = $1,
                 full_name = COALESCE($2, full_name),
                 updated_at = NOW() 
             WHERE user_id = $3`,
            [profile_image_url || null, name, req.user.id]
          );
        } catch (pe) {
          console.warn('[updateMe] Could not sync to doctor_profiles:', pe);
        }

        if (updated?.profile_image_url) {
          updated.profile_image_url = await signProfileUrl(updated.profile_image_url);
        }

        res.json(updated);
      } finally {
        client.release();
      }
    } catch (err) {
      throw toAppError(err, 'Failed to update doctor profile');
    }
  },

  async acceptTerms(req: Request, res: Response) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const { version, agreed } = req.body;
      if (!agreed) {
        res.status(400).json({ error: 'You must agree to the Terms and Conditions' });
        return;
      }

      const policyVersion = version || CURRENT_TERMS_VERSION;
      const client = await pool.connect();
      try {
        const userRes = await client.query('SELECT username FROM user_accounts WHERE id = $1', [req.user.id]);
        const username = userRes.rows[0]?.username;

        const docRes = await client.query(
          'SELECT id FROM doctors WHERE user_account_id = $1 OR phone = $2 LIMIT 1',
          [req.user.id, username]
        );

        let doctorId = docRes.rows[0]?.id;

        if (!doctorId) {
          const createRes = await client.query(
            `INSERT INTO doctors (user_account_id, name, phone, status, terms_accepted, terms_accepted_at, terms_version)
             VALUES ($1, $2, $3, 'ACTIVE', true, NOW(), $4)
             ON CONFLICT (user_account_id) DO UPDATE SET 
               terms_accepted = true,
               terms_accepted_at = NOW(),
               terms_version = $4
             RETURNING id`,
            [req.user.id, username || 'Doctor', username, policyVersion]
          );
          doctorId = createRes.rows[0]?.id;
        } else {
          await client.query(
            `UPDATE doctors 
             SET terms_accepted = true, 
                 terms_accepted_at = NOW(), 
                 terms_version = $1,
                 updated_at = NOW()
             WHERE id = $2`,
            [policyVersion, doctorId]
          );
        }

        const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
        const userAgent = req.headers['user-agent'] || '';

        await client.query(
          `INSERT INTO doctor_terms_acceptances (doctor_id, user_account_id, terms_version, privacy_version, ip_address, user_agent)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [doctorId, req.user.id, policyVersion, 'v1.0', String(ip), String(userAgent)]
        );

        res.json({
          success: true,
          message: 'Terms and conditions accepted successfully',
          terms_accepted: true,
          terms_version: policyVersion,
          terms_accepted_at: new Date().toISOString(),
        });
      } finally {
        client.release();
      }
    } catch (err: any) {
      console.error('Error accepting terms:', err);
      res.status(500).json({ error: 'Failed to record terms acceptance' });
    }
  },

    async getDoctorLocationsById(req: Request, res: Response) {
    try {
      const id = String(req.params['id']);
      if (!id) {
        res.status(400).json({ error: 'Invalid doctor ID' });
        return;
      }
      const client = await pool.connect();
      try {
        const { rows } = await client.query(
          `SELECT id, location_name, address, map_link, is_primary 
           FROM doctor_locations 
           WHERE (doctor_id = $1 OR doctor_id = (SELECT user_account_id FROM doctors WHERE id = $1))
             AND UPPER(COALESCE(status, 'ACTIVE')) = 'ACTIVE'
           ORDER BY is_primary DESC, created_at ASC`,
          [id]
        );

        if (rows.length > 0) {
          res.json({ status: 'success', data: rows });
          return;
        }

        const docRes = await client.query(
          `SELECT d.id, d.name, d.clinic_address, h.name as hospital_name, b.id as branch_id, b.name as branch_name, b.address as branch_address
           FROM doctors d
           LEFT JOIN hospitals h ON d.hospital_id = h.id
           LEFT JOIN hospital_branches b ON d.branch_id = b.id
           WHERE d.id = $1 OR d.user_account_id = $1 LIMIT 1`,
          [id]
        );

        if (docRes.rows.length > 0) {
          const doc = docRes.rows[0];
          const defaultLocName = doc.branch_name 
            ? `${doc.hospital_name || 'Hospital'} - ${doc.branch_name}` 
            : (doc.hospital_name || 'Primary Clinic');
          res.json({
            status: 'success',
            data: [
              {
                id: doc.branch_id || doc.id,
                location_name: defaultLocName,
                address: doc.branch_address || doc.clinic_address || 'Adyar, Chennai',
                is_primary: true,
              },
            ],
          });
          return;
        }

        res.json({ status: 'success', data: [] });
      } finally {
        client.release();
      }
    } catch (err: any) {
      res.status(500).json({ error: 'Failed to fetch doctor locations' });
    }
  },
  async getLocations(req: Request, res: Response) {
    if (!req.user) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    try {
      const { rows } = await pool.query(
        `SELECT * FROM doctor_locations 
         WHERE (doctor_id = $1 OR doctor_id = (SELECT id FROM doctors WHERE user_account_id = $1) OR doctor_id = (SELECT user_account_id FROM doctors WHERE id = $1)) 
         ORDER BY is_primary DESC, created_at ASC`,
        [req.user.id]
      );
      res.json(rows);
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch locations' });
    }
  },

  async createLocation(req: Request, res: Response) {
    if (!req.user) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const { location_name, address, map_link, is_primary, status } = req.body;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (is_primary) {
        await client.query('UPDATE doctor_locations SET is_primary = false WHERE doctor_id = $1', [req.user.id]);
      }
      const { rows } = await client.query(
        `INSERT INTO doctor_locations (doctor_id, location_name, address, map_link, is_primary, status)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [req.user.id, location_name, address || null, map_link || null, is_primary || false, status || 'Active']
      );
      
      const primaryCheck = await client.query('SELECT id FROM doctor_locations WHERE doctor_id = $1 AND is_primary = true', [req.user.id]);
      if (primaryCheck.rowCount === 0) {
        await client.query('UPDATE doctor_locations SET is_primary = true WHERE id = $1', [rows[0].id]);
        rows[0].is_primary = true;
      }
      await client.query('COMMIT');
      res.status(201).json(rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw toAppError(err, 'Failed to create location');
    } finally {
      client.release();
    }
  },

  async updateLocation(req: Request, res: Response) {
    if (!req.user) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const { id } = req.params;
    const { location_name, address, map_link, status } = req.body;
    try {
      const { rows } = await pool.query(
        `UPDATE doctor_locations 
         SET location_name = $1, address = $2, map_link = $3, status = $4, updated_at = now()
         WHERE id = $5 AND doctor_id = $6 RETURNING *`,
        [location_name, address || null, map_link || null, status || 'Active', id, req.user.id]
      );
      if (rows.length === 0) {
        res.status(404).json({ error: 'Location not found' });
        return;
      }
      res.json(rows[0]);
    } catch (err) {
      res.status(500).json({ error: 'Failed to update location' });
    }
  },

  async deleteLocation(req: Request, res: Response) {
    if (!req.user) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const { id } = req.params;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const loc = await client.query('SELECT is_primary FROM doctor_locations WHERE id = $1 AND doctor_id = $2', [id, req.user.id]);
      if (loc.rowCount === 0) {
        res.status(404).json({ error: 'Location not found' });
        return;
      }
      if (loc.rows[0].is_primary) {
        res.status(400).json({ error: 'Cannot delete primary location. Set another location as primary first.' });
        return;
      }
      await client.query('DELETE FROM doctor_locations WHERE id = $1 AND doctor_id = $2', [id, req.user.id]);
      await client.query('COMMIT');
      res.json({ message: 'Location deleted successfully' });
    } catch (err) {
      await client.query('ROLLBACK');
      res.status(500).json({ error: 'Failed to delete location' });
    } finally {
      client.release();
    }
  },

  async setPrimaryLocation(req: Request, res: Response) {
    if (!req.user) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const { id } = req.params;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const check = await client.query('SELECT id FROM doctor_locations WHERE id = $1 AND doctor_id = $2', [id, req.user.id]);
      if (check.rowCount === 0) {
        res.status(404).json({ error: 'Location not found' });
        return;
      }
      await client.query('UPDATE doctor_locations SET is_primary = false WHERE doctor_id = $1', [req.user.id]);
      await client.query('UPDATE doctor_locations SET is_primary = true WHERE id = $1', [id]);
      await client.query('COMMIT');
      res.json({ message: 'Primary location updated successfully' });
    } catch (err) {
      await client.query('ROLLBACK');
      res.status(500).json({ error: 'Failed to set primary location' });
    } finally {
      client.release();
    }
  },

  async adminGetDoctorLocations(req: Request, res: Response) {
    const rawDoctorId = req.params['doctorId'];
    const doctorId = Array.isArray(rawDoctorId) ? rawDoctorId[0] : rawDoctorId;
    if (!doctorId) {
      res.status(400).json({ error: 'Doctor ID is required' });
      return;
    }
    try {
      const { rows } = await pool.query(
        `SELECT * FROM doctor_locations 
         WHERE (doctor_id::text = $1 OR doctor_id = (SELECT user_account_id FROM doctors WHERE id::text = $1) OR doctor_id = (SELECT id FROM doctors WHERE user_account_id::text = $1))
         ORDER BY is_primary DESC, created_at ASC`,
        [doctorId]
      );
      res.json(rows);
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch doctor locations' });
    }
  },

  async adminCreateDoctorLocation(req: Request, res: Response) {
    const rawDoctorId = req.params['doctorId'];
    const doctorId = Array.isArray(rawDoctorId) ? rawDoctorId[0] : rawDoctorId;
    if (!doctorId) {
      res.status(400).json({ error: 'Doctor ID is required' });
      return;
    }
    const { location_name, address, map_link, is_primary, status } = req.body;
    if (!location_name || !location_name.trim()) {
      res.status(400).json({ error: 'Location name is required' });
      return;
    }
    if (!/^[A-Za-z0-9\s.,'\-()/]+$/.test(location_name.trim())) {
      res.status(400).json({ error: 'Location / Clinic name cannot contain special characters such as @, #, $, %, &, or *' });
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      
      // Resolve doctor_id to use
      const existing = await client.query(
        `SELECT doctor_id FROM doctor_locations 
         WHERE doctor_id::text = $1 OR doctor_id = (SELECT user_account_id FROM doctors WHERE id::text = $1) OR doctor_id = (SELECT id FROM doctors WHERE user_account_id::text = $1)
         LIMIT 1`,
        [doctorId]
      );
      let targetDoctorId = doctorId;
      if (existing.rows.length > 0) {
        targetDoctorId = existing.rows[0].doctor_id;
      } else {
        const doc = await client.query(
          `SELECT id, user_account_id FROM doctors WHERE id::text = $1 OR user_account_id::text = $1 LIMIT 1`,
          [doctorId]
        );
        if (doc.rows.length > 0) {
          targetDoctorId = doc.rows[0].user_account_id || doc.rows[0].id;
        }
      }

      if (is_primary) {
        await client.query(
          `UPDATE doctor_locations SET is_primary = false 
           WHERE doctor_id::text = $1 OR doctor_id = (SELECT user_account_id FROM doctors WHERE id::text = $1) OR doctor_id = (SELECT id FROM doctors WHERE user_account_id::text = $1)`,
          [targetDoctorId]
        );
      }

      const duplicateCheck = await client.query(
        `SELECT id FROM doctor_locations
         WHERE (doctor_id::text = $1 OR doctor_id = (SELECT user_account_id FROM doctors WHERE id::text = $1) OR doctor_id = (SELECT id FROM doctors WHERE user_account_id::text = $1))
           AND LOWER(TRIM(location_name)) = LOWER($2)
         LIMIT 1`,
        [targetDoctorId, location_name.trim()]
      );
      if (duplicateCheck.rows.length > 0) {
        await client.query('ROLLBACK');
        res.status(409).json({ error: 'A location with this name already exists for this doctor.' });
        return;
      }

      const { rows } = await client.query(
        `INSERT INTO doctor_locations (doctor_id, location_name, address, map_link, is_primary, status)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [targetDoctorId, location_name.trim(), address?.trim() || null, map_link?.trim() || null, Boolean(is_primary), status || 'Active']
      );

      const primaryCheck = await client.query(
        `SELECT id FROM doctor_locations 
         WHERE (doctor_id::text = $1 OR doctor_id = (SELECT user_account_id FROM doctors WHERE id::text = $1) OR doctor_id = (SELECT id FROM doctors WHERE user_account_id::text = $1)) 
           AND is_primary = true`,
        [targetDoctorId]
      );
      if (primaryCheck.rowCount === 0) {
        await client.query('UPDATE doctor_locations SET is_primary = true WHERE id = $1', [rows[0].id]);
        rows[0].is_primary = true;
      }
      await client.query('COMMIT');
      res.status(201).json(rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw toAppError(err, 'Failed to create location');
    } finally {
      client.release();
    }
  },

  async adminUpdateDoctorLocation(req: Request, res: Response) {
    const rawDoctorId = req.params['doctorId'];
    const doctorId = Array.isArray(rawDoctorId) ? rawDoctorId[0] : rawDoctorId;
    const rawLocationId = req.params['locationId'];
    const locationId = Array.isArray(rawLocationId) ? rawLocationId[0] : rawLocationId;

    if (!doctorId || !locationId) {
      res.status(400).json({ error: 'Doctor ID and Location ID are required' });
      return;
    }
    const { location_name, address, map_link, is_primary, status } = req.body;
    if (location_name !== undefined && !location_name.trim()) {
      res.status(400).json({ error: 'Location name cannot be empty' });
      return;
    }
    if (location_name !== undefined && !/^[A-Za-z0-9\s.,'\-()/]+$/.test(location_name.trim())) {
      res.status(400).json({ error: 'Location / Clinic name cannot contain special characters such as @, #, $, %, &, or *' });
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const existingLoc = await client.query('SELECT doctor_id FROM doctor_locations WHERE id::text = $1', [locationId]);
      if (existingLoc.rows.length === 0) {
        await client.query('ROLLBACK');
        res.status(404).json({ error: 'Location not found' });
        return;
      }
      const targetDoctorId = existingLoc.rows[0].doctor_id;

      if (location_name !== undefined) {
        const duplicateCheck = await client.query(
          `SELECT id FROM doctor_locations
           WHERE (doctor_id::text = $1 OR doctor_id = (SELECT user_account_id FROM doctors WHERE id::text = $1) OR doctor_id = (SELECT id FROM doctors WHERE user_account_id::text = $1))
             AND LOWER(TRIM(location_name)) = LOWER($2)
             AND id::text != $3
           LIMIT 1`,
          [targetDoctorId, location_name.trim(), locationId]
        );
        if (duplicateCheck.rows.length > 0) {
          await client.query('ROLLBACK');
          res.status(409).json({ error: 'A location with this name already exists for this doctor.' });
          return;
        }
      }

      if (is_primary) {
        await client.query(
          `UPDATE doctor_locations SET is_primary = false 
           WHERE doctor_id::text = $1 OR doctor_id = (SELECT user_account_id FROM doctors WHERE id::text = $1) OR doctor_id = (SELECT id FROM doctors WHERE user_account_id::text = $1)`,
          [targetDoctorId]
        );
      }

      const updates: string[] = ['updated_at = now()'];
      const params: any[] = [];
      let pIdx = 1;

      if (location_name !== undefined) {
        updates.push(`location_name = $${pIdx++}`);
        params.push(location_name.trim());
      }
      if (address !== undefined) {
        updates.push(`address = $${pIdx++}`);
        params.push(address?.trim() || null);
      }
      if (map_link !== undefined) {
        updates.push(`map_link = $${pIdx++}`);
        params.push(map_link?.trim() || null);
      }
      if (is_primary !== undefined) {
        updates.push(`is_primary = $${pIdx++}`);
        params.push(Boolean(is_primary));
      }
      if (status !== undefined) {
        updates.push(`status = $${pIdx++}`);
        params.push(status);
      }

      params.push(locationId);
      const locIdParam = `$${pIdx++}`;

      const { rows } = await client.query(
        `UPDATE doctor_locations
         SET ${updates.join(', ')}
         WHERE id::text = ${locIdParam}
         RETURNING *`,
        params
      );

      if (rows.length === 0) {
        await client.query('ROLLBACK');
        res.status(404).json({ error: 'Location not found' });
        return;
      }

      await client.query('COMMIT');
      res.json(rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw toAppError(err, 'Failed to update location');
    } finally {
      client.release();
    }
  },

  async adminDeleteDoctorLocation(req: Request, res: Response) {
    const rawDoctorId = req.params['doctorId'];
    const doctorId = Array.isArray(rawDoctorId) ? rawDoctorId[0] : rawDoctorId;
    const rawLocationId = req.params['locationId'];
    const locationId = Array.isArray(rawLocationId) ? rawLocationId[0] : rawLocationId;

    if (!doctorId || !locationId) {
      res.status(400).json({ error: 'Doctor ID and Location ID are required' });
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const loc = await client.query('SELECT is_primary FROM doctor_locations WHERE id::text = $1', [locationId]);
      if (loc.rowCount === 0) {
        await client.query('ROLLBACK');
        res.status(404).json({ error: 'Location not found' });
        return;
      }
      if (loc.rows[0].is_primary) {
        await client.query('ROLLBACK');
        res.status(400).json({ error: 'Cannot delete primary location. Set another location as primary first.' });
        return;
      }

      await client.query('DELETE FROM doctor_locations WHERE id::text = $1', [locationId]);
      await client.query('COMMIT');
      res.json({ message: 'Location deleted successfully' });
    } catch (err) {
      await client.query('ROLLBACK');
      throw toAppError(err, 'Failed to delete location');
    } finally {
      client.release();
    }
  },

  async adminSetPrimaryLocation(req: Request, res: Response) {
    const rawDoctorId = req.params['doctorId'];
    const doctorId = Array.isArray(rawDoctorId) ? rawDoctorId[0] : rawDoctorId;
    const rawLocationId = req.params['locationId'];
    const locationId = Array.isArray(rawLocationId) ? rawLocationId[0] : rawLocationId;

    if (!doctorId || !locationId) {
      res.status(400).json({ error: 'Doctor ID and Location ID are required' });
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const check = await client.query('SELECT id, doctor_id FROM doctor_locations WHERE id::text = $1', [locationId]);
      if (check.rowCount === 0) {
        await client.query('ROLLBACK');
        res.status(404).json({ error: 'Location not found' });
        return;
      }
      const targetDoctorId = check.rows[0].doctor_id;

      await client.query(
        `UPDATE doctor_locations SET is_primary = false 
         WHERE doctor_id::text = $1 OR doctor_id = (SELECT user_account_id FROM doctors WHERE id::text = $1) OR doctor_id = (SELECT id FROM doctors WHERE user_account_id::text = $1)`,
        [targetDoctorId]
      );
      await client.query('UPDATE doctor_locations SET is_primary = true WHERE id::text = $1', [locationId]);
      await client.query('COMMIT');
      res.json({ message: 'Primary location updated successfully' });
    } catch (err) {
      await client.query('ROLLBACK');
      res.status(500).json({ error: 'Failed to set primary location' });
    } finally {
      client.release();
    }
  },

  async getAll(req: Request, res: Response) {
    if (wantsPagedList(req)) {
      const spec =
        req.query['view'] === 'locations'
          ? doctorLocationListSpec
          : await withOnboardingSort(req, doctorListSpec, 'doctors');
      await sendPagedList(req, res, spec, (rows) => doctorsService.completeDoctors(pool, rows));
      return;
    }
    try {
      const speciality = req.query['speciality'] as string || req.query['specialization'] as string;
      const search = req.query['search'] as string;
      const clinic = req.query['clinic'] as string;
      const status = req.query['status'] as string;

      const doctors = await doctorsService.getAllDoctors({ speciality, search, clinic, status });
      res.json({ status: 'success', data: doctors });
    } catch (err) {
      throw toAppError(err, 'Failed to fetch doctors');
    }
  },

  async getById(req: Request, res: Response) {
    try {
      const id = String(req.params['id']);
      if (!id) {
        res.status(400).json({ error: 'Invalid doctor ID' });
        return;
      }
      const doctor = await doctorsService.getDoctorById(id);
      if (!doctor) {
        res.status(404).json({ error: 'Doctor not found' });
        return;
      }
      res.json({ status: 'success', data: doctor });
    } catch (err: any) {
      res.status(500).json({ error: 'Failed to fetch doctor details' });
    }
  },

  async getSettings(req: Request, res: Response) {
    try {
      const hospitalIdParam = req.query['hospital_id'];
      const hospitalId = typeof hospitalIdParam === 'string' && hospitalIdParam.trim() ? hospitalIdParam.trim() : undefined;
      const settings = await doctorsService.getDoctorSettings(hospitalId);
      res.json(settings);
    } catch (err) {
      throw toAppError(err, 'Failed to fetch doctor settings');
    }
  },

  async updateSettings(req: Request, res: Response) {
    try {
      const parsed = doctorSettingsUpdateSchema.parse(req.body);
      const settings = await doctorsService.updateDoctorSettings(parsed.hospital_id, parsed.prefix);
      res.json(settings);
    } catch (err) {
      throw toAppError(err, 'Failed to update doctor settings');
    }
  },

  async create(req: Request, res: Response) {
    try {
      const data = doctorSchema.parse(req.body);
      const cleanData = {
        ...data,
        hospital_id: data.hospital_id || null,
        email: data.email || null,
        phone: data.phone || null,
        specialization: data.specialization || null,
        branch_id: data.branch_id || null,
        user_account_id: data.user_account_id || null,
        qualification: data.qualification || null,
        medical_registration_number: data.medical_registration_number || null,
        clinic_address: data.clinic_address || null,
        address_line_1: data.address_line_1 || null,
        address_line_2: data.address_line_2 || null,
        city: data.city || null,
        state: data.state || null,
        pincode: data.pincode || null,
        years_of_experience: data.years_of_experience || null,
        profile_image_url: data.profile_image_url || null,
        podcast_url: data.podcast_url || null,
        gender: data.gender || null,
      };
      const doctor = await doctorsService.createDoctor(cleanData);
      res.status(201).json({ status: 'success', data: doctor });
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        throw new BadRequestError('User account or doctor code already exists', { cause: err });
      }
      throw toAppError(err, 'Failed to create doctor');
    }
  },

  async update(req: Request, res: Response) {
    try {
      const id = String(req.params['id']);
      if (!id) {
        res.status(400).json({ error: 'Invalid doctor ID' });
        return;
      }
      const data = doctorSchema.parse(req.body);
      const cleanData = {
        ...data,
        hospital_id: data.hospital_id || null,
        email: data.email || null,
        phone: data.phone || null,
        specialization: data.specialization || null,
        branch_id: data.branch_id || null,
        user_account_id: data.user_account_id || null,
        qualification: data.qualification || null,
        medical_registration_number: data.medical_registration_number || null,
        clinic_address: data.clinic_address || null,
        address_line_1: data.address_line_1 || null,
        address_line_2: data.address_line_2 || null,
        city: data.city || null,
        state: data.state || null,
        pincode: data.pincode || null,
        years_of_experience: data.years_of_experience || null,
        profile_image_url: data.profile_image_url || null,
        podcast_url: data.podcast_url || null,
        gender: data.gender || null,
      };
      const doctor = await doctorsService.updateDoctor({ id, ...cleanData });
      if (!doctor) {
        res.status(404).json({ error: 'Doctor not found' });
        return;
      }
      res.json({ status: 'success', data: doctor, ...(await doctorTableAfterEdit(req, id)) });
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        throw new BadRequestError('User account or doctor code already exists', { cause: err });
      }
      throw toAppError(err, 'Failed to update doctor');
    }
  },

  async delete(req: Request, res: Response) {
    try {
      const id = String(req.params['id']);
      if (!id) {
        res.status(400).json({ error: 'Invalid doctor ID' });
        return;
      }
      const success = await doctorsService.deleteDoctor(id);
      if (!success) {
        res.status(404).json({ error: 'Doctor not found' });
        return;
      }
      // With the table's view (paged=true): the page it shows now, instead of a second request.
      const list = wantsPagedList(req) ? await doctorPageAfterDelete(req) : null;
      if (!list) {
        res.status(204).send();
        return;
      }
      res.status(200).json({ list });
    } catch (err: unknown) {
      res.status(500).json({ error: 'Failed to delete doctor' });
    }
  },
};
