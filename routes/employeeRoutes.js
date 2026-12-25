const express = require("express");
const router = express.Router();
const pool = require("../config/db");
const multer = require("multer");
const multerS3 = require("multer-s3");
const path = require("path");
const fs = require("fs");
const { s3 } = require("../config/awsConfig");

const bucketName = process.env.AWS_S3_BUCKET || process.env.S3_BUCKET_NAME;

const uploadAadhar = multer({
  storage: multerS3({
    s3,
    bucket: bucketName,
    key: (req, file, cb) => {
      const ext = path.extname(file.originalname);
      cb(null, `aadhar/${req.params.id}_${Date.now()}${ext}`);
    },
  }),
  limits: { fileSize: 15 * 1024 * 1024 } // 15MB limit
});
const { buildPublicFaceUrl } = require("../utils/faceImage");
const { isBackblazeUrl } = require("../utils/backblaze");
const authenticate = require("../middleware/authMiddleware");
const { attachCityScope, requireCityScope, buildCityFilterClause } = require("../middleware/cityScope");
const { attachKothiScope, buildKothiFilterClause } = require("../middleware/kothiScope");
const { authorize } = require('../middleware/permissionMiddleware');
const bulkImport = require('../controllers/employeeBulkImportController');
const { saveEmployeeUan } = require('../controllers/employeeUanController');
const {standaloneSelfAttendance}=require('../utils/employeeMasterDirectory');
const importAccess = [authenticate, authorize('employees','write'), attachCityScope, attachKothiScope];
router.get('/import/options', ...importAccess, bulkImport.getOptions);
router.post('/import', ...importAccess, bulkImport.importEmployees);
router.put('/:id(\\d+)/uan', ...importAccess, saveEmployeeUan);

const resolveFaceImageUrl = (faceEmbedding, empId) => {
  if (!faceEmbedding) {
    return null;
  }

  const publicUrl = buildPublicFaceUrl(faceEmbedding);
  if (publicUrl) {
    return publicUrl;
  }

  if (isBackblazeUrl(faceEmbedding) && empId !== undefined && empId !== null) {
    return `app/attendance/employee/faceRoutes/image/${empId}`;
  }

  if (typeof faceEmbedding === "string") {
    return faceEmbedding;
  }

  return null;
};

const formatEmployeeRow = (row = {}) => {
  const faceImageUrl = resolveFaceImageUrl(row.face_embedding, row.emp_id);
  const faceRegistered = Boolean(row.face_embedding);
  const isSelfAttendance = Boolean(row.is_self_attendance || row.self_attendance_enabled);

  return {
    ...row,
    face_registered: faceRegistered,
    faceRegistered,
    face_image_url: faceImageUrl,
    faceImageUrl,
    aadhar_no: row.aadhar_no,
    aadhar_url: row.aadhar_url,
    is_self_attendance: isSelfAttendance,
    isSelfAttendance,
    employee_type: isSelfAttendance ? "Self Attendance" : "Regular"
  };
};

const parseId = (id) => {
  if (id === undefined || id === null) return null;
  if (typeof id === "string" && id.trim() === "") return null;
  const parsed = parseInt(id, 10);
  return isNaN(parsed) ? null : parsed;
};

// 🟢 Fetch all employees with city, zone, ward, department, and designation
router.get(
  "/",
  authenticate,
  attachKothiScope,
  attachCityScope,
  requireCityScope(),
  async (req, res) => {
    try {
      const scope = req.cityScope || { all: false, ids: [] };
      const kothiScope = req.kothiScope || { all: true, ids: [] };

      const cityFilter = buildCityFilterClause(scope, "c", []);
      const kothiFilter = buildKothiFilterClause(kothiScope, "w", cityFilter.params);

      const result = await pool.query(
        `SELECT 
        e.emp_id, e.ward_id,
        e.name, 
        e.emp_code, 
        e.phone, COALESCE((to_jsonb(e)->>'no_personal_phone')::boolean,FALSE) AS no_personal_phone,
        c.city_name AS city, 
        z.zone_name AS zone, 
        w.ward_name AS ward, 
        d.department_name AS department, 
        ds.designation_name AS designation,
        e.face_embedding,
        e.aadhar_no,
        e.uan,
        e.aadhar_url,
        COALESCE(e.self_attendance_enabled, false) AS self_attendance_enabled,
        (
          COALESCE(e.self_attendance_enabled, false) = true OR
          EXISTS (SELECT 1 FROM self_attendance_employees pe WHERE pe.emp_code = e.emp_code OR pe.mobile = e.phone) OR
          EXISTS (SELECT 1 FROM self_punch_requests spr WHERE (spr.emp_code = e.emp_code OR spr.mobile = e.phone) AND spr.status = 'approved')
        ) AS is_self_attendance
      FROM employee e
      LEFT JOIN wards w ON e.ward_id = w.ward_id
      LEFT JOIN zones z ON w.zone_id = z.zone_id
      LEFT JOIN cities c ON z.city_id = c.city_id
      LEFT JOIN designation ds ON e.designation_id = ds.designation_id
      LEFT JOIN department d ON ds.department_id = d.department_id
      ${cityFilter.clause} ${kothiFilter.clause};`,
        kothiFilter.params
      );
      // Opt-in keeps numeric IDs and response behavior unchanged for other clients.
      const standalone=req.query.include_self_attendance==='true' ? await standaloneSelfAttendance(pool,scope,kothiScope,result.rows) : [];
      res.json([...result.rows.map(formatEmployeeRow),...standalone]);
    } catch (error) {
      console.error("Error fetching employees:", error);
      res.status(500).json({ error: "Database error" });
    }
  });

// 🟢 Insert a new employee (strict insert, prevents silent overwrites)
router.post("/", async (req, res) => {
  const { name, emp_code, phone, ward_id, designation_id } = req.body;

  if (!emp_code) {
    return res.status(400).json({ error: "emp_code is required" });
  }

  const insertEmployeeQuery = `
    INSERT INTO employee (emp_code, name, phone, ward_id, designation_id, aadhar_no,no_personal_phone)
    VALUES ($1, $2, $3, $4, $5, $6,$7)
    RETURNING *;
  `;

  try {
    const result = await pool.query(insertEmployeeQuery, [
      emp_code,
      name,
      req.body.no_personal_phone===true ? null : phone,
      parseId(ward_id),
      parseId(designation_id),
      req.body.aadhar_no || null,
      req.body.no_personal_phone===true
    ]);
    return res.status(201).json(result.rows[0]);
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({
        message: `Employee with emp_code ${emp_code} already exists`,
        emp_code,
      });
    }
    console.error("Error inserting employee:", error);
    return res.status(500).json({ message: "Internal error" });
  }
});

// 🟢 Update an existing employee and return updated details
router.put("/:id", async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const { id } = req.params;
    const { name, emp_code, phone, ward_id, designation_id } = req.body;
    const previous = (await client.query('SELECT * FROM employee WHERE emp_id = $1 FOR UPDATE', [id])).rows[0];
    if (!previous) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Employee not found' });
    }

    if (name !== previous.name) {
      // Shared legacy codes (for example MP09) are not a person identifier.
      // Match the original code, physical site and phone before syncing a name.
      const profiles = (await client.query(`SELECT id, request_id, kothi_id, mobile, full_name
        FROM self_attendance_employees
        WHERE emp_code = $1 AND is_active = true ORDER BY id FOR UPDATE`, [previous.emp_code])).rows;
      const matches = profiles.filter(profile =>
        Number(profile.kothi_id) === Number(previous.ward_id) &&
        (previous.phone
          ? String(profile.mobile || '').trim() === String(previous.phone).trim()
          : String(profile.full_name || '').trim() === String(previous.name).trim()));
      if (matches.length > 1 || (!matches.length && profiles.length && previous.self_attendance_enabled)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Self Attendance identity is ambiguous. Correct the employee code and site mapping before changing the name.' });
      }
      if (matches.length === 1) {
        const profile = matches[0];
        await client.query('UPDATE self_punch_requests SET full_name = $1, updated_at = NOW() WHERE id = $2', [name, profile.request_id || profile.id]);
        await client.query('UPDATE self_attendance_employees SET full_name = $1 WHERE id = $2', [name, profile.id]);
      }
    }

    const result = await client.query(
      `UPDATE employee 
       SET name = $1, emp_code = $2, phone = $3, ward_id = $4, designation_id = $5, aadhar_no = $6,
        no_personal_phone=COALESCE($8::boolean,no_personal_phone)
       WHERE emp_id = $7 
       RETURNING *`,
      [name, emp_code, req.body.no_personal_phone===true ? null : phone, parseId(ward_id), parseId(designation_id), req.body.aadhar_no || null, id, typeof req.body.no_personal_phone==='boolean'?req.body.no_personal_phone:null]
    );

    if (result.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: "Employee not found" });
    }

    // Fetch the updated details
    const updatedEmployee = await client.query(
      `SELECT 
          e.emp_id, 
          e.name, 
          e.emp_code, 
          e.phone, 
          c.city_name AS city, 
          z.zone_name AS zone, 
          w.ward_name AS ward, 
          d.department_name AS department, 
          ds.designation_name AS designation,
          e.face_embedding,
          e.aadhar_no,
          e.aadhar_url
       FROM employee e
       LEFT JOIN wards w ON e.ward_id = w.ward_id
       LEFT JOIN zones z ON w.zone_id = z.zone_id
       LEFT JOIN cities c ON z.city_id = c.city_id
       LEFT JOIN designation ds ON e.designation_id = ds.designation_id
       LEFT JOIN department d ON ds.department_id = d.department_id
       WHERE e.emp_id = $1;`,
      [id]
    );

    await client.query('COMMIT');
    res.json(formatEmployeeRow(updatedEmployee.rows[0]));
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error("Error updating employee:", error);
    if (error.code === "23505") {
      return res.status(409).json({
        error: `Employee with emp_code ${req.body.emp_code} already exists`,
      });
    }
    res.status(500).json({ error: "Database error" });
  } finally {
    if (client) client.release();
  }
});

// 🟢 Delete an employee
router.delete("/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query("DELETE FROM employee WHERE emp_id = $1", [
      id,
    ]);

    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Employee not found" });
    }

    res.json({ message: "Employee deleted successfully" });
  } catch (error) {
    console.error("Error deleting employee:", error);
    res.status(500).json({ error: "Database error" });
  }
});

// 🟢 Upload Aadhar Document
router.post("/:id/aadhar", uploadAadhar.single("document"), async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) {
      return res.status(400).json({ error: "Invalid Employee ID" });
    }

    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    console.log(`[Aadhar] Uploading for ID: ${id}, File: ${req.file.location}`);

    // Use URL returned by S3
    const aadharUrl = req.file.location;

    const result = await pool.query(
      "UPDATE employee SET aadhar_url = $1 WHERE emp_id = $2 RETURNING *",
      [aadharUrl, id]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Employee not found in database" });
    }

    res.json({ message: "Aadhar uploaded successfully", aadhar_url: aadharUrl });
  } catch (error) {
    console.error("Error uploading Aadhar:", error);
    res.status(500).json({ error: "Failed to upload Aadhar document" });
  }
});

// 🟢 Proxy/View Aadhar Document
router.get("/:id/aadhar/view", async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query("SELECT aadhar_url FROM employee WHERE emp_id = $1", [id]);

    if (result.rows.length === 0 || !result.rows[0].aadhar_url) {
      return res.status(404).json({ error: "Aadhar document not found" });
    }

    const aadharUrl = result.rows[0].aadhar_url;

    // Case 1: Local URL (from before S3 connection)
    if (aadharUrl.includes("/uploads/aadhar/")) {
      return res.redirect(aadharUrl);
    }

    // Case 2: S3 URL
    if (aadharUrl.includes("amazonaws.com") || !aadharUrl.startsWith("http")) {
      const { GetObjectCommand } = require("@aws-sdk/client-s3");
      const bucketName = process.env.AWS_S3_BUCKET || process.env.S3_BUCKET_NAME;

      let key = "";
      try {
        const urlObj = new URL(aadharUrl);
        key = decodeURIComponent(urlObj.pathname.replace(/^\/+/, ""));
      } catch (e) {
        key = aadharUrl;
      }

      const command = new GetObjectCommand({ Bucket: bucketName, Key: key });
      const response = await s3.send(command);

      // Detect content type from extension if S3 doesn't provide it reliably
      const ext = key.split('.').pop().toLowerCase();
      let contentType = response.ContentType || 'application/octet-stream';
      if (['jpg', 'jpeg'].includes(ext)) contentType = 'image/jpeg';
      else if (ext === 'png') contentType = 'image/png';
      else if (ext === 'pdf') contentType = 'application/pdf';

      const filename = key.split('/').pop();
      const isDownload = req.query.download === '1';

      res.set({
        "Content-Type": contentType,
        "Content-Disposition": isDownload ? `attachment; filename="${filename}"` : "inline",
        "Cache-Control": "no-store",
      });

      response.Body.pipe(res);
    } else {
      res.redirect(aadharUrl);
    }
  } catch (error) {
    console.error("Error viewing Aadhar:", error);
    res.status(500).json({ error: "Unable to load Aadhar document" });
  }
});

module.exports = router;
