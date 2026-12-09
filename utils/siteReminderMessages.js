const examples = {
  'punch-out': [
    ['Wrap it up, superstar!','Aaj ka kaam done? Jaane se pehle MatrixTrack par punch out kar lo!'],
    ['One last tap before you go','Heading home? Complete your MatrixTrack punch-out before leaving your site.'],
    ['Attendance ka happy ending','Day ko complete karo: site se nikalte waqt punch out karna yaad rahe!'],
    ['Your evening is calling','Shift over? Give your attendance a proper finish with MatrixTrack.'],
    ['Mission almost complete','Bas ek chhota step baaki: MatrixTrack kholo aur punch out kar lo!'],
    ['A little tap, a complete day','Ready to leave? Close today\'s attendance with your punch-out.'],
    ['Clock out with a smile','Aaj ki mehnat recorded hai. Jaane se pehle punch out bhi kar dena!'],
    ['Before the goodbye','Leaving for the day? Your MatrixTrack punch-out is waiting for you.'],
    ['Daily finale, MatrixTrack style','Shift khatam ho gayi? Punch out karo aur apni evening enjoy karo!'],
    ['Your day deserves a finish','Before you leave your site, complete punch-out on MatrixTrack.'],
    ['Last task, best feeling','Attendance ka last step: jaate waqt punch out kar lo!'],
    ['Ready, set, punch out','Finished your shift? Open MatrixTrack and complete your attendance.'],
    ['Good work. Great evening.','Site se nikal rahe ho? MatrixTrack par punch out karna mat bhoolna!'],
    ['Sign off like a pro','Today\'s work deserves a complete record. Punch out when your shift ends.'],
    ['Chhota sa tap, kaam complete','Aaj ki shift ho gayi? Ek punch-out se attendance complete kar lo.'],
    ['Your sign-off reminder','Time to head out? Remember your MatrixTrack punch-out.'],
    ['Evening plans ready?','Plans pe jaane se pehle, shift over ho toh punch out kar lena!'],
    ['Finish strong today','When your workday ends, close your attendance in MatrixTrack.'],
    ['Attendance bhi pack kar lo','Ghar ki taraf nikal rahe ho? Punch out karke apna day complete karo!'],
    ['A neat finish to your day','Shift complete? Take a moment to punch out before leaving.'],
  ],
  'punch-in': [
    ['New day, fresh start!','Site par pahunch gaye? MatrixTrack kholo aur punch in kar lo!'],
    ['Make today official','Ready for your shift? Start your attendance with a MatrixTrack punch-in.'],
    ['Work mode: ready!','Aaj ki shuruaat ek punch-in ke saath. Apni attendance mark karo.'],
    ['Your day starts here','At your assigned site? Remember to punch in on MatrixTrack.'],
    ['Chalo, day start karein','Site par ho toh MatrixTrack mein punch in karna yaad rahe!'],
    ['A fresh attendance page','Starting work? Mark your arrival with a quick MatrixTrack punch-in.'],
    ['Show up. Tap in. Shine.','Ready at your site? Complete your punch-in and start your day.'],
    ['Attendance ka opening shot','Kaam shuru kar rahe ho? Pehle apna MatrixTrack punch-in kar lo.'],
    ['Start with a simple tap','Your shift begins with you. Record your arrival on MatrixTrack.'],
    ['Ready for a productive day?','At work already? Make sure your punch-in is recorded.'],
    ['Nayi subah, naya start','Assigned site par pahunch kar MatrixTrack se punch in kar lena!'],
    ['Let your attendance join you','You are at work. Mark your arrival with a MatrixTrack punch-in.'],
    ['One small step to start','Apne workday ko official banao. Site par ho toh punch in kar lo!'],
    ['A good start counts','Ready for work? Remember today\'s punch-in on MatrixTrack.'],
    ['Clock in, get going','At your worksite? Open MatrixTrack and mark your attendance.'],
    ['Your morning attendance check','Shift start ho rahi hai? Apna punch-in check kar lena!'],
    ['First tap of the workday','Before you settle into work, remember your MatrixTrack punch-in.'],
    ['Shuruaat sahi, attendance sahi','Kaam par aa gaye? MatrixTrack mein punch in karke day start karo.'],
    ['Set your day in motion','Your attendance is waiting. Punch in when you arrive at your site.'],
    ['Welcome to a fresh workday','Site par ready ho? MatrixTrack par punch in karna mat bhoolna!'],
  ],
};
const types = ['punch-in','punch-out'];
const fail = message => { throw Object.assign(new Error(message), {status:400}); };
function defaultMessageSettings() {
  return Object.fromEntries(types.map(type=>[type,{mode:'random',fixed_id:`${type}-1`,messages:examples[type].map(([title,message],i)=>({id:`${type}-${i+1}`,title,message,enabled:true}))}]));
}
function normalizeMessageSettings(value = {}, fallback = defaultMessageSettings()) {
  if (!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).some(key=>!types.includes(key))) fail('Invalid reminder message settings.');
  return Object.fromEntries(types.map(type=>{
    const config = value[type] ?? fallback[type];
    if (!config || !['random','fixed'].includes(config.mode)) fail('Choose Random or Fixed for each reminder.');
    if (!Array.isArray(config.messages) || config.messages.length<1 || config.messages.length>20) fail('Keep between 1 and 20 messages per reminder.');
    const ids = new Set();
    const messages = config.messages.map(item=>{
      if (!item || typeof item.id!=='string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(item.id) || ids.has(item.id)) fail('Message IDs must be unique within each reminder list.');
      ids.add(item.id);
      if (typeof item.title!=='string' || !item.title.trim() || item.title.trim().length>100) fail('Each notification needs a title of 1–100 characters.');
      if (typeof item.message!=='string' || !item.message.trim() || item.message.trim().length>500) fail('Each notification needs a message of 1–500 characters.');
      if (typeof item.enabled!=='boolean') fail('Choose which messages to include in the random list.');
      return {id:item.id,title:item.title.trim(),message:item.message.trim(),enabled:item.enabled};
    });
    const fixed_id = config.fixed_id ?? messages[0].id;
    if (!ids.has(fixed_id)) fail('Select a fixed message from this reminder list.');
    if (config.mode==='random' && !messages.some(item=>item.enabled)) fail('Include at least one message in the random list.');
    return [type,{mode:config.mode,fixed_id,messages}];
  }));
}
function chooseMessage(config, random = Math.random) {
  const options = config.mode==='fixed' ? config.messages.filter(item=>item.id===config.fixed_id) : config.messages.filter(item=>item.enabled);
  const selected = options[Math.min(options.length-1,Math.floor(random()*options.length))];
  return {...selected,title:`MatrixTrack | ${selected.title}`,mode:config.mode};
}
module.exports = {defaultMessageSettings,normalizeMessageSettings,chooseMessage};
