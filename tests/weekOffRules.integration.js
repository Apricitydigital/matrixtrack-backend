const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { PGlite } = require('@electric-sql/pglite');
const { regularWeekOffDates } = require('../utils/weekOffRules');
const { references, moveReferences } = require('../utils/workforceMerge');
const { enrichCombinedAttendanceResult } = require('../utils/combinedAttendanceEnrich');

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const migration = name => fs.readFileSync(path.join(__dirname, '../db/migrations', name), 'utf8');

async function fixture(run) {
  const db = new PGlite();
  const pool = { query: (sql, params) => params?.length ? db.query(sql, params) : db.exec(sql).then(r => r.at(-1) || { rows: [] }) };
  try {
    await db.exec(`
      CREATE TABLE department(department_id SERIAL PRIMARY KEY,department_name TEXT);
      CREATE TABLE designation(designation_id SERIAL PRIMARY KEY,designation_name TEXT,department_id INT REFERENCES department);
      CREATE TABLE permissions(id SERIAL PRIMARY KEY,module TEXT,action TEXT);
      CREATE TABLE users(user_id SERIAL PRIMARY KEY,name TEXT);
      INSERT INTO users(name) VALUES('Admin');
      CREATE TABLE cities(city_id INT PRIMARY KEY,city_name TEXT);
      INSERT INTO cities VALUES(1,'Indore'),(2,'Pune');
      CREATE TABLE zones(zone_id INT PRIMARY KEY,city_id INT,zone_name TEXT);
      INSERT INTO zones VALUES(1,1,'North'),(2,2,'South');
      CREATE TABLE sectors(sector_id INT PRIMARY KEY,zone_id INT);
      CREATE TABLE wards(ward_id INT PRIMARY KEY,ward_name TEXT,zone_id INT,sector_id INT);
      INSERT INTO wards VALUES(10,'HMS',1,NULL),(20,'Other',2,NULL);
      CREATE TABLE employee(emp_id INT PRIMARY KEY,name TEXT,emp_code TEXT,ward_id INT);
      INSERT INTO employee VALUES(1,'Ramesh','R1',10),(2,'Sita','R2',10),(3,'Outside','R3',20);
      CREATE TABLE self_attendance_employees(id UUID PRIMARY KEY,full_name TEXT,emp_code TEXT,city_id INT,zone_id INT,ward_id INT,kothi_id INT,is_active BOOLEAN DEFAULT TRUE);
      INSERT INTO self_attendance_employees(id,full_name,emp_code,city_id,zone_id,kothi_id) VALUES
        ('${id(1)}','Asha','S1',1,1,10),('${id(2)}','Vijay','S2',1,1,10),('${id(3)}','Far','S3',2,2,20);
      CREATE TABLE self_attendance_records(id SERIAL PRIMARY KEY,self_attendance_id UUID,date DATE,punch_in TIMESTAMPTZ);
      CREATE TABLE self_attendance_leave_requests(id SERIAL PRIMARY KEY,self_attendance_id UUID,requested_date DATE,status TEXT,leave_type TEXT);
      CREATE TABLE self_attendance_holidays(id SERIAL PRIMARY KEY,holiday_date DATE,holiday_name TEXT,city_id INT,zone_id INT,ward_id INT,kothi_id INT);
      CREATE TABLE self_attendance_week_off(id UUID DEFAULT gen_random_uuid() PRIMARY KEY,self_attendance_id UUID UNIQUE REFERENCES self_attendance_employees,week_off_days INT[] DEFAULT '{}',created_by INT,updated_by INT,updated_at TIMESTAMPTZ DEFAULT NOW());
      INSERT INTO self_attendance_week_off(self_attendance_id,week_off_days) VALUES('${id(1)}',ARRAY[1]);
    `);
    // Startup re-runs every file on each boot, so the rules must survive a second pass.
    for (let boot = 0; boot < 2; boot++)
      for (const name of ['20261009_self_attendance_weekly_off.sql', '20261202_weekly_off_adjustments.sql', '20261229_week_off_rules.sql'])
        await db.exec(migration(name));

    const allowed = { view: true, write: true };
    const moduleRef = { exports: {} };
    const deps = {
      express: require('express'),
      '../config/db': pool,
      '../middleware/authMiddleware': (req, res, next) => next(),
      '../middleware/kothiScope': { attachKothiScope: (req, res, next) => next() },
      '../middleware/permissionMiddleware': {
        authorize: (module, action) => (req, res, next) => {
          assert.equal(module, 'self-attendance-weekly-off');
          return allowed[action] ? next() : res.status(403).json({ message: 'Forbidden' });
        },
      },
      '../utils/selfAttendanceWeeklyOff': require('../utils/selfAttendanceWeeklyOff'),
      '../utils/weekOffRules': require('../utils/weekOffRules'),
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../routes/weekOffRoutes.js'), 'utf8'),
      { module: moduleRef, console, require: name => deps[name] });
    const call = (method, url, body = {}, { sites = [10], role = 'admin' } = {}) => new Promise((resolve, reject) => {
      const req = { method, url, query: {}, body, headers: {}, user: { user_id: 1, role }, kothiScope: { all: sites === null, ids: sites || [] } };
      const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { resolve({ code: this.statusCode, ...JSON.parse(JSON.stringify(data)) }); } };
      moduleRef.exports.handle(req, res, error => error ? reject(error) : resolve({ code: 404 }));
    });
    const selfOff = async (n, day) =>
      (await db.query('SELECT self_attendance_is_week_off($1,$2::date) AS off', [id(n), day])).rows[0].off;
    const site = (days, from, extra) => call('POST', '/', { site_id: 10, week_off_days: days, effective_from: from, ...extra });
    await run({ db, pool, call, selfOff, site, allowed });
  } finally {
    await db.close();
  }
}

// 2026-12-06, 13, 20 and 27 are Sundays; 2026-12-07 is a Monday.
test('without a saved rule nobody gets a new week off and existing personal schedules stay', () => fixture(async ({ pool, selfOff }) => {
  assert.equal(await selfOff(1, '2026-12-07'), true);
  assert.equal(await selfOff(1, '2026-12-06'), false);
  assert.equal(await selfOff(2, '2026-12-06'), false);
  assert.equal((await regularWeekOffDates(pool, [1, 2], '2026-12-01', '2026-12-31')).size, 0);
}));

test('a site rule gives every employee of that site the same week off, from its start date', () => fixture(async ({ db, pool, selfOff, site }) => {
  assert.equal((await site([0], '2026-12-10')).code, 200);
  await db.exec(`INSERT INTO employee VALUES(4,'New joiner','R4',10)`);
  const off = await regularWeekOffDates(pool, [1, 2, 3, 4], '2026-12-01', '2026-12-31');
  assert.deepEqual([...off.keys()].sort(), ['1', '2', '4']);
  assert.deepEqual([...off.get('1')], ['2026-12-13', '2026-12-20', '2026-12-27']);
  assert.equal(await selfOff(1, '2026-12-13'), true);
  assert.equal(await selfOff(1, '2026-12-14'), false, 'the site rule replaces the older personal Monday');
  assert.equal(await selfOff(1, '2026-12-07'), true, 'days before the start date keep the old schedule');
  assert.equal(await selfOff(2, '2026-12-13'), true);
  assert.equal(await selfOff(3, '2026-12-13'), false);
}));

test('one employee can differ from the site, and the most recent setting wins', () => fixture(async ({ pool, selfOff, site }) => {
  const dates = async emp => [...(await regularWeekOffDates(pool, [emp], '2026-12-06', '2026-12-08')).get(String(emp)) || []];
  await site([0], '2026-12-01');
  assert.equal((await site([2], '2026-12-01', { employee_kind: 'regular', employee_id: 1 })).code, 200);
  assert.equal((await site([2], '2026-12-01', { employee_kind: 'self', employee_id: id(2) })).code, 200);
  assert.deepEqual(await dates(1), ['2026-12-08']);
  assert.deepEqual(await dates(2), ['2026-12-06']);
  assert.equal(await selfOff(2, '2026-12-08'), true);
  assert.equal(await selfOff(2, '2026-12-06'), false);
  await site([1], '2026-12-01');
  assert.deepEqual(await dates(1), ['2026-12-07']);
  assert.equal(await selfOff(2, '2026-12-07'), true);
  await site([], '2026-12-01');
  assert.deepEqual(await dates(1), []);
  assert.equal(await selfOff(2, '2026-12-07'), false);
}));

test('a personal schedule saved after the site rule wins, and approved one-day swaps still apply', () => fixture(async ({ db, selfOff, site }) => {
  await site([0], '2026-12-01');
  await db.exec(`INSERT INTO self_attendance_week_off_adjustments(self_attendance_id,requested_by,original_date,replacement_date,reason,status)
    VALUES('${id(2)}','${id(1)}','2026-12-13','2026-12-15','Work','approved')`);
  assert.equal(await selfOff(2, '2026-12-13'), false);
  assert.equal(await selfOff(2, '2026-12-15'), true);
  await db.exec(`UPDATE self_attendance_week_off SET week_off_days=ARRAY[3],effective_from='2026-12-01' WHERE self_attendance_id='${id(1)}'`);
  assert.equal(await selfOff(1, '2026-12-09'), true);
  assert.equal(await selfOff(1, '2026-12-13'), false);
}));

test('approving a new joiner without choosing days keeps the site week off', () => fixture(async ({ db, selfOff, site }) => {
  const approve = (n, days) => db.query(`INSERT INTO self_attendance_week_off(self_attendance_id,week_off_days,created_by,updated_by) VALUES($1,$2,1,1)
    ON CONFLICT(self_attendance_id) DO UPDATE SET week_off_days=EXCLUDED.week_off_days,effective_from='2026-12-01'`, [id(n), days]);
  await approve(3, []);
  assert.equal(await selfOff(3, '2027-01-03'), false, 'no site setting means no week off, as before');
  await site([0], '2026-12-01');
  await approve(2, []);
  assert.equal(await selfOff(2, '2027-01-03'), true);
  await approve(2, [1]);
  assert.equal(await selfOff(2, '2027-01-04'), true, 'chosen days are still an exception');
  assert.equal(await selfOff(2, '2027-01-03'), false);
  await approve(2, []);
  assert.equal(await selfOff(2, '2027-01-04'), false, 'clearing personal days returns to the site setting');
  assert.equal(await selfOff(2, '2027-01-03'), true);
}));

test('the page lists sites and employees with the week off that applies today', () => fixture(async ({ call, site }) => {
  await site([0], '2026-01-01');
  await site([3], '2026-01-01', { employee_kind: 'regular', employee_id: 2 });
  const sites = await call('GET', '/');
  assert.deepEqual(sites.data.map(s => [s.name, s.week_off_days, s.effective_from]), [['HMS', [0], '2026-01-01']]);
  const people = await call('GET', '/10/employees');
  assert.deepEqual(people.data.map(p => [p.name, p.kind, p.week_off_days]),
    [['Asha', 'self', [0]], ['Ramesh', 'regular', [0]], ['Sita', 'regular', [3]], ['Vijay', 'self', [0]]]);
}));

test('access, site scope and input are checked and a refused save stores nothing', () => fixture(async ({ db, call, site, allowed }) => {
  const other = { site_id: 20, week_off_days: [0], effective_from: '2026-12-01' };
  assert.equal((await call('POST', '/', other)).code, 403);
  assert.equal((await call('GET', '/20/employees')).code, 403);
  assert.deepEqual((await call('GET', '/')).data.map(s => s.name), ['HMS']);
  assert.deepEqual((await call('GET', '/', {}, { sites: [] })).data, []);
  assert.equal((await call('GET', '/', {}, { role: 'supervisor' })).code, 403);
  assert.equal((await site([0], '2026-12-01', { employee_kind: 'regular', employee_id: 3 })).code, 404, 'employee of another site');
  assert.equal((await site([0], '2026-12-01', { employee_kind: 'self', employee_id: 'nope' })).code, 404);
  assert.equal((await site([0], '2026-12-01', { employee_id: 1 })).code, 400, 'an employee without a type must not become a site rule');
  for (const [days, from] of [[[7], '2026-12-01'], ['0', '2026-12-01'], [[1.5], '2026-12-01'], [undefined, '2026-12-01'], [[0], '2026-02-30'], [[0], undefined]])
    assert.equal((await site(days, from)).code, 400, JSON.stringify([days, from]));
  allowed.write = false;
  assert.equal((await site([0], '2026-12-01')).code, 403);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM week_off_rules')).rows[0].n, 0);
  allowed.write = true;
  assert.equal((await call('POST', '/', other, { sites: null })).code, 200);
}));

test('the attendance report gets regular week-off days without changing records', () => fixture(async ({ pool, site }) => {
  await site([0], '2026-12-01');
  const record = { employee_kind: 'regular', source_employee_id: '1', emp_id: '1', date: '2026-12-07', punch_in: '09:00' };
  const result = await enrichCombinedAttendanceResult(pool, {
    employees: [{ employee_kind: 'regular', source_employee_id: '1' }, { employee_kind: 'regular', source_employee_id: '3' }],
    records: [record],
  }, { start: '2026-12-05', end: '2026-12-08' });
  assert.deepEqual(result.employees[0].calendar_days, { '2026-12-06': { is_weekly_off: true, holiday_name: '' } });
  assert.equal(result.employees[1].calendar_days, undefined);
  assert.deepEqual(result.records, [record]);
}));

test('merging duplicates keeps the main account week off, not the removed one', () => fixture(async ({ db, pool, site }) => {
  await db.exec('CREATE TABLE workforce_review_issues(employee_kind TEXT,employee_id TEXT,updated_at TIMESTAMPTZ)');
  await site([2], '2026-12-01', { employee_kind: 'regular', employee_id: 1 });
  await site([4], '2026-12-01', { employee_kind: 'regular', employee_id: 2 });
  await site([2], '2026-12-01', { employee_kind: 'self', employee_id: id(1) });
  await site([4], '2026-12-01', { employee_kind: 'self', employee_id: id(2) });
  for (const [kind, targetId, sourceIds] of [['regular', '1', ['2']], ['self_attendance', id(1), [id(2)]]]) {
    const links = await references(db, kind);
    assert.ok(links.some(link => link.table === 'week_off_rules'), 'the merge sees the new table');
    await moveReferences(db, { kind, targetId, sourceIds, links });
  }
  const { rows } = await db.query('SELECT emp_id, self_attendance_id, week_off_days FROM week_off_rules ORDER BY id');
  assert.deepEqual(rows, [
    { emp_id: 1, self_attendance_id: null, week_off_days: [2] },
    { emp_id: null, self_attendance_id: id(1), week_off_days: [2] },
  ]);
}));
