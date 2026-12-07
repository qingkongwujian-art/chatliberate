export function scheduleTimes(config) {
  const times=config.times??[{hour:config.hour,minute:config.minute}];
  if(!Array.isArray(times)||times.length<1||times.length>8||times.some(t=>!t||!Number.isInteger(t.hour)||t.hour<0||t.hour>23||!Number.isInteger(t.minute)||t.minute<0||t.minute>59))throw new Error('Invalid schedule settings');
  const sorted=times.map(t=>({hour:t.hour,minute:t.minute})).sort((a,b)=>a.hour-b.hour||a.minute-b.minute);
  if(new Set(sorted.map(t=>t.hour*60+t.minute)).size!==sorted.length)throw new Error('Duplicate backup times');
  return sorted;
}
export function dueSlot(now,hourOrConfig,minute) {
  const config=typeof hourOrConfig==='number'?{hour:hourOrConfig,minute}:hourOrConfig;
  return new Date(Math.max(...scheduleTimes(config).map(time=>{
    const due=new Date(now);due.setHours(time.hour,time.minute,0,0);
    if(now<due)due.setDate(due.getDate()-1);
    return due.getTime();
  }))).toISOString();
}
export function nextRun(now,hour,minute) {
  const next=new Date(now);next.setHours(hour,minute,0,0);
  if(next<=now)next.setDate(next.getDate()+1);
  return next.getTime();
}
export function shouldRun(config,now,lastAttempt=0) {
  const retryAllowed=Date.parse(config.status.lastSuccessAt??'')>=lastAttempt||now.getTime()-lastAttempt>=30*60*1000;
  return config.enabled&&!!config.expectedEmail&&config.status.lastSuccessSlot!==dueSlot(now,config)&&retryAllowed;
}
