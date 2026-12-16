const express = require('express');
const multer = require('multer');
const ExcelJS = require('exceljs');
const pool = require('../config/db');
const authenticate = require('../middleware/authMiddleware');
const selfAttendanceAuth = require('../middleware/selfAttendanceAuth');
const { attachCityScope } = require('../middleware/cityScope');
const { authorize } = require('../middleware/permissionMiddleware');
const { DAYS, DESIGNATIONS, todayIST, parseDay, validateEffectiveDate } = require('../utils/selfAttendanceWeeklyOff');
const {sendPushToSelfAttendances}=require('../utils/selfAttendancePushService');
const pushNotices=async rows=>{if(rows.length)try{await sendPushToSelfAttendances(rows);}catch(e){console.warn('[WeekOff push]',e.message);}};
const admin = express.Router();
const app = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const route = handler => async (req, res, next) => { try { await handler(req, res); } catch (e) { if (!e.status) console.error('[WeeklyOff]', e); res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'Unable to process weekly-off request.', errors: e.errors }); } };
const userId = req => req.user.user_id || req.user.id || req.user.userId;
const scope = req => req.cityScope?.all ? null : Array.from(req.cityScope?.ids || []);
admin.use(authenticate, attachCityScope);
admin.use((req,res,next)=>String(req.user?.role).toLowerCase()==='admin' ? next() : res.status(403).json({success:false,message:'Admin access required.'}));
admin.get('/catalog', authorize('self-attendance-weekly-off', 'view'), route(async (req, res) => {
  const cityIds = scope(req);
  const [people, sites, designations] = await Promise.all([
    pool.query(`SELECT p.id, p.full_name, p.emp_code, p.city_id,
      COALESCE((SELECT json_agg(a.designation_id) FROM self_attendance_designation_assignments a WHERE a.self_attendance_id=p.id), '[]') AS designation_ids,
      COALESCE((SELECT json_agg(a.kothi_id) FROM self_attendance_site_access a WHERE a.self_attendance_id=p.id), '[]') AS site_ids
      FROM self_attendance_employees p WHERE p.is_active = TRUE AND ($1::int[] IS NULL OR p.city_id=ANY($1)) ORDER BY p.full_name`, [cityIds]),
    pool.query(`SELECT w.ward_id AS id, w.ward_name AS name, COALESCE(w.zone_id,s.zone_id) AS zone_id, z.zone_name, z.city_id, c.city_name
      FROM wards w LEFT JOIN sectors s ON s.sector_id=w.sector_id JOIN zones z ON z.zone_id=COALESCE(w.zone_id,s.zone_id)
      JOIN cities c ON c.city_id=z.city_id WHERE ($1::int[] IS NULL OR z.city_id=ANY($1)) ORDER BY c.city_name,z.zone_name,w.ward_name`, [cityIds]),
    pool.query(`SELECT d.designation_id AS id,d.designation_name AS name FROM designation d JOIN department dep ON dep.department_id=d.department_id
      WHERE LOWER(TRIM(dep.department_name))='self attendance' AND d.designation_name=ANY($1::text[]) ORDER BY d.designation_id`, [DESIGNATIONS])
  ]);
  res.json({ success: true, people: people.rows, sites: sites.rows, designations: designations.rows });
}));
admin.put('/assignments/:id', authorize('self-attendance-weekly-off', 'write'), route(async (req, res) => {
  const { designation_ids, site_ids } = req.body;
  if (![designation_ids,site_ids].every(a => Array.isArray(a) && a.every(id => Number.isInteger(id) && id > 0))) fail('Provide valid designation_ids and site_ids arrays.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const person = await client.query(`SELECT id FROM self_attendance_employees WHERE id=$1 AND is_active=TRUE AND ($2::int[] IS NULL OR city_id=ANY($2)) FOR UPDATE`, [req.params.id, scope(req)]);
    if (!person.rows.length) fail('Self Attendance unavailable in your city scope.', 403);
    const valid = await client.query(`SELECT d.designation_id FROM designation d JOIN department dep ON dep.department_id=d.department_id
      WHERE d.designation_id=ANY($1::int[]) AND d.designation_name=ANY($2::text[]) AND LOWER(TRIM(dep.department_name))='self attendance'`, [designation_ids, DESIGNATIONS]);
    if (valid.rows.length !== new Set(designation_ids).size) fail('Invalid self_attendance designation.');
    const sites = await client.query(`SELECT w.ward_id FROM wards w LEFT JOIN sectors s ON s.sector_id=w.sector_id
      JOIN zones z ON z.zone_id=COALESCE(w.zone_id,s.zone_id) WHERE w.ward_id=ANY($1::int[]) AND ($2::int[] IS NULL OR z.city_id=ANY($2))`, [site_ids,scope(req)]);
    if (sites.rows.length !== new Set(site_ids).size) fail('Site outside your assigned cities.',403);
    // Partial-city admins cannot silently remove an existing assignment in another city.
    const outside = await client.query(`SELECT 1 FROM self_attendance_site_access a JOIN wards w ON w.ward_id=a.kothi_id
      LEFT JOIN sectors s ON s.sector_id=w.sector_id JOIN zones z ON z.zone_id=COALESCE(w.zone_id,s.zone_id)
      WHERE a.self_attendance_id=$1 AND $2::int[] IS NOT NULL AND NOT(z.city_id=ANY($2)) LIMIT 1`, [req.params.id,scope(req)]);
    if (outside.rows.length) fail('This self_attendance has assignments outside your city access; a full-scope admin must edit them.',403);
    const registration=require('../utils/employeeRegistrationRequests');
    const previousSites=await registration.reviewerSites(client,req.params.id);
    await client.query('DELETE FROM self_attendance_designation_assignments WHERE self_attendance_id=$1',[req.params.id]);
    await client.query('DELETE FROM self_attendance_site_access WHERE self_attendance_id=$1',[req.params.id]);
    await client.query(`INSERT INTO self_attendance_designation_assignments(self_attendance_id,designation_id,assigned_by) SELECT $1, id, $3 FROM UNNEST($2::int[]) id ON CONFLICT DO NOTHING`,[req.params.id,designation_ids,userId(req)]);
    await client.query(`INSERT INTO self_attendance_site_access(self_attendance_id,kothi_id,assigned_by) SELECT $1, id, $3 FROM UNNEST($2::int[]) id ON CONFLICT DO NOTHING`,[req.params.id,site_ids,userId(req)]);
    await registration.checkCoverage(client,req.params.id,previousSites);
    await client.query('COMMIT');
    res.json({success:true,message:'Designations and sites assigned.'});
  } catch(e) { await client.query('ROLLBACK'); throw e; } finally {client.release();}
}));

app.use(selfAttendanceAuth);
app.use(async (req,res,next) => { try {
  const {rows} = await pool.query(`SELECT d.designation_name FROM self_attendance_designation_assignments a JOIN designation d ON d.designation_id=a.designation_id WHERE a.self_attendance_id=$1`,[req.self_attendance.self_attendance_id]);
  req.weeklyRoles = rows.map(r=>r.designation_name);
  req.weeklyCanWrite = req.weeklyRoles.includes('Project Head / Site Head') || req.weeklyRoles.includes('Project Manager');
  req.weeklyHo = req.weeklyRoles.includes('HO Coordinator');
  req.weeklyHod = req.weeklyRoles.includes('Head of Department');
  next();
} catch(e) { next(e); } });
app.get('/capabilities', (req,res) => res.json({success:true,designations:req.weeklyRoles,can_manage:req.weeklyCanWrite,can_review:req.weeklyHo,can_view:req.weeklyCanWrite || req.weeklyHo || req.weeklyHod}));
app.use((req,res,next) => req.weeklyCanWrite || req.weeklyHo || req.weeklyHod ? next() : res.status(403).json({success:false,message:'Assigned weekly-off responsibility required.'}));
const requireWriter = (req,res,next) => req.weeklyCanWrite ? next() : res.status(403).json({success:false,message:'Project Head designation required to set weekly offs.'});
async function employees(req, client=pool, lock=false) {
  const site = req.query.site_id;
  if (site && (!/^\d+$/.test(String(site)) || Number(site)<1)) fail('Invalid site.');
  if(site) {
    const access = await client.query('SELECT 1 FROM self_attendance_site_access WHERE self_attendance_id=$1 AND kothi_id=$2',[req.self_attendance.self_attendance_id,site]);
    if(!access.rows.length) fail('Site is not assigned to you.',403);
  }
  const {rows} = await client.query(`SELECT p.id,p.full_name,p.emp_code,p.kothi_id,w.ward_name AS site_name,c.city_name,z.zone_name,
    EXISTS(SELECT 1 FROM self_attendance_site_access a WHERE a.self_attendance_id=$1 AND a.kothi_id=p.kothi_id) AS can_manage,
    self_attendance_regular_week_off_days_at(p.id,$3::date) AS week_off_days,
    EXISTS(SELECT 1 FROM self_attendance_week_off_setups s WHERE s.self_attendance_id=p.id) AS initial_setup_done,
    self_attendance_is_week_off(p.id,$3::date) AS off_today,
    (SELECT COUNT(*)::int FROM self_attendance_week_off_versions v WHERE v.self_attendance_id=p.id AND v.source<>'legacy') AS update_count
    FROM self_attendance_employees p LEFT JOIN wards w ON w.ward_id=p.kothi_id LEFT JOIN cities c ON c.city_id=p.city_id LEFT JOIN zones z ON z.zone_id=p.zone_id
    WHERE p.is_active=TRUE AND EXISTS (SELECT 1 FROM self_attendance_site_access a WHERE a.self_attendance_id=$1 AND a.kothi_id=p.kothi_id)
      AND ($2::int IS NULL OR p.kothi_id=$2) ORDER BY p.full_name ${lock ? 'FOR UPDATE OF p' : ''}`,
    [req.self_attendance.self_attendance_id,site || null,todayIST()]);
  return rows;
}
app.get('/sites',route(async(req,res)=>{
  const {rows} = await pool.query(`SELECT w.ward_id AS id,w.ward_name AS name,c.city_name,z.zone_name,
    EXISTS (SELECT 1 FROM self_attendance_site_access a WHERE a.self_attendance_id=$1 AND a.kothi_id=w.ward_id) AS can_manage FROM wards w
    LEFT JOIN sectors s ON s.sector_id=w.sector_id JOIN zones z ON z.zone_id=COALESCE(w.zone_id,s.zone_id) JOIN cities c ON c.city_id=z.city_id
    WHERE EXISTS (SELECT 1 FROM self_attendance_site_access a WHERE a.self_attendance_id=$1 AND a.kothi_id=w.ward_id)
    ORDER BY c.city_name,z.zone_name,w.ward_name`,[req.self_attendance.self_attendance_id]);
  res.json({success:true,data:rows});
}));
app.get('/employees',route(async(req,res)=>res.json({success:true,data:await employees(req)})));
app.get('/dashboard',route(async(req,res)=>{
  const rows=await employees(req);
  const coordinators=await pool.query(`SELECT v.actor_self_attendance_id AS id,a.full_name,COUNT(*)::int AS update_count FROM self_attendance_week_off_versions v
    JOIN self_attendance_employees a ON a.id=v.actor_self_attendance_id WHERE v.self_attendance_id=ANY($1::uuid[]) AND v.source IN ('coordinator','project_head')
    GROUP BY v.actor_self_attendance_id,a.full_name ORDER BY update_count DESC,a.full_name`,[rows.map(p=>p.id)]);
  res.json({success:true,data:{employee_count:rows.length,today_weekly_off:rows.filter(p=>p.off_today).length,
    by_day:DAYS.map((day,i)=>({day,count:rows.filter(p=>p.week_off_days.includes(i)).length})),
    total_updates:rows.reduce((sum,p)=>sum+p.update_count,0),coordinators:coordinators.rows}});
}));
app.get('/history',route(async(req,res)=>{
  const allowed=await employees(req);
  const ids=allowed.map(p=>p.id);
  const {rows}=await pool.query(`SELECT v.id,v.self_attendance_id,p.full_name,p.emp_code,w.ward_name AS site_name,v.week_off_days,v.old_days,v.effective_from::text,v.created_at,
    COALESCE(actor.full_name,u.name,'Legacy') AS actor_name,v.source
    FROM self_attendance_week_off_versions v JOIN self_attendance_employees p ON p.id=v.self_attendance_id LEFT JOIN wards w ON w.ward_id=p.kothi_id
    LEFT JOIN self_attendance_employees actor ON actor.id=v.actor_self_attendance_id LEFT JOIN users u ON u.user_id=v.actor_user_id
    WHERE v.self_attendance_id=ANY($1::uuid[]) AND v.source<>'legacy' ORDER BY v.id DESC LIMIT 500`,[ids]);
  res.json({success:true,data:rows});
}));
app.get('/template',route(async(req,res)=>{
  const rows=(await employees(req)).filter(p=>!req.weeklyCanWrite || !p.initial_setup_done);
  const workbook=new ExcelJS.Workbook();
  const sheet=workbook.addWorksheet('Weekly Off');
  sheet.columns=[{header:'Employee Name',key:'name',width:30},{header:'Employee ID',key:'id',width:40},{header:'Assigned Site',key:'site',width:35},{header:'Weekly-Off Day',key:'day',width:20}];
  rows.forEach(p=>sheet.addRow({name:p.full_name,id:p.emp_code || p.id,site:p.site_name || '',day:p.week_off_days.map(d=>DAYS[d]).join(', ')}));
  sheet.getRow(1).font={bold:true};
  sheet.views=[{state:'frozen',ySplit:1}];
  for(let i=2;i<=Math.max(rows.length+1,2);i++) sheet.getCell(i,4).dataValidation={type:'list',allowBlank:true,formulae:[`"${DAYS.join(',')}"`]};
  res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition','attachment; filename="weekly-off-template.xlsx"');
  await workbook.xlsx.write(res);res.end();
}));
async function save(req, changes) {
  const effective=validateEffectiveDate(req.body.effective_from);
  if(!Array.isArray(changes) || !changes.length || changes.length>10000) fail('Supply between 1 and 10,000 employee rows.');
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('self-attendance-weekly-off-writes'))");
    // Lock the coordinator row as assignment updates lock the same row.
    const actor=await client.query('SELECT id FROM self_attendance_employees WHERE id=$1 AND is_active=TRUE FOR UPDATE',[req.self_attendance.self_attendance_id]);
    if(!actor.rows.length) fail('Self Attendance account is inactive.',403);
    const roles=await client.query(`SELECT 1 FROM self_attendance_designation_assignments a JOIN designation d ON d.designation_id=a.designation_id WHERE a.self_attendance_id=$1 AND d.designation_name IN ('Project Head / Site Head','Project Manager')`,[req.self_attendance.self_attendance_id]);
    if(!roles.rows.length) fail('Project Head designation no longer assigned.',403);
    // Every designation is restricted to its explicitly assigned sites.
    const allowed=await employees(req,client,true);
    const identities=new Map();
    for(const person of allowed) for(const key of new Set([person.id,String(person.emp_code || '').trim()].filter(Boolean))) {
      identities.set(key,[...(identities.get(key) || []),person]);
    }
    const seen=new Set();const errors=[];const parsed=[];
    for(let i=0;i<changes.length;i++) {
      const row=changes[i];
      try {
        const identifier=String(row.employee_id ?? '').trim();
        const matches=identities.get(identifier) || [];
        if(matches.length!==1) fail('Employee ID is unknown, ambiguous, inactive or outside assigned sites.');
        const person=matches[0];
        if(person.initial_setup_done) fail('Initial setup is complete. Submit a dated one-time adjustment for HO approval.');
        if(seen.has(person.id)) fail('Duplicate employee row.');
        if(row.assigned_site !== undefined && String(row.assigned_site).trim() !== String(person.site_name || '').trim()) fail('Assigned Site does not match this employee.');
        const day=parseDay(row.week_off_day);
        seen.add(person.id);parsed.push({person,day});
      } catch(e) {errors.push({row:i+2,employee_id:row.employee_id,message:e.message});}
    }
    if(errors.length) throw Object.assign(new Error('Upload rejected. Correct the listed rows; no weekly offs were changed.'),{status:400,errors});
    await client.query("SELECT set_config('matrixtrack.weekly_off_source','project_head',true)");
    for(const {person,day} of parsed) {
      if((await client.query(`SELECT 1 FROM self_attendance_week_off_adjustments WHERE self_attendance_id=$1 AND status IN ('pending','approved') AND GREATEST(original_date,replacement_date)>=$2::date LIMIT 1`,[person.id,effective])).rows.length) fail('An adjustment overlaps this setup.',409);
      await client.query('INSERT INTO self_attendance_week_off_setups(self_attendance_id,actor_id,effective_from) VALUES($1,$2,$3)',[person.id,req.self_attendance.self_attendance_id,effective]);
      const values=[person.id,[day],effective,req.self_attendance.self_attendance_id];
      // Avoid firing both INSERT and UPDATE history triggers on a legacy row.
      const updated=await client.query(`UPDATE self_attendance_week_off SET week_off_days=$2,effective_from=$3,
        updated_by_self_attendance=$4,updated_by=NULL,updated_at=NOW() WHERE self_attendance_id=$1 RETURNING self_attendance_id`,values);
      if(!updated.rows.length) await client.query(`INSERT INTO self_attendance_week_off(self_attendance_id,week_off_days,effective_from,updated_by_self_attendance,updated_at)
        VALUES($1,$2,$3,$4,NOW())`,values);
    }
    await client.query('COMMIT');return {updated:parsed.length,effective_from:effective};
  } catch(e) {await client.query('ROLLBACK');throw e;} finally {client.release();}
}
app.put('/employees',requireWriter,route(async(req,res)=>res.json({success:true,...await save(req,req.body.rows)})));
app.post('/upload',requireWriter,upload.single('file'),route(async(req,res)=>{
  if(!req.file || !/\.xlsx$/i.test(req.file.originalname)) fail('Upload an .xlsx template.');
  const workbook=new ExcelJS.Workbook();
  try {await workbook.xlsx.load(req.file.buffer);} catch(e) {fail('Invalid Excel workbook.');}
  const sheet=workbook.getWorksheet('Weekly Off') || workbook.worksheets[0];
  if(!sheet || sheet.rowCount>10001) fail('Template missing or exceeds 10,000 rows.');
  const headers=['Employee Name','Employee ID','Assigned Site','Weekly-Off Day'];
  if(!headers.every((h,i)=>sheet.getRow(1).getCell(i+1).text.trim()===h)) fail('Use the downloaded template with unchanged column headers.');
  const rows=[];
  sheet.eachRow((row,i)=>{if(i>1 && row.values.some(v=>v!==null && v!==undefined && String(v).trim())) rows.push({employee_id:row.getCell(2).text,assigned_site:row.getCell(3).text,week_off_day:row.getCell(4).text});});
  res.json({success:true,...await save(req,rows)});
}));

app.get('/adjustments',route(async(req,res)=>{
  const ids=(await employees(req)).map(p=>p.id);
  const {rows}=await pool.query(`SELECT a.*,a.original_date::text,a.replacement_date::text,p.full_name,p.emp_code,
    requester.full_name AS requester_name,reviewer.full_name AS reviewer_name
    FROM self_attendance_week_off_adjustments a JOIN self_attendance_employees p ON p.id=a.self_attendance_id
    JOIN self_attendance_employees requester ON requester.id=a.requested_by
    LEFT JOIN self_attendance_employees reviewer ON reviewer.id=a.reviewed_by
    WHERE a.self_attendance_id=ANY($1::uuid[]) ORDER BY a.created_at DESC LIMIT 500`,[ids]);
  const actor=req.self_attendance.self_attendance_id;
  res.json({success:true,data:rows.map(a=>({...a,can_review:!!req.weeklyHo && a.status==='pending' && a.requested_by!==actor && a.self_attendance_id!==actor}))});
}));

async function adjustmentTransaction(req,work) {
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('self-attendance-weekly-off-writes'))");
    const actor=req.self_attendance.self_attendance_id;
    if(!(await client.query('SELECT id FROM self_attendance_employees WHERE id=$1 AND is_active=TRUE FOR UPDATE',[actor])).rows.length) fail('Inactive account.',403);
    const result=await work(client,actor);
    await client.query('COMMIT');return result;
  } catch(e) {await client.query('ROLLBACK');throw e;} finally {client.release();}
}
async function validateAdjustment(client,person,original,replacement,exclude=null) {
  if(typeof original!=='string' || typeof replacement!=='string') fail('Choose both adjustment dates.');
  validateEffectiveDate(original);validateEffectiveDate(replacement);
  if(original===replacement) fail('Choose two different dates.');
  const dates=[original,replacement];
  const schedule=(await client.query(`SELECT self_attendance_is_week_off($1,$2::date) AS original_off,self_attendance_is_week_off($1,$3::date) AS replacement_off`,[person,original,replacement])).rows[0];
  if(!schedule.original_off || schedule.replacement_off) fail('Choose an existing off date and a replacement working date.',409);
  if((await client.query(`SELECT 1 FROM self_attendance_week_off_adjustments WHERE self_attendance_id=$1
    AND status IN ('pending','approved') AND ($3::uuid IS NULL OR id<>$3)
    AND (original_date=ANY($2::date[]) OR replacement_date=ANY($2::date[])) LIMIT 1`,[person,dates,exclude])).rows.length) fail('An adjustment already uses one of these dates.',409);
  if((await client.query(`SELECT 1 FROM self_attendance_leave_requests WHERE self_attendance_id=$1 AND requested_date=ANY($2::date[]) AND status IN ('pending','approved') LIMIT 1`,[person,dates])).rows.length) fail('A pending or approved leave overlaps these dates.',409);
  // Working the original off is the reason for the swap. Keep those punches.
  if((await client.query(`SELECT 1 FROM self_attendance_records WHERE self_attendance_id=$1 AND date=$2::date AND (punch_in IS NOT NULL OR attempted_punch_in IS NOT NULL) LIMIT 1`,[person,replacement])).rows.length) fail('Attendance already exists on the replacement off date.',409);
  if((await client.query(`SELECT 1 FROM self_attendance_holidays h JOIN self_attendance_employees p ON p.id=$1
    WHERE h.holiday_date=$2::date AND h.city_id=p.city_id AND (h.zone_id IS NULL OR h.zone_id=p.zone_id)
    AND (h.ward_id IS NULL OR h.ward_id=p.ward_id) AND (h.kothi_id IS NULL OR h.kothi_id=p.kothi_id) LIMIT 1`,[person,replacement])).rows.length) fail('The replacement date is already a paid holiday.',409);
}
app.post('/adjustments',requireWriter,route(async(req,res)=>{
  const {employee_id,original_date,replacement_date}=req.body,reason=String(req.body.reason||'').trim();
  if(!reason || reason.length>2000) fail('Provide a reason under 2000 characters.');
  const notices=[];
  const data=await adjustmentTransaction(req,async(client,actor)=>{
    if(!(await client.query(`SELECT 1 FROM self_attendance_designation_assignments a JOIN designation d ON d.designation_id=a.designation_id WHERE a.self_attendance_id=$1 AND d.designation_name IN ('Project Head / Site Head','Project Manager')`,[actor])).rows.length) fail('Project Head responsibility required.',403);
    const person=(await employees(req,client,true)).find(p=>p.id===employee_id);
    if(!person) fail('Employee outside assigned sites.',403);
    if(!person.initial_setup_done) fail('Complete initial weekly-off setup first.',409);
    await validateAdjustment(client,person.id,original_date,replacement_date);
    const reviewers=(await client.query(`SELECT DISTINCT p.id FROM self_attendance_employees p
      JOIN self_attendance_site_access s ON s.self_attendance_id=p.id
      JOIN self_attendance_designation_assignments a ON a.self_attendance_id=p.id JOIN designation d ON d.designation_id=a.designation_id
      WHERE p.is_active=TRUE AND s.kothi_id=$1 AND d.designation_name='HO Coordinator' AND p.id<>$2 AND p.id<>$3`,[person.kothi_id,actor,person.id])).rows;
    if(!reviewers.length) fail('No independent HO Coordinator is assigned to this site.',409);
    const row=(await client.query(`INSERT INTO self_attendance_week_off_adjustments(self_attendance_id,requested_by,original_date,replacement_date,reason) VALUES($1,$2,$3,$4,$5) RETURNING *`,[person.id,actor,original_date,replacement_date,reason])).rows[0];
    for(const reviewer of reviewers) notices.push((await client.query(`INSERT INTO self_attendance_notifications(self_attendance_id,type,title,message,metadata) VALUES($1,'week-off-request','Week-off adjustment request',$2,$3) RETURNING *`,[reviewer.id,`${person.full_name}: ${original_date} to ${replacement_date}`,{kind:'week-off',request_id:row.id}])).rows[0]);
    return row;
  });
  await pushNotices(notices);res.json({success:true,data});
}));
app.post('/adjustments/:id/review',route(async(req,res)=>{
  const {decision}=req.body,note=String(req.body.note||'').trim();
  if(!/^[0-9a-f-]{36}$/i.test(req.params.id) || !['approve','reject'].includes(decision) || note.length>2000 || (decision==='reject'&&!note)) fail('Choose approve/reject and provide a rejection reason.');
  const notices=[];
  const data=await adjustmentTransaction(req,async(client,actor)=>{
    if(!(await client.query(`SELECT 1 FROM self_attendance_designation_assignments a JOIN designation d ON d.designation_id=a.designation_id WHERE a.self_attendance_id=$1 AND d.designation_name='HO Coordinator'`,[actor])).rows.length) fail('HO Coordinator responsibility required.',403);
    const snapshot=(await client.query('SELECT self_attendance_id FROM self_attendance_week_off_adjustments WHERE id=$1',[req.params.id])).rows[0];
    if(!snapshot || !(await employees(req,client,true)).some(p=>p.id===snapshot.self_attendance_id)) fail('Request outside assigned sites.',403);
    const row=(await client.query('SELECT *,original_date::text,replacement_date::text FROM self_attendance_week_off_adjustments WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];
    if(row.status!=='pending') fail('Request already reviewed.',409);
    if(row.requested_by===actor || row.self_attendance_id===actor) fail('An independent HO Coordinator must review this request.',403);
    if(decision==='approve') await validateAdjustment(client,row.self_attendance_id,row.original_date,row.replacement_date,row.id);
    const result=(await client.query(`UPDATE self_attendance_week_off_adjustments SET status=$2,reviewed_by=$3,review_note=$4,reviewed_at=NOW() WHERE id=$1 RETURNING *`,[row.id,decision==='approve'?'approved':'rejected',actor,note||null])).rows[0];
    for(const recipient of new Set([row.requested_by,row.self_attendance_id])) notices.push((await client.query(`INSERT INTO self_attendance_notifications(self_attendance_id,type,title,message,metadata) VALUES($1,'week-off-review','Week-off adjustment reviewed',$2,$3) RETURNING *`,[recipient,`${row.original_date} to ${row.replacement_date}: ${result.status}`,{kind:'week-off',request_id:row.id}])).rows[0]);
    return result;
  });
  await pushNotices(notices);res.json({success:true,data});
}));
app.use((error,req,res,next)=>{res.status(error instanceof multer.MulterError ? 400 : 500).json({success:false,message:error instanceof multer.MulterError ? 'Upload must be one file smaller than 5 MB.' : 'Unable to load weekly-off access.'});});
module.exports={admin,app};
