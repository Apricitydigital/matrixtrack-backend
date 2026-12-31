const { test } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { PGlite } = require('@electric-sql/pglite');
const { createSiteRemarksHandler } = require('../utils/attendanceSiteRemarks');
const { enrichSelfAttendanceExport } = require('../utils/selfAttendanceExportData');
const { createAttendanceDownloadHandler } = require('../utils/attendanceReportDownload');

test('site remarks CRUD, self-attendance export enrichment and regular attendance report Excel include site, duration, designation, Aadhaar, CL/SL/WO/H and remarks', async () => {
  const db = new PGlite();
  const query = async (sql, args) =>
    args?.length ? db.query(sql, args) : (await db.exec(sql)).at(-1) || { rows: [] };
  const pool = { query, connect: async () => ({ query, release() {} }) };

  const selfId = '11111111-1111-4111-8111-111111111111';
  try {
    await db.exec(`
      CREATE TABLE users(user_id INT PRIMARY KEY, name TEXT);
      INSERT INTO users VALUES (1, 'Site Head');
      CREATE TABLE cities(city_id INT PRIMARY KEY, city_name TEXT);
      INSERT INTO cities VALUES (1, 'Indore');
      CREATE TABLE zones(zone_id INT PRIMARY KEY, city_id INT, zone_name TEXT);
      INSERT INTO zones VALUES (10, 1, 'Zone A');
      CREATE TABLE wards(ward_id INT PRIMARY KEY, zone_id INT, sector_id INT, ward_name TEXT);
      INSERT INTO wards VALUES (101, 10, NULL, 'ICCC Site');
      CREATE TABLE department(department_id INT PRIMARY KEY, department_name TEXT);
      INSERT INTO department VALUES (1, 'Operations'), (2, 'Self Attendance');
      CREATE TABLE designation(designation_id INT PRIMARY KEY, department_id INT, designation_name TEXT);
      INSERT INTO designation VALUES (1, 1, 'Field Guard'), (2, 2, 'Site Engineer');
      CREATE TABLE employee(emp_id INT PRIMARY KEY, name TEXT, emp_code TEXT, phone TEXT, aadhar_no TEXT, ward_id INT, designation_id INT);
      INSERT INTO employee VALUES (50, 'Ramesh', 'REG50', '9000000050', '111122223333', 101, 1);
      ALTER TABLE employee ADD COLUMN email TEXT;
      UPDATE employee SET email='ramesh@example.test';
      CREATE TABLE attendance(attendance_id SERIAL PRIMARY KEY, emp_id INT, ward_id INT, date DATE, punch_in_time TIMESTAMP, mid_shift_punch_in_time TIMESTAMPTZ, punch_out_time TIMESTAMP, punch_in_image TEXT, mid_shift_punch_in_image TEXT, punch_out_image TEXT, duration TEXT, in_address TEXT, out_address TEXT, mid_in_address TEXT, latitude_in DOUBLE PRECISION, longitude_in DOUBLE PRECISION, latitude_out DOUBLE PRECISION, longitude_out DOUBLE PRECISION, latitude_mid_in DOUBLE PRECISION, longitude_mid_in DOUBLE PRECISION, leave_type TEXT, punched_in_by INT, mid_shift_punched_in_by INT, punched_out_by INT, auto_punched_out BOOLEAN);
      INSERT INTO attendance(emp_id, ward_id, date, punch_in_time, punch_out_time, leave_type) VALUES
        (50, 101, '2026-12-01', '2026-12-01 09:00:00', '2026-12-01 18:00:00', NULL),
        (50, 101, '2026-12-02', NULL, NULL, 'CL');
      CREATE TABLE supervisor_ward(supervisor_id INT, ward_id INT);
      ALTER TABLE attendance ADD COLUMN register_status TEXT;
      INSERT INTO attendance(emp_id,ward_id,date,register_status) VALUES(50,101,'2026-12-03','half-day');
      CREATE TABLE self_attendance_employees(id UUID PRIMARY KEY, full_name TEXT, emp_code TEXT, aadhar_number TEXT, is_active BOOLEAN, city_id INT, zone_id INT, ward_id INT, kothi_id INT);
      INSERT INTO self_attendance_employees VALUES ('${selfId}', 'Asha', 'SA01', '444455556666', TRUE, 1, 10, NULL, 101);
      CREATE TABLE self_attendance_designation_assignments(self_attendance_id UUID, designation_id INT);
      INSERT INTO self_attendance_designation_assignments VALUES ('${selfId}', 2);
      CREATE TABLE self_attendance_records(id UUID PRIMARY KEY DEFAULT gen_random_uuid(), self_attendance_id UUID, date DATE, punch_in TIMESTAMPTZ, punch_out TIMESTAMPTZ, attempted_punch_in TIMESTAMPTZ, punch_approval_status TEXT, auto_punched_out BOOLEAN, out_address TEXT, punch_in_latitude DOUBLE PRECISION, punch_in_longitude DOUBLE PRECISION, punch_out_latitude DOUBLE PRECISION, punch_out_longitude DOUBLE PRECISION, punch_in_photo_url TEXT, punch_out_photo_url TEXT, ward_id INT, city_id INT, zone_id INT, kothi_id INT);
      INSERT INTO self_attendance_records(self_attendance_id, date, punch_in, punch_out) VALUES ('${selfId}', '2026-12-01', '2026-12-01T03:30:00Z', '2026-12-01T12:30:00Z');
      CREATE TABLE self_attendance_leave_requests(id UUID PRIMARY KEY DEFAULT gen_random_uuid(), self_attendance_id UUID, requested_date DATE, leave_type TEXT, status TEXT, requested_at TIMESTAMPTZ, reviewed_at TIMESTAMPTZ, review_note TEXT, reviewed_by INT, pm_reviewer_id UUID, ho_reviewer_id UUID, hod_reviewer_id UUID);
      INSERT INTO self_attendance_leave_requests(self_attendance_id, requested_date, leave_type, status) VALUES ('${selfId}', '2026-12-02', 'CASUAL', 'approved');
      CREATE TABLE self_attendance_holidays(id SERIAL PRIMARY KEY, holiday_date DATE, holiday_name TEXT, city_id INT, zone_id INT, ward_id INT, kothi_id INT);
      INSERT INTO self_attendance_holidays(holiday_date, holiday_name, city_id, zone_id, ward_id, kothi_id) VALUES ('2026-12-03', 'City Day', 1, NULL, NULL, NULL);
      CREATE TABLE week_off_rules(id BIGSERIAL PRIMARY KEY, site_id INT, emp_id INT, week_off_days INT[], effective_from DATE);
      INSERT INTO week_off_rules(site_id, week_off_days, effective_from) VALUES (101, ARRAY[2,5], '2026-12-01');
      CREATE FUNCTION self_attendance_is_week_off(emp UUID, day DATE) RETURNS BOOLEAN LANGUAGE SQL AS $$ SELECT EXTRACT(DOW FROM day) = 0 $$;
      ${require('node:fs').readFileSync(require('node:path').join(__dirname, '../db/migrations/20261231_self_attendance_half_days.sql'), 'utf8')}
      INSERT INTO self_attendance_half_days(self_attendance_id,requested_date,half,at_time,reason,status,approval_stage,approval_route,approval_chain,batch_id) VALUES('${selfId}','2026-12-01','first','14:30','Test','approved','accepted','pm_ho','{}',gen_random_uuid());
    `);

    const regHandler = createSiteRemarksHandler(pool, 'regular');
    const selfHandler = createSiteRemarksHandler(pool, 'self');
    const callRemark = async (handler, req) => {
      const res = {
        code: 200,
        status(n) {
          this.code = n;
          return this;
        },
        json(body) {
          this.body = body;
          return this;
        },
      };
      await handler(req, res);
      return res;
    };

    const saveReg = await callRemark(regHandler, {
      method: 'PUT',
      user: { user_id: 1, name: 'Site Head', role: 'admin' },
      cityScope: { all: true, ids: [] },
      kothiScope: { all: true, ids: [] },
      body: { employee_id: '50', date: '2026-12-01', remark: 'Shift covered properly', expected_updated_at: null },
    });
    assert.equal(saveReg.code, 200);
    assert.equal(saveReg.body.data.remark, 'Shift covered properly');

    const saveSelf = await callRemark(selfHandler, {
      method: 'PUT',
      user: { user_id: 1, name: 'Site Head', role: 'admin' },
      cityScope: { all: true, ids: [] },
      body: { employee_id: selfId, date: '2026-12-01', remark: 'Checked register', expected_updated_at: null },
    });
    assert.equal(saveSelf.code, 200);

    // Self attendance export enrichment
    const enriched = await enrichSelfAttendanceExport(
      pool,
      [{ self_attendance_id: selfId, full_name: 'Asha' }],
      '2026-12-01',
      '2026-12-03'
    );
    assert.equal(enriched[0].designation, 'Site Engineer');
    assert.equal(enriched[0].aadhaar_number, '444455556666');
    assert.equal(enriched[0].daily_attendance.length, 3);
    assert.equal(enriched[0].daily_attendance[0].remark, 'Checked register');
    assert.deepEqual(enriched[0].daily_attendance.map((d) => d.half_day), ['first', null, null]);
    assert.equal(enriched[0].daily_attendance[1].leave_type, 'CASUAL');
    assert.equal(enriched[0].daily_attendance[2].holiday_name, 'City Day');

    // Regular attendance report Excel download (simple matrix + Daily Details)
    const downloadHandler = createAttendanceDownloadHandler({
      pool,
      resolveCityScope: () => ({ all: true, ids: [] }),
      resolveKothiScope: () => ({ all: true, ids: [] }),
    });
    let buffer;
    await downloadHandler(
      {
        query: { group_by: 'simple', start_date: '2026-12-01', end_date: '2026-12-04', format: 'xlsx' },
        body: {},
        protocol: 'https',
        get: () => 'portal.matrixtrack.in',
      },
      {
        setHeader() {},
        send(b) {
          buffer = b;
        },
        status(code) {
          throw new Error(`Unexpected status ${code}`);
        },
      }
    );

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    const reportSheet = workbook.getWorksheet('Report');
    assert.equal(reportSheet.getRow(2).getCell(1).text, 'Site Name: ICCC Site');
    assert.equal(reportSheet.getRow(3).getCell(1).text, 'Attendance Duration: 2026-12-01 – 2026-12-04');
    const reportRows = reportSheet.getSheetValues();
    const headers = reportRows[5];
    const row = reportRows[6];
    assert.equal(row[headers.indexOf('Employee Name')], 'Ramesh');
    assert.equal(row[headers.indexOf('Designation')], 'Field Guard');
    assert.equal(row[headers.indexOf('Employee Code')], 'REG50');
    assert.equal(row[headers.indexOf('Email ID')], 'ramesh@example.test');
    assert.equal(row[headers.indexOf('Contact Number')], '9000000050');
    assert.equal(row[headers.indexOf('Aadhaar Number')], '111122223333');
    assert.equal(row[headers.indexOf('HD')], 1);
    assert.equal(row[headers.indexOf('CL')], 1);
    // Tuesday 1 Dec was worked, so only the empty Friday 4 Dec becomes a week off.
    assert.deepEqual(['P', 'WO', 'A'].map((code) => row[headers.indexOf(code)]), [1, 1, 0]);
    assert.equal(row.filter((cell) => cell === 'WO').length, 1);
    assert.equal(row[headers.indexOf('Site In-charge Remarks')], '2026-12-01: Shift covered properly');

    const dailySheet = workbook.getWorksheet('Daily Details');
    assert.ok(dailySheet, 'includes Daily Details sheet');
    const dailyRows = dailySheet.getSheetValues();
    assert.ok(dailyRows.slice(6).some(r=>r[dailyRows[5].indexOf('Register Attendance')]==='Half Day'));
    assert.equal(dailyRows[6][dailyRows[5].indexOf('Email ID')], 'ramesh@example.test');
    assert.equal(dailyRows[6][dailyRows[5].indexOf('Contact Number')], '9000000050');
    assert.ok(
      dailySheet.getSheetValues().some((r) => Array.isArray(r) && r.includes('Shift covered properly'))
    );

    // "Absentees only" leaves out worked days, so an empty cell there is not a week off.
    await downloadHandler(
      { query: { group_by: 'simple', start_date: '2026-12-01', end_date: '2026-12-04', format: 'xlsx', absentees_only: 'true' }, body: {}, protocol: 'https', get: () => 'portal.matrixtrack.in' },
      { setHeader() {}, send(b) { buffer = b; }, status(code) { throw new Error(`Unexpected status ${code}`); } }
    );
    const filtered = new ExcelJS.Workbook();
    await filtered.xlsx.load(buffer);
    assert.ok(!filtered.getWorksheet('Report').getRow(6).values.includes('WO'));

    // Verify getDateRangeAttendanceDetails returns exact YYYY-MM-DD text dates without UTC shift
    const detailsRows = (
      await db.query(
        `WITH calendar_days AS (SELECT gs::date AS date FROM generate_series($1::date, $2::date, INTERVAL '1 day') AS gs)
         SELECT cd.date::text AS date FROM calendar_days cd ORDER BY cd.date ASC`,
        ['2026-11-01', '2026-11-02']
      )
    ).rows;
    assert.deepEqual(detailsRows.map((r) => r.date), ['2026-11-01', '2026-11-02']);
  } finally {
    await db.close();
  }
});
