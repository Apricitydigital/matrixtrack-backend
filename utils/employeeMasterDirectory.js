const text=value=>String(value??'').trim().toLowerCase();
const phone=value=>String(value??'').replace(/\D/g,'');
const key=row=>text(row.emp_code)&&row.ward_id!=null?`${text(row.emp_code)}:${row.ward_id}`:null;
// Codes can be shared, so the phone must match too, or the name when neither record has a phone.
const samePerson=(master,row)=>key(master)!==null&&key(master)===key(row)&&(
  (phone(master.phone)&&phone(master.phone)===phone(row.phone)) ||
  (!text(master.phone)&&!text(row.phone)&&text(master.name)===text(row.name)));

// Read-only directory projection. Self Attendance identities keep their own UUIDs
// and are never copied into the regular employee table just to display a row.
async function standaloneSelfAttendance(db, cityScope, siteScope, regularRows=[]) {
  const cities=cityScope?.all ? null : cityScope?.ids || [];
  const sites=siteScope?.all ? null : siteScope?.ids || [];
  const {rows}=await db.query(`SELECT 'self:' || p.id::text AS emp_id,
    'self_attendance'::text AS record_source,p.id AS self_attendance_id,
    request.id::text AS request_id,
    p.full_name AS name,p.emp_code,p.mobile AS phone,p.kothi_id AS ward_id,
    c.city_name AS city,z.zone_name AS zone,w.ward_name AS ward,
    COALESCE(dep.department_name,'Self Attendance') AS department,
    COALESCE(ds.designation_name,'Self Attendance') AS designation,
    TRUE AS is_self_attendance,TRUE AS self_attendance_enabled,'professional'::text AS attendance_mode,
    NULL::text AS aadhar_no,request.uan,NULL::text AS aadhar_url,
    (NULLIF(to_jsonb(p)->>'selfie_url','') IS NOT NULL) AS face_registered,
    (NULLIF(to_jsonb(p)->>'aadhar_doc_url','') IS NOT NULL) AS has_document,
    COALESCE((to_jsonb(p)->>'no_personal_phone')::boolean,FALSE) AS no_personal_phone
    FROM self_attendance_employees p
    LEFT JOIN self_punch_requests request ON request.id=COALESCE(p.request_id,p.id)
    LEFT JOIN wards w ON w.ward_id=p.kothi_id
    LEFT JOIN zones z ON z.zone_id=COALESCE(w.zone_id,p.zone_id)
    LEFT JOIN cities c ON c.city_id=p.city_id
    LEFT JOIN designation ds ON ds.designation_id=NULLIF(to_jsonb(p)->>'designation_id','')::int
    LEFT JOIN department dep ON dep.department_id=ds.department_id
    WHERE p.is_active=TRUE AND ($1::int[] IS NULL OR c.city_id=ANY($1))
      AND ($2::int[] IS NULL OR w.ward_id=ANY($2))
    ORDER BY p.full_name,p.id`,[cities,sites]);
  // Reuse the already scoped regular directory rather than repeatedly scanning
  // the employee table for every Self Attendance account.
  const existing=new Map();
  for(const row of regularRows){const id=key(row);if(id)existing.set(id,[...(existing.get(id)||[]),row]);}
  return rows.filter(row=>{
    const master=(existing.get(key(row))||[]).find(candidate=>samePerson(candidate,row));
    // This person is listed once, through the regular row, so it shows the UAN from their request.
    if(master&&!master.uan)master.uan=row.uan;
    return !master;
  });
}
module.exports={standaloneSelfAttendance,samePerson};
