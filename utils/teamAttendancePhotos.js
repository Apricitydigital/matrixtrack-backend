const {issueImageAccess}=require('./attendanceImageAccess');
const {signSupervisorAttendancePhotos}=require('./supervisorAttendancePhotos');
const {transferredAttendanceEvidence}=require('./transferredAttendanceEvidence');
const {isS3Image,extractS3Key}=require('./s3Storage');
const sources={
 regular:{from:'attendance a JOIN employee p ON p.emp_id=a.emp_id',id:'p.emp_id=$2::int',site:'p.ward_id'},
 self_attendance:{from:'self_attendance_records a JOIN self_attendance_employees p ON p.id=a.self_attendance_id',id:'p.id=$2::uuid',site:'p.kothi_id'},
};
// Regular photos may be local, S3 or Backblaze, so they go through the guarded image route.
const regularLink=(row,type,reference)=>reference?`/app/attendance/employee/image?${new URLSearchParams({attendance_id:row.attendance_id,punch_type:type,image_access:issueImageAccess(row.attendance_id,type,reference)})}`:null;
// One employee's punch photos for a month, limited to the viewer's assigned sites.
async function teamAttendancePhotos(db,{viewer,kind,employeeId,month,sign}){
 const {from,id,site}=sources[kind];
 const {rows}=await db.query(`SELECT a.date::date::text AS day,to_jsonb(a) AS record FROM ${from}
  WHERE ${id} AND a.date>=$3::date AND a.date<$3::date+INTERVAL '1 month'
   AND EXISTS(SELECT 1 FROM self_attendance_site_access s WHERE s.self_attendance_id=$1 AND s.kothi_id=${site})
  ORDER BY a.date`,[viewer,employeeId,`${month}-01`]);
 const signReference=reference=>!reference?null:isS3Image(reference)?sign(extractS3Key(reference)):/^https?:/i.test(reference)?reference:sign(reference);
 const records=await Promise.all(rows.map(async({day,record})=>{
  if(kind==='regular')return {...record,day,punch_in_image_url:regularLink(record,'IN',record.punch_in_image),punch_out_image_url:regularLink(record,'OUT',record.punch_out_image)};
  const row=transferredAttendanceEvidence(record);
  return {...row,day,punch_in_image_url:await signReference(row.punch_in_photo_url),punch_out_image_url:await signReference(row.punch_out_photo_url)};
 }));
 await signSupervisorAttendancePhotos(records,db,sign);
 return records.filter(row=>row.punch_in_image_url||row.punch_out_image_url)
  .map(row=>({date:row.day,punch_in:row.punch_in_image_url,punch_out:row.punch_out_image_url}));
}
module.exports={teamAttendancePhotos};
