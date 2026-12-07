const $=id=>document.getElementById(id);
async function request(op,args={}){const r=await chrome.runtime.sendMessage({type:'backup-ui',op,...args});if(!r?.ok)throw new Error(r?.error||'本机备份组件没有响应');return r.result;}
const stateNames={complete:'备份成功并已核对',partial:'部分备份：请查看缺漏记录',failed:'备份失败：已保存内容会保留',running:'正在备份', 'not-started':'尚未开始'};
let dirty=false;
$('time').oninput=$('time2').oninput=$('enabled').onchange=()=>{dirty=true;};
async function refresh(){
 const c=await request('status');
 if(!dirty){$('enabled').checked=c.enabled;[c.times[0],c.times[1]].forEach((t,i)=>{$(i?'time2':'time').value=t?String(t.hour).padStart(2,'0')+':'+String(t.minute).padStart(2,'0'):'';});}
 $('summary').textContent=(stateNames[c.status.state]||c.status.state)+(c.lastError?'；'+c.lastError:'');
 $('details').textContent=JSON.stringify({保存位置:c.root,仓库位置:c.status.repositoryRoot,绑定账号:c.expectedEmail,当前状态:c.status.state,全范围运行:c.status.fullRange,阶段:c.status.phase,进度:c.status.current,总数:c.status.total,本次报告:c.status.reportPath,最近成功:c.status.lastSuccessAt,最近成功时段:c.status.lastSuccessSlot,问题:c.status.problem},null,2);
 $('run').disabled=c.running||!c.expectedEmail;$('bind').disabled=c.running;
 if(c.expectedEmail)$('identity').textContent='已绑定账号：'+c.expectedEmail;
}
async function act(button,fn){button.disabled=true;$('message').textContent='处理中…';try{await fn();$('message').textContent='操作已完成，请查看最近结果。';}catch(e){$('message').textContent=e.message;}finally{button.disabled=false;await refresh().catch(()=>{});}}
$('bind').onclick=()=>act($('bind'),async()=>{await request('enroll',{email:$('email').value.trim()});await request('run');});
$('run').onclick=()=>act($('run'),()=>request('run'));
$('catchup').onclick=()=>act($('catchup'),()=>request('catchup'));
$('diagnostics').onclick=()=>act($('diagnostics'),()=>request('diagnostics'));
$('save').onclick=()=>act($('save'),async()=>{const times=['time','time2'].map(id=>{const [hour,minute]=$(id).value.split(':').map(Number);return {hour,minute};});await request('settings',{enabled:$('enabled').checked,times});dirty=false;});
$('refresh').onclick=()=>act($('refresh'),refresh);
refresh().catch(e=>$('message').textContent=e.message);
request('identity').then(r=>{$('identity').textContent='当前 Edge 登录账号：'+r.email;}).catch(e=>$('identity').textContent=e.message);
setInterval(()=>refresh().catch(()=>{}),5000);
