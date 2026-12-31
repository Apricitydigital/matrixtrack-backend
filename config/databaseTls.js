const fs = require('node:fs');
const path = require('node:path');
const { X509Certificate } = require('node:crypto');

module.exports = function databaseTls(env) {
  const ssl = { rejectUnauthorized: true };
  const file = env.DB_SSL_CA_FILE ||
    (/\.ap-south-1\.rds\.amazonaws\.com$/i.test(env.DB_HOST || '') &&
      path.join(__dirname, 'ap-south-1-bundle.pem'));
  if (file) {
    const ca = fs.readFileSync(file, 'utf8');
    if (!new X509Certificate(ca).ca) throw new Error('Expected a database CA certificate');
    ssl.ca = ca;
  }
  return ssl;
};
