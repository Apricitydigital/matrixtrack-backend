function isOwner(user) {
  let permissions = user?.permissions;
  if (typeof permissions === 'string') { try { permissions = JSON.parse(permissions); } catch (_) { return false; } }
  const owners = [process.env.SUPER_ADMIN_EMAIL || 'mtadmin@apricitydigital.in',process.env.SUPER_ADMIN_DB_EMAIL || 'admin@gmail.com'].map(e => e.trim().toLowerCase());
  return user?.role === 'admin' && !user.is_deleted && permissions?.is_active !== false && owners.includes(String(user.email).trim().toLowerCase());
}
module.exports = {isOwner};
