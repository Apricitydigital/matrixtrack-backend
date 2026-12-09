const {test}=require('node:test'),assert=require('node:assert/strict');
const {defaultMessageSettings,normalizeMessageSettings,chooseMessage}=require('../utils/siteReminderMessages');
test('20 ready messages per kind, a selectable random pool and a fixed message',()=>{
 const settings=defaultMessageSettings();for(const type of ['punch-in','punch-out'])assert.equal(settings[type].messages.length,20);
 const config=settings['punch-out'];config.messages.forEach((item,i)=>{item.enabled=i===3||i===9;});
 assert.equal(chooseMessage(config,()=>0).id,'punch-out-4');assert.equal(chooseMessage(config,()=>0.999).id,'punch-out-10');
 config.mode='fixed';config.fixed_id='punch-out-6';assert.equal(chooseMessage(config,()=>0).id,'punch-out-6');assert.equal(chooseMessage(config,()=>0.999).id,'punch-out-6');
 const next=defaultMessageSettings();assert.equal(next['punch-out'].mode,'random','Defaults are independent copies');
});
test('invalid templates/modes cannot be saved and omitted kinds preserve their settings',()=>{
 for(const mutate of [c=>{c.mode='broadcast';},c=>{c.messages=[];},c=>{c.messages.push({...c.messages[0]});},c=>{c.messages[0].title=' ';},c=>{c.messages[0].message='x'.repeat(501);},c=>{c.messages[1].id=c.messages[0].id;},c=>{c.messages.forEach(m=>{m.enabled=false;});},c=>{c.fixed_id='missing';}]){
  const settings=defaultMessageSettings();mutate(settings['punch-out']);assert.throws(()=>normalizeMessageSettings(settings));
 }
 const before=defaultMessageSettings();before['punch-out'].mode='fixed';const saved=normalizeMessageSettings({'punch-in':defaultMessageSettings()['punch-in']},before);assert.equal(saved['punch-out'].mode,'fixed');
});
