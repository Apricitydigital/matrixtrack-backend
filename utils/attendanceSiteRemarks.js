const fs = require('fs');
const path = require('path');
const { buildVisibilityScope } = require('./selfAttendanceAccess');
const schema = fs.readFileSync(path.join(__dirname, '../db/migrations/20261204_attendance_site_remarks.sql'), 'utf8');
const ready = new WeakMap();
async function ensureSiteRemarksSchema(pool) {
  if (!ready.has(pool)) ready.set(pool, pool.query(schema).catch(error => { ready.delete(pool); throw error; }));
  await ready.get(pool);
}
function validDay(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) &&
    !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
}
async function canAccessEmployee(client, req, kind, id) {
  if (!['admin','supervisor'].includes(String(req.user?.role).toLowerCase())) return false;
  if (kind === 'self') {
    const {cte,whereClause,params} = buildVisibilityScope(req.user, req.cityScope, 'pe');
    const values = [...params,id];
    const result = await client.query(`${cte} SELECT pe.id FROM self_attendance_employees pe
      WHERE pe.id::text=$${values.length} AND pe.is_active=true AND ${whereClause}`,values);
    return result.rows.length > 0;
  }
  const values = [id];
  const filters = ['e.emp_id::text=$1'];
  for (const [scope,column] of [[req.cityScope,'z.city_id'],[req.kothiScope,'w.ward_id']]) {
    if (!scope?.all) { values.push(scope?.ids || []); filters.push(`${column}=ANY($${values.length}::int[])`); }
  }
  const result = await client.query(`SELECT e.emp_id FROM employee e JOIN wards w ON w.ward_id=e.ward_id JOIN zones z ON z.zone_id=w.zone_id WHERE ${filters.join(' AND ')}`,values);
  return result.rows.length > 0;
}
function createSiteRemarksHandler(pool, kind) {
  return async (req,res) => {
    const input = req.method === 'PUT' ? req.body : req.query;
    const {employee_id: id,date} = input || {};
    if (!id || !validDay(date) || (kind === 'regular' ? !/^\d+$/.test(String(id)) : !/^[0-9a-f-]{36}$/i.test(String(id))))
      return res.status(400).json({message:'A valid employee and attendance date are required.'});
    if (req.method === 'PUT' && (typeof input.remark !== 'string' || input.remark.length > 2000 || !Object.hasOwn(input,'expected_updated_at')))
      return res.status(400).json({message:'Remark must be at most 2000 characters and include its current version.'});
    let client;
    try {
      await ensureSiteRemarksSchema(pool);
      client = await pool.connect();
      await client.query('BEGIN');
      if (!await canAccessEmployee(client,req,kind,String(id))) {
        await client.query('ROLLBACK'); return res.status(404).json({message:'Employee not found or access denied.'});
      }
      const keys=[kind,String(id),date];
      if (req.method === 'PUT') await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[keys.join(':')]);
      const previous=await client.query(`SELECT r.remark,r.updated_at,u.name AS updated_by_name FROM attendance_site_remarks r
        JOIN users u ON u.user_id=r.updated_by WHERE employee_kind=$1 AND employee_id=$2 AND attendance_date=$3`,keys);
      let data=previous.rows[0] || {remark:'',updated_at:null,updated_by_name:null};
      if (req.method === 'PUT') {
        const version=data.updated_at ? new Date(data.updated_at).toISOString() : null;
        if (version !== input.expected_updated_at) {
          await client.query('ROLLBACK'); return res.status(409).json({message:'This remark changed. Reload it before saving.',data});
        }
        const actor=req.user.user_id || req.user.id;
        const remark=input.remark.trim();
        const saved=await client.query(`INSERT INTO attendance_site_remarks(employee_kind,employee_id,attendance_date,remark,updated_by)
          VALUES($1,$2,$3,$4,$5) ON CONFLICT(employee_kind,employee_id,attendance_date)
          DO UPDATE SET remark=EXCLUDED.remark,updated_by=EXCLUDED.updated_by,updated_at=clock_timestamp() RETURNING remark,updated_at`,[...keys,remark,actor]);
        await client.query(`INSERT INTO attendance_site_remark_history(employee_kind,employee_id,attendance_date,old_remark,new_remark,actor_id)
          VALUES($1,$2,$3,$4,$5,$6)`,[...keys,data.remark,remark,actor]);
        data={...saved.rows[0],updated_by_name:req.user.name || ''};
      }
      await client.query('COMMIT'); return res.json({success:true,data});
    } catch(error) {
      if(client) await client.query('ROLLBACK');
      console.error('Site attendance remark error:',error.message);
      return res.status(500).json({message:'Unable to load or save attendance remarks.'});
    } finally { client?.release(); }
  };
}
module.exports={ensureSiteRemarksSchema,createSiteRemarksHandler,validDay,canAccessEmployee};
