const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
const positive=value=>/^[1-9]\d*$/.test(String(value))&&Number.isSafeInteger(Number(value))&&Number(value)<=2147483647;
const uuid=value=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value));
const geography=`FROM wards w LEFT JOIN sectors s ON s.sector_id=w.sector_id
 JOIN zones z ON z.zone_id=COALESCE(w.zone_id,s.zone_id) JOIN cities c ON c.city_id=z.city_id`;
const details=`SELECT r.*,c.city_id,c.city_name,z.zone_id,z.zone_name,w.ward_name,
 d.department_id,d.department_name,ds.designation_name,p.full_name AS submitted_by_name,u.name AS reviewed_by_name
 FROM employee_registration_requests r JOIN wards w ON w.ward_id=r.ward_id
 LEFT JOIN sectors s ON s.sector_id=w.sector_id JOIN zones z ON z.zone_id=COALESCE(w.zone_id,s.zone_id)
 JOIN cities c ON c.city_id=z.city_id JOIN designation ds ON ds.designation_id=r.designation_id
 JOIN department d ON d.department_id=ds.department_id JOIN self_attendance_employees p ON p.id=r.submitted_by
 LEFT JOIN users u ON u.user_id=r.reviewed_by`;
function validate(body,allowLegacy=false){
 const row={};for(const key of ['name','emp_code','aadhar_no','phone'])row[key]=typeof body[key]==='string'?body[key].trim():'';
 if(![true,false,'true','false',undefined].includes(body.no_uan))fail('Invalid UAN option.');
 row.no_uan=body.no_uan===true||body.no_uan==='true';
 const uan=typeof body.uan==='string'?body.uan.trim():'';
 // Only the original endpoint accepts pre-UAN clients that omit both fields.
 const legacy=allowLegacy && body.uan===undefined && body.no_uan===undefined;
 if(body.uan!=null&&typeof body.uan!=='string')fail('Invalid UAN.');
 if(!legacy && (row.no_uan ? !!uan : !/^\d{12}$/.test(uan)))fail('Enter a 12-digit UAN or select No UAN and leave it blank.');
 row.uan=uan||null;
 if(!row.name||row.name.length>100)fail('Name is required (maximum 100 characters).');
 if(!row.emp_code||row.emp_code.length>50)fail('Employee code is required (maximum 50 characters).');
 if(!/^\d{12}$/.test(row.aadhar_no))fail('Aadhar number must contain exactly 12 digits.');
 if(![true,false,'true','false',undefined].includes(body.no_personal_phone))fail('Choose a valid phone option.');
 row.no_personal_phone=body.no_personal_phone===true||body.no_personal_phone==='true';
 if(row.no_personal_phone&&row.phone)fail('Leave Phone blank when No personal phone is selected.');
 if(!row.no_personal_phone&&!/^\d{10}$/.test(row.phone))fail('Enter a 10-digit phone number or select No personal phone.');
 if(row.no_personal_phone)row.phone=null;
 for(const key of ['city_id','zone_id','ward_id','department_id','designation_id']){
  if(!positive(body[key]))fail('Select City, Zone, Ward (Site), Department and Designation.');row[key]=Number(body[key]);
 }
 if(!uuid(body.request_key))fail('Request reference is missing. Reopen the registration form.');row.request_key=body.request_key;
 return row;
}
async function canSubmit(db,actor){return Boolean((await db.query(`SELECT 1 FROM self_attendance_designation_assignments a
 JOIN designation d ON d.designation_id=a.designation_id JOIN self_attendance_employees p ON p.id=a.self_attendance_id
 WHERE a.self_attendance_id=$1 AND p.is_active=TRUE AND d.designation_name='Project Head / Site Head' LIMIT 1`,[actor])).rows.length);}
async function assertSubmit(db,actor,ward){
 if(!await canSubmit(db,actor))fail('Project Head access required.',403);
 if(ward&&!(await db.query('SELECT 1 FROM self_attendance_site_access WHERE self_attendance_id=$1 AND kothi_id=$2',[actor,ward])).rows.length)fail('Ward is outside your assigned sites.',403);
}
async function validateMasters(db,row){
 if(!(await db.query(`SELECT 1 ${geography} WHERE w.ward_id=$1 AND z.zone_id=$2 AND c.city_id=$3`,[row.ward_id,row.zone_id,row.city_id])).rows.length)fail('City, Zone and Ward must belong to the same site.');
 if(!(await db.query('SELECT 1 FROM designation WHERE designation_id=$1 AND department_id=$2',[row.designation_id,row.department_id])).rows.length)fail('Designation must belong to the selected Department.');
}
async function assertNoDuplicate(db,row,exclude=null){
 if(row.uan){
  const duplicate=await db.query(`SELECT 1 FROM employee WHERE uan=$1
   UNION ALL SELECT 1 FROM self_punch_requests WHERE uan=$1 AND status IN ('pending','approved')
   UNION ALL SELECT 1 FROM employee_registration_requests WHERE status='pending'
   AND uan=$1 AND ($2::uuid IS NULL OR id<>$2) LIMIT 1`,[row.uan,exclude]);
  if(duplicate.rows.length)fail('UAN already belongs to an employee or pending request.',409);
 }
 const found=await db.query(`SELECT 1 FROM employee WHERE lower(trim(emp_code))=lower($1)
   OR trim(aadhar_no)=$2 OR ($3::text IS NOT NULL AND right(regexp_replace(phone,'[^0-9]','','g'),10)=$3)
 UNION ALL SELECT 1 FROM self_attendance_employees WHERE lower(trim(emp_code))=lower($1)
   OR ($3::text IS NOT NULL AND right(regexp_replace(mobile,'[^0-9]','','g'),10)=$3)
 UNION ALL SELECT 1 FROM self_punch_requests WHERE status IN ('pending','approved') AND
   (lower(trim(emp_code))=lower($1) OR ($3::text IS NOT NULL AND right(regexp_replace(mobile,'[^0-9]','','g'),10)=$3))
 UNION ALL SELECT 1 FROM employee_registration_requests WHERE status='pending' AND ($4::uuid IS NULL OR id<>$4)
   AND (lower(trim(emp_code))=lower($1) OR aadhar_no=$2 OR ($3::text IS NOT NULL AND phone=$3)) LIMIT 1`,[row.emp_code,row.aadhar_no,row.phone,exclude]);
 if(found.rows.length)fail('Employee code, Aadhar or phone already belongs to an employee or pending request.',409);
}
async function lockIdentity(db){await db.query('LOCK TABLE employee IN SHARE ROW EXCLUSIVE MODE');await db.query("SELECT pg_advisory_xact_lock(hashtext('employee-registration-requests'))");}
async function submit(db,actor,row,document){
 await assertSubmit(db,actor,row.ward_id);
 const previous=(await db.query('SELECT * FROM employee_registration_requests WHERE submitted_by=$1 AND request_key=$2',[actor,row.request_key])).rows[0];
 if(previous){
  if(['uan','no_uan','name','emp_code','aadhar_no','phone','no_personal_phone','ward_id','designation_id'].some(k=>previous[k]!==row[k]))fail('This request reference was used for different details. Reopen the form.',409);
  return {...previous,replayed:true};
 }
 await requireReviewer(db,actor,row,true);
 await validateMasters(db,row);await assertNoDuplicate(db,row);
 return(await db.query(`INSERT INTO employee_registration_requests
  (submitted_by,request_key,name,emp_code,aadhar_no,phone,no_personal_phone,ward_id,designation_id,aadhar_key,aadhar_mime,aadhar_filename,uan,no_uan)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,[actor,row.request_key,row.name,row.emp_code,row.aadhar_no,row.phone,row.no_personal_phone,row.ward_id,row.designation_id,document.key,document.mime,document.name,row.uan,row.no_uan])).rows[0];
}
const allowed=(ids,value)=>ids===null||ids.map(Number).includes(Number(value));
function assertReviewScope(scope,row){if(!allowed(scope.cities,row.city_id)||!allowed(scope.zones,row.zone_id)||!allowed(scope.sites,row.ward_id))fail('Request is outside your allowed sites.',403);}
async function review(db,id,actor,scope,decision,note){
 if(!uuid(id))fail('Invalid request.');if(!['approve','reject'].includes(decision))fail('Choose Approve or Reject.');
 if(typeof note!=='string'||note.trim().length>2000)fail('Review note must be at most 2000 characters.');
 if(decision==='reject'&&!note.trim())fail('Enter a rejection reason.');
 const row=(await db.query(`${details} WHERE r.id=$1 FOR UPDATE OF r`,[id])).rows[0];if(!row)fail('Registration request not found.',404);
 assertReviewScope(scope,row);if(row.status!=='pending')fail('This request has already been reviewed. Refresh the list.',409);
 if(row.no_uan&&!row.ho_verified_at)fail('HO verification is required before admin review.',409);
 let employeeId=null;
 if(decision==='approve'){
  await assertNoDuplicate(db,row,id);
  // A new worker must complete the existing face registration before Group Punch.
  employeeId=(await db.query(`INSERT INTO employee(name,emp_code,aadhar_no,phone,no_personal_phone,ward_id,designation_id,aadhar_url,uan)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING emp_id`,[row.name,row.emp_code,row.aadhar_no,row.phone,row.no_personal_phone,row.ward_id,row.designation_id,row.aadhar_key,row.uan])).rows[0].emp_id;
 }
 return(await db.query(`UPDATE employee_registration_requests SET status=$2,employee_id=$3,reviewed_by=$4,
  review_note=$5,reviewed_at=clock_timestamp() WHERE id=$1 RETURNING *`,[id,decision==='approve'?'approved':'rejected',employeeId,actor,note.trim()])).rows[0];
}
// Use the authenticated coordinator's current designation and site assignments.
const coordinatorTables=`FROM self_attendance_designation_assignments a
 JOIN designation d ON d.designation_id=a.designation_id
 JOIN self_attendance_employees p ON p.id=a.self_attendance_id
 JOIN self_attendance_site_access site ON site.self_attendance_id=p.id
 WHERE p.is_active AND d.designation_name='HO Coordinator'`;
const coordinatorAccess=coordinatorTables+' AND p.id=$1';
const uncovered=`r.no_uan AND r.status='pending' AND r.ho_verified_at IS NULL
 AND NOT EXISTS (SELECT 1 ${coordinatorTables}
 AND site.kothi_id=r.ward_id AND p.id<>r.submitted_by)`;
// Serialize assignment edits so simultaneous removals cannot each count the other reviewer.
async function reviewerSites(db,actor){
 await db.query("SELECT pg_advisory_xact_lock(hashtext('registration-reviewer-assignments'))");
 return (await db.query(`SELECT site.kothi_id ${coordinatorAccess}`,[actor])).rows.map(r=>r.kothi_id);
}
async function checkCoverage(db,actor,sites){
 if(!sites.length)return;
 const {rows}=await db.query(`SELECT 1 FROM employee_registration_requests r
   WHERE r.ward_id=ANY($1::int[]) AND r.submitted_by<>$2 AND ${uncovered} LIMIT 1`,[sites,actor]);
 if(rows.length)fail('Assign another active HO Coordinator before removing coverage for pending UAN requests.',409);
}
async function myRequests(db,actor){
 // Keep the recent history limit without losing older unresolved UAN cases.
 const {rows}=await db.query(`WITH recent AS (
   SELECT id FROM employee_registration_requests WHERE submitted_by=$1
   ORDER BY created_at DESC,id DESC LIMIT 500
 ) SELECT r.*, (${uncovered}) AS missing_reviewer
   FROM (${details} WHERE r.submitted_by=$1 AND (r.id IN (SELECT id FROM recent)
     OR (r.status='pending' AND r.no_uan AND r.ho_verified_at IS NULL))) r
   ORDER BY r.created_at DESC`,[actor]);
 return rows.map(row=>row.missing_reviewer?{...row,correction_reason:
   row.correction_reason
    ? row.correction_reason+' — Enter a UAN or ask admin to assign a replacement HO before resending.'
    : 'No eligible HO Coordinator is assigned. Enter a UAN or ask admin to assign a replacement. Verification resumes automatically.'}:row);
}
async function requireReviewer(db,actor,row,lock=false){
 if(!row.no_uan)return;
 const eligible=await db.query(`SELECT 1 ${coordinatorTables}
  AND p.id<>$1 AND site.kothi_id=$2 LIMIT 1 ${lock?'FOR SHARE OF p,a,d,site':''}`,[actor,row.ward_id]);
 if(!eligible.rows.length)fail('No other active HO Coordinator is assigned to this site. Ask admin to assign one or enter a valid UAN.',409);
}
async function canVerify(db,actor){
 return (await db.query(`SELECT 1 ${coordinatorAccess} LIMIT 1`,[actor])).rows.length>0;
}
const awaitingVerification=`r.no_uan AND r.correction_reason IS NULL AND r.ho_verified_at IS NULL AND r.status='pending'
 AND r.submitted_by<>$1 AND EXISTS (SELECT 1 ${coordinatorAccess} AND site.kothi_id=r.ward_id)`;
async function verificationQueue(db,actor){
 if(!await canVerify(db,actor))fail('HO Coordinator access required.',403);
 return (await db.query(`SELECT r.id,r.name,r.emp_code,w.ward_name,p.full_name AS submitted_by_name,
   d.designation_name,r.created_at FROM employee_registration_requests r
   JOIN wards w ON w.ward_id=r.ward_id JOIN self_attendance_employees p ON p.id=r.submitted_by
   JOIN designation d ON d.designation_id=r.designation_id
   WHERE ${awaitingVerification} ORDER BY r.created_at LIMIT 500`,[actor])).rows;
}
async function verify(db,actor,id){
 if(!uuid(id))fail('Invalid request.');
 const result=await db.query(`UPDATE employee_registration_requests r
   SET ho_verified_by=$1,ho_verified_at=clock_timestamp()
   WHERE r.id=$2 AND ${awaitingVerification} RETURNING r.id`,[actor,id]);
 if(!result.rows.length)fail('Request unavailable or already verified. Refresh the list.',409);
 return result.rows[0];
}
async function returnForCorrection(db,actor,id,reason){
 if(!uuid(id)||typeof reason!=='string'||!reason.trim()||reason.trim().length>500)
  fail('Provide a correction reason of up to 500 characters.');
 const result=await db.query(`UPDATE employee_registration_requests r
   SET ho_returned_by=$1,ho_returned_at=clock_timestamp(),correction_reason=$3
   WHERE r.id=$2 AND ${awaitingVerification} RETURNING r.id`,[actor,id,reason.trim()]);
 if(!result.rows.length)fail('Request unavailable or already reviewed.',409);
 return result.rows[0];
}
async function correct(db,actor,id,body){
 if(!uuid(id))fail('Invalid request.');
 const row=(await db.query(`SELECT * FROM employee_registration_requests r WHERE id=$1
   AND submitted_by=$2 AND status='pending' AND no_uan AND ho_verified_at IS NULL
   AND (correction_reason IS NOT NULL OR (${uncovered})) FOR UPDATE OF r`,[id,actor])).rows[0];
 if(!row)fail('Request unavailable or already corrected.',409);
 await assertSubmit(db,actor,row.ward_id);
 const noUan=body.no_uan===true;
 const uan=body.uan;
 if(typeof uan!=='string'||(noUan?uan!=='':!/^\d{12}$/.test(uan)))fail('Enter a 12-digit UAN or confirm No UAN.');
 const updated={...row,uan:uan||null,no_uan:noUan};
 await requireReviewer(db,actor,updated,true);
 await assertNoDuplicate(db,updated,id);
 return (await db.query(`UPDATE employee_registration_requests SET uan=$2,no_uan=$3,
  correction_reason=NULL WHERE id=$1 RETURNING id`,[id,updated.uan,noUan])).rows[0];
}
function safeRow({aadhar_key,...row}){return row;}
module.exports={reviewerSites,checkCoverage,myRequests,requireReviewer,returnForCorrection,correct,canVerify,verificationQueue,verify,fail,positive,uuid,geography,details,validate,canSubmit,assertSubmit,validateMasters,assertNoDuplicate,lockIdentity,submit,review,assertReviewScope,safeRow};
