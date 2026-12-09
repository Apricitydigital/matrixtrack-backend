const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('fs'),crypto=require('crypto');
function load({code,status=400,env}={}) {
 const {privateKey,publicKey}=crypto.generateKeyPairSync('rsa',{modulusLength:2048});
 const account={project_id:'matrixtrack-test',client_email:'test@example.test',private_key:privateKey.export({type:'pkcs8',format:'pem'})};
 const calls=[];const module={exports:{}};
 vm.runInNewContext(fs.readFileSync('utils/firebasePush.js','utf8'),{module,Buffer,URLSearchParams,Date,process:{env:env||{FIREBASE_SERVICE_ACCOUNT_JSON:JSON.stringify(account)}},require:n=>{
  if(n==='fs')return fs;if(n==='crypto')return crypto;if(n==='axios')return {post:async(url,body,options)=>{calls.push({url,body,options});if(url.includes('oauth2'))return {data:{access_token:'test-access',expires_in:3600}};if(code)throw {response:{status,data:{error:{details:[{'@type':'type.googleapis.com/google.firebase.fcm.v1.FcmError',errorCode:code}]}}}};return {data:{name:'accepted'}};}};throw Error(n);
 }});return {...module.exports,calls,publicKey};
}
test('FCM signs a scoped OAuth assertion, caches access token and preserves native Expo payload',async()=>{
 const f=load();const item={id:'n1',self_attendance_id:'person',type:'punch-out-reminder',title:'Time to go',message:'Punch out',metadata:{site_id:1}};
 await f.sendFirebasePush('device',item);await f.sendFirebasePush('device',item);
 const auth=f.calls.filter(c=>c.url.includes('oauth2'));assert.equal(auth.length,1);
 const jwt=new URLSearchParams(auth[0].body).get('assertion').split('.');assert.equal(crypto.verify('RSA-SHA256',Buffer.from(jwt.slice(0,2).join('.')),f.publicKey,Buffer.from(jwt[2],'base64url')),true);
 const claims=JSON.parse(Buffer.from(jwt[1],'base64url'));assert.equal(claims.scope,'https://www.googleapis.com/auth/firebase.messaging');assert.equal(claims.exp-claims.iat,3600);
 const send=f.calls[1];assert.match(send.url,/\/v1\/projects\/matrixtrack-test\/messages:send$/);assert.equal(send.options.headers.Authorization,'Bearer test-access');
 assert.equal(send.body.message.token,'device');assert.equal(send.body.message.android.ttl,'900s');assert.equal(send.body.message.android.notification.channel_id,'matrixtrack-attendance');assert.equal(send.body.message.android.restricted_package_name,'com.apricitydigital.attendeaseApp');assert.equal(JSON.parse(send.body.message.data.body).product,'matrixtrack');assert.equal(JSON.parse(send.body.message.data.body).metadata.site_id,1);
 assert.equal(f.buildMessage('device',{type:'leave-request'}).message.android.notification.channel_id,'matrixtrack-general');
});
test('only UNREGISTERED disables devices; absent credentials are visible without exposing secrets',async()=>{
 for(const code of ['UNREGISTERED','SENDER_ID_MISMATCH','INVALID_ARGUMENT']){const f=load({code});await assert.rejects(f.sendFirebasePush('token',{}),e=>e.invalidToken===(code==='UNREGISTERED'));}
 const f=load({env:{}});assert.equal(f.firebaseStatus().configured,false);await assert.rejects(f.sendFirebasePush('token',{}),/Configure MATRIXTRACK_FIREBASE/);
 const malformed=load({env:{FIREBASE_SERVICE_ACCOUNT_JSON:'secret-that-must-not-be-logged'}});await assert.rejects(malformed.sendFirebasePush('token',{}),e=>!e.message.includes('secret-that-must-not-be-logged'));
});
test('MatrixTrack dedicated credentials take precedence and an explicitly mismatched project cannot send',async()=>{
 const account={project_id:'matrixtrack20',client_email:'test@example.test',private_key:'not-used-for-status'};
 const f=load({env:{MATRIXTRACK_FIREBASE_SERVICE_ACCOUNT_JSON:JSON.stringify(account),FIREBASE_SERVICE_ACCOUNT_JSON:'wrong shared credential',MATRIXTRACK_FIREBASE_PROJECT_ID:'matrixtrack20'}});
 assert.equal(f.firebaseStatus().configured,true);assert.equal(f.firebaseStatus().project_id,'matrixtrack20');
 const bad=load({env:{MATRIXTRACK_FIREBASE_SERVICE_ACCOUNT_JSON:JSON.stringify(account),MATRIXTRACK_FIREBASE_PROJECT_ID:'another-project'}});assert.equal(bad.firebaseStatus().configured,false);await assert.rejects(bad.sendFirebasePush('device',{}),/does not match/);assert.equal(bad.calls.length,0);
});
