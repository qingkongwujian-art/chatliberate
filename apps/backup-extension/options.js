const $=id=>document.getElementById(id);
async function request(op,args={}){const r=await chrome.runtime.sendMessage({type:'backup-ui',op,...args});if(!r?.ok)throw new Error(r?.error||'本机备份组件没有响应');return r.result;}
const stateNames={complete:'备份成功并已核对',partial:'部分备份：请查看缺漏记录',failed:'备份失败：已保存内容会保留',running:'正在备份', 'not-started':'尚未开始'};
let dirty=false;
// Long runs outlive one MV3 message channel, so the page polls the host status
// while a backup is running instead of awaiting the run request.
let statusPoll=null;
function pollStatus(running){
  if(running){if(!statusPoll)statusPoll=setInterval(()=>refresh().catch(()=>{}),2000);}
  else if(statusPoll){clearInterval(statusPoll);statusPoll=null;}
}
$('time').oninput=$('time2').oninput=$('enabled').onchange=()=>{dirty=true;};

const value=item=>item===undefined||item===null||item===''?'—':String(item);
const sum=(scopes,read)=>{let total=0,known=false;for(const scope of scopes){const number=read(scope);if(typeof number==='number'){total+=number;known=true;}}return known?total:'—';};
const countTotal=(scopes,key)=>sum(scopes,scope=>scope?.counts?.[key]);
const requestTotal=(scopes,key)=>sum(scopes,scope=>scope?.requests?.[key]);

// Render only structural report fields: never titles, chat text, tokens or
// signed URLs, even if a malformed report happened to contain them.
function reportText(report){
  if(!report)return '尚无完整成功报告；完成一次全范围备份后显示状态、时段、触发、计数与耗时。';
  const scopes=Array.isArray(report.scopes)?report.scopes:[];
  const errors=[];
  for(const scope of scopes)for(const error of scope?.errors??[])errors.push(`${value(error?.category)}：${value(error?.message)}`);
  const lines=[
    `状态：${value(report.state)}`,
    `时段：${value(report.slot)}`,
    `触发：${value(report.trigger)}`,
    `开始：${value(report.startedAt)}`,
    `结束：${value(report.finishedAt)}`,
    `计数：扫描 ${countTotal(scopes,'scanned')}，新增 ${countTotal(scopes,'new')}，更新 ${countTotal(scopes,'updated')}，跳过 ${countTotal(scopes,'skipped')}，云端缺失 ${countTotal(scopes,'cloudMissing')}，失败 ${countTotal(scopes,'failed')}，不确定 ${countTotal(scopes,'uncertain')}，强制 ${countTotal(scopes,'forced')}，计划 ${countTotal(scopes,'planned')}，提交 ${countTotal(scopes,'committed')}`,
    `附件：下载 ${sum(scopes,scope=>scope?.attachmentsDownloaded)}，复用 ${sum(scopes,scope=>scope?.attachmentsReused)}，失败 ${sum(scopes,scope=>scope?.attachmentsFailed)}`,
    `请求：索引 ${requestTotal(scopes,'index')}，详情 ${requestTotal(scopes,'detail')}，附件 ${requestTotal(scopes,'attachment')}，辅助 ${requestTotal(scopes,'auxiliary')}`,
    `耗时：${sum(scopes,scope=>scope?.durationMs)} 毫秒`,
    `报告：${value(report.reportPath)}`,
    `错误：${errors.length?errors.join('；'):'无'}`,
  ];
  for(const scope of scopes)lines.push(`范围 ${value(scope?.workspaceId)}：${value(scope?.state)}，索引${scope?.indexComplete===true?'完整':'不完整'}，计数 ${value(scope?.counts?.planned)} 项计划 / ${value(scope?.counts?.committed)} 项提交`);
  return lines.join('\n');
}

function exportText(result){
  const exports=Array.isArray(result?.exports)?result.exports:[];
  if(!exports.length)return '导出未返回任何范围。';
  return exports.map(item=>`范围 ${value(item?.workspaceId)}：${item?.state==='complete'?'完整':'部分'}；对话 ${value(item?.conversations)}；附件 ${value(item?.files)}；缺失 ${value(item?.missing)}；云端缺失保留 ${value(item?.cloudMissing)}；文件 ${value(item?.path)}`).join('\n');
}

async function refresh(){
 const c=await request('status');
 if(!dirty){$('enabled').checked=c.enabled;[c.times[0],c.times[1]].forEach((t,i)=>{$(i?'time2':'time').value=t?String(t.hour).padStart(2,'0')+':'+String(t.minute).padStart(2,'0'):'';});}
 const status=c.status??{state:'not-started'};
 const running=c.running===true||status.state==='running';
 pollStatus(running);
 $('summary').textContent=(running?'正在备份：':'')+(stateNames[status.state]||status.state)+(c.lastError?'；'+c.lastError:'');
 $('progress').textContent=`阶段：${value(status.phase)}；进度：${value(status.current)} / ${value(status.total)}`;
 $('lastSuccess').textContent=`最近完整成功：${value(status.lastSuccessAt)}；完整成功时段：${value(status.lastSuccessSlot)}`;
 $('report').textContent=reportText(c.latestReport);
 $('details').textContent=JSON.stringify({保存位置:c.root,仓库位置:status.repositoryRoot,绑定账号:c.expectedEmail,当前状态:status.state,全范围运行:status.fullRange,阶段:status.phase,进度:status.current,总数:status.total,本次运行报告:status.reportPath,最近成功:status.lastSuccessAt,最近成功时段:status.lastSuccessSlot,问题:status.problem},null,2);
 $('run').disabled=running||!c.expectedEmail;
 $('forceCurrent').disabled=running||!c.expectedEmail;
 $('forceAll').disabled=running||!c.expectedEmail;
 $('export').disabled=running||!c.expectedEmail;
 $('bind').disabled=running;
 if(c.expectedEmail)$('identity').textContent='已绑定账号：'+c.expectedEmail;
}
async function act(button,fn,{done='操作已完成，请查看最近结果。'}={}){button.disabled=true;$('message').textContent='处理中…';try{await fn();$('message').textContent=done;}catch(e){$('message').textContent=e.message;}finally{button.disabled=false;await refresh().catch(()=>{});}}
$('bind').onclick=()=>act($('bind'),async()=>{await request('enroll',{email:$('email').value.trim()});await request('run');});
$('run').onclick=()=>act($('run'),()=>request('run'),{done:'备份已在后台启动，进度每 2 秒刷新。'});
$('forceCurrent').onclick=()=>act($('forceCurrent'),async()=>{
 const current=await request('current-conversation');
 if(!current?.id)throw new Error('未找到当前对话；请先在 Edge 中打开要备份的对话再重试');
 $('message').textContent='正在强制备份当前对话…';
 const result=await request('run',{options:{forceCurrent:true,forceConversationIds:[current.id]}});
 if(result?.forceCurrentError)throw new Error(result.forceCurrentError);
});
$('forceAll').onclick=()=>act($('forceAll'),()=>request('run',{options:{forceAll:true}}));
$('export').onclick=()=>act($('export'),async()=>{
 const result=await request('export');
 $('exportResult').textContent=exportText(result);
});
$('catchup').onclick=()=>act($('catchup'),()=>request('catchup'));
$('diagnostics').onclick=()=>act($('diagnostics'),()=>request('diagnostics'));
$('save').onclick=()=>act($('save'),async()=>{const times=['time','time2'].map(id=>{const [hour,minute]=$(id).value.split(':').map(Number);return {hour,minute};});await request('settings',{enabled:$('enabled').checked,times});dirty=false;});
$('refresh').onclick=()=>act($('refresh'),refresh);
refresh().catch(e=>$('message').textContent=e.message);
request('identity').then(r=>{$('identity').textContent='当前 Edge 登录账号：'+r.email;}).catch(e=>$('identity').textContent=e.message);
setInterval(()=>refresh().catch(()=>{}),5000);
