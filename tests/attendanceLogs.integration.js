// Fake S3 and a disposable PostgreSQL only: no application environment, bucket or live database.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { PGlite } = require('@electric-sql/pglite');

const asha = '00000000-0000-4000-8000-000000000001';
function load(file, deps, extra = {}) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'),
    { module, console: { log() {}, warn() {}, error() {} }, process: { env: {} }, Buffer, Promise, Date, ...extra, __dirname: path.join(__dirname, '../utils'), require: name => {
      if (!Object.hasOwn(deps, name)) throw Error(`Unexpected module ${name}`);
      return deps[name];
    } });
  return module.exports;
}
const plain = value => JSON.parse(JSON.stringify(value));

function fakeBucket() {
  const files = new Map();
  const sent = [];
  class Command { constructor(input) { this.input = input; } }
  const names = ['PutObjectCommand', 'ListObjectsV2Command', 'GetObjectCommand', 'HeadBucketCommand'];
  const commands = Object.fromEntries(names.map(name => [name, class extends Command { get kind() { return name; } }]));
  const s3 = { send: async command => {
    const { Key, Body, Prefix, ContinuationToken } = command.input;
    sent.push(command.kind);
    if (command.kind === 'PutObjectCommand') files.set(Key, Body);
    if (command.kind === 'GetObjectCommand') return { Body: require('node:stream').Readable.from([Buffer.from(files.get(Key))]) };
    if (command.kind === 'ListObjectsV2Command') {
      const keys = [...files.keys()].filter(key => key.startsWith(Prefix)).sort();
      const start = Number(ContinuationToken || 0);
      return { Contents: keys.slice(start, start + 1000).map(key => ({ Key: key })), IsTruncated: keys.length > start + 1000, NextContinuationToken: String(start + 1000) };
    }
    return {};
  } };
  const logger = load('utils/s3Logger.js',
    { '../config/awsConfig': { s3, ...commands }, '@aws-sdk/client-s3': commands, fs, path, crypto: require('node:crypto') },
    { process: { env: { AWS_ACCESS_KEY: 'x', AWS_SECRET_ACCESS_KEY: 'x', DB_HOST: 'db.test', DB_NAME: 'test' } } });
  return { files, sent, logger };
}

test('attendance logs share the audit bucket but never fill up the Activity Logs folder', async () => {
  const { files, logger } = fakeBucket();
  await logger.uploadAuditLog({ timestamp: '2026-12-29T04:00:00.000Z', actor: { user_id: 7 } });
  await logger.uploadAttendanceLog({ timestamp: '2026-12-29T20:00:00.000Z', attendance: { site_id: 10, emp_code: 'R/1', name: 'Ramesh  Kumar' } });
  const [audit, attendance] = [...files.keys()];
  assert.equal(audit, `audit-logs/db.test/2026-12-29/${Date.parse('2026-12-29T04:00:00.000Z')}-7.json`, 'admin activity keeps its place');
  assert.match(attendance, /^audit-logs\/db\.test\/attendance\/2026-12-30\/\d{13}_10_r-1-ramesh-kumar_[0-9a-f]{8}\.json$/, 'stored under the India day');
  assert.equal((await logger.fetchAuditLogsForDate('2026-12-29')).length, 1);
  assert.equal((await logger.fetchAuditLogsForDate('2026-12-30')).length, 0);
});

test('two punches in the same millisecond are both kept', async () => {
  const { files, logger } = fakeBucket();
  const entry = { timestamp: '2026-12-29T04:00:00.000Z', attendance: { site_id: 10, emp_code: 'R1', name: 'Ramesh' } };
  await Promise.all([logger.uploadAttendanceLog(entry), logger.uploadAttendanceLog(entry)]);
  assert.equal(files.size, 2);
});

test('busy days: newest 200, search by name or code in any language, and only allowed sites', async () => {
  const { sent, logger } = fakeBucket();
  const start = Date.parse('2026-12-29T03:00:00.000Z');
  for (let n = 0; n < 1205; n++)
    await logger.uploadAttendanceLog({ timestamp: new Date(start + n).toISOString(), attendance: { site_id: n === 0 ? 20 : 10, emp_code: `E${n}`, name: n === 1 ? 'रमेश कुमार' : `Person ${n}` } });
  sent.length = 0;
  const all = await logger.fetchAttendanceLogs('2026-12-29');
  assert.equal(all.data.length, 200);
  assert.equal(all.has_more, true);
  assert.equal(all.data[0].attendance.emp_code, 'E1204', 'newest first, past the first 1,000 files');
  assert.equal(sent.filter(kind => kind === 'GetObjectCommand').length, 200, 'only the shown logs are downloaded');
  const codes = async options => (await logger.fetchAttendanceLogs('2026-12-29', options)).data.map(log => log.attendance.emp_code);
  assert.deepEqual(plain(await codes({ search: ' person 7 ' })).slice(-1), ['E7']);
  assert.deepEqual(plain(await codes({ search: 'रमेश' })), ['E1']);
  assert.deepEqual(plain(await codes({ search: '***' })), [], 'a search with nothing to match shows nothing');
  assert.deepEqual(plain(await codes({ siteIds: [20] })), ['E0']);
  assert.deepEqual(plain(await codes({ siteIds: [] })), []);
});

test('one damaged file does not hide the rest of the day', async () => {
  const { files, logger } = fakeBucket();
  for (const code of ['E1', 'E2']) await logger.uploadAttendanceLog({ timestamp: '2026-12-29T04:00:00.000Z', attendance: { site_id: 10, emp_code: code, name: 'Person' } });
  files.set([...files.keys()][0], '{"broken');
  assert.deepEqual(plain((await logger.fetchAttendanceLogs('2026-12-29')).data).map(log => log.attendance.emp_code), ['E2']);
});

test('each log says who, what, when, where and who marked it, without photos or location', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      SET TIME ZONE 'UTC';
      CREATE TABLE users(user_id INT PRIMARY KEY,name TEXT);INSERT INTO users VALUES(1,'Supervisor One');
      CREATE TABLE wards(ward_id INT PRIMARY KEY,ward_name TEXT);INSERT INTO wards VALUES(10,'HMS'),(20,'Depot');
      CREATE TABLE employee(emp_id INT PRIMARY KEY,name TEXT,emp_code TEXT,ward_id INT);INSERT INTO employee VALUES(1,'Ramesh','R1',10);
      CREATE TABLE self_attendance_employees(id UUID PRIMARY KEY,full_name TEXT,emp_code TEXT,kothi_id INT);INSERT INTO self_attendance_employees VALUES('${asha}','Asha','S1',10);
      CREATE TABLE attendance(attendance_id INT PRIMARY KEY,emp_id INT,date DATE,ward_id INT,punch_in_time TIMESTAMP,mid_shift_punch_in_time TIMESTAMPTZ,punch_out_time TIMESTAMP,punch_in_image TEXT,latitude_in FLOAT);
      INSERT INTO attendance VALUES(5,1,'2026-12-29',20,'2026-12-29 09:05:10','2026-12-29T07:30:00Z',NULL,'photo',22.7);
      CREATE TABLE self_attendance_records(id UUID PRIMARY KEY,self_attendance_id UUID,date DATE,punch_in TIMESTAMPTZ,punch_out TIMESTAMPTZ,attempted_punch_in TIMESTAMPTZ);
      INSERT INTO self_attendance_records VALUES('${asha}','${asha}','2026-12-29',NULL,NULL,'2026-12-29T04:50:00Z');`);
    const saved = [];
    let pool = db;
    const { logAttendance } = load('utils/attendanceLogger.js', {
      '../config/db': { query: (...args) => pool.query(...args) }, './s3Logger': { uploadAttendanceLog: async log => { saved.push(plain(log)); } },
    });
    await logAttendance('Punch in', { recordId: 5, by: { userId: 1 } });
    await logAttendance('Late punch-in request', { kind: 'self', recordId: asha, by: { selfId: asha } });
    await logAttendance('Attendance deleted', { personId: 1, date: '2026-12-01', by: { name: 'Partner API' } });
    assert.deepEqual(saved.map(log => log.attendance), [
      { kind: 'regular', person_id: '1', name: 'Ramesh', emp_code: 'R1', site_id: 20, site_name: 'Depot', date: '2026-12-29', punch_in: '2026-12-29 09:05:10', mid_shift_punch_in: '2026-12-29 13:00:00', punch_out: null, late_punch_in: null },
      { kind: 'self', person_id: asha, name: 'Asha', emp_code: 'S1', site_id: 10, site_name: 'HMS', date: '2026-12-29', punch_in: null, mid_shift_punch_in: null, punch_out: null, late_punch_in: '2026-12-29 10:20:00' },
      { kind: 'regular', person_id: '1', name: 'Ramesh', emp_code: 'R1', site_id: 10, site_name: 'HMS', date: '2026-12-01', punch_in: null, mid_shift_punch_in: null, punch_out: null, late_punch_in: null },
    ]);
    assert.deepEqual(saved.map(log => [log.action.description, log.actor.name]),
      [['Punch in', 'Supervisor One'], ['Late punch-in request', 'Asha'], ['Attendance deleted', 'Partner API']]);
    assert.ok(saved.every(log => Date.parse(log.timestamp)));
    pool = { query: async () => { throw Error('database down'); } };
    await logAttendance('Punch in', { recordId: 5 });
    assert.equal(saved.length, 3, 'a log problem never reaches the person punching');
  } finally { await db.close(); }
});

test('the logs page data: permission, admin only, site limits and valid dates', async () => {
  let mayView = true;
  const asked = [];
  const router = load('routes/attendanceLogRoutes.js', {
    express: require('express'),
    '../middleware/authMiddleware': (req, res, next) => next(),
    '../middleware/kothiScope': { attachKothiScope: (req, res, next) => next() },
    '../middleware/permissionMiddleware': { authorize: (module, action) => (req, res, next) => {
      assert.deepEqual([module, action], ['activity-logs', 'view']);
      return mayView ? next() : res.status(403).json({ message: 'Forbidden' });
    } },
    '../utils/selfAttendanceWeeklyOff': require('../utils/selfAttendanceWeeklyOff'),
    '../utils/s3Logger': { fetchAttendanceLogs: async (...args) => { asked.push(plain(args)); return { data: [], has_more: false }; } },
  });
  const get = (query, { sites = [10], role = 'admin' } = {}) => new Promise((resolve, reject) => {
    const req = { method: 'GET', url: '/', query, headers: {}, user: { user_id: 1, role }, kothiScope: { all: sites === null, ids: sites || [] } };
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { resolve({ code: this.statusCode, ...plain(data) }); } };
    router.handle(req, res, error => reject(error || Error('no route')));
  });
  const today = require('../utils/selfAttendanceWeeklyOff').todayIST();
  assert.deepEqual(await get({}), { code: 200, data: [], has_more: false, date: today });
  await get({ date: '2026-12-29', search: 'asha' }, { sites: null });
  assert.deepEqual(asked, [[today, { search: '', siteIds: [10] }], ['2026-12-29', { search: 'asha', siteIds: null }]]);
  for (const date of ['x', '2026-02-30', '../2026-12-29']) assert.equal((await get({ date })).code, 400);
  assert.equal((await get({}, { role: 'supervisor' })).code, 403);
  mayView = false;
  assert.equal((await get({})).code, 403);
  assert.equal(asked.length, 2);
});
