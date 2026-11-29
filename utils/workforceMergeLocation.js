const {quote,fingerprint}=require('./workforceReview');
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status});};
async function resolveLocation(client,value,allowedCities){
 if(value===undefined)return null;
 if(!value||typeof value!=='object'||![value.cityId,value.siteId].every(id=>/^\d+$/.test(String(id))))fail('Select a final city and physical site.');
 const cityId=Number(value.cityId),siteId=Number(value.siteId);
 if(allowedCities!==null&&!allowedCities.includes(cityId))fail('Final city is outside your write access.',403);
 const row=(await client.query(`SELECT w.ward_id AS site_id,w.ward_name AS site_name,w.zone_id,
 COALESCE((to_jsonb(w)->>'sector_id')::int,w.ward_id) AS ward_id,z.city_id,c.city_name
 FROM wards w JOIN zones z ON z.zone_id=w.zone_id JOIN cities c ON c.city_id=z.city_id
 WHERE w.ward_id=$1 AND z.city_id=$2 FOR SHARE OF w,z,c`,[siteId,cityId])).rows[0];
 if(!row)fail('The selected physical site does not belong to the final city.');
 return {...row,confirmMissingHistory:value.confirmMissingHistory===true};
}
function attachLocation(plan,location){
 if(!location)return plan;
 plan.finalLocation=location;
 plan.fingerprint=fingerprint({merge:plan.fingerprint,finalLocation:location});
 return plan;
}
async function applyLocation(client,plan){
 const l=plan.finalLocation;if(!l)return;
 if(plan.kind==='regular')await client.query('UPDATE employee SET ward_id=$1 WHERE emp_id::text=$2',[l.site_id,plan.targetId]);
 else{
  const cols=(await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='self_attendance_employees'")).rows.map(r=>r.column_name);
  const values={city_id:l.city_id,zone_id:l.zone_id,ward_id:l.ward_id,kothi_id:l.site_id};
  const names=Object.keys(values).filter(n=>cols.includes(n));
  await client.query(`UPDATE self_attendance_employees SET ${names.map((n,i)=>`${quote(n)}=$${i+2}`).join(',')} WHERE id::text=$1`,[plan.targetId,...names.map(n=>values[n])]);
 }
}
module.exports={resolveLocation,attachLocation,applyLocation};
