# Admin login and database TLS rollout

Run `npm ci --ignore-scripts` and `npm test` in a clean test checkout. Pull requests run the same isolated tests without deployment credentials.

## Before deployment

- Use a staging database hostname that matches the certificate. The shared PostgreSQL pool uses the [AWS Mumbai RDS bundle](https://truststore.pki.rds.amazonaws.com/ap-south-1/ap-south-1-bundle.pem) for regional endpoints. Other hosts use Node's trusted roots. Set `DB_SSL_CA_FILE` to an absolute PEM file path for a custom CA. An invalid path or untrusted certificate must stop connection setup.
- Confirm a staging read succeeds and a deliberately unrelated CA fails. Refresh the public bundle from [AWS RDS certificates](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html) before CA rotation. Never disable verification to restore connectivity.
- Confirm admin sign-in sends a working email code, logs omit the code, and a simulated email failure returns 503. Check a retry works. Limit historical log access and follow the existing retention policy.
- If staging fails, hold deployment and correct the CA or mail configuration. Do not run startup migrations on production for smoke testing.
