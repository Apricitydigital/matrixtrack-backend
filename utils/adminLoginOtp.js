const { randomInt } = require('node:crypto');

module.exports = async function adminLoginOtp(pool, user, sendOTPEmail) {
  const otp = String(randomInt(100000, 1000000));
  const expiry = new Date(Date.now() + 5 * 60000);
  const params = [otp, expiry, user.user_id];
  await pool.query(
    'UPDATE users SET login_otp = $1, login_otp_expiry = $2 WHERE user_id = $3', params
  );
  try {
    const result = await sendOTPEmail(user.email, otp);
    if (result?.success) return true;
  } catch {
    // Provider exceptions can contain message contents.
  }
  // A failed delivery must not invalidate a newer sign-in attempt.
  await pool.query(
    'UPDATE users SET login_otp = NULL, login_otp_expiry = NULL WHERE login_otp = $1 AND login_otp_expiry = $2 AND user_id = $3',
    params
  );
  return false;
};
