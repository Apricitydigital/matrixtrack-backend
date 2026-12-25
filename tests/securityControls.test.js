const {test} = require('node:test');
const assert = require('node:assert/strict');
const {X509Certificate} = require('node:crypto');
const tls = require('node:tls');
const databaseTls = require('../config/databaseTls');
const issue = require('../utils/adminLoginOtp');

test('the database pool verifies certificates and loads Mumbai RDS roots',()=>{
  const ssl=databaseTls({DB_HOST:'sample.ap-south-1.rds.amazonaws.com'});
  assert.equal(ssl.rejectUnauthorized,true);
  const roots=ssl.ca.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  assert.ok(roots.length);
  for(const pem of roots){
    const root=new X509Certificate(pem);
    assert.ok(root.ca && root.verify(root.publicKey));
    assert.match(root.subject,/Amazon RDS ap-south-1 Root CA/);
  }
  tls.createSecureContext(ssl);
  assert.deepEqual(databaseTls({DB_HOST:'custom.example'}),{rejectUnauthorized:true});
  assert.throws(()=>databaseTls({DB_SSL_CA_FILE:__filename}));
});

const user={user_id:7,email:'admin@example.invalid'};
test('admin verification emails the stored six-digit code without logging it',async t=>{
  const calls=[];
  const pool={query:async(sql,args)=>calls.push(args)};
  const logged=[];
  for(const k of ['log','warn','error','info']) t.mock.method(console,k,(...args)=>logged.push(args));
  const start=Date.now();
  assert.equal(await issue(pool,user,async (to,otp)=>{
    assert.equal(to,user.email);
    assert.match(otp,/^[0-9]{6}$/);
    assert.equal(otp,calls[0][0]);
    return {success:true};
  }),true);
  assert.equal(calls.length,1);
  assert.ok(calls[0][1]>=start+300000 && calls[0][1]<=Date.now()+300000);
  assert.deepEqual(logged,[]);
});

test('failed delivery only clears the matching sign-in attempt',async()=>{
  for(const send of [async()=>({success:false}),async()=>{throw Error('provider failed');}]){
    const queries=[];
    const pool={query:async(sql,args)=>queries.push({sql,args})};
    assert.equal(await issue(pool,user,send),false);
    assert.equal(queries.length,2);
    assert.match(queries[1].sql,/WHERE login_otp = \$1 AND login_otp_expiry = \$2 AND user_id = \$3/);
    assert.deepEqual(queries[1].args,queries[0].args);
  }
});
