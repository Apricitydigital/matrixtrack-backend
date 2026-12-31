/**
 * Migration: Add auto_punched_out column to attendance table
 * Run once on startup - safe to run multiple times (uses IF NOT EXISTS logic).
 */

const pool = require("../config/db");
const fs = require("fs");
const path = require("path");
const { ensureSelfAttendanceLeaveSchema } = require("../utils/selfAttendanceLeaveSchema");
const { ensureSelfAttendancePushSchema } = require("../utils/selfAttendancePushService");
const { markAttendanceBlockSchemaReady } = require('../utils/selfAttendanceRecordsBlock');
const { markPunchCutoffSchemaReady } = require('../utils/selfAttendancePunchCutoff');
const { migrationConnection } = require('../utils/migrationConnection');

async function runMigrations() {
  const client = await migrationConnection(pool);
  let migrationError;
  try {
    client.setStep('consent account identity');
    await client.query(fs.readFileSync(path.join(__dirname, 'migrations/20260915_add_user_consent_logs.sql'), 'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname, 'migrations/20261023_consent_identity.sql'), 'utf8'));
    client.setStep('core attendance and employee schema');
    console.log("[Migration] Running auto punch-out migrations...");

    await client.query(`
      ALTER TABLE attendance
      ADD COLUMN IF NOT EXISTS auto_punched_out BOOLEAN DEFAULT false
    `);
    console.log("[Migration] auto_punched_out column ready.");

    await client.query(`
      ALTER TABLE attendance
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NULL
    `);
    console.log("[Migration] updated_at column ready.");

    // Add permissions column to users table for granular admin control
    await client.query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS permissions JSONB DEFAULT NULL
    `);
    console.log("[Migration] ✅ users permissions column ready.");

    await client.query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ DEFAULT NULL
    `);
    await client.query(`
      UPDATE users
      SET is_deleted = FALSE
      WHERE is_deleted IS NULL
    `);
    console.log("[Migration] ✅ users soft delete columns ready.");

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_attendance_date
      ON attendance(date)
    `);
    console.log("[Migration] idx_attendance_date index ready.");

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_attendance_punch_out_time
      ON attendance(punch_out_time)
    `);
    console.log("[Migration] idx_attendance_punch_out_time index ready.");

    console.log("[Migration] Running Self Punch-In migrations...");
    client.setStep('self punch-in schema');
    const selfPunchInSqlPath = path.join(__dirname, "migrations", "20260505_self_punch_in_up.sql");
    if (fs.existsSync(selfPunchInSqlPath)) {
      const selfPunchInSql = fs.readFileSync(selfPunchInSqlPath, "utf8");
      await client.query(selfPunchInSql);
      console.log("[Migration] Self Punch-In migrations ready.");
    } else {
      console.warn("[Migration] Self Punch-In SQL file not found at:", selfPunchInSqlPath);
    }

    console.log("[Migration] Running Department City linkage migrations...");
    const deptCitySqlPath = path.join(__dirname, "migrations", "20260514_link_department_cities.sql");
    if (fs.existsSync(deptCitySqlPath)) {
      const deptCitySql = fs.readFileSync(deptCitySqlPath, "utf8");
      await client.query(deptCitySql);
      console.log("[Migration] Department City linkage migrations ready.");
    } else {
      console.warn("[Migration] Department City linkage SQL file not found at:", deptCitySqlPath);
    }

    console.log("[Migration] Running Designation City linkage migrations...");
    const desigCitySqlPath = path.join(__dirname, "migrations", "20260514_link_designation_cities.sql");
    if (fs.existsSync(desigCitySqlPath)) {
      const desigCitySql = fs.readFileSync(desigCitySqlPath, "utf8");
      await client.query(desigCitySql);
      console.log("[Migration] Designation City linkage migrations ready.");
    } else {
      console.warn("[Migration] Designation City linkage SQL file not found at:", desigCitySqlPath);
    }

    client.setStep('self_attendance leave schema');
    await ensureSelfAttendanceLeaveSchema({expirePending:false});
    console.log("[Migration] Self Attendance leave schema ready.");
    client.setStep('self_attendance push schema');
    await ensureSelfAttendancePushSchema(client);
    console.log("[Migration] Self Attendance push schema ready.");
    client.setStep('startup account and reporting schema');

    // ── emp_code columns ────────────────────────────────────────────────────
    await client.query(`
      ALTER TABLE self_punch_requests
        ADD COLUMN IF NOT EXISTS emp_code VARCHAR(50),
        ADD COLUMN IF NOT EXISTS uan TEXT CHECK (uan ~ '^[0-9]{12}$'),
        ADD COLUMN IF NOT EXISTS no_uan BOOLEAN NOT NULL DEFAULT FALSE
    `);
    await client.query(`
      ALTER TABLE self_attendance_employees
        ADD COLUMN IF NOT EXISTS emp_code VARCHAR(50)
    `);
    console.log("[Migration] emp_code columns ready.");

    // ── Leave allocation tables ─────────────────────────────────────────────
    await client.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS self_attendance_leave_allocations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        self_attendance_id UUID NOT NULL REFERENCES self_attendance_employees(id) ON DELETE CASCADE,
        leave_type VARCHAR(24) NOT NULL CHECK (leave_type IN ('MEDICAL','CASUAL','PAID')),
        period VARCHAR(16) NOT NULL CHECK (period IN ('monthly','quarterly','half_yearly','yearly')),
        allocated_count INTEGER NOT NULL DEFAULT 0 CHECK (allocated_count >= 0),
        created_by INTEGER REFERENCES users(user_id),
        updated_by INTEGER REFERENCES users(user_id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (self_attendance_id, leave_type, period)
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS self_attendance_week_off (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        self_attendance_id UUID UNIQUE NOT NULL REFERENCES self_attendance_employees(id) ON DELETE CASCADE,
        week_off_days INTEGER[] NOT NULL DEFAULT '{}',
        created_by INTEGER REFERENCES users(user_id),
        updated_by INTEGER REFERENCES users(user_id),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS self_attendance_leave_allocation_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        self_attendance_id UUID NOT NULL REFERENCES self_attendance_employees(id) ON DELETE CASCADE,
        actor_user_id INTEGER REFERENCES users(user_id),
        actor_name TEXT,
        change_summary TEXT NOT NULL,
        old_values JSONB,
        new_values JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_prof_leave_alloc_prof
      ON self_attendance_leave_allocations (self_attendance_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_prof_leave_alloc_logs_prof
      ON self_attendance_leave_allocation_logs (self_attendance_id, created_at DESC)
    `);
    console.log("[Migration] Leave allocation tables ready.");

    // Add blocked_ips table for IP blocking feature
    await client.query(`
      CREATE TABLE IF NOT EXISTS blocked_ips (
        ip_address VARCHAR(45) PRIMARY KEY,
        blocked_by INTEGER REFERENCES users(user_id) ON DELETE SET NULL,
        reason TEXT,
        blocked_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    console.log("[Migration] ✅ blocked_ips table ready.");

    // Add active_sessions table
    await client.query(`
      CREATE TABLE IF NOT EXISTS active_sessions (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        token_hash VARCHAR(128) NOT NULL,
        ip_address VARCHAR(45),
        device TEXT,
        logged_in_at TIMESTAMP DEFAULT NOW(),
        is_revoked BOOLEAN DEFAULT FALSE,
        revoked_by INTEGER,
        revoked_at TIMESTAMP,
        last_active_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_active_sessions_user ON active_sessions(user_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_active_sessions_hash ON active_sessions(token_hash)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_active_sessions_revoked ON active_sessions(is_revoked)`);
    console.log("[Migration] ✅ active_sessions table ready.");

    // Add security_settings table
    await client.query(`
      CREATE TABLE IF NOT EXISTS security_settings (
        id INT PRIMARY KEY,
        admin_login_mode VARCHAR(20) DEFAULT 'multiple',
        admin_max_devices INT DEFAULT 10,
        supervisor_login_mode VARCHAR(20) DEFAULT 'multiple',
        supervisor_max_devices INT DEFAULT 10,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await client.query(`
      INSERT INTO security_settings (id, admin_login_mode, admin_max_devices, supervisor_login_mode, supervisor_max_devices)
      VALUES (1, 'multiple', 10, 'multiple', 10)
      ON CONFLICT (id) DO NOTHING
    `);
    console.log("[Migration] ✅ security_settings table ready.");

    // Add 2FA and login policy columns to users table
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS login_otp VARCHAR(10)`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS login_otp_expiry TIMESTAMP`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS custom_login_policy VARCHAR(50) DEFAULT NULL`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS custom_max_devices INTEGER DEFAULT NULL`);
    console.log("[Migration] ✅ users 2FA and login policy columns ready.");

    // ── External API Keys table ─────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS api_keys (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        key_hash TEXT NOT NULL UNIQUE,
        key_prefix VARCHAR(16) NOT NULL,
        full_key_secret TEXT,
        name VARCHAR(255) NOT NULL,
        created_by INTEGER REFERENCES users(user_id),
        city_id INTEGER DEFAULT NULL,
        zone_id INTEGER DEFAULT NULL,
        zone_ids INTEGER[] DEFAULT NULL,
        ward_id INTEGER DEFAULT NULL,
        scopes TEXT[] NOT NULL DEFAULT '{attendance:read}',
        is_active BOOLEAN NOT NULL DEFAULT true,
        rate_limit_per_minute INT NOT NULL DEFAULT 100,
        allowed_ips TEXT[],
        last_used_at TIMESTAMPTZ,
        total_requests BIGINT NOT NULL DEFAULT 0,
        expires_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS full_key_secret TEXT`);
    await client.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS zone_id INTEGER DEFAULT NULL`);
    await client.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS zone_ids INTEGER[] DEFAULT NULL`);
    await client.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS ward_id INTEGER DEFAULT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys (key_hash)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_api_keys_prefix ON api_keys (key_prefix)`);
    console.log("[Migration] ✅ api_keys table ready.");

    await client.query(`
      CREATE TABLE IF NOT EXISTS api_key_usage_logs (
        id BIGSERIAL PRIMARY KEY,
        api_key_id UUID REFERENCES api_keys(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL,
        method VARCHAR(10) NOT NULL,
        response_status INT,
        ip_address INET,
        user_agent TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_api_key_logs_created ON api_key_usage_logs (created_at)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_api_key_logs_key ON api_key_usage_logs (api_key_id)`);
    console.log("[Migration] ✅ api_key_usage_logs table ready.");

    client.setStep('self_attendance weekly-off schema');
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('self-attendance-weekly-off-schema'))");
    await client.query(fs.readFileSync(path.join(__dirname,'migrations','20261016_self_attendance_hod.sql'),'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname, 'migrations', '20261009_self_attendance_weekly_off.sql'), 'utf8'));
    // The legacy weekly-off migration recreates its function on every boot.
    // Reapply the recovery guard in the same transaction, after that definition.
    await client.query(fs.readFileSync(path.join(__dirname, 'migrations', '20261022_merge_weeklyoff_recovery.sql'), 'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname, 'migrations', '20261202_weekly_off_adjustments.sql'), 'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname, 'migrations', '20261229_week_off_rules.sql'), 'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname, 'migrations', '20261023_non_duplicate_pairs.sql'), 'utf8'));
    client.setStep('self_attendance punch-cutoff schema');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('self-attendance-punch-cutoff-schema'))");
    await client.query(fs.readFileSync(path.join(__dirname, 'migrations', '20261014_self_attendance_punch_cutoff.sql'), 'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname, 'migrations', '20261014_self_attendance_punch_cutoff_bulk.sql'), 'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname, 'migrations', '20261016_self_attendance_hod_punch_approval.sql'), 'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname, 'migrations', '20261016_self_attendance_holiday_permissions.sql'), 'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname, 'migrations', '20261202_leave_allocation_permissions.sql'), 'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname, 'migrations', '20261204_leave_allocation_bulk_permissions.sql'), 'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname, 'migrations', '20261204_attendance_site_remarks.sql'), 'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname,'migrations','20261202_employee_leave_hierarchy.sql'),'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname,'migrations','20261231_self_attendance_half_days.sql'),'utf8'));
    await client.query("SELECT pg_advisory_xact_lock(hashtext('self-attendance-records-block-schema'))");
    await client.query(fs.readFileSync(path.join(__dirname, 'migrations', '20261021_self_attendance_records_blocks.sql'), 'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname,'migrations','20261208_employee_registration_requests.sql'),'utf8'));
    client.setStep('Register Attendance schema');
    await client.query(fs.readFileSync(path.join(__dirname,'migrations','20261026_register_attendance.sql'),'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname,'migrations','20261026_supervisor_attendance.sql'),'utf8'));
    // New employee references need redirects and recovery journaling too. Run
    // after all table additions, inside the same deployment transaction.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('self-attendance-feature-settings'))");
    await client.query(fs.readFileSync(path.join(__dirname,'migrations','20261202_site_geofence_policies.sql'),'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname,'migrations','20261214_site_geofence_coordinates.sql'),'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname,'migrations','20261215_employee_geofence_exemptions.sql'),'utf8'));
    await client.query(fs.readFileSync(path.join(__dirname,'migrations','20261215_site_wfh_geofencing.sql'),'utf8'));
    await client.query(`DO $$ BEGIN
      IF to_regclass('permissions') IS NOT NULL THEN
        INSERT INTO permissions (module, action, label)
        VALUES ('self-attendance-geofence-exemptions', 'view', 'View Employee Geofence Exemptions'),
               ('self-attendance-geofence-exemptions', 'write', 'Manage Employee Geofence Exemptions'),
               ('self-attendance-site-wfh', 'view', 'View Site WFH Declarations'),
               ('self-attendance-site-wfh', 'write', 'Manage Site WFH Declarations')
        ON CONFLICT (module, action) DO NOTHING;
      END IF;
    END $$`);
    client.setStep('refresh workforce merge dependency triggers');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('matrixtrack-workforce-schema'))");
    if((await client.query("SELECT to_regclass('workforce_merge_audit') IS NOT NULL AND to_regclass('workforce_employee_aliases') IS NOT NULL AS ready")).rows[0]?.ready)
      await client.query(fs.readFileSync(path.join(__dirname,'migrations','20261126_cross_attendance_merge.sql'),'utf8'));
    await require('../utils/workforceMergeSchema').refreshMergeTriggers(client);
    await client.query('COMMIT');
    markAttendanceBlockSchemaReady();
    markPunchCutoffSchemaReady();
    console.log("[Migration] All migrations complete.");
  } catch (err) {
    migrationError=err;
    // A client-side read timeout leaves the protocol/query state uncertain.
    // Destroy that connection; issuing another queued query can hide the cause.
    if(err.message!=='Query read timeout')try{await client.query('ROLLBACK');}
    catch(rollbackError){console.error('[Migration] Rollback failed:',rollbackError.message);}
    console.error('[Migration] Failed at',err.migrationStep || 'schema initialization',err.message);
    throw err;
  } finally {
    await client.release(migrationError);
  }
}

module.exports = { runMigrations };
