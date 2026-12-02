CREATE TABLE IF NOT EXISTS self_attendance_geofence_site_policies (
 site_id INTEGER PRIMARY KEY REFERENCES wards(ward_id) ON DELETE CASCADE,
 policy TEXT NOT NULL CHECK(policy IN ('required','optional')),
 updated_by INTEGER REFERENCES users(user_id) ON DELETE SET NULL,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS self_attendance_geofence_site_policy_logs (
 id BIGSERIAL PRIMARY KEY,site_id INTEGER NOT NULL,actor_user_id INTEGER REFERENCES users(user_id) ON DELETE SET NULL,
 old_policy TEXT NOT NULL,new_policy TEXT NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS geofence_site_policy_history ON self_attendance_geofence_site_policy_logs(site_id,created_at DESC);
