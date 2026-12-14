const router=require('express').Router(),pool=require('../config/db');
const {getPermissionCityFilter}=require('../middleware/permissionMiddleware');
const {getSelfAttendanceFeatureSettings}=require('../utils/selfAttendanceFeatureSettings');
const {ensureSelfAttendanceGeofenceSchema}=require('../utils/selfAttendanceGeofenceSchema');
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
const wrap=fn=>async(req,res)=>{try{await getSelfAttendanceFeatureSettings();await ensureSelfAttendanceGeofenceSchema();await fn(req,res);}catch(e){if(!e.status)console.error('[Site geofence policy]',e.message);res.status(e.status||500).json({success:false,message:e.status?e.message:'Unable to manage site geofencing.'});}};
const scope=req=>getPermissionCityFilter(req,'self-attendance-geofencing','write');
const locationSql=`FROM wards w LEFT JOIN sectors sec ON sec.sector_id=w.sector_id LEFT JOIN zones z ON z.zone_id=COALESCE(w.zone_id,sec.zone_id) LEFT JOIN cities c ON c.city_id=z.city_id`;
const parseCoord=(value)=>{if(value===undefined||value===null||(typeof value==='string'&&!value.trim()))return null;if(typeof value==='boolean'||typeof value==='object')return NaN;const n=Number(value);return Number.isFinite(n)?n:NaN;};
const parseRadius=(value)=>{if(value===undefined||value===null||(typeof value==='string'&&!value.trim()))return null;if(typeof value==='boolean'||typeof value==='object')return NaN;const n=Number(value);return Number.isInteger(n)?n:NaN;};
router.get('/',wrap(async(req,res)=>{
 const search=String(req.query.search||'').trim();if(search.length>100)fail('Search must be at most 100 characters.');
 const ids={};for(const key of ['city_id','zone_id']){const raw=String(req.query[key]||'');if(raw&&(!/^\d+$/.test(raw)||Number(raw)<1||Number(raw)>2147483647))fail('Invalid location filter.');ids[key]=raw?Number(raw):null;}
 const page=Math.max(1,Math.min(100000,parseInt(req.query.page,10)||1)),settings=await getSelfAttendanceFeatureSettings();
 const rows=(await pool.query(`SELECT w.ward_id site_id,w.ward_name site_name,z.zone_id,z.zone_name,c.city_id,c.city_name,
  COALESCE(p.policy,'default') policy,p.latitude,p.longitude,p.radius_meters,p.updated_at::text version,
  CASE p.policy WHEN 'required' THEN TRUE WHEN 'optional' THEN FALSE ELSE $2::boolean END AS effective_required
  ${locationSql} LEFT JOIN self_attendance_geofence_site_policies p ON p.site_id=w.ward_id
  WHERE ($1::int[] IS NULL OR z.city_id=ANY($1)) ORDER BY c.city_name,z.zone_name,w.ward_name,w.ward_id`,[scope(req),settings.geofence_enforcement_enabled===true])).rows;
 const filtered=rows.filter(r=>(!ids.city_id||r.city_id===ids.city_id)&&(!ids.zone_id||r.zone_id===ids.zone_id)&&(!search||[r.site_name,r.city_name,r.zone_name].some(v=>String(v||'').toLowerCase().includes(search.toLowerCase()))));
 const selected=filtered.slice((page-1)*50,page*50);
 const coverage=selected.length?(await pool.query(`SELECT p.kothi_id site_id,COUNT(*)::int total_accounts,
  COUNT(*) FILTER(WHERE EXISTS(SELECT 1 FROM self_attendance_geofences g WHERE g.self_attendance_id=p.id AND g.is_active=TRUE)
   OR EXISTS(SELECT 1 FROM self_attendance_geofence_site_policies sp WHERE sp.site_id=p.kothi_id AND sp.policy='required' AND sp.latitude IS NOT NULL AND sp.longitude IS NOT NULL))::int approved_accounts
  FROM self_attendance_employees p WHERE p.is_active=TRUE AND p.kothi_id=ANY($1::int[]) GROUP BY p.kothi_id`,[selected.map(r=>r.site_id)])).rows:[];
 const pending=selected.length?(await pool.query("SELECT kothi_id site_id,COUNT(*)::int pending_requests FROM self_attendance_geofence_requests WHERE status='pending' AND kothi_id=ANY($1::int[]) GROUP BY kothi_id",[selected.map(r=>r.site_id)])).rows:[];
 const pendingBySite=new Map(pending.map(r=>[r.site_id,r.pending_requests]));
 const bySite=new Map(coverage.map(r=>[r.site_id,r]));
 const data=selected.map(r=>{const counts=bySite.get(r.site_id)||{total_accounts:0,approved_accounts:0};return {...r,...counts,pending_requests:pendingBySite.get(r.site_id)||0,missing_accounts:counts.total_accounts-counts.approved_accounts};});
 const unique=(key,name)=>[...new Map(rows.filter(r=>r[key]).map(r=>[r[key],{id:r[key],name:r[name],city_id:r.city_id}])).values()];
 res.json({success:true,data,default_required:settings.geofence_enforcement_enabled===true,filters:{cities:unique('city_id','city_name'),zones:unique('zone_id','zone_name')},pagination:{page,total:filtered.length,pages:Math.max(1,Math.ceil(filtered.length/50))}});
}));
router.patch('/:siteId',wrap(async(req,res)=>{
 const raw=String(req.params.siteId||''),policy=req.body?.policy;
 if(!/^\d+$/.test(raw)||Number(raw)<1||Number(raw)>2147483647)fail('Invalid site.');
 if(!['required','optional','default'].includes(policy))fail('Select Required, Optional or Use global default.');
 if(!Object.hasOwn(req.body,'expected_updated_at'))fail('Refresh the saved site policy before updating.',409);
 const lat=parseCoord(req.body?.latitude),lng=parseCoord(req.body?.longitude),radius=parseRadius(req.body?.radius_meters);
 if((lat!==null||lng!==null)&&(Number.isNaN(lat)||Number.isNaN(lng)||lat===null||lng===null||Math.abs(lat)>90||Math.abs(lng)>180)){
  fail('Valid latitude (-90 to 90) and longitude (-180 to 180) are required.');
 }
 if(radius!==null&&(Number.isNaN(radius)||radius<25||radius>1000))fail('Radius must be an integer between 25 and 1000 meters.');
 const client=await pool.connect();try{
  await client.query('BEGIN');
  const site=(await client.query(`SELECT w.ward_id ${locationSql} WHERE w.ward_id=$1 AND ($2::int[] IS NULL OR z.city_id=ANY($2)) FOR UPDATE OF w`,[Number(raw),scope(req)])).rows[0];
  if(!site)fail('Site not found or outside assigned city access.',404);
  const before=(await client.query('SELECT policy,latitude,longitude,radius_meters,updated_at::text version FROM self_attendance_geofence_site_policies WHERE site_id=$1',[Number(raw)])).rows[0];
  if((req.body.expected_updated_at??null)!==(before?.version??null))fail('Site policy changed. Refresh before saving.',409);
  const previous=before?.policy||'default',actor=req.user.user_id||req.user.id||req.user.userId;
  const nextLat=lat!==null?lat:(before?.latitude??null),nextLng=lng!==null?lng:(before?.longitude??null);
  const nextRadius=radius!==null?radius:(before?.radius_meters??(nextLat!==null?150:null));
  const coordsChanged=nextLat!==(before?.latitude??null)||nextLng!==(before?.longitude??null)||nextRadius!==(before?.radius_meters??null);
  if(previous!==policy||coordsChanged){
   if(policy==='default')await client.query('DELETE FROM self_attendance_geofence_site_policies WHERE site_id=$1',[Number(raw)]);
   else await client.query(`INSERT INTO self_attendance_geofence_site_policies(site_id,policy,latitude,longitude,radius_meters,updated_by) VALUES($1,$2,$3,$4,$5,$6)
    ON CONFLICT(site_id) DO UPDATE SET policy=EXCLUDED.policy,latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,radius_meters=EXCLUDED.radius_meters,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,[Number(raw),policy,nextLat,nextLng,nextRadius,actor]);
   if(previous!==policy)await client.query('INSERT INTO self_attendance_geofence_site_policy_logs(site_id,actor_user_id,old_policy,new_policy) VALUES($1,$2,$3,$4)',[Number(raw),actor,previous,policy]);
  }
  await client.query('COMMIT');res.json({success:true,message:'Site geofencing policy saved.',data:{site_id:Number(raw),policy,latitude:nextLat,longitude:nextLng,radius_meters:nextRadius}});
 }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
}));
module.exports=router;
