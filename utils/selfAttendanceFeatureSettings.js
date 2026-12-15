const fs=require('fs'),path=require('path');
const pool = require("../config/db");

let ensurePromise = null;

const ensureSelfAttendanceFeatureSettingsSchema = async () => {
  if (!ensurePromise) {
    ensurePromise = (async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext('self-attendance-feature-settings'))");
        await client.query(`
          CREATE TABLE IF NOT EXISTS self_attendance_feature_settings (
            id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
            geofence_enforcement_enabled BOOLEAN NOT NULL DEFAULT FALSE,
            updated_by INTEGER REFERENCES users(user_id),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          )
        `);
        await client.query(`
          INSERT INTO self_attendance_feature_settings (id, geofence_enforcement_enabled)
          VALUES (1, FALSE)
          ON CONFLICT (id) DO NOTHING
        `);
        await client.query(fs.readFileSync(path.join(__dirname,'../db/migrations/20261202_site_geofence_policies.sql'),'utf8'));
        await client.query(fs.readFileSync(path.join(__dirname,'../db/migrations/20261214_site_geofence_coordinates.sql'),'utf8'));
        await client.query(fs.readFileSync(path.join(__dirname,'../db/migrations/20261215_employee_geofence_exemptions.sql'),'utf8'));
        await client.query(fs.readFileSync(path.join(__dirname,'../db/migrations/20261215_site_wfh_geofencing.sql'),'utf8'));
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    })().catch((error) => {
      ensurePromise = null;
      throw error;
    });
  }

  return ensurePromise;
};

const getSelfAttendanceFeatureSettings = async (clientRef = pool) => {
  await ensureSelfAttendanceFeatureSettingsSchema();
  const { rows } = await clientRef.query(
    `SELECT geofence_enforcement_enabled, updated_by, updated_at
     FROM self_attendance_feature_settings
     WHERE id = 1
     LIMIT 1`
  );

  return (
    rows[0] || {
      geofence_enforcement_enabled: false,
      updated_by: null,
      updated_at: null,
    }
  );
};

const setSelfAttendanceGeofenceEnforcement = async ({
  enabled,
  updatedBy = null,
  clientRef = pool,
}) => {
  await ensureSelfAttendanceFeatureSettingsSchema();
  const { rows } = await clientRef.query(
    `INSERT INTO self_attendance_feature_settings (
       id, geofence_enforcement_enabled, updated_by, updated_at
     )
     VALUES (1, $1, $2, NOW())
     ON CONFLICT (id) DO UPDATE
     SET geofence_enforcement_enabled = EXCLUDED.geofence_enforcement_enabled,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()
     RETURNING geofence_enforcement_enabled, updated_by, updated_at`,
    [Boolean(enabled), updatedBy]
  );

  return rows[0];
};

const getSelfAttendanceGeofencePolicy=async(selfAttendanceId,clientRef=pool)=>{
 await ensureSelfAttendanceFeatureSettingsSchema();
 const row=(await clientRef.query(`SELECT p.kothi_id AS site_id,COALESCE(s.policy,'default') AS site_policy,
  CASE WHEN wfh.declared OR exemption.exempt THEN FALSE
       ELSE CASE s.policy WHEN 'required' THEN TRUE WHEN 'optional' THEN FALSE
                 ELSE COALESCE(g.geofence_enforcement_enabled,FALSE) END END AS geofence_enforcement_enabled,
  CASE WHEN wfh.declared THEN 'site_wfh'
       WHEN exemption.exempt THEN 'employee_exemption'
       WHEN s.site_id IS NULL THEN 'global' ELSE 'site' END AS policy_source
  FROM self_attendance_employees p LEFT JOIN self_attendance_geofence_site_policies s ON s.site_id=p.kothi_id
  LEFT JOIN LATERAL (
    SELECT exempt FROM self_attendance_geofence_exemption_events
    WHERE employee_id=p.id AND site_id=p.kothi_id ORDER BY id DESC LIMIT 1
  ) exemption ON TRUE
  LEFT JOIN LATERAL (
    SELECT declared FROM self_attendance_site_wfh_events
    WHERE site_id=p.kothi_id AND wfh_date=(statement_timestamp() AT TIME ZONE 'Asia/Kolkata')::date
    ORDER BY id DESC LIMIT 1
  ) wfh ON TRUE
  LEFT JOIN self_attendance_feature_settings g ON g.id=1 WHERE p.id=$1 AND p.is_active=TRUE`,[selfAttendanceId])).rows[0];
 return row||null;
};

module.exports = {
  getSelfAttendanceGeofencePolicy,
  ensureSelfAttendanceFeatureSettingsSchema,
  getSelfAttendanceFeatureSettings,
  setSelfAttendanceGeofenceEnforcement,
};
