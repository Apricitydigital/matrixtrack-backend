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
function validate(body){
 const row={};for(const key of ['name','emp_code','aadhar_no','phone'])row[key]=typeof body[key]==='string'?body[key].trim():'';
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
  if(['name','emp_code','aadhar_no','phone','no_personal_phone','ward_id','designation_id'].some(k=>previous[k]!==row[k]))fail('This request reference was used for different details. Reopen the form.',409);
  return {...previous,replayed:true};
 }
 await validateMasters(db,row);await assertNoDuplicate(db,row);
 return(await db.query(`INSERT INTO employee_registration_requests
  (submitted_by,request_key,name,emp_code,aadhar_no,phone,no_personal_phone,ward_id,designation_id,aadhar_key,aadhar_mime,aadhar_filename)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,[actor,row.request_key,row.name,row.emp_code,row.aadhar_no,row.phone,row.no_personal_phone,row.ward_id,row.designation_id,document.key,document.mime,document.name])).rows[0];
}
const allowed=(ids,value)=>ids===null||ids.map(Number).includes(Number(value));
function assertReviewScope(scope,row){if(!allowed(scope.cities,row.city_id)||!allowed(scope.zones,row.zone_id)||!allowed(scope.sites,row.ward_id))fail('Request is outside your allowed sites.',403);}
async function review(db,id,actor,scope,decision,note){
 if(!uuid(id))fail('Invalid request.');if(!['approve','reject'].includes(decision))fail('Choose Approve or Reject.');
 if(typeof note!=='string'||note.trim().length>2000)fail('Review note must be at most 2000 characters.');
 if(decision==='reject'&&!note.trim())fail('Enter a rejection reason.');
 const row=(await db.query(`${details} WHERE r.id=$1 FOR UPDATE OF r`,[id])).rows[0];if(!row)fail('Registration request not found.',404);
 assertReviewScope(scope,row);if(row.status!=='pending')fail('This request has already been reviewed. Refresh the list.',409);
 let employeeId=null;
 if(decision==='approve'){
  await assertNoDuplicate(db,row,id);
  // A new worker must complete the existing face registration before Group Punch.
  employeeId=(await db.query(`INSERT INTO employee(name,emp_code,aadhar_no,phone,no_personal_phone,ward_id,designation_id,aadhar_url)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING emp_id`,[row.name,row.emp_code,row.aadhar_no,row.phone,row.no_personal_phone,row.ward_id,row.designation_id,row.aadhar_key])).rows[0].emp_id;
 }
 return(await db.query(`UPDATE employee_registration_requests SET status=$2,employee_id=$3,reviewed_by=$4,
  review_note=$5,reviewed_at=clock_timestamp() WHERE id=$1 RETURNING *`,[id,decision==='approve'?'approved':'rejected',employeeId,actor,note.trim()])).rows[0];
}
function safeRow({aadhar_key,...row}){return row;}
module.exports={fail,positive,uuid,geography,details,validate,canSubmit,assertSubmit,validateMasters,assertNoDuplicate,lockIdentity,submit,review,assertReviewScope,safeRow};
