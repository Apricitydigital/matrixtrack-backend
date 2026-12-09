// Direct Google FCM HTTP v1 delivery. Credentials stay on the backend.
const fs = require('fs');
const crypto = require('crypto');
const axios = require('axios');
let cachedToken;
let pendingToken;
function credentials() {
  const dedicated = process.env.MATRIXTRACK_FIREBASE_SERVICE_ACCOUNT_JSON || process.env.MATRIXTRACK_GOOGLE_APPLICATION_CREDENTIALS;
  const raw = dedicated ? process.env.MATRIXTRACK_FIREBASE_SERVICE_ACCOUNT_JSON : process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const file = dedicated ? process.env.MATRIXTRACK_GOOGLE_APPLICATION_CREDENTIALS : process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!raw && !file) throw new Error('Configure MATRIXTRACK_FIREBASE_SERVICE_ACCOUNT_JSON or MATRIXTRACK_GOOGLE_APPLICATION_CREDENTIALS on the backend.');
  let account;
  try { account = JSON.parse(raw || fs.readFileSync(file, 'utf8')); }
  catch (_) { throw new Error('Unable to read valid Firebase service account JSON.'); }
  if (!account.project_id || !account.client_email || !account.private_key) throw new Error('Invalid Firebase service account configuration.');
  if (process.env.MATRIXTRACK_FIREBASE_PROJECT_ID && account.project_id !== process.env.MATRIXTRACK_FIREBASE_PROJECT_ID) throw new Error('Firebase project does not match MATRIXTRACK_FIREBASE_PROJECT_ID.');
  return account;
}
function firebaseStatus() {
  try { return { configured: true, project_id: credentials().project_id }; }
  catch (_) { return { configured: false, project_id: null }; }
}
async function accessToken(account) {
  if (cachedToken?.project === account.project_id && cachedToken.expires > Date.now() + 60000) return cachedToken.value;
  if (!pendingToken) pendingToken = (async () => {
    const now = Math.floor(Date.now() / 1000);
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iss: account.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
    const signature = crypto.sign('RSA-SHA256', Buffer.from(unsigned), account.private_key).toString('base64url');
    const response = await axios.post('https://oauth2.googleapis.com/token', new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }).toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 12000 });
    if (!response.data?.access_token) throw new Error('Google did not return an access token.');
    cachedToken = { project: account.project_id, value: response.data.access_token, expires: Date.now() + Number(response.data.expires_in || 3600) * 1000 };
    return cachedToken.value;
  })().finally(() => { pendingToken = null; });
  return pendingToken;
}
function notificationChannel(item) {
  return /punch|attendance/.test(item.type || '') || item.metadata?.category === 'attendance' ? 'matrixtrack-attendance' : 'matrixtrack-general';
}
function buildMessage(token, item) {
  const data = { product: 'matrixtrack', type: item.type || 'general', notification_id: String(item.id || ''), self_attendance_id: String(item.self_attendance_id || ''), metadata: item.metadata || {} };
  return { message: {
    token,
    notification: { title: item.title || 'MatrixTrack', body: item.message || 'You have a new update.' },
    // Expo's native Android handler exposes JSON in data.body as content.data.
    data: { body: JSON.stringify(data) },
    android: { restricted_package_name: 'com.apricitydigital.attendeaseApp', priority: 'HIGH', ttl: '900s', notification: { channel_id: notificationChannel(item), sound: 'default', tag: `matrixtrack:${item.id || item.type || 'general'}` } },
  } };
}
async function sendFirebasePush(token, item) {
  const account = credentials();
  const bearer = await accessToken(account);
  try {
    await axios.post(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`, buildMessage(token, item), { headers: { Authorization: `Bearer ${bearer}` }, timeout: 12000 });
  } catch (error) {
    if (error.response?.status === 401) cachedToken = null;
    const details = error.response?.data?.error?.details || [];
    const code = details.find(d => d['@type'] === 'type.googleapis.com/google.firebase.fcm.v1.FcmError')?.errorCode;
    // Configuration, IAM and sender mismatch errors must not deactivate valid devices.
    throw Object.assign(new Error(`FCM delivery failed (${code || error.response?.status || 'network'}).`), { invalidToken: code === 'UNREGISTERED' });
  }
}
module.exports = { sendFirebasePush, firebaseStatus, buildMessage, notificationChannel };
