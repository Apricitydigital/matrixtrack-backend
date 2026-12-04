const router = require('express').Router();
const multer = require('multer');
const ExcelJS = require('exceljs');
const pool = require('../config/db');
const authenticate = require('../middleware/authMiddleware');
const { attachCityScope } = require('../middleware/cityScope');
const { authorize, getPermissionCityFilter } = require('../middleware/permissionMiddleware');
const logger = require('../utils/logger');
const {
  QUOTA_COLUMNS,
  CONTEXT_HEADERS,
  LEGACY_CONTEXT_HEADERS,
  HEADERS,
  LEGACY_HEADERS,
  parseEmployeeRow,
  canonicalAllocations,
  validateBulkRows,
} = require('../utils/selfAttendanceLeaveAllocationBulk');

const MODULE_NAME = 'self-attendance-leave-allocation-bulk';
const IGNORED_SHEETS = new Set(['instructions', 'city & site reference']);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
});

const fail = (message, status = 400, errors) => {
  throw Object.assign(new Error(message), { status, errors });
};

const wrap = (handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (error) {
    if (!error.status) logger.error('[LeaveAllocationsBulk]', error);
    res.status(error.status || 500).json({
      success: false,
      message: error.status ? error.message : 'Unable to process bulk leave allocations.',
      errors: error.errors,
    });
  }
};

const userId = (req) => req.user?.user_id || req.user?.id || req.user?.userId;

router.use(authenticate);

// Enforce active admin/super_admin account strictly from DB (supervisors are never allowed).
router.use(async (req, res, next) => {
  try {
    const id = userId(req);
    const { rows } = await pool.query(
      'SELECT role, email, permissions, is_deleted FROM users WHERE user_id = $1',
      [id]
    );
    const user = rows[0];
    if (
      !user ||
      user.is_deleted === true ||
      !['admin', 'super_admin'].includes(user.role) ||
      user.permissions?.is_active === false
    ) {
      return res.status(403).json({ success: false, message: 'Active admin account required.' });
    }
    const ownerEmails = [
      process.env.SUPER_ADMIN_EMAIL || 'mtadmin@apricitydigital.in',
      process.env.SUPER_ADMIN_DB_EMAIL || 'admin@gmail.com',
    ].map((e) => e.trim().toLowerCase());
    const isOwner =
      user.role === 'super_admin' ||
      ownerEmails.includes(String(user.email || '').trim().toLowerCase());
    req.user = {
      ...req.user,
      role: user.role === 'super_admin' ? 'admin' : user.role,
      permissions: isOwner ? { ...user.permissions, role_type: 'super_admin' } : user.permissions,
    };
    next();
  } catch (error) {
    logger.error('[LeaveAllocationsBulk] account check failed:', error);
    res.status(500).json({ success: false, message: 'Unable to validate admin access.' });
  }
});

router.use(attachCityScope);

const permit = (action) => (req, res, next) => {
  req.bulkAllocationAction = action;
  if (req.user.permissions?.role_type === 'super_admin') return next();
  return authorize(MODULE_NAME, action)(req, res, next);
};

const scope = (req) =>
  getPermissionCityFilter(req, MODULE_NAME, req.bulkAllocationAction || 'view');

function parseLocationFilters(req) {
  const parseId = (value, label) => {
    if (value === undefined || value === '') return null;
    if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
      fail(`Invalid ${label} filter.`);
    }
    return Number(value);
  };
  const cityId = parseId(req.query.city_id, 'city');
  const zoneId = parseId(req.query.zone_id, 'zone');
  const siteId = parseId(req.query.site_id, 'site');
  const cities = scope(req);
  if (cityId && cities !== null && !cities.includes(cityId)) {
    fail('City is outside your assigned access.', 403);
  }
  return { cityId, zoneId, siteId, cities };
}

async function fetchScopedEmployees(req, client = pool, lock = false) {
  const { cityId, zoneId, siteId, cities } = parseLocationFilters(req);
  const { rows } = await client.query(
    `SELECT p.id, p.full_name, p.emp_code, p.is_active,
       COALESCE(p.city_id, z.city_id) AS city_id, c.city_name,
       z.zone_id, z.zone_name,
       w.ward_id AS site_id, w.ward_name AS site_name
     FROM self_attendance_employees p
     LEFT JOIN wards w ON w.ward_id = p.kothi_id
     LEFT JOIN zones z ON z.zone_id = COALESCE(w.zone_id, (SELECT zone_id FROM sectors WHERE sector_id = w.sector_id))
     LEFT JOIN cities c ON c.city_id = COALESCE(p.city_id, z.city_id)
     WHERE p.is_active = TRUE
       AND ($1::int[] IS NULL OR COALESCE(p.city_id, z.city_id) = ANY($1))
       AND ($2::int IS NULL OR COALESCE(p.city_id, z.city_id) = $2)
       AND ($3::int IS NULL OR z.zone_id = $3)
       AND ($4::int IS NULL OR w.ward_id = $4)
     ORDER BY COALESCE(w.ward_name, 'Unassigned'), p.full_name, p.id
     ${lock ? 'FOR UPDATE OF p' : ''}`,
    [cities, cityId, zoneId, siteId]
  );

  const allocRows = rows.length
    ? (
        await client.query(
          `SELECT self_attendance_id, leave_type, period, allocated_count
           FROM self_attendance_leave_allocations
           WHERE self_attendance_id = ANY($1::uuid[])
           ORDER BY leave_type, period`,
          [rows.map((r) => r.id)]
        )
      ).rows
    : [];

  const allocationsMap = new Map();
  for (const row of allocRows) {
    if (!allocationsMap.has(row.self_attendance_id)) {
      allocationsMap.set(row.self_attendance_id, []);
    }
    allocationsMap.get(row.self_attendance_id).push({
      leave_type: row.leave_type,
      period: row.period,
      allocated_count: row.allocated_count,
    });
  }

  const hasBlocksTable = (
    await client.query("SELECT to_regclass('self_attendance_records_blocks') IS NOT NULL AS ready")
  ).rows[0]?.ready;
  let blockedIds = new Set();
  if (hasBlocksTable && rows.length) {
    const blockRows = (
      await client.query(
        `SELECT self_attendance_id
         FROM self_attendance_records_blocks
         WHERE self_attendance_id = ANY($1::uuid[])
           AND is_blocked = TRUE`,
        [rows.map((r) => r.id)]
      )
    ).rows;
    blockedIds = new Set(blockRows.map((b) => String(b.self_attendance_id)));
  }

  const enrichedRows = rows
    .map((r) => ({ ...r, is_attendance_blocked: blockedIds.has(String(r.id)) }))
    .sort(
      (a, b) =>
        Number(a.is_attendance_blocked) - Number(b.is_attendance_blocked) ||
        String(a.site_name || 'Unassigned').localeCompare(String(b.site_name || 'Unassigned')) ||
        String(a.full_name || '').localeCompare(String(b.full_name || '')) ||
        String(a.id).localeCompare(String(b.id))
    );

  return { employees: enrichedRows, allocationsMap };
}

function buildWorksheet(workbook, sheetName, employees, allocationsMap) {
  const sheet = workbook.addWorksheet(sheetName);
  const widths = [38, 18, 28, 10, 22, 10, 28, 18, ...QUOTA_COLUMNS.map(() => 18)];
  sheet.columns = HEADERS.map((header, index) => ({ header, width: widths[index] }));

  const allowed = employees.filter((p) => !p.is_attendance_blocked);
  const blocked = employees.filter((p) => p.is_attendance_blocked);

  const appendEmployeeRow = (person) => {
    const existing = new Map(
      (allocationsMap.get(person.id) || []).map((a) => [
        `${a.leave_type}:${a.period}`,
        a.allocated_count,
      ])
    );
    const quotaValues = QUOTA_COLUMNS.map((col) => {
      const key = `${col.leave_type}:${col.period}`;
      return existing.has(key) ? existing.get(key) : '';
    });
    const excelRow = sheet.addRow([
      person.id,
      String(person.emp_code || ''),
      person.full_name,
      person.city_id || '',
      person.city_name || '',
      person.site_id || '',
      person.site_name || '',
      person.is_attendance_blocked ? 'Blocked' : 'Allowed',
      ...quotaValues,
    ]);
    if (person.is_attendance_blocked) {
      excelRow.eachCell({ includeEmpty: true }, (cell) => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
        cell.font = { color: { argb: 'FFB91C1C' }, bold: true };
      });
    }
  };

  allowed.forEach(appendEmployeeRow);
  if (blocked.length) {
    const bannerRow = sheet.addRow([`Blocked Employees (${blocked.length})`]);
    sheet.mergeCells(bannerRow.number, 1, bannerRow.number, HEADERS.length);
    bannerRow.eachCell({ includeEmpty: true }, (cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFECACA' } };
      cell.font = { color: { argb: 'FF991B1B' }, bold: true };
    });
    blocked.forEach(appendEmployeeRow);
  }

  sheet.getColumn(1).numFmt = '@';
  sheet.getColumn(2).numFmt = '@';
  sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF5B21B6' } };
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  const lastCol = String.fromCharCode(64 + HEADERS.length);
  sheet.autoFilter = { from: 'A1', to: `${lastCol}${Math.max(1, sheet.rowCount)}` };
  return sheet;
}

async function readWorkbook(req) {
  if (!req.file || !/\.xlsx$/i.test(req.file.originalname)) {
    fail('Upload a single .xlsx file (maximum 5 MB).');
  }
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(req.file.buffer);
  } catch (error) {
    fail('Invalid Excel workbook.');
  }

  const sheets = workbook.worksheets.filter(
    (sheet) => !IGNORED_SHEETS.has(sheet.name.trim().toLowerCase())
  );
  if (!sheets.length) fail('Employee sheet missing.');

  const rows = [];
  let total = 0;
  for (const sheet of sheets) {
    total += Math.max(0, sheet.rowCount - 1);
    if (total > 10000) fail('Maximum 10,000 employee rows per upload.');
    const matchesCurrent = HEADERS.every(
      (header, index) => sheet.getRow(1).getCell(index + 1).text.trim() === header
    );
    const matchesLegacy = LEGACY_HEADERS.every(
      (header, index) => sheet.getRow(1).getCell(index + 1).text.trim() === header
    );
    if (!matchesCurrent && !matchesLegacy) {
      fail(`Sheet "${sheet.name}" has invalid headers. Use the downloaded template.`);
    }
    const quotaStartCol = matchesCurrent ? CONTEXT_HEADERS.length + 1 : LEGACY_CONTEXT_HEADERS.length + 1;
    sheet.eachRow((row, rowNumber) => {
      if (
        rowNumber === 1 ||
        !row.values.some((v) => v !== null && v !== undefined && String(v).trim())
      ) {
        return;
      }
      const firstCell = row.getCell(1).text.trim();
      const secondCell = row.getCell(2).text.trim();
      if (/^Blocked Employees\b/i.test(firstCell) && (!secondCell || secondCell === firstCell)) {
        return;
      }
      try {
        rows.push(parseEmployeeRow(row, sheet.name, rowNumber, quotaStartCol));
      } catch (err) {
        rows.push({
          sheet: sheet.name,
          row: rowNumber,
          code: secondCell || firstCell,
          error: err.message,
        });
      }
    });
  }

  if (!rows.length) fail('The workbook contains no employee rows.');
  return rows;
}

router.get(
  '/download',
  permit('view'),
  wrap(async (req, res) => {
    const group = req.query.group_by || 'site';
    if (!['none', 'site'].includes(group)) fail('Invalid download grouping.');

    const { employees, allocationsMap } = await fetchScopedEmployees(req);
    const workbook = new ExcelJS.Workbook();

    if (group === 'none' || !employees.length) {
      buildWorksheet(workbook, 'Leave Allocations', employees, allocationsMap);
    } else {
      const siteGroups = new Map();
      for (const emp of employees) {
        const key = emp.site_id || 0;
        if (!siteGroups.has(key)) siteGroups.set(key, []);
        siteGroups.get(key).push(emp);
      }
      for (const [siteKey, siteEmployees] of siteGroups) {
        const siteLabel = siteEmployees[0].site_name || 'Unassigned';
        const prefix = `S${siteKey} `;
        const sheetName = (
          prefix +
          String(siteLabel)
            .replace(/[\\/*?:\[\]']/g, ' ')
            .slice(0, 31 - prefix.length)
        ).trim();
        buildWorksheet(workbook, sheetName, siteEmployees, allocationsMap);
      }
    }

    const reference = workbook.addWorksheet('City & Site Reference');
    reference.columns = [
      { header: 'City ID', width: 12 },
      { header: 'City Name', width: 25 },
      { header: 'Zone Name', width: 28 },
      { header: 'Site ID', width: 12 },
      { header: 'Site Name', width: 35 },
    ];
    const mappings = [
      ...new Map(
        employees.map((p) => [`${p.city_id || ''}:${p.site_id || ''}`, p])
      ).values(),
    ].sort(
      (a, b) =>
        String(a.city_name || '').localeCompare(String(b.city_name || '')) ||
        String(a.site_name || '').localeCompare(String(b.site_name || ''))
    );
    for (const p of mappings) {
      reference.addRow([
        p.city_id || '',
        p.city_name || '',
        p.zone_name || '',
        p.site_id || '',
        p.site_name || 'Unassigned',
      ]);
    }
    reference.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    reference.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF5B21B6' } };
    reference.views = [{ state: 'frozen', ySplit: 1 }];
    reference.autoFilter = { from: 'A1', to: `E${Math.max(1, mappings.length + 1)}` };

    const info = workbook.addWorksheet('Instructions');
    info.getColumn(1).width = 115;
    [
      'Set leave quotas for active self_attendance employees by site in bulk.',
      'Each quota cell accepts a non-negative whole number (0 or higher). Leave a cell blank to remove or omit that leave type/period quota.',
      'Keep column headers unchanged. Do not use Excel formulas; enter plain whole numbers.',
      'Employee ID uniquely identifies each employee; Employee Code + City ID + Site ID can also be used when Employee ID is blank.',
      'Site-wise downloads put each site on its own sheet (S<id> <Site Name>). All employee sheets in the workbook are imported together.',
      'Remove employee rows you do not wish to modify. Employees omitted from the uploaded workbook remain unchanged.',
      'City & Site Reference lists valid locations for your download scope and is ignored during import.',
      'Week-off days and pending/approved leave request counts are preserved.',
      'Maximum 10,000 rows and 5 MB .xlsx file. Any validation error rejects the entire batch atomically.',
    ].forEach((line) => info.addRow([line]));

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="self-attendance-leave-allocations.xlsx"'
    );
    await workbook.xlsx.write(res);
    res.end();
  })
);

router.post(
  '/preview',
  permit('write'),
  upload.single('file'),
  wrap(async (req, res) => {
    const rows = await readWorkbook(req);
    const { employees, allocationsMap } = await fetchScopedEmployees(req);
    const changes = validateBulkRows(rows, employees, allocationsMap);
    const updatedCount = changes.filter((c) => c.changed).length;
    res.json({
      success: true,
      data: changes,
      total: changes.length,
      updated: updatedCount,
      unchanged: changes.length - updatedCount,
    });
  })
);

router.post(
  '/import',
  permit('write'),
  upload.single('file'),
  wrap(async (req, res) => {
    const actor = userId(req);
    const rows = await readWorkbook(req);
    let client;
    try {
      client = await pool.connect();
      await client.query('BEGIN');

      const { employees, allocationsMap } = await fetchScopedEmployees(req, client, true);
      const changes = validateBulkRows(rows, employees, allocationsMap);
      const changedEmployees = changes.filter((c) => c.changed);

      let actorName = 'Admin';
      let weekOffMap = new Map();
      if (changedEmployees.length) {
        const actorRes = await client.query('SELECT name FROM users WHERE user_id = $1', [actor]);
        actorName = actorRes.rows[0]?.name || 'Admin';

        const weekOffRes = await client.query(
          'SELECT self_attendance_id, week_off_days FROM self_attendance_week_off WHERE self_attendance_id = ANY($1::uuid[])',
          [changedEmployees.map((c) => c.id)]
        );
        weekOffMap = new Map(
          weekOffRes.rows.map((w) => [w.self_attendance_id, w.week_off_days || []])
        );
      }

      for (const change of changedEmployees) {
        const keepKeys = change.new_allocations.map((a) => `${a.leave_type}:${a.period}`);
        await client.query(
          `DELETE FROM self_attendance_leave_allocations
           WHERE self_attendance_id = $1
             AND NOT ((leave_type || ':' || period) = ANY($2::text[]))`,
          [change.id, keepKeys]
        );

        for (const a of change.new_allocations) {
          await client.query(
            `INSERT INTO self_attendance_leave_allocations
               (self_attendance_id, leave_type, period, allocated_count, created_by, updated_by)
             VALUES ($1, $2, $3, $4, $5, $5)
             ON CONFLICT (self_attendance_id, leave_type, period)
             DO UPDATE SET
               allocated_count = EXCLUDED.allocated_count,
               updated_by = EXCLUDED.updated_by,
               updated_at = NOW()
             WHERE self_attendance_leave_allocations.allocated_count IS DISTINCT FROM EXCLUDED.allocated_count`,
            [change.id, a.leave_type, a.period, a.allocated_count, actor]
          );
        }

        const finalRows = (
          await client.query(
            `SELECT leave_type, period, allocated_count
             FROM self_attendance_leave_allocations
             WHERE self_attendance_id = $1
             ORDER BY leave_type, period`,
            [change.id]
          )
        ).rows;

        if (canonicalAllocations(change.old_allocations) !== canonicalAllocations(finalRows)) {
          const weekOffDays = weekOffMap.get(change.id) || [];
          await client.query(
            `INSERT INTO self_attendance_leave_allocation_logs
               (self_attendance_id, actor_user_id, actor_name, change_summary, old_values, new_values)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              change.id,
              actor,
              actorName,
              `Leave allocations bulk updated (site-wise) by ${actorName}`,
              JSON.stringify({ allocations: change.old_allocations, week_off_days: weekOffDays }),
              JSON.stringify({ allocations: finalRows, week_off_days: weekOffDays }),
            ]
          );
        }
      }

      await client.query('COMMIT');
      res.json({
        success: true,
        updated: changedEmployees.length,
        unchanged: changes.length - changedEmployees.length,
        message: `${changedEmployees.length} employee leave allocation(s) updated.`,
      });
    } catch (error) {
      if (client) await client.query('ROLLBACK');
      throw error;
    } finally {
      client?.release();
    }
  })
);

router.use((error, req, res, next) => {
  logger.error('[LeaveAllocationsBulk] upload error:', error);
  res.status(error instanceof multer.MulterError ? 400 : 500).json({
    success: false,
    message:
      error instanceof multer.MulterError
        ? 'Upload a single .xlsx file smaller than 5 MB.'
        : 'Unable to process the workbook.',
  });
});

module.exports = router;
