import {nextRun,shouldRun,scheduleTimes} from './schedule.js';
const HOST='org.chatliberate.backup';
let port, counter=0, running=false;
const pending=new Map();
function native(op,args={}) {
  if (!port) {
    port=chrome.runtime.connectNative(HOST);
    port.onMessage.addListener(reply=>{
      const p=pending.get(reply.id);
      if (!p) return;
      pending.delete(reply.id); clearTimeout(p.timer);
      if (reply.ok) p.resolve(reply.result); else p.reject(new Error(reply.error));
    });
    port.onDisconnect.addListener(()=>{
      const reason=chrome.runtime.lastError?.message||'Local backup component disconnected';
      port=undefined;
      for(const p of pending.values()) {clearTimeout(p.timer);p.reject(new Error(reason));}
      pending.clear();
    });
  }
  return new Promise((resolve,reject)=>{
    const requestId=++counter;
    const timer=setTimeout(()=>{pending.delete(requestId);reject(new Error('Local component timed out'));},60000);
    pending.set(requestId,{resolve,reject,timer});
    port.postMessage({op,...args,requestId});
  });
}
async function chatTab() {
  // The dedicated inactive tab avoids navigating or closing any existing user tab.
  const tab=await chrome.tabs.create({url:'https://chatgpt.com/',active:false});
  try {
    for (let i=0;i<60;i++) {
      const info=await chrome.tabs.get(tab.id);
      if (info.status==='complete') {
        try {
          const identity=await chrome.tabs.sendMessage(tab.id,{type:'backup-identity'});
          if (identity?.ok) return {tab,identity};
          if (identity && !identity.ok) throw new Error(identity.error);
        } catch(error) {
          if (!/Receiving end does not exist|Could not establish connection/.test(error.message)) throw error;
        }
      }
      await new Promise(resolve=>setTimeout(resolve,1000));
    }
    throw new Error('ChatGPT did not become available; check login or verification in Edge');
  } catch(error) {await chrome.tabs.remove(tab.id).catch(()=>{});throw error;}
}
async function setupAlarms(config) {
  await chrome.alarms.create('backup-catchup',{periodInMinutes:5});
  const times=scheduleTimes(config), names=new Set(times.map(t=>'backup-daily-'+String(t.hour).padStart(2,'0')+String(t.minute).padStart(2,'0')));
  for(const alarm of await chrome.alarms.getAll())if((alarm.name==='backup-daily'||alarm.name.startsWith('backup-daily-'))&&!names.has(alarm.name))await chrome.alarms.clear(alarm.name);
  for(const time of times)await chrome.alarms.create('backup-daily-'+String(time.hour).padStart(2,'0')+String(time.minute).padStart(2,'0'),{when:nextRun(new Date(),time.hour,time.minute)});
  await native('schedule-evidence',{times,enabled:config.enabled,alarms:await chrome.alarms.getAll()});
}
async function runBackup(trigger='manual',options) {
  if (running) throw new Error('Backup already running');
  running=true;
  let tab;
  await chrome.storage.local.set({lastAttempt:Date.now(),lastError:null});
  await chrome.action.setBadgeText({text:'…'});
  try {
    const c=await native('config');
    if (!c.expectedEmail) throw new Error('Bind the intended account first');
    ({tab}=await chatTab());
    // Automatic and manual entries share this one incremental engine path.
    const reply=await chrome.tabs.sendMessage(tab.id,{type:'backup-run',trigger,options:options&&typeof options==='object'?options:undefined});
    if (!reply?.ok) throw new Error(reply?.error||'Browser backup failed');
    await chrome.action.setBadgeText({text:reply.result.state==='complete'?'OK':'!'});
    return await native('config');
  } catch(error) {
    const reason=String(error.message).slice(0,600);
    await native('run-error',{reason}).catch(()=>{});
    await chrome.storage.local.set({lastError:reason});
    await chrome.action.setBadgeText({text:'!'});
    throw error;
  } finally {
    running=false;
    if (tab) await chrome.tabs.remove(tab.id).catch(()=>{});
    // Allow suspension between backups; Chrome alarms wake the worker next time.
    if (port) {port.disconnect();port=undefined;}
  }
}
async function check(alarm) {
  if(running) return;
  try {
    const c=await native('config');
    await setupAlarms(c);
    const {lastAttempt=0}=await chrome.storage.local.get('lastAttempt');
    if(shouldRun(c,new Date(),lastAttempt)) await runBackup('automatic:'+(alarm?.name||'startup'));
    else if(port) {port.disconnect();port=undefined;}
  } catch(error) {
    await chrome.storage.local.set({lastError:String(error.message).slice(0,600)});
    await chrome.action.setBadgeText({text:'!'});
    if(!running&&port){port.disconnect();port=undefined;}
  }
}
chrome.alarms.onAlarm.addListener(check);
chrome.runtime.onStartup.addListener(check);
chrome.runtime.onInstalled.addListener(()=>{
  check();
  chrome.tabs.create({url:chrome.runtime.getURL('options.html')});
});
chrome.action.onClicked.addListener(()=>chrome.runtime.openOptionsPage());
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  const ownPage=sender.url?.startsWith(chrome.runtime.getURL(''));
  const chatPage=sender.url?.startsWith('https://chatgpt.com/');
  if(message.type==='backup-native' && chatPage) {
    // Binding/settings are available only from our own options page.
    if(!['config','begin','workspace','chunk','progress','finish-workspace','finish','abort','repo-begin','index-page','plan','conversation-refs','conversation-commit','file-unavailable','aux','workspace-finish','run-finish'].includes(message.op)) {
      respond({ok:false,error:'Operation not allowed'});return;
    }
    const {type,op,...args}=message;
    native(op,args).then(result=>respond({ok:true,result})).catch(e=>respond({ok:false,error:e.message}));
    return true;
  }
  if(message.type==='backup-ui' && ownPage) {
    (async()=>{
      if(message.op==='status') return {...await native('config'),running,...await chrome.storage.local.get(['lastError','lastAttempt'])};
      if(message.op==='diagnostics'){
        if(running)throw new Error('Wait for the active backup before checking workspace connections');
        const {tab}=await chatTab();
        try {
          const reply=await chrome.tabs.sendMessage(tab.id,{type:'backup-diagnostics'});
          if(!reply?.ok)throw new Error(reply?.error||'Diagnostics failed');
          return native('diagnostics',{report:{...reply.result,checkedAt:new Date().toISOString(),alarms:await chrome.alarms.getAll()}});
        } finally {await chrome.tabs.remove(tab.id).catch(()=>{});}
      }
      if(message.op==='export'){
        // Offline repository export: never opens a chat tab and never fetches.
        if(running)throw new Error('Wait for the active backup before exporting');
        const c=await native('config');
        if(!c.expectedEmail)throw new Error('Bind the intended account first');
        return native('repo-export-zip',{email:c.expectedEmail,...(message.workspaceId?{workspaceId:message.workspaceId}:{})});
      }
      if(message.op==='current-conversation'){
        // Identify the user's actual chat tab without opening or navigating one.
        // Host permission covers chatgpt.com, so no broad "tabs" permission is
        // needed; tabs without our content script are skipped.
        const tabs=await chrome.tabs.query({url:'https://chatgpt.com/*'});
        const candidates=[...tabs].sort((a,b)=>Number(b.active===true)-Number(a.active===true));
        for(const tab of candidates){
          if(typeof tab.id!=='number')continue;
          try {
            const reply=await chrome.tabs.sendMessage(tab.id,{type:'backup-current-conversation'});
            if(reply?.ok&&typeof reply.id==='string'&&/^[a-zA-Z0-9_-]{1,180}$/.test(reply.id))return {id:reply.id};
          } catch(error) {
            if(!/Receiving end does not exist|Could not establish connection/.test(error.message)) throw error;
          }
        }
        throw new Error('未找到当前 ChatGPT 对话；请先打开要强制备份的对话再重试');
      }
      // The options page must not hold a message channel open for the whole
      // run: Chrome closes it after a few minutes (MV3), aborting the UI. Start
      // the run detached and let the page poll `status` instead. runBackup
      // already persists errors to lastError/badge, so swallowing the rejection
      // only prevents an unhandled promise.
      if(message.op==='run') {
        if(running) throw new Error('Backup already running');
        runBackup('manual',message.options).catch(()=>{});
        return {started:true};
      }
      if(message.op==='catchup') {
        await chrome.storage.local.set({lastAttempt:0});
        await chrome.alarms.create('backup-catchup',{when:Date.now()+5000,periodInMinutes:5});
        return native('config');
      }
      if(message.op==='settings') {
        const c=await native('settings',{enabled:message.enabled,times:message.times});
        await setupAlarms(c);return c;
      }
      if(message.op==='identity'||message.op==='enroll') {
        const {tab,identity}=await chatTab();
        try {
          if(message.op==='identity') return identity;
          return await native('enroll',{email:identity.email,confirmEmail:message.email});
        } finally {await chrome.tabs.remove(tab.id).catch(()=>{});}
      }
      throw new Error('Unknown operation');
    })().then(result=>respond({ok:true,result})).catch(e=>respond({ok:false,error:e.message}));
    return true;
  }
});
