import { pool } from '@/db/pool.js';
import type {
  AllianceDoctorSpecialization,
  CreateAllianceSpecializationInput,
  UpdateAllianceSpecializationInput,
} from './allianceSpecializations.types.js';

export class AllianceSpecializationsRepository {
  async getAll(filters?: {
    search?: string | undefined;
    status?: string | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
  }): Promise<{ specializations: AllianceDoctorSpecialization[]; total: number }> {
    const client = await pool.connect();
    try {

      const conditions: string[] = [];
      const values: any[] = [];
      let valIndex = 1;

      if (filters?.search?.trim()) {
        conditions.push(`(name ILIKE $${valIndex} OR description ILIKE $${valIndex})`);
        values.push(`%${filters.search.trim()}%`);
        valIndex++;
      }

      if (filters?.status?.trim()) {
        conditions.push(`status = $${valIndex}`);
        values.push(filters.status.trim().toUpperCase());
        valIndex++;
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const countSql = `SELECT COUNT(*) AS total FROM alliance_doctor_specializations ${whereClause}`;
      const countRes = await client.query(countSql, values);
      const total = parseInt(countRes.rows[0]?.total ?? '0', 10);

      let dataSql = `
        SELECT
          id,
          name,
          description,
          status,
          created_at,
          updated_at
        FROM alliance_doctor_specializations
        ${whereClause}
        ORDER BY name ASC
      `;

      if (filters?.limit) {
        dataSql += ` LIMIT $${valIndex}`;
        values.push(filters.limit);
        valIndex++;

        if (filters?.offset) {
          dataSql += ` OFFSET $${valIndex}`;
          values.push(filters.offset);
          valIndex++;
        }
      }

      const dataRes = await client.query(dataSql, values);
      return {
        specializations: dataRes.rows,
        total,
      };
    } finally {
      client.release();
    }
  }

  async getById(id: string): Promise<AllianceDoctorSpecialization | null> {
    const client = await pool.connect();
    try {
      const res = await client.query(
        `SELECT
          id,
          name,
          description,
          status,
          created_at,
          updated_at
        FROM alliance_doctor_specializations
        WHERE id = $1`,
        [id],
      );
      return res.rows[0] || null;
    } finally {
      client.release();
    }
  }

  async getByName(name: string): Promise<AllianceDoctorSpecialization | null> {
    const client = await pool.connect();
    try {
      const res = await client.query(
        `SELECT
          id,
          name,
          description,
          status,
          created_at,
          updated_at
        FROM alliance_doctor_specializations
        WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))`,
        [name],
      );
      return res.rows[0] || null;
    } finally {
      client.release();
    }
  }

  async create(data: CreateAllianceSpecializationInput): Promise<AllianceDoctorSpecialization> {
    const client = await pool.connect();
    try {
      const cleanName = data.name.trim();

      const existing = await this.getByName(cleanName);
      if (existing) {
        return existing;
      }

      const res = await client.query(
        `INSERT INTO alliance_doctor_specializations (
          name,
          description,
          status
        ) VALUES ($1, $2, $3)
        RETURNING
          id,
          name,
          description,
          status,
          created_at,
          updated_at`,
        [
          cleanName,
          data.description ? data.description.trim() : null,
          data.status ? data.status.toUpperCase() : 'ACTIVE',
        ],
      );
      return res.rows[0];
    } finally {
      client.release();
    }
  }

  async update(id: string, data: UpdateAllianceSpecializationInput): Promise<AllianceDoctorSpecialization | null> {
    const client = await pool.connect();
    try {

      const existing = await this.getById(id);
      if (!existing) return null;

      const updates: string[] = ['updated_at = CURRENT_TIMESTAMP'];
      const values: any[] = [id];
      let valIndex = 2;

      if (data.name !== undefined) {
        updates.push(`name = $${valIndex}`);
        values.push(data.name.trim());
        valIndex++;
      }

      if (data.description !== undefined) {
        updates.push(`description = $${valIndex}`);
        values.push(data.description ? data.description.trim() : null);
        valIndex++;
      }

      if (data.status !== undefined) {
        updates.push(`status = $${valIndex}`);
        values.push(data.status.toUpperCase());
        valIndex++;
      }

      const sql = `
        UPDATE alliance_doctor_specializations
        SET ${updates.join(', ')}
        WHERE id = $1
        RETURNING
          id,
          name,
          description,
          status,
          created_at,
          updated_at
      `;

      const res = await client.query(sql, values);
      return res.rows[0] || null;
    } finally {
      client.release();
    }
  }

  async delete(id: string): Promise<boolean> {
    const client = await pool.connect();
    try {
      const res = await client.query(
        'DELETE FROM alliance_doctor_specializations WHERE id = $1',
        [id],
      );
      return (res.rowCount ?? 0) > 0;
    } finally {
      client.release();
    }
  }
}

export const allianceSpecializationsRepository = new AllianceSpecializationsRepository();

