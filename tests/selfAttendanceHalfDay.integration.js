// Runs the real half-day controller and SQL in isolated PostgreSQL. No live services.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { PGlite } = require('@electric-sql/pglite');

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const [EMPLOYEE, HEAD, HO, HOD, OUTSIDER] = [1, 2, 3, 4, 5];
const TODAY = '2026-10-15'; // Thursday
let db, controller, today, pushed, logged;

function load(file, deps) {
  const module = { exports: {} };
  vm.runInNewContext(read(file), { module, console, process, __dirname: path.join(__dirname, '../utils'), require: name => {
    if (!(name in deps)) throw Error(`Unexpected dependency ${name}`); return deps[name];
  } });
  return module.exports;
}
async function call(method, actor, options = {}) {
  const req = { self_attendance: { self_attendance_id: id(actor) }, body: {}, params: {}, query: {}, ...options };
  const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await controller[method](req, res);
  return res;
}
const request = (body = {}, actor = EMPLOYEE) => call('requestHalfDay', actor, { body: { dates: [TODAY], half: 'first', time: '14:30', reason: 'Doctor visit', ...body } });
const review = (requestId, actor, decision = 'allow', note = decision === 'reject' ? 'Not possible' : '') => call('reviewHalfDay', actor, { params: { id: requestId }, body: { decision, note } });
const halfDay = async date => (await db.query('SELECT self_attendance_half_day($1,$2::date) AS half', [id(EMPLOYEE), date])).rows[0].half;
const clear = () => db.exec('DELETE FROM self_attendance_half_days; DELETE FROM self_attendance_records; DELETE FROM self_attendance_leave_requests; DELETE FROM self_attendance_notifications;');

before(async () => {
  db = new PGlite();
  await db.exec(`CREATE TABLE users(user_id INT PRIMARY KEY,name TEXT);
    CREATE TABLE permissions(module TEXT,action TEXT);
    CREATE TABLE wards(ward_id INT PRIMARY KEY,ward_name TEXT);
    CREATE TABLE self_attendance_employees(id UUID PRIMARY KEY,full_name TEXT,emp_code TEXT,kothi_id INT,is_active BOOLEAN DEFAULT TRUE);
    CREATE TABLE designation(designation_id INT PRIMARY KEY,designation_name TEXT);
    CREATE TABLE self_attendance_designation_assignments(self_attendance_id UUID,designation_id INT);
    CREATE TABLE self_attendance_site_access(self_attendance_id UUID,kothi_id INT);
    CREATE TABLE self_attendance_records(self_attendance_id UUID,date DATE,punch_in TIMESTAMPTZ,punch_out TIMESTAMPTZ);
    CREATE TABLE self_attendance_leave_requests(self_attendance_id UUID,requested_date DATE,status TEXT);
    CREATE TABLE self_attendance_leave_hierarchies(self_attendance_id UUID PRIMARY KEY,steps JSONB,updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE self_attendance_notifications(id UUID DEFAULT gen_random_uuid(),self_attendance_id UUID,type TEXT,title TEXT,message TEXT,metadata JSONB,created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE FUNCTION self_attendance_is_week_off(UUID,DATE) RETURNS BOOLEAN LANGUAGE SQL AS $$ SELECT EXTRACT(DOW FROM $2)=0 $$;
    INSERT INTO wards VALUES(1,'Head Office'),(2,'Outside');
    INSERT INTO designation VALUES(1,'Project Head / Site Head'),(2,'HO Coordinator'),(3,'Head of Department');
    INSERT INTO self_attendance_employees VALUES('${id(1)}','Asha','E1',1),('${id(2)}','Project Head','PM',1),('${id(3)}','HO','HO',1),('${id(4)}','Department Head','HD',1),('${id(5)}','Outside','O',2),('${id(6)}','Both roles','B',1);
    INSERT INTO self_attendance_designation_assignments VALUES('${id(2)}',1),('${id(3)}',2),('${id(4)}',3),('${id(5)}',1),('${id(6)}',1),('${id(6)}',2);
    INSERT INTO self_attendance_site_access VALUES('${id(2)}',1),('${id(3)}',1),('${id(4)}',1),('${id(5)}',2),('${id(6)}',1);`);
  const migration = read('db/migrations/20261231_self_attendance_half_days.sql');
  await db.exec(migration); await db.exec(migration);
  const client = { release() {}, query: (sql, params) => db.query(sql, params) };
  const pool = { query: client.query, connect: async () => client };
  const cutoff = load('utils/selfAttendancePunchCutoff.js', { fs, path, '../config/db': pool });
  const hierarchy = load('utils/leaveHierarchy.js', { './selfAttendancePunchCutoff': cutoff });
  pushed = []; logged = []; today = TODAY;
  controller = load('controllers/selfAttendanceHalfDayController.js', {
    '../config/db': pool, crypto: require('crypto'), '../utils/leaveHierarchy': hierarchy,
    '../utils/selfAttendancePunchCutoff': cutoff,
    '../utils/selfAttendanceWeeklyOff': { todayIST: () => today },
    '../utils/selfAttendancePushService': { sendPushToSelfAttendances: async rows => { pushed.push(...rows); } },
    '../utils/attendanceLogger': { logAttendance: (description, details) => { logged.push({ description, ...details }); } },
  });
});
after(() => db.close());

test('a request needs dates, a half, a time before 5:30 pm and a reason', async () => {
  await clear();
  for (const bad of [{ dates: [] }, { dates: ['2026-10-14'] }, { dates: ['2026-02-30'] }, { dates: [TODAY, TODAY] }, { half: 'both' },
    { time: '17:30' }, { time: '18:00' }, { time: '09:00' }, { time: '25:10' }, { time: 'now' }, { reason: '  ' }, { reason: 'x'.repeat(2001) }])
    assert.equal((await request(bad)).code, 400, JSON.stringify(bad).slice(0, 60));
  assert.equal((await request({ dates: ['2026-10-18'] })).code, 400, 'Week off cannot be a half day');
  assert.equal((await db.query('SELECT 1 FROM self_attendance_half_days')).rows.length, 0);
  assert.equal((await request({ time: '17:29' })).code, 200, 'Any time before 5:30 pm is accepted');
});

test('the Project Head alone approves and then the day counts as a half day', async () => {
  await clear(); pushed.length = 0; logged.length = 0;
  const made = await request({ time: '15:00' });
  assert.equal(made.code, 200);
  const row = made.body.data[0];
  assert.deepEqual([row.half, row.at_time, row.status, row.approval_stage], ['first', '15:00', 'pending', 'pending_pm']);
  assert.ok(pushed.some(p => p.self_attendance_id === id(HEAD)), 'Project Head is told');
  assert.ok(!pushed.some(p => p.self_attendance_id === id(HO)), 'HO is not asked');
  assert.equal(await halfDay(TODAY), null, 'Pending does not count');
  assert.equal((await review(row.id, HO)).code, 403);
  assert.equal((await review(row.id, HOD)).code, 403);
  assert.equal((await review(row.id, OUTSIDER)).code, 403);
  assert.equal((await review(row.id, EMPLOYEE)).code, 403);
  const done = await review(row.id, HEAD);
  assert.deepEqual([done.body.data.status, done.body.data.approval_stage], ['approved', 'accepted']);
  assert.equal((await review(row.id, HEAD)).code, 403);
  assert.equal(await halfDay(TODAY), 'first');
  assert.ok(pushed.some(p => p.self_attendance_id === id(EMPLOYEE) && /approved/i.test(p.message)));
  assert.deepEqual(logged.map(l => l.description), ['Half day requested', 'Half day approved']);
  const [mine] = (await call('getMyHalfDays', EMPLOYEE)).body.data;
  assert.deepEqual(mine.approval_chain.steps.map(s => s.decision.actor.name), ['Project Head']);
});

test('a site without an HO Coordinator can ask, and custom approvers need only the first one', async () => {
  await clear();
  await db.exec('UPDATE self_attendance_designation_assignments SET designation_id=-2 WHERE designation_id=2');
  try { assert.equal((await request()).code, 200); }
  finally { await db.exec('UPDATE self_attendance_designation_assignments SET designation_id=2 WHERE designation_id=-2'); }
  await clear();
  await db.query('INSERT INTO self_attendance_leave_hierarchies(self_attendance_id,steps) VALUES($1,$2::jsonb)', [id(EMPLOYEE), JSON.stringify([HOD, HO].map(n => ({ kind: 'self_attendance', id: id(n) })))]);
  try {
    const row = (await request()).body.data[0];
    assert.equal((await review(row.id, HO)).code, 403);
    assert.equal((await review(row.id, HOD)).body.data.status, 'approved');
  } finally { await db.exec('DELETE FROM self_attendance_leave_hierarchies'); }
});

test('a Regular employee can be the approver, and nobody can review for them',async()=>{
  await clear(); pushed.length = 0; logged.length = 0;
  await db.exec(`CREATE TABLE employee(emp_id INT PRIMARY KEY,name TEXT,emp_code TEXT,self_attendance_enabled BOOLEAN);INSERT INTO employee VALUES(9,'Regular boss','R9',FALSE),(10,'Other','R10',FALSE);
    ALTER TABLE users ADD COLUMN emp_code TEXT,ADD COLUMN role TEXT,ADD COLUMN permissions JSONB,ADD COLUMN is_deleted BOOLEAN;INSERT INTO users(user_id,name,emp_code,role) VALUES(90,'Regular boss','R9','employee'),(91,'Other','R10','employee');`);
  await db.query('INSERT INTO self_attendance_leave_hierarchies(self_attendance_id,steps) VALUES($1,$2::jsonb)', [id(EMPLOYEE), JSON.stringify([{ kind: 'regular', id: '9' }, { kind: 'self_attendance', id: id(HO) }])]);
  const as = (emp, userId) => ({ self_attendance: undefined, leaveActor: { kind: 'regular', id: String(emp), userId } });
  try {
    const row = (await request()).body.data[0];
    assert.deepEqual(pushed.map(p => [p.self_attendance_id, p.regular]), [['9', true]]);
    const list = await call('getTeamHalfDays', EMPLOYEE, { ...as(9, 90), query: { status: 'pending' } });
    assert.equal(list.body.data[0].can_review, true);
    assert.equal((await call('getTeamHalfDays', EMPLOYEE, { ...as(10, 91), query: { status: 'pending' } })).body.data.length, 0);
    const decide = (emp, userId) => call('reviewHalfDay', EMPLOYEE, { ...as(emp, userId), params: { id: row.id }, body: { decision: 'allow' } });
    assert.equal((await decide(10, 91)).code, 403);
    assert.equal((await review(row.id, HEAD)).code, 403);
    assert.equal((await decide(9, 90)).body.data.status, 'approved');
    assert.equal(logged.at(-1).by.userId, 90);
  } finally { await db.exec('DELETE FROM self_attendance_leave_hierarchies'); }
});

test('HO Coordinator requests go to the Head of Department', async () => {
  await clear();
  const row = (await request({}, HO)).body.data[0];
  assert.equal(row.approval_stage, 'pending_hod');
  assert.equal((await review(row.id, HEAD)).code, 403);
  assert.equal((await review(row.id, HOD)).body.data.status, 'approved');
});

test('works after punch-in but not after punch-out, and approval still works after punch-out', async () => {
  await clear();
  await db.query("INSERT INTO self_attendance_records VALUES($1,$2,'2026-10-15T09:30:00+05:30',NULL)", [id(EMPLOYEE), TODAY]);
  const row = (await request()).body.data[0];
  assert.equal(row.status, 'pending');
  await db.query("UPDATE self_attendance_records SET punch_out='2026-10-15T14:30:00+05:30'");
  assert.equal((await review(row.id, HEAD)).code, 200);
  await db.exec('DELETE FROM self_attendance_half_days');
  assert.equal((await request()).code, 409);
});

test('a date with leave or an open half day is refused, and one bad date saves nothing', async () => {
  await clear();
  await db.query("INSERT INTO self_attendance_leave_requests VALUES($1,'2026-10-16','pending')", [id(EMPLOYEE)]);
  assert.equal((await request({ dates: [TODAY, '2026-10-16'] })).code, 409);
  assert.equal((await db.query('SELECT 1 FROM self_attendance_half_days')).rows.length, 0);
  assert.equal((await request({ dates: [TODAY, '2026-10-17'] })).body.data.length, 2);
  assert.equal((await request({ half: 'second' })).code, 409);
});

test('an employee can cancel only their own pending request and ask again', async () => {
  await clear();
  const row = (await request()).body.data[0];
  assert.equal((await call('cancelHalfDay', HEAD, { params: { id: row.id } })).code, 409);
  assert.equal((await call('cancelHalfDay', EMPLOYEE, { params: { id: row.id } })).code, 200);
  assert.equal((await review(row.id, HEAD)).code, 403);
  const again = (await request({ half: 'second', time: '14:00' })).body.data[0];
  await review(again.id, HEAD);
  assert.equal((await call('cancelHalfDay', EMPLOYEE, { params: { id: again.id } })).code, 409, 'Approved stays');
});

test('rejection needs a note and frees the date', async () => {
  await clear();
  const row = (await request()).body.data[0];
  assert.equal((await review(row.id, HEAD, 'reject', '')).code, 400);
  assert.equal((await review(row.id, HEAD, 'reject')).body.data.status, 'rejected');
  assert.equal(await halfDay(TODAY), null);
  assert.equal((await request()).code, 200);
});

test('approvers have two extra days, then the request is closed', async () => {
  await clear();
  const [soon, late] = (await request({ dates: [TODAY, '2026-10-16'] })).body.data;
  try {
    today = '2026-10-17';
    assert.equal((await review(soon.id, HEAD)).code, 200);
    today = '2026-10-19';
    assert.equal((await review(late.id, HEAD)).code, 403);
    const [mine] = (await call('getMyHalfDays', EMPLOYEE)).body.data;
    assert.equal(mine.status, 'rejected');
    assert.ok(mine.auto_rejected_at);
  } finally { today = TODAY; }
});

test('the team list shows only requests the reviewer may see', async () => {
  await clear();
  await request();
  const list = async actor => (await call('getTeamHalfDays', actor, { query: { status: 'pending' } })).body.data;
  const [seen] = await list(HEAD);
  assert.deepEqual([seen.full_name, seen.leave_type, seen.can_review, seen.at_time], ['Asha', 'HALF_DAY', true, '14:30']);
  assert.equal((await list(HO))[0].can_review, false);
  assert.equal((await list(OUTSIDER)).length, 0);
  assert.equal((await list(EMPLOYEE)).length, 0);
});

test('attendance reports name the half and show the day as a half day', async () => {
  await clear();
  await db.exec(`CREATE TABLE IF NOT EXISTS self_punch_requests(id UUID,ward_id INT,kothi_id INT);CREATE TABLE IF NOT EXISTS sectors(sector_id INT);
    CREATE TABLE IF NOT EXISTS zones(zone_id INT,zone_name TEXT);CREATE TABLE IF NOT EXISTS cities(city_id INT,city_name TEXT);INSERT INTO zones VALUES(1,'Zone');INSERT INTO cities VALUES(1,'City');
    CREATE TABLE self_attendance_holidays(holiday_date DATE,city_id INT,zone_id INT,ward_id INT,kothi_id INT);
    CREATE FUNCTION self_attendance_is_paid_day(UUID,DATE) RETURNS BOOLEAN LANGUAGE SQL AS $$ SELECT EXISTS(SELECT 1 FROM self_attendance_records WHERE self_attendance_id=$1 AND date=$2 AND punch_in IS NOT NULL) $$;
    ALTER TABLE wards ADD COLUMN IF NOT EXISTS sector_id INT;
    ALTER TABLE self_attendance_employees ADD COLUMN IF NOT EXISTS mobile TEXT,ADD COLUMN IF NOT EXISTS request_id UUID,ADD COLUMN IF NOT EXISTS ward_id INT,ADD COLUMN IF NOT EXISTS zone_id INT DEFAULT 1,ADD COLUMN IF NOT EXISTS city_id INT DEFAULT 1;
    ALTER TABLE self_attendance_records ADD COLUMN id UUID,ADD COLUMN attempted_punch_in TIMESTAMPTZ,ADD COLUMN punch_approval_status TEXT,ADD COLUMN auto_punched_out BOOLEAN,ADD COLUMN out_address TEXT,ADD COLUMN punch_in_latitude FLOAT,ADD COLUMN punch_in_longitude FLOAT,
      ADD COLUMN punch_out_latitude FLOAT,ADD COLUMN punch_out_longitude FLOAT,ADD COLUMN punch_in_photo_url TEXT,ADD COLUMN punch_out_photo_url TEXT,ADD COLUMN ward_id INT,ADD COLUMN zone_id INT,ADD COLUMN city_id INT,ADD COLUMN kothi_id INT;
    ALTER TABLE self_attendance_leave_requests ADD COLUMN IF NOT EXISTS id UUID DEFAULT gen_random_uuid(),ADD COLUMN IF NOT EXISTS leave_type TEXT DEFAULT 'CASUAL',ADD COLUMN IF NOT EXISTS requested_at TIMESTAMPTZ,ADD COLUMN IF NOT EXISTS review_note TEXT,
      ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ,ADD COLUMN IF NOT EXISTS reviewed_by INT,ADD COLUMN IF NOT EXISTS pm_reviewer_id UUID,ADD COLUMN IF NOT EXISTS ho_reviewer_id UUID,ADD COLUMN IF NOT EXISTS hod_reviewer_id UUID;`);
  const row = (await request()).body.data[0];
  await review(row.id, HEAD);
  await db.query("INSERT INTO self_attendance_records(self_attendance_id,date,punch_in,punch_out) VALUES($1,$2,'2026-10-15T04:00Z','2026-10-15T09:00Z'),($1,'2026-10-14','2026-10-14T04:00Z','2026-10-14T09:00Z')", [id(EMPLOYEE), TODAY]);
  const query = (sql, params) => db.query(sql, params), failure = (label, error) => { throw error; };
  const reports = load('controllers/selfAttendanceReportsController.js', {
    '../config/db': { query }, '../utils/queryRunner': { runQueryWithTimeout: query }, '../utils/logger': { error: failure },
    '../utils/transferredAttendanceEvidence': require('../utils/transferredAttendanceEvidence'), '../utils/attendanceBlockReporting': require('../utils/attendanceBlockReporting'),
    '../utils/selfAttendanceRecordsBlock': require('./helpers/unblockedAttendance'), '../utils/selfAttendanceRecordsIdentity': require('../utils/selfAttendanceRecordsIdentity'),
    '../utils/selfAttendancePunchCutoff': { ensurePunchCutoffSchema: async () => {} }, '../utils/selfAttendanceLeaveSchema': { ensureSelfAttendanceLeaveSchema: async () => {} },
    '../utils/selfAttendanceAccess': { buildVisibilityScope: () => ({ cte: '', whereClause: '1=1', params: [] }) }, '../utils/s3SelfPunch': { getSignedS3Url: async url => url },
  });
  const run = async (name, options) => { const res = { status() { return this; }, json(body) { this.body = body; } }; await reports[name]({ query: {}, params: {}, user: { role: 'admin' }, cityScope: { all: true }, ...options }, res); return res.body; };
  const details = await run('getDateRangeAttendanceDetails', { query: { self_attendance_id: id(EMPLOYEE), start_date: '2026-10-14', end_date: TODAY } });
  assert.deepEqual(Array.from(details.data.records, r => [r.date, r.half_day]), [[TODAY, 'first'], ['2026-10-14', null]]);
  const month = await run('getEmployeeAttendance', { params: { id: id(EMPLOYEE) }, query: { month: '2026-10' } });
  assert.deepEqual(Array.from(month.data.filter(r => r.punch_in), r => [r.half_day, r.status, r.is_payable_day]), [['first', 'half-day', true], [null, 'present', true]]);
});

test('HR sees half days in the leave list, without cancelled ones, and leave stays separate', async () => {
  await clear();
  await db.exec(`CREATE TABLE IF NOT EXISTS self_punch_requests(id UUID,ward_id INT,kothi_id INT);CREATE TABLE IF NOT EXISTS sectors(sector_id INT);
    CREATE TABLE IF NOT EXISTS zones(zone_id INT,zone_name TEXT);CREATE TABLE IF NOT EXISTS cities(city_id INT,city_name TEXT);
    ALTER TABLE wards ADD COLUMN IF NOT EXISTS sector_id INT;
    ALTER TABLE self_attendance_employees ADD COLUMN IF NOT EXISTS mobile TEXT,ADD COLUMN IF NOT EXISTS request_id UUID,ADD COLUMN IF NOT EXISTS ward_id INT,ADD COLUMN IF NOT EXISTS zone_id INT,ADD COLUMN IF NOT EXISTS city_id INT;
    ALTER TABLE self_attendance_leave_requests ADD COLUMN IF NOT EXISTS id UUID DEFAULT gen_random_uuid(),ADD COLUMN IF NOT EXISTS leave_type TEXT DEFAULT 'CASUAL',ADD COLUMN IF NOT EXISTS reason TEXT,ADD COLUMN IF NOT EXISTS approval_stage TEXT,
      ADD COLUMN IF NOT EXISTS approval_chain JSONB,ADD COLUMN IF NOT EXISTS approval_route TEXT,ADD COLUMN IF NOT EXISTS requested_at TIMESTAMPTZ,ADD COLUMN IF NOT EXISTS review_note TEXT,ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS reviewed_by INT,ADD COLUMN IF NOT EXISTS pm_reviewer_id UUID,ADD COLUMN IF NOT EXISTS ho_reviewer_id UUID,ADD COLUMN IF NOT EXISTS hod_reviewer_id UUID;`);
  await db.query("INSERT INTO self_attendance_leave_requests(self_attendance_id,requested_date,status) VALUES($1,'2026-10-16','pending')", [id(EMPLOYEE)]);
  const row = (await request({ half: 'second', time: '14:15' })).body.data[0];
  const dropped = (await request({ dates: ['2026-10-17'] })).body.data[0];
  await call('cancelHalfDay', EMPLOYEE, { params: { id: dropped.id } });
  await review(row.id, HEAD);
  const management = load('controllers/selfAttendanceLeaveManagementController.js', {
    '../config/db': { query: (sql, params) => db.query(sql, params) }, '../utils/logger': { error: (label, error) => { throw error; } },
    '../utils/selfAttendanceAccess': { buildVisibilityScope: () => ({ cte: '', whereClause: '1=1', params: [] }) },
    '../utils/selfAttendanceLeaveSchema': { ensureSelfAttendanceLeaveSchema: async () => {} },
    '../utils/userZoneAccess': {}, '../utils/userKothiAccess': {}, './selfAttendanceHalfDayController': controller,
  });
  const list = async query => { const res = { json(body) { this.body = body; } }; await management.getLeaveRequests({ query, user: {} }, res); return res.body; };
  const half = await list({ kind: 'half-day' });
  assert.equal(half.pagination.total, 1);
  assert.deepEqual([half.data[0].full_name, half.data[0].leave_type, half.data[0].half, half.data[0].at_time, half.data[0].status, half.data[0].reviewed_by_name], ['Asha', 'HALF_DAY', 'second', '14:15', 'approved', 'Project Head']);
  assert.equal((await list({ kind: 'half-day', status: 'pending' })).pagination.total, 0);
  const leave = await list({});
  assert.deepEqual(leave.data.map(r => r.leave_type), ['CASUAL']);
});
