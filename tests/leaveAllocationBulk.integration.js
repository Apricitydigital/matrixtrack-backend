const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { PassThrough } = require('node:stream');
const ExcelJS = require('exceljs');
const multer = require('multer');
const { PGlite } = require('@electric-sql/pglite');
const bulkUtils = require('../utils/selfAttendanceLeaveAllocationBulk');

const emp1 = '00000000-0000-4000-8000-000000000001';
const emp2 = '00000000-0000-4000-8000-000000000002';
const outsideEmp = '00000000-0000-4000-8000-000000000003';

function load(file, deps) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
    module,
    require: (name) => {
      assert.ok(name in deps, `Unexpected dependency ${name}`);
      return deps[name];
    },
    console,
    Map,
    Set,
    Array,
    String,
    Number,
    Object,
    Date,
    Promise,
    Buffer,
    JSON,
    Math,
    process: { env: {} },
  });
  return module.exports;
}

class FixtureWorkbook extends ExcelJS.Workbook {
  addWorksheet(...args) {
    const sheet = super.addWorksheet(...args);
    const addRow = sheet.addRow.bind(sheet);
    sheet.addRow = (values, ...options) =>
      addRow(Array.isArray(values) ? Array.from(values) : values, ...options);
    return sheet;
  }
}

test('leave allocation site-wise bulk upload enforces admin-only RBAC, city/site scope, atomic validation and audit logging', async () => {
  const db = new PGlite();
  const query = async (sql, args) =>
    args?.length ? db.query(sql, args) : (await db.exec(sql)).at(-1) || { rows: [] };
  const pool = { query, connect: async () => ({ query, release() {} }) };

  try {
    await db.exec(`
      CREATE TABLE permissions(id SERIAL PRIMARY KEY, module TEXT, action TEXT);
      CREATE TABLE users(user_id INT PRIMARY KEY, name TEXT, email TEXT, role TEXT, permissions JSONB, is_deleted BOOLEAN DEFAULT FALSE);
      INSERT INTO users VALUES
        (1, 'Owner', 'admin@gmail.com', 'admin', NULL, FALSE),
        (2, 'BulkWriter', 'writer@example.com', 'admin', '{"is_active":true,"modules":{"self_attendance_leave_allocation_bulk":"write"}}', FALSE),
        (3, 'BulkReader', 'reader@example.com', 'admin', '{"is_active":true,"modules":{"self_attendance_leave_allocation_bulk":"view"}}', FALSE),
        (4, 'NoBulkAdmin', 'nobulk@example.com', 'admin', '{"is_active":true,"modules":{"self_attendance_leave_allocation":"write"}}', FALSE),
        (5, 'SupervisorUser', 'sup@example.com', 'supervisor', '{"is_active":true,"modules":{"self_attendance_leave_allocation_bulk":"write"}}', FALSE),
        (6, 'InactiveAdmin', 'inactive@example.com', 'admin', '{"is_active":false,"modules":{"self_attendance_leave_allocation_bulk":"write"}}', FALSE);
      CREATE TABLE cities(city_id INT PRIMARY KEY, city_name TEXT);
      INSERT INTO cities VALUES (1, 'Indore'), (2, 'Bhopal');
      CREATE TABLE zones(zone_id INT PRIMARY KEY, zone_name TEXT, city_id INT);
      INSERT INTO zones VALUES (10, 'Zone 1', 1), (20, 'Zone 2', 2);
      CREATE TABLE sectors(sector_id INT PRIMARY KEY, zone_id INT);
      CREATE TABLE wards(ward_id INT PRIMARY KEY, ward_name TEXT, zone_id INT, sector_id INT);
      INSERT INTO wards VALUES (101, 'Site Alpha', 10, NULL), (102, 'Site Beta', 10, NULL), (201, 'Site Bhopal', 20, NULL);
      CREATE TABLE self_attendance_employees(id UUID PRIMARY KEY, full_name TEXT, emp_code TEXT, is_active BOOLEAN, city_id INT, kothi_id INT);
      INSERT INTO self_attendance_employees VALUES
        ('${emp1}', 'Asha', 'E01', TRUE, 1, 101),
        ('${emp2}', 'Ravi', 'E02', TRUE, 1, 102),
        ('${outsideEmp}', 'Meera', 'E03', TRUE, 2, 201);
      CREATE TABLE self_attendance_leave_allocations(self_attendance_id UUID, leave_type TEXT, period TEXT, allocated_count INT, created_by INT, updated_by INT, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY(self_attendance_id, leave_type, period));
      INSERT INTO self_attendance_leave_allocations(self_attendance_id, leave_type, period, allocated_count, created_by, updated_by)
        VALUES ('${emp1}', 'CASUAL', 'monthly', 2, 1, 1);
      CREATE TABLE self_attendance_week_off(self_attendance_id UUID PRIMARY KEY, week_off_days INT[]);
      INSERT INTO self_attendance_week_off VALUES ('${emp1}', ARRAY[0]);
      CREATE TABLE self_attendance_records_blocks(self_attendance_id UUID PRIMARY KEY, is_blocked BOOLEAN);
      INSERT INTO self_attendance_records_blocks VALUES ('${emp2}', TRUE);
      CREATE TABLE self_attendance_leave_allocation_logs(id SERIAL PRIMARY KEY, self_attendance_id UUID, actor_user_id INT, actor_name TEXT, change_summary TEXT, old_values JSONB, new_values JSONB, created_at TIMESTAMPTZ DEFAULT NOW());
    `);

    const migration = fs.readFileSync(
      path.join(__dirname, '../db/migrations/20261204_leave_allocation_bulk_permissions.sql'),
      'utf8'
    );
    await db.exec(migration);
    await db.exec(migration);
    assert.equal(
      (await db.query("SELECT COUNT(*)::int n FROM permissions WHERE module='self-attendance-leave-allocation-bulk'")).rows[0].n,
      2,
      'bulk permission migration is idempotent'
    );

    const permissionMiddleware = load('middleware/permissionMiddleware.js', {
      '../config/db': pool,
      '../utils/userCityAccess': {
        fetchUserCityAccess: async (u) => (u.user_id === 1 ? { all: true, ids: [] } : { all: false, ids: [1] }),
        invalidateCityAccessCache() {},
      },
    });

    const router = {
      routes: [],
      middleware: [],
      use(...handlers) {
        this.middleware.push(...handlers);
      },
    };
    for (const method of ['get', 'post']) {
      router[method] = (url, ...handlers) => router.routes.push({ method, url, handlers });
    }

    load('routes/selfAttendanceLeaveAllocationBulkRoutes.js', {
      express: { Router: () => router },
      multer,
      exceljs: { Workbook: FixtureWorkbook },
      '../config/db': pool,
      '../middleware/authMiddleware': (req, res, next) => next(),
      '../middleware/cityScope': {
        attachCityScope: (req, res, next) => {
          req.cityScope = req.user.user_id === 1 ? { all: true, ids: [] } : { all: false, ids: [1] };
          next();
        },
      },
      '../middleware/permissionMiddleware': permissionMiddleware,
      '../utils/logger': { error() {} },
      '../utils/selfAttendanceLeaveAllocationBulk': bulkUtils,
    });

    async function run(method, url, actor, options = {}) {
      const req = { user: { user_id: actor }, query: {}, body: {}, headers: {}, ...options };
      let res = {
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
      const chunks = [];
      if (url === '/download') {
        res = new PassThrough();
        res.code = 200;
        res.status = (n) => {
          res.code = n;
          return res;
        };
        res.json = (body) => {
          res.body = body;
          res.end();
          return res;
        };
        res.setHeader = () => {};
        res.on('data', (c) => chunks.push(c));
      }
      const middleware = router.middleware.filter((h) => h.length !== 4);
      const handlers = [
        ...middleware,
        ...router.routes.find((r) => r.method === method && r.url === url).handlers,
      ];
      for (const handler of handlers) {
        let proceed = false;
        await handler(req, res, (err) => {
          if (err) throw err;
          proceed = true;
        });
        if (!proceed) break;
      }
      if (chunks.length) res.buffer = Buffer.concat(chunks);
      return res;
    }

    // Access control checks
    assert.equal((await run('get', '/download', 5)).code, 403, 'supervisor is strictly blocked');
    assert.equal((await run('post', '/preview', 5)).code, 403, 'supervisor cannot preview');
    assert.equal((await run('get', '/download', 4)).code, 403, 'admin without bulk RBAC is blocked');
    assert.equal((await run('get', '/download', 6)).code, 403, 'inactive admin is blocked');
    assert.equal((await run('get', '/download', 3)).code, 200, 'view-only bulk admin can download');
    assert.equal((await run('post', '/preview', 3)).code, 403, 'view-only bulk admin cannot preview');
    assert.equal((await run('post', '/import', 3)).code, 403, 'view-only bulk admin cannot import');
    assert.equal((await run('get', '/download', 2, { query: { city_id: '2' } })).code, 403, 'cannot download outside assigned city');

    // Site-wise Excel download for writer (City 1 has Site 101 and Site 102)
    const downloadRes = await run('get', '/download', 2, { query: { group_by: 'site' } });
    assert.equal(downloadRes.code, 200);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(downloadRes.buffer);
    const employeeSheets = workbook.worksheets.filter(
      (s) => !['Instructions', 'City & Site Reference'].includes(s.name)
    );
    assert.equal(employeeSheets.length, 2, 'creates one worksheet per site in assigned scope');
    assert.ok(employeeSheets.some((s) => s.name.startsWith('S101 ')));
    assert.ok(employeeSheets.some((s) => s.name.startsWith('S102 ')));

    // Edit workbook: update emp1 CASUAL Monthly -> 5 and MEDICAL Yearly -> 8; leave emp2 unchanged
    const sheet101 = employeeSheets.find((s) => s.name.startsWith('S101 '));
    assert.equal(sheet101.getRow(2).getCell(8).value, 'Allowed', 'non-blocked employee shows Allowed');
    assert.equal(sheet101.getRow(2).getCell(9).value, 2, 'pre-fills existing quota');
    sheet101.getRow(2).getCell(9).value = 5; // CASUAL Monthly
    sheet101.getRow(2).getCell(16).value = 8; // MEDICAL Yearly

    // Site 102 has blocked emp2 separated under Blocked Employees banner
    const sheet102 = employeeSheets.find((s) => s.name.startsWith('S102 '));
    assert.equal(sheet102.getRow(2).getCell(1).text, 'Blocked Employees (1)');
    assert.equal(sheet102.getRow(3).getCell(8).value, 'Blocked');
    assert.equal(sheet102.getRow(3).getCell(1).fill?.fgColor?.argb, 'FFFEE2E2');

    const editedBuffer = await workbook.xlsx.writeBuffer();
    const previewRes = await run('post', '/preview', 2, {
      file: { originalname: 'site-wise.xlsx', buffer: editedBuffer },
    });
    assert.equal(previewRes.code, 200);
    assert.equal(previewRes.body.total, 2);
    assert.equal(previewRes.body.updated, 1);
    assert.equal(previewRes.body.unchanged, 1);
    assert.equal(
      (await db.query("SELECT allocated_count FROM self_attendance_leave_allocations WHERE self_attendance_id=$1 AND leave_type='CASUAL'", [emp1])).rows[0].allocated_count,
      2,
      'preview must not modify DB'
    );

    // Invalid row rejects entire batch atomically
    const badWorkbook = new ExcelJS.Workbook();
    await badWorkbook.xlsx.load(editedBuffer);
    const badSheet = badWorkbook.worksheets.find((s) => s.name.startsWith('S102 '));
    badSheet.getRow(3).getCell(9).value = -3;
    const badRes = await run('post', '/import', 2, {
      file: { originalname: 'bad.xlsx', buffer: await badWorkbook.xlsx.writeBuffer() },
    });
    assert.equal(badRes.code, 400);
    assert.equal(badRes.body.errors.length, 1);
    assert.equal(
      (await db.query("SELECT allocated_count FROM self_attendance_leave_allocations WHERE self_attendance_id=$1 AND leave_type='CASUAL'", [emp1])).rows[0].allocated_count,
      2,
      'invalid row rolls back entire batch'
    );

    // Site filter enforcement: uploading multi-site workbook while filtering site_id=101 rejects Site 102 row
    const siteMismatchRes = await run('post', '/preview', 2, {
      query: { site_id: '101' },
      file: { originalname: 'site-wise.xlsx', buffer: editedBuffer },
    });
    assert.equal(siteMismatchRes.code, 400);

    // Valid atomic import
    const importRes = await run('post', '/import', 2, {
      file: { originalname: 'site-wise.xlsx', buffer: editedBuffer },
    });
    assert.equal(importRes.code, 200);
    assert.equal(importRes.body.updated, 1);
    assert.equal(importRes.body.unchanged, 1);

    const saved = (
      await db.query(
        'SELECT leave_type, period, allocated_count FROM self_attendance_leave_allocations WHERE self_attendance_id=$1 ORDER BY leave_type',
        [emp1]
      )
    ).rows;
    assert.deepEqual(saved, [
      { leave_type: 'CASUAL', period: 'monthly', allocated_count: 5 },
      { leave_type: 'MEDICAL', period: 'yearly', allocated_count: 8 },
    ]);

    assert.deepEqual(
      (await db.query('SELECT week_off_days FROM self_attendance_week_off WHERE self_attendance_id=$1', [emp1])).rows[0].week_off_days,
      [0],
      'week_off_days preserved'
    );

    const logs = (
      await db.query('SELECT actor_name, change_summary, old_values, new_values FROM self_attendance_leave_allocation_logs')
    ).rows;
    assert.equal(logs.length, 1, 'logs only changed employees');
    assert.equal(logs[0].actor_name, 'BulkWriter');
    assert.match(logs[0].change_summary, /bulk updated/i);
  } finally {
    await db.close();
  }
});
