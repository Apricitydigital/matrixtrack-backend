const pool = require('../config/db');
const logger = require('../utils/logger');
const { getPermissionCityFilter } = require('../middleware/permissionMiddleware');

const VALID_LEAVE_TYPES = new Set(['MEDICAL', 'CASUAL', 'PAID']);
const VALID_PERIODS = new Set(['monthly', 'quarterly', 'half_yearly', 'yearly']);


const getPeriodStart = (period) => {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth(); // 0-based

  if (period === 'monthly') {
    return new Date(year, month, 1);
  }
  if (period === 'quarterly') {
    const q = Math.floor(month / 3);
    return new Date(year, q * 3, 1);
  }
  if (period === 'half_yearly') {
    return month < 6 ? new Date(year, 0, 1) : new Date(year, 6, 1);
  }
  // yearly
  return new Date(year, 0, 1);
};


const moduleName='self-attendance-leave-allocation';
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
const wrap=handler=>async(req,res)=>{try{await handler(req,res);}catch(error){if(!error.status)logger.error('[LeaveAllocations]',error);res.status(error.status||500).json({success:false,message:error.status?error.message:'Unable to process leave allocations.'});}};
const scope=(req,action='view')=>getPermissionCityFilter(req,moduleName,action);
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function visibleEmployee(req,db,action='view',lock=false){
 if(!uuid.test(req.params.id||''))fail('Invalid employee ID.');
 const row=(await db.query(`SELECT p.id,p.full_name,p.emp_code,p.is_active FROM self_attendance_employees p
 LEFT JOIN wards w ON w.ward_id=p.kothi_id
 LEFT JOIN zones z ON z.zone_id=COALESCE(w.zone_id,(SELECT zone_id FROM sectors WHERE sector_id=w.sector_id))
 WHERE p.id=$1 ${action==='write'?'AND p.is_active=TRUE':''} AND ($2::int[] IS NULL OR COALESCE(p.city_id,z.city_id)=ANY($2)) ${lock?'FOR UPDATE OF p':''}`,[req.params.id,scope(req,action)])).rows[0];
 if(!row)fail('Employee not found or outside your assigned city access.',404);
 return row;
}
function validateAllocations(input){
 if(!Array.isArray(input)||input.length>12)fail('Provide up to 12 leave type and period quotas.');
 const seen=new Set();return input.map(a=>{
  if(!a||typeof a!=='object')fail('Invalid leave allocation.');
  const leave_type=String(a.leave_type||'').toUpperCase(),period=String(a.period||'').toLowerCase();
  const raw=a.allocated_count,count=typeof raw==='number'?raw:typeof raw==='string'&&/^\d+$/.test(raw)?Number(raw):NaN;
  if(!VALID_LEAVE_TYPES.has(leave_type)||!VALID_PERIODS.has(period)||!Number.isSafeInteger(count)||count<0||count>2147483647)fail('Choose a valid leave type, period and non-negative whole number.');
  const key=leave_type+':'+period;if(seen.has(key))fail('Each leave type and period can appear only once.');seen.add(key);
  return {leave_type,period,allocated_count:count};
 });
}
const canonical=rows=>JSON.stringify(rows.map(({leave_type,period,allocated_count})=>({leave_type,period,allocated_count:Number(allocated_count)})).sort((a,b)=>(a.leave_type+':'+a.period).localeCompare(b.leave_type+':'+b.period)));
const requireAllocationAccount=async(req,res,next)=>{try{
 const id=req.user?.user_id||req.user?.id||req.user?.userId;
 const user=(await pool.query('SELECT role,permissions,is_deleted FROM users WHERE user_id=$1',[id])).rows[0];
 let permissions=user?.permissions;if(typeof permissions==='string')permissions=JSON.parse(permissions);
 if(!user||!['admin','supervisor'].includes(user.role)||user.is_deleted||permissions?.is_active===false)return res.status(403).json({success:false,message:'Active account required.'});
 next();
}catch(error){res.status(503).json({success:false,message:'Unable to check allocation access.'});}};
const getAllocationEmployees=wrap(async(req,res)=>{
 const search=String(req.query.search||'').trim();if(search.length>100)fail('Search must be at most 100 characters.');
 const ids={};for(const key of ['city_id','zone_id','site_id']){const value=String(req.query[key]||'');if(value&&(!/^\d+$/.test(value)||Number(value)<1||Number(value)>2147483647))fail('Invalid location filter.');ids[key]=value?Number(value):null;}
 const page=Math.max(1,Math.min(100000,parseInt(req.query.page,10)||1));
 const all=(await pool.query(`SELECT p.id,p.full_name,p.emp_code,p.mobile,p.is_active,
 COALESCE(p.city_id,z.city_id) city_id,c.city_name,z.zone_id,z.zone_name,w.ward_id site_id,w.ward_name site_name
 FROM self_attendance_employees p LEFT JOIN wards w ON w.ward_id=p.kothi_id
 LEFT JOIN zones z ON z.zone_id=COALESCE(w.zone_id,(SELECT zone_id FROM sectors WHERE sector_id=w.sector_id))
 LEFT JOIN cities c ON c.city_id=COALESCE(p.city_id,z.city_id)
 WHERE ($1::int[] IS NULL OR COALESCE(p.city_id,z.city_id)=ANY($1)) ORDER BY p.full_name,p.id`,[scope(req)])).rows;
 const rows=all.filter(p=>(!ids.city_id||p.city_id===ids.city_id)&&(!ids.zone_id||p.zone_id===ids.zone_id)&&(!ids.site_id||p.site_id===ids.site_id)&&(!search||[p.full_name,p.emp_code,p.mobile].some(v=>String(v||'').toLowerCase().includes(search.toLowerCase()))));
 const data=rows.slice((page-1)*25,page*25);
 const allocations=data.length?(await pool.query('SELECT self_attendance_id,leave_type,period,allocated_count FROM self_attendance_leave_allocations WHERE self_attendance_id=ANY($1::uuid[]) ORDER BY leave_type,period',[data.map(p=>p.id)])).rows:[];
 const unique=(key,name)=>[...new Map(all.filter(p=>p[key]).map(p=>[p[key],{id:p[key],name:p[name],city_id:p.city_id,zone_id:p.zone_id}])).values()];
 res.json({success:true,data:data.map(p=>({...p,allocations:allocations.filter(a=>a.self_attendance_id===p.id)})),filters:{cities:unique('city_id','city_name'),zones:unique('zone_id','zone_name'),sites:unique('site_id','site_name')},pagination:{page,total:rows.length,pages:Math.max(1,Math.ceil(rows.length/25))}});
});
const getLeaveAllocations=wrap(async(req,res)=>{
 const employee=await visibleEmployee(req,pool);
 const [alloc,week]=await Promise.all([pool.query(`SELECT leave_type,period,allocated_count,updated_at,u.name updated_by_name FROM self_attendance_leave_allocations a LEFT JOIN users u ON u.user_id=a.updated_by WHERE self_attendance_id=$1 ORDER BY leave_type,period`,[employee.id]),pool.query('SELECT week_off_days FROM self_attendance_week_off WHERE self_attendance_id=$1',[employee.id])]);
 res.json({success:true,data:{employee,allocations:alloc.rows,week_off:week.rows[0]||{week_off_days:[]}}});
});
const setLeaveAllocations=wrap(async(req,res)=>{
 const actor=req.user?.user_id||req.user?.id||req.user?.userId;if(!actor)fail('Unauthorized.',401);
 const body=req.body||{};const allocations=body.allocations===undefined?null:validateAllocations(body.allocations);
 if(allocations===null&&body.week_off_days===undefined)fail('Provide allocations to update.');
 if(body.replace_allocations!==undefined&&typeof body.replace_allocations!=='boolean')fail('Invalid allocation update mode.');
 const expected=body.replace_allocations?validateAllocations(body.expected_allocations):null;
 if(body.week_off_days!==undefined){
  if(!Array.isArray(body.week_off_days)||body.week_off_days.some(d=>!Number.isInteger(d)||d<0||d>6)||new Set(body.week_off_days).size!==body.week_off_days.length)fail('Choose valid unique week-off days.');

 }
 const client=await pool.connect();try{
  await client.query('BEGIN');
  const employee=await visibleEmployee(req,client,'write',true);
  const oldAlloc=(await client.query('SELECT leave_type,period,allocated_count FROM self_attendance_leave_allocations WHERE self_attendance_id=$1 ORDER BY leave_type,period',[employee.id])).rows;
  const oldWeek=(await client.query('SELECT week_off_days FROM self_attendance_week_off WHERE self_attendance_id=$1',[employee.id])).rows[0]?.week_off_days||[];
  if(expected&&canonical(expected)!==canonical(oldAlloc))fail('Allocations changed. Close and reopen the employee to load the latest values.',409);
  if(body.replace_allocations){if(allocations===null)fail('Provide the complete allocation list.');await client.query("DELETE FROM self_attendance_leave_allocations WHERE self_attendance_id=$1 AND NOT ((leave_type||':'||period)=ANY($2::text[]))",[employee.id,allocations.map(a=>a.leave_type+':'+a.period)]);}
  for(const a of allocations||[])await client.query(`INSERT INTO self_attendance_leave_allocations(self_attendance_id,leave_type,period,allocated_count,created_by,updated_by)
   VALUES($1,$2,$3,$4,$5,$5) ON CONFLICT(self_attendance_id,leave_type,period) DO UPDATE SET allocated_count=EXCLUDED.allocated_count,updated_by=EXCLUDED.updated_by,updated_at=NOW() WHERE self_attendance_leave_allocations.allocated_count IS DISTINCT FROM EXCLUDED.allocated_count`,[employee.id,a.leave_type,a.period,a.allocated_count,actor]);
  if(body.week_off_days!==undefined)await client.query(`INSERT INTO self_attendance_week_off(self_attendance_id,week_off_days,created_by,updated_by) VALUES($1,$2,$3,$3)
   ON CONFLICT(self_attendance_id) DO UPDATE SET week_off_days=EXCLUDED.week_off_days,updated_by=EXCLUDED.updated_by,updated_by_self_attendance=NULL,effective_from=(NOW() AT TIME ZONE 'Asia/Kolkata')::date,updated_at=NOW()`,[employee.id,body.week_off_days,actor]);
  const final=(await client.query('SELECT leave_type,period,allocated_count FROM self_attendance_leave_allocations WHERE self_attendance_id=$1 ORDER BY leave_type,period',[employee.id])).rows;
  const oldValues={allocations:oldAlloc,week_off_days:oldWeek},newValues={allocations:final,week_off_days:body.week_off_days??oldWeek};
  if(canonical(oldAlloc)!==canonical(final)||JSON.stringify(oldWeek)!==JSON.stringify(newValues.week_off_days)){
   const name=(await client.query('SELECT name FROM users WHERE user_id=$1',[actor])).rows[0]?.name||'Unknown';
   await client.query(`INSERT INTO self_attendance_leave_allocation_logs(self_attendance_id,actor_user_id,actor_name,change_summary,old_values,new_values) VALUES($1,$2,$3,$4,$5,$6)`,[employee.id,actor,name,`Leave allocations updated by ${name}`,JSON.stringify(oldValues),JSON.stringify(newValues)]);
  }
  await client.query('COMMIT');res.json({success:true,message:'Leave allocations saved.',data:newValues});
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
});
const getAllocationLogs=wrap(async(req,res)=>{
 const employee=await visibleEmployee(req,pool);
 const rows=(await pool.query('SELECT id,actor_user_id,actor_name,change_summary,old_values,new_values,created_at FROM self_attendance_leave_allocation_logs WHERE self_attendance_id=$1 ORDER BY created_at DESC,id DESC LIMIT 50',[employee.id])).rows;
 res.json({success:true,data:rows});
});

/**
 * @desc    Get leave balance for the authenticated self_attendance
 * @route   GET /self-attendance/leave/balance
 *
 * Returns per leave-type remaining count for the current period.
 * If no allocation exists for a type, returns null (unlimited / not configured).
 */
const getMyLeaveBalance = async (req, res) => {
  const { self_attendance_id } = req.self_attendance || {};
  if (!self_attendance_id) {
    return res.status(401).json({ success: false, message: 'Unauthorized self_attendance session.' });
  }

  try {
    // Get all allocations for this self_attendance
    const allocResult = await pool.query(
      'SELECT leave_type, period, allocated_count FROM self_attendance_leave_allocations WHERE self_attendance_id = $1',
      [self_attendance_id]
    );

    const balance = {};

    for (const alloc of allocResult.rows) {
      const periodStart = getPeriodStart(alloc.period);
      // Count approved leaves in this period for this leave type
      const usedResult = await pool.query(
        `SELECT COUNT(*) AS used
         FROM self_attendance_leave_requests
         WHERE self_attendance_id = $1
           AND leave_type = $2
           AND status = 'approved'
           AND requested_date >= $3`,
        [self_attendance_id, alloc.leave_type, periodStart.toISOString().slice(0, 10)]
      );
      const used = parseInt(usedResult.rows[0]?.used || 0, 10);
      const remaining = Math.max(0, alloc.allocated_count - used);

      // Store the minimum remaining across periods for this leave_type (most restrictive wins)
      if (balance[alloc.leave_type] === undefined || remaining < balance[alloc.leave_type].remaining) {
        balance[alloc.leave_type] = {
          leave_type: alloc.leave_type,
          period: alloc.period,
          allocated: alloc.allocated_count,
          used,
          remaining,
        };
      }
    }

    // Also fetch week off days
    const weekOffResult = await pool.query(
      "SELECT self_attendance_week_off_days_at($1,(NOW() AT TIME ZONE 'Asia/Kolkata')::date) AS week_off_days",
      [self_attendance_id]
    );

    return res.json({
      success: true,
      data: {
        balance: Object.values(balance),
        week_off_days: weekOffResult.rows[0]?.week_off_days || [],
      },
    });
  } catch (error) {
    logger.error('[LeaveAllocations] getMyLeaveBalance error:', error);
    return res.status(500).json({ success: false, message: 'Unable to fetch leave balance.' });
  }
};

module.exports = {
  getAllocationEmployees,
  requireAllocationAccount,
  getLeaveAllocations,
  setLeaveAllocations,
  getAllocationLogs,
  getMyLeaveBalance,
};
