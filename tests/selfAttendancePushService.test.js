// Provider mocks only. These tests never contact Expo, SNS, or a live database.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
function load({tokens=[],tickets,networkFailure=false,snsFailure=false,fcmFailure=false,invalidFcm=false}={}){
 const queries=[],expo=[],sns=[],firebase=[];
 class Command{constructor(input){this.input=input;}}
 class SNSClient{async send(command){sns.push(command.input);if(snsFailure)throw Object.assign(Error('Endpoint disabled'),{name:'EndpointDisabled'});return {};}}
 const pool={query:async(sql,params)=>{queries.push({sql,params});return {rows:sql.includes('SELECT self_attendance_id, expo_push_token')?tokens:[]};}};
 const module={exports:{}};
 vm.runInNewContext(fs.readFileSync('utils/selfAttendancePushService.js','utf8'),{
  module,console:{warn(){}},process:{env:{}},require:name=>{
   if(name==='../config/db')return pool;
   if(name==='./firebasePush')return {notificationChannel:require('../utils/firebasePush').notificationChannel,sendFirebasePush:async(token,item)=>{firebase.push({token,item});if(fcmFailure)throw Object.assign(Error('FCM failed'),{invalidToken:invalidFcm});}};
   if(name==='axios')return {post:async(url,messages)=>{expo.push({url,messages});if(networkFailure)throw Error('Offline');return {data:{data:tickets||messages.map(()=>({status:'ok'}))}};}};
   if(name==='@aws-sdk/client-sns')return {SNSClient,CreatePlatformEndpointCommand:Command,GetEndpointAttributesCommand:Command,SetEndpointAttributesCommand:Command,PublishCommand:Command};
   throw Error(name);
  },
 });return {send:module.exports.sendPushToSelfAttendances,register:module.exports.registerSelfAttendancePushToken,queries,expo,sns,firebase};
}
const notification={id:'notification-1',self_attendance_id:'self-attendance-1',type:'punch-in-reminder',title:'Punch in',message:'Please mark attendance',metadata:{reminder_date:'2026-10-26'}};
const expoToken={self_attendance_id:notification.self_attendance_id,expo_push_token:'ExponentPushToken[test]',push_provider:'expo'};
test('Expo reminders use the dedicated MatrixTrack attendance channel and preserve reminder metadata',async()=>{
 const f=load({tokens:[expoToken]});const result=await f.send([notification]);assert.equal(result.sent,1);assert.equal(result.failed,0);
 const message=f.expo[0].messages[0];assert.equal(message.channelId,'matrixtrack-attendance');assert.equal(message.data.product,'matrixtrack');assert.equal(message.sound,'default');assert.equal(message.title,notification.title);assert.equal(message.body,notification.message);assert.equal(message.data.metadata.reminder_date,'2026-10-26');
});
test('missing device registrations are reported rather than counted as sent',async()=>{
 const f=load();const result=await f.send([notification]);assert.equal(result.sent,0);assert.equal(result.noDestination,1);assert.equal(f.expo.length,0);assert.equal(f.sns.length,0);
});
test('invalid Expo tokens are disabled and delivery failures are not counted as success',async()=>{
 const f=load({tokens:[expoToken],tickets:[{status:'error',details:{error:'DeviceNotRegistered'}}]});const result=await f.send([notification]);assert.equal(result.sent,0);assert.equal(result.failed,1);assert.equal(result.invalidated,1);assert.ok(f.queries.some(q=>q.sql.includes('SET is_active = FALSE')));
});
test('network failure keeps the token active and reports failed delivery',async()=>{
 const f=load({tokens:[expoToken],networkFailure:true});const result=await f.send([notification]);assert.equal(result.sent,0);assert.equal(result.failed,1);assert.equal(result.invalidated,0);
});
test('Android native tokens use Google even when a legacy SNS ARN is saved',async()=>{
 const f=load({tokens:[{self_attendance_id:notification.self_attendance_id,expo_push_token:'native-token',push_provider:'fcm',platform_endpoint_arn:'arn:test:device'}]});
 assert.equal((await f.send([notification])).sent,1);assert.equal(f.sns.length,0);assert.equal(f.expo.length,0);assert.equal(f.firebase[0].token,'native-token');assert.equal(f.firebase[0].item.title,notification.title);
 const registered=await f.register({selfAttendanceId:notification.self_attendance_id,expoPushToken:'native-token',provider:'fcm',platform:'android'});assert.equal(registered.ok,true);assert.equal(registered.endpointArn,null);assert.equal(f.sns.length,0);
});
test('disabled SNS endpoint is invalidated instead of claiming a successful reminder',async()=>{
 const f=load({tokens:[{self_attendance_id:notification.self_attendance_id,push_provider:'apns',platform_endpoint_arn:'arn:test:device'}],snsFailure:true});const result=await f.send([notification]);assert.equal(result.sent,0);assert.equal(result.failed,1);assert.equal(result.invalidated,1);
});
test('FCM only invalidates unregistered tokens, retaining valid devices on configuration/network failure',async()=>{
 for(const invalidFcm of [true,false]){const f=load({tokens:[{self_attendance_id:notification.self_attendance_id,expo_push_token:'native-token',push_provider:'fcm'}],fcmFailure:true,invalidFcm});const r=await f.send([notification]);assert.equal(r.sent,0);assert.equal(r.failed,1);assert.equal(r.invalidated,Number(invalidFcm));}
});
