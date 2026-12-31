const router = require('express').Router();
const pool = require('../config/db');
const auth = require('../middleware/selfAttendanceAuth');
const { ensurePunchCutoffSchema, capabilities } = require('../utils/selfAttendancePunchCutoff');
const { ensureSelfAttendanceLeaveSchema } = require('../utils/selfAttendanceLeaveSchema');
const { attendanceBlockSql } = require('../utils/attendanceBlockReporting');
const { ensureAttendanceBlockSchema } = require('../utils/selfAttendanceRecordsBlock');
const { todayIST } = require('../utils/selfAttendanceWeeklyOff');
const wrap = handler => async (req, res) => {
  try { await handler(req, res); }
  catch (error) {
    console.error('[TeamAttendance]', error);
    res.status(500).json({ success: false, message: 'Unable to load team attendance.' });
  }
};
router.use(auth);
router.use(async (req, res, next) => {
  try {
    await ensurePunchCutoffSchema();
    await ensureSelfAttendanceLeaveSchema();
    await ensureAttendanceBlockSchema();
    const access = await capabilities(pool, req.self_attendance.self_attendance_id);
    if (!access.can_view) return res.status(403).json({ success: false, message: 'Assigned team designation required.' });
    next();
  } catch (error) {
    console.error('[TeamAttendance access]', error);
    res.status(500).json({ success: false, message: 'Unable to validate attendance access.' });
  }
});
router.get('/sites', wrap(async (req, res) => {
  const { rows } = await pool.query(`SELECT DISTINCT w.ward_id AS id,w.ward_name AS name,
      z.zone_id,z.zone_name,c.city_id,c.city_name
    FROM self_attendance_site_access s JOIN wards w ON w.ward_id=s.kothi_id
    LEFT JOIN zones z ON z.zone_id=COALESCE(w.zone_id,(SELECT sec.zone_id FROM sectors sec WHERE sec.sector_id=w.sector_id))
    LEFT JOIN cities c ON c.city_id=z.city_id
    WHERE s.self_attendance_id=$1 ORDER BY c.city_name,z.zone_name,w.ward_name,w.ward_id`, [req.self_attendance.self_attendance_id]);
  res.json({ success: true, data: rows });
}));

router.get('/missed-punch-outs/filters', wrap(async (req, res) => {
  const actor=req.self_attendance.self_attendance_id;
  const [zones,sites]=await Promise.all([
    pool.query(`SELECT DISTINCT z.zone_id AS id,z.zone_name AS name FROM self_attendance_site_access s
      JOIN wards w ON w.ward_id=s.kothi_id
      JOIN zones z ON z.zone_id=COALESCE(w.zone_id,(SELECT sec.zone_id FROM sectors sec WHERE sec.sector_id=w.sector_id))
      WHERE s.self_attendance_id=$1 ORDER BY z.zone_name,z.zone_id`,[actor]),
    pool.query(`SELECT DISTINCT w.ward_id AS id,w.ward_name AS name,
      COALESCE(w.zone_id,(SELECT sec.zone_id FROM sectors sec WHERE sec.sector_id=w.sector_id)) AS zone_id
      FROM self_attendance_site_access s JOIN wards w ON w.ward_id=s.kothi_id
      WHERE s.self_attendance_id=$1 ORDER BY w.ward_name,w.ward_id`,[actor]),
  ]);
  res.json({success:true,data:{zones:zones.rows,sites:sites.rows}});
}));

router.get('/missed-punch-outs', wrap(async (req, res) => {
  const actor = req.self_attendance.self_attendance_id;
  const access = await capabilities(pool, actor);
  if (!access.can_view) return res.status(403).json({ success: false, message: 'Assigned team designation required.' });
  const { start_date: startDate, end_date: endDate }=req.query;
  const today=todayIST();
  const yesterday=new Date(`${today}T00:00:00Z`);
  yesterday.setUTCDate(yesterday.getUTCDate()-1);
  const latestDate=yesterday.toISOString().slice(0,10);
  const start=String(startDate||latestDate),end=String(endDate||latestDate);
  const startAt=new Date(`${start}T00:00:00Z`),endAt=new Date(`${end}T00:00:00Z`);
  const validDate=(value,date)=>/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===value;
  if(!validDate(start,startAt)||!validDate(end,endAt)||start>end||end>latestDate||(endAt-startAt)/86400000>365){
    return res.status(400).json({success:false,message:'Choose a valid date range within the last 366 days, ending no later than yesterday.'});
  }
  const zoneId=String(req.query.zone_id||''),siteId=String(req.query.site_id||''),search=String(req.query.search||'').trim();
  const validId=value=>!value||(/^\d+$/.test(value)&&Number.isSafeInteger(Number(value))&&Number(value)>0&&Number(value)<=2147483647);
  if(!validId(zoneId)||!validId(siteId)||search.length>100)return res.status(400).json({success:false,message:'Choose valid zone, ward and search values.'});
  if(siteId){
    const allowed=await pool.query(`SELECT 1 FROM self_attendance_site_access s JOIN wards w ON w.ward_id=s.kothi_id
      WHERE s.self_attendance_id=$1 AND w.ward_id=$2 AND ($3::int IS NULL OR COALESCE(w.zone_id,(SELECT sec.zone_id FROM sectors sec WHERE sec.sector_id=w.sector_id))=$3)`,[actor,siteId,zoneId||null]);
    if(!allowed.rows.length)return res.status(403).json({success:false,message:'Ward is outside your assigned access.'});
  }
  if(zoneId){
    const allowed=await pool.query(`SELECT 1 FROM self_attendance_site_access s JOIN wards w ON w.ward_id=s.kothi_id
      WHERE s.self_attendance_id=$1 AND COALESCE(w.zone_id,(SELECT sec.zone_id FROM sectors sec WHERE sec.sector_id=w.sector_id))=$2 LIMIT 1`,[actor,zoneId]);
    if(!allowed.rows.length)return res.status(403).json({success:false,message:'Zone is outside your assigned access.'});
  }
  await require('../utils/missedPunchOutFollowUp').ensureMissedPunchOutSchema();
  const report=await require('../utils/missedPunchOutFollowUp').getMissedPunchOutReport(pool,actor,start,end,{zoneId:zoneId||null,siteId:siteId||null,search});
  res.json({success:true,...report});
}));

router.get('/photos', wrap(async (req, res) => {
  const { employee_kind: kind, employee_id: employeeId, month } = req.query;
  const validId = kind === 'regular' ? /^[1-9]\d{0,9}$/.test(employeeId) && Number(employeeId) <= 2147483647
    : kind === 'self_attendance' && /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(employeeId);
  if (!validId || !/^(19|20)\d{2}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ success: false, message: 'Choose a valid employee and month.' });
  const data = await require('../utils/teamAttendancePhotos').teamAttendancePhotos(pool, {
    viewer: req.self_attendance.self_attendance_id, kind, employeeId, month, sign: require('../utils/s3SelfPunch').getSignedS3Url,
  });
  res.json({ success: true, data });
}));

router.get('/', wrap(async (req, res) => {
  const employeeType=req.query.employeeType||'all';
  const view=req.query.view||'records';
  if(!['records','employees','suggestions'].includes(view))return res.status(400).json({success:false,message:'Choose a valid attendance view.'});
  if(!['all','regular','self_attendance'].includes(employeeType))return res.status(400).json({success:false,message:'Choose an employee type.'});
  const today = todayIST();
  const month = req.query.month || today.slice(0, 7);
  const cityId = String(req.query.city_id || '');
  const zoneId = String(req.query.zone_id || '');
  const site = req.query.site || '';
  const day = req.query.date || '';
  const search = String(req.query.search || '').trim();
  const page = Number(req.query.page || 1);
  const validAreaId=value=>!value||(/^\d+$/.test(value)&&Number.isSafeInteger(Number(value))&&Number(value)>0&&Number(value)<=2147483647);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month < '1900-01' || month > today.slice(0, 7) ||
      !validAreaId(cityId) || !validAreaId(zoneId) || !validAreaId(site) ||
      !Number.isSafeInteger(page) || page < 1 || page > 100000 || search.length > 100 ||
      (day && (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !day.startsWith(month + '-') ||
        !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day))) {
    return res.status(400).json({ success: false, message: 'Choose a valid month, date, site and page.' });
  }
  if (cityId || zoneId || site) {
    const allowed = await pool.query(`SELECT 1 FROM self_attendance_site_access s JOIN wards w ON w.ward_id=s.kothi_id
      LEFT JOIN zones z ON z.zone_id=COALESCE(w.zone_id,(SELECT sec.zone_id FROM sectors sec WHERE sec.sector_id=w.sector_id))
      WHERE s.self_attendance_id=$1 AND ($2::int IS NULL OR z.city_id=$2)
        AND ($3::int IS NULL OR z.zone_id=$3) AND ($4::int IS NULL OR w.ward_id=$4) LIMIT 1`,
      [req.self_attendance.self_attendance_id,cityId||null,zoneId||null,site||null]);
    if (!allowed.rows.length) return res.status(403).json({ success: false, message: 'Selected city, zone or ward is outside your assigned access.' });
  }
  const start = `${month}-01`;
  const params = [req.self_attendance.self_attendance_id,start,site||null,day||null,search,today,(page-1)*50,cityId||null,zoneId||null];
  if(employeeType==='regular'&&view!=='suggestions'){
    const query=require('../utils/regularTeamAttendance').regularTeamAttendanceQuery(params);
    const selected=view==='employees'?require('../utils/teamAttendanceEmployeeSummary').employeeSummaryQuery([query.cte],query.params):query;
    const result=await pool.query(selected.sql,selected.params);
    return res.json({success:true,...result.rows[0],page,page_size:50,month,view});
  }
  // Every employee/date pair is included, so missing punches remain visible.
  // Identity matching by phone/email is deliberately avoided: it could cross site boundaries.
  const cte = `WITH scoped AS (
    SELECT p.* FROM self_attendance_employees p
    WHERE EXISTS(SELECT 1 FROM self_attendance_site_access s WHERE s.self_attendance_id=$1 AND s.kothi_id=p.kothi_id)
      AND ($3::int IS NULL OR p.kothi_id=$3)
      AND ($8::int IS NULL OR EXISTS(SELECT 1 FROM wards area_w JOIN zones area_z ON area_z.zone_id=COALESCE(area_w.zone_id,(SELECT sec.zone_id FROM sectors sec WHERE sec.sector_id=area_w.sector_id)) WHERE area_w.ward_id=p.kothi_id AND area_z.city_id=$8))
      AND ($9::int IS NULL OR EXISTS(SELECT 1 FROM wards area_w JOIN zones area_z ON area_z.zone_id=COALESCE(area_w.zone_id,(SELECT sec.zone_id FROM sectors sec WHERE sec.sector_id=area_w.sector_id)) WHERE area_w.ward_id=p.kothi_id AND area_z.zone_id=$9))
      AND ($5::text='' OR strpos(lower(COALESCE(p.full_name,'') || ' ' || COALESCE(p.emp_code,'')),lower($5))>0)
      AND (p.is_active=TRUE OR EXISTS(SELECT 1 FROM self_attendance_records a WHERE a.self_attendance_id=p.id
        AND a.date >= $2::date AND a.date < $2::date + INTERVAL '1 month'))
  ), records AS (
    SELECT 'self_attendance'::text AS employee_kind,p.id AS employee_id,p.full_name,p.emp_code,${attendanceBlockSql('p.id')} AS is_attendance_blocked,p.kothi_id AS site_id,w.ward_name AS site_name,
      d::date::text AS date,a.punch_in,a.punch_out,a.attempted_punch_in,a.punch_approval_status,
      CASE WHEN a.punch_in IS NOT NULL AND a.punch_out IS NOT NULL
        THEN ROUND((EXTRACT(EPOCH FROM (a.punch_out-a.punch_in))/3600)::numeric,2) END AS hours_worked,
      CASE WHEN a.punch_approval_status='rejected' THEN 'punch-not-accepted'
        WHEN a.punch_approval_status IN ('pending_pm','pending_ho','pending_hod') THEN 'in-consideration'
        WHEN a.punch_in IS NOT NULL THEN CASE WHEN hd.half IS NOT NULL OR a.punch_out IS NOT NULL AND a.punch_out-a.punch_in < INTERVAL '4 hours' THEN 'half-day' ELSE 'present' END
        WHEN EXISTS(SELECT 1 FROM self_attendance_holidays h WHERE h.holiday_date=d::date AND h.city_id=p.city_id
          AND (h.zone_id IS NULL OR h.zone_id=p.zone_id) AND (h.ward_id IS NULL OR h.ward_id=p.ward_id)
          AND (h.kothi_id IS NULL OR h.kothi_id=p.kothi_id)) THEN 'holiday'
        WHEN EXISTS(SELECT 1 FROM self_attendance_leave_requests l WHERE l.self_attendance_id=p.id AND l.requested_date=d::date AND l.status='approved') THEN 'leave-approved'
        WHEN EXISTS(SELECT 1 FROM self_attendance_leave_requests l WHERE l.self_attendance_id=p.id AND l.requested_date=d::date AND l.status='pending') THEN 'leave-pending'
        WHEN EXISTS(SELECT 1 FROM self_attendance_leave_requests l WHERE l.self_attendance_id=p.id AND l.requested_date=d::date AND l.status='rejected') THEN 'leave-rejected'
        WHEN self_attendance_is_week_off(p.id,d::date) THEN 'weekly-off'
        WHEN d::date>$6::date THEN 'upcoming'
        ELSE 'absent' END AS status,
      hd.half AS half_day
    FROM scoped p LEFT JOIN wards w ON w.ward_id=p.kothi_id
    CROSS JOIN generate_series($2::date,($2::date+INTERVAL '1 month - 1 day')::date,INTERVAL '1 day') d
    LEFT JOIN self_attendance_records a ON a.self_attendance_id=p.id AND a.date=d::date
    LEFT JOIN self_attendance_half_days hd ON hd.self_attendance_id=p.id AND hd.requested_date=d::date AND hd.status='approved'
    WHERE ($4::date IS NULL OR d::date=$4::date)
  )`;
  if(view==='suggestions'){
    // Runs on every pause in typing, so it reads only `scoped`: Postgres skips the unused month records.
    const people=[];
    if(employeeType!=='regular')people.push(`${cte} SELECT 'self_attendance' AS employee_kind,id::text AS employee_id,full_name,emp_code,kothi_id AS site_id FROM scoped`);
    if(employeeType!=='self_attendance')people.push(`${require('../utils/regularTeamAttendance').regularTeamAttendanceQuery(params).cte} SELECT 'regular',emp_id::text,name,emp_code,ward_id FROM scoped`);
    const {rows}=await pool.query(`SELECT m.employee_kind,m.employee_id,m.full_name,m.emp_code,w.ward_name AS site_name
      FROM (${people.map(sql=>`(${sql})`).join(' UNION ALL ')}) m(employee_kind,employee_id,full_name,emp_code,site_id) LEFT JOIN wards w ON w.ward_id=m.site_id
      -- First names that start with the text, then later words or codes that do, then any other match.
      ORDER BY CASE strpos(lower(concat(' ',m.full_name,' ',m.emp_code)),' '||lower($5)) WHEN 1 THEN 0 WHEN 0 THEN 2 ELSE 1 END,
        m.full_name,m.employee_kind,m.employee_id LIMIT 8 OFFSET $7`,params);
    return res.json({success:true,data:rows,view});
  }
  if(view==='employees'){
    const ctes=[cte];
    if(employeeType==='all')ctes.push(require('../utils/regularTeamAttendance').regularTeamAttendanceQuery(params).cte);
    const query=require('../utils/teamAttendanceEmployeeSummary').employeeSummaryQuery(ctes,params);
    const result=await pool.query(query.sql,query.params);
    return res.json({success:true,...result.rows[0],page,page_size:50,month,view});
  }
  if(employeeType==='all'){
    const regular=require('../utils/regularTeamAttendance').regularTeamAttendanceQuery(params);
    const query=require('../utils/combinedTeamAttendance').combinedTeamAttendanceQuery(cte,regular.cte,params);
    const result=await pool.query(query.sql,query.params);
    return res.json({success:true,...result.rows[0],page,page_size:50,month});
  }
  const result = await pool.query(`${cte} SELECT
    (SELECT COALESCE(json_agg(r ORDER BY r.is_attendance_blocked,(r.date>$6::text),r.date DESC,r.full_name,r.employee_id),'[]'::json) FROM
      (SELECT * FROM records ORDER BY is_attendance_blocked,(date>$6::text),date DESC,full_name,employee_id LIMIT 50 OFFSET $7) r) AS data,
    (SELECT COUNT(*)::int FROM records) AS total,
    (SELECT COALESCE(json_object_agg(status,n),'{}'::json) FROM
      (SELECT status,COUNT(*)::int AS n FROM records GROUP BY status) s) AS summary`, params);
  res.json({ success: true, ...result.rows[0], page, page_size: 50, month });
}));
module.exports = router;
