const LEAVE_TYPES = ['CASUAL', 'MEDICAL', 'PAID'];
const PERIODS = [
  { key: 'monthly', label: 'Monthly' },
  { key: 'quarterly', label: 'Quarterly' },
  { key: 'half_yearly', label: 'Half-yearly' },
  { key: 'yearly', label: 'Yearly' },
];

const QUOTA_COLUMNS = LEAVE_TYPES.flatMap((leaveType) =>
  PERIODS.map((period) => ({
    leave_type: leaveType,
    period: period.key,
    header: `${leaveType} ${period.label}`,
  }))
);

const CONTEXT_HEADERS = [
  'Employee ID',
  'Employee Code',
  'Employee Name',
  'City ID',
  'City Name',
  'Site ID',
  'Site Name',
  'Attendance Access',
];

const LEGACY_CONTEXT_HEADERS = CONTEXT_HEADERS.slice(0, 7);

const HEADERS = [...CONTEXT_HEADERS, ...QUOTA_COLUMNS.map((col) => col.header)];
const LEGACY_HEADERS = [...LEGACY_CONTEXT_HEADERS, ...QUOTA_COLUMNS.map((col) => col.header)];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_QUOTA = 2147483647;

const fail = (message, status = 400, errors) => {
  throw Object.assign(new Error(message), { status, errors });
};

function plainCell(cell) {
  if (
    cell?.value &&
    typeof cell.value === 'object' &&
    ('formula' in cell.value || 'sharedFormula' in cell.value)
  ) {
    fail('Use plain values, not formulas.');
  }
  if (typeof cell?.value === 'number') return cell.value;
  return String(cell?.text ?? '').trim();
}

function parseOptionalIntId(raw, label) {
  if (raw === '' || raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) < 1) {
    fail(`Invalid ${label}.`);
  }
  return Number(text);
}

function parseQuotaCell(raw, headerLabel) {
  if (raw === '' || raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0 || raw > MAX_QUOTA) {
      fail(`Invalid quota in "${headerLabel}". Enter a whole number (0 or greater).`);
    }
    return raw;
  }
  const text = String(raw).trim();
  if (!text) return null;
  if (!/^\d+$/.test(text)) {
    fail(`Invalid quota in "${headerLabel}". Enter a non-negative whole number.`);
  }
  const count = Number(text);
  if (!Number.isSafeInteger(count) || count < 0 || count > MAX_QUOTA) {
    fail(`Invalid quota in "${headerLabel}". Enter a whole number up to ${MAX_QUOTA}.`);
  }
  return count;
}

function canonicalAllocations(rows = []) {
  return JSON.stringify(
    rows
      .map(({ leave_type, period, allocated_count }) => ({
        leave_type: String(leave_type).toUpperCase(),
        period: String(period).toLowerCase(),
        allocated_count: Number(allocated_count),
      }))
      .sort((a, b) => (a.leave_type + ':' + a.period).localeCompare(b.leave_type + ':' + b.period))
  );
}

function parseEmployeeRow(row, sheetName, rowNumber, quotaStartCol = CONTEXT_HEADERS.length + 1) {
  const employeeId = String(plainCell(row.getCell(1)) ?? '').trim();
  const code = String(plainCell(row.getCell(2)) ?? '').trim();
  const name = String(plainCell(row.getCell(3)) ?? '').trim();
  const cityId = parseOptionalIntId(plainCell(row.getCell(4)), 'City ID');
  const cityName = String(plainCell(row.getCell(5)) ?? '').trim();
  const siteId = parseOptionalIntId(plainCell(row.getCell(6)), 'Site ID');
  const siteName = String(plainCell(row.getCell(7)) ?? '').trim();

  if (employeeId && !UUID_RE.test(employeeId)) {
    fail('Invalid Employee ID.');
  }
  if (!employeeId && !code) {
    fail('Employee ID or Employee Code is required.');
  }

  const allocations = [];
  for (let i = 0; i < QUOTA_COLUMNS.length; i += 1) {
    const col = QUOTA_COLUMNS[i];
    const parsedCount = parseQuotaCell(plainCell(row.getCell(quotaStartCol + i)), col.header);
    if (parsedCount !== null) {
      allocations.push({
        leave_type: col.leave_type,
        period: col.period,
        allocated_count: parsedCount,
      });
    }
  }

  return {
    sheet: sheetName,
    row: rowNumber,
    employee_id: employeeId,
    code,
    name,
    city_id: cityId,
    city_name: cityName,
    site_id: siteId,
    site_name: siteName,
    allocations,
  };
}

function validateBulkRows(rows, allowedEmployees, existingAllocationsMap) {
  const byId = new Map();
  const byCode = new Map();
  for (const person of allowedEmployees) {
    byId.set(person.id, person);
    const upperCode = String(person.emp_code || '').trim().toUpperCase();
    if (upperCode) {
      byCode.set(upperCode, [...(byCode.get(upperCode) || []), person]);
    }
  }

  const seen = new Set();
  const errors = [];
  const changes = [];

  for (const row of rows) {
    try {
      if (row.error) fail(row.error);

      let person = null;
      if (row.employee_id) {
        person = byId.get(row.employee_id) || null;
        if (!person) {
          fail('Employee is unknown, inactive, or outside your selected scope.');
        }
        if (
          row.code &&
          person.emp_code &&
          row.code.toUpperCase() !== String(person.emp_code).trim().toUpperCase()
        ) {
          fail('Employee Code does not match Employee ID.');
        }
      } else {
        const matches = (byCode.get(row.code.toUpperCase()) || []).filter(
          (candidate) =>
            (!row.city_id || row.city_id === candidate.city_id) &&
            (!row.site_id || row.site_id === candidate.site_id)
        );
        if (matches.length !== 1) {
          fail(
            'Employee Code is unknown, inactive, outside your selected scope, or ambiguous. Use Employee ID or City ID / Site ID.'
          );
        }
        person = matches[0];
      }

      if (row.city_id && row.city_id !== person.city_id) {
        fail('City ID does not match the employee.');
      }
      if (row.site_id && row.site_id !== person.site_id) {
        fail('Site ID does not match the employee.');
      }
      for (const [field, actual] of [
        ['name', person.full_name],
        ['city_name', person.city_name],
        ['site_name', person.site_name],
      ]) {
        if (row[field] && row[field] !== String(actual || '').trim()) {
          fail(`${field.replace('_', ' ')} does not match the employee.`);
        }
      }

      if (seen.has(person.id)) {
        fail('Duplicate employee row; submit each employee only once.');
      }
      seen.add(person.id);

      const oldAllocations = existingAllocationsMap.get(person.id) || [];
      const newAllocations = row.allocations;
      const changed = canonicalAllocations(oldAllocations) !== canonicalAllocations(newAllocations);

      changes.push({
        id: person.id,
        emp_code: person.emp_code || '',
        full_name: person.full_name,
        city_id: person.city_id,
        city_name: person.city_name || '',
        zone_name: person.zone_name || '',
        site_id: person.site_id,
        site_name: person.site_name || '',
        old_allocations: oldAllocations,
        new_allocations: newAllocations,
        changed,
      });
    } catch (err) {
      errors.push({
        sheet: row.sheet,
        row: row.row,
        employee_code: row.code || row.employee_id || '-',
        message: err.message,
      });
    }
  }

  if (errors.length) {
    fail(
      'Import rejected. Correct all listed rows; no leave allocations were changed.',
      400,
      errors
    );
  }

  return changes;
}

module.exports = {
  LEAVE_TYPES,
  PERIODS,
  QUOTA_COLUMNS,
  CONTEXT_HEADERS,
  LEGACY_CONTEXT_HEADERS,
  HEADERS,
  LEGACY_HEADERS,
  plainCell,
  parseEmployeeRow,
  canonicalAllocations,
  validateBulkRows,
};
