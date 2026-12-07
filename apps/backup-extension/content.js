import { exportAllConversations, fetchSessionFromPage, createHeaders } from '../../packages/core/dist/index.js';

const send = async (op, args={}) => {
  const reply = await chrome.runtime.sendMessage({ type:'backup-native', op, ...args });
  if (!reply?.ok) throw new Error(reply?.error || 'Local backup component unavailable');
  return reply.result;
};
let running = false;
const safeError = error => String(error?.message || error).replace(/https?:\/\/[^\s]+/g, '[URL omitted]').replace(/Bearer\s+\S+|eyJ[A-Za-z0-9_.-]+/g, '[credential omitted]').slice(0,600);
async function getAccounts(session) {
  let response;
  for (const route of ['/backend-api/accounts/check/v4-2023-04-27','/backend-api/accounts/check']) {
    response = await fetch(route, { headers:createHeaders(session), cache:'no-store' });
    if (response.status !== 404) break;
  }
  if (!response?.ok) throw new Error(`Workspace discovery failed (${response?.status})`);
  const data = await response.json();
  const source = data.accounts;
  const entries = Array.isArray(source) ? source.map(x=>[x.account_id??x.account?.account_id,x]) : Object.entries(source || {});
  const accounts = entries.map(([key,item])=>{
    const a=item.account??item;
    return { id:a.account_id??a.id??key, name:a.name??a.display_name??a.plan_type??'Workspace', plan:a.plan_type??null };
  });
  if (!accounts.length || accounts.some(a=>typeof a.id!=='string'||!a.id)) throw new Error('Unknown workspace response; refusing an incomplete export');
  // The API can expose the same personal workspace under both 'default'
  // and its UUID. These are aliases, not separate workspaces.
  return [...new Map(accounts.map(account=>[account.id,account])).values()];
}
async function transfer(workspaceId,kind,id,bytes,meta={}) {
  // Small native messages also accommodate large conversations and attachments.
  const size=96*1024;
  for (let offset=0; offset<bytes.length || offset===0; offset+=size) {
    const chunk=bytes.subarray(offset,offset+size);
    let binary='';
    for (let i=0;i<chunk.length;i+=8192) binary+=String.fromCharCode(...chunk.subarray(i,i+8192));
    await send('chunk',{ workspaceId,kind,id,data:btoa(binary),offset,last:offset+size>=bytes.length,meta });
  }
}
function tokenWorkspaceId(token) {
  try {return JSON.parse(atob(token.split('.')[1].replace(/-/g,'+').replace(/_/g,'/')))['https://api.openai.com/auth']?.chatgpt_account_id;} catch {return undefined;}
}
async function backup(trigger='manual') {
  if (running) throw new Error('A backup is already running in this tab');
  running=true;
  let began=false;
  const savedAccount=document.cookie.match(/(?:^|;\s*)_account=([^;]+)/)?.[1];
  try {
    const session=await fetchSessionFromPage();
    const config=await send('config');
    if (!config.expectedEmail || config.expectedEmail.toLowerCase()!==session.email?.toLowerCase()) throw new Error('Browser account differs from the bound backup account');
    const accounts=await getAccounts(session);
    const routing={mode:'workspace-cookie-and-fresh-session',sessionWorkspace:session.accountId,tokenWorkspace:tokenWorkspaceId(session.accessToken),checks:[]};
    await send('begin',{email:session.email,accounts,trigger,routing}); began=true;
    for (const account of accounts) {
      document.cookie='_account='+encodeURIComponent(account.id)+'; Path=/; Secure; SameSite=Lax';
      const workspaceSession=await fetchSessionFromPage();
      if(workspaceSession.email?.toLowerCase()!==session.email?.toLowerCase())throw new Error('Identity changed during workspace validation');
      if(workspaceSession.reportedAccountId!==account.id)throw new Error('Server session did not select the requested workspace');
      const sessionContext={requestedWorkspace:account.id,reportedWorkspace:workspaceSession.reportedAccountId,tokenWorkspace:tokenWorkspaceId(workspaceSession.accessToken)};
      await send('workspace',{id:account.id,sessionContext});
      const errors=[];
      let index=[];
      let progress=Promise.resolve();
      try {
        const result=await exportAllConversations({...workspaceSession,accountId:account.id},{
          includeArchived:true,includeProjects:true,downloadFiles:true,downloadImages:true,throttleMs:1500,
          onProgress:event=>{
            if (event.phase==='error') errors.push({...event,message:safeError(event.message)});
            // Serialize structural updates without sending titles or raw errors to logs.
            if (event.phase!=='error') progress=progress.then(()=>send('progress',{phase:event.phase,current:event.current,total:event.total}));
          },
          onConversationDownloaded:async({conversation,files,fileMeta})=>{
            const id=conversation.conversation_id??conversation.id;
            await transfer(account.id,'conversation',id,new TextEncoder().encode(JSON.stringify(conversation)));
            for (const [fileId,bytes] of files) await transfer(account.id,'file',fileId,bytes,fileMeta.get(fileId));
          },
        });
        index=result.index;
      } catch(error) { errors.push({phase:'error',message:safeError(error)}); }
      await progress;
      await send('finish-workspace',{workspaceId:account.id,index,errors});
    }
    const finished=await send('finish'); began=false;
    return {state:finished.state};
  } catch(error) {
    if (began) await send('abort',{reason:safeError(error)}).catch(()=>{});
    throw new Error(safeError(error));
  } finally {
    document.cookie=savedAccount===undefined?'_account=; Path=/; Secure; Max-Age=0':'_account='+savedAccount+'; Path=/; Secure; SameSite=Lax';
    running=false;
  }
}
async function diagnostics() {
  const session=await fetchSessionFromPage(), config=await send('config');
  if(session.email?.toLowerCase()!==config.expectedEmail?.toLowerCase())throw new Error('Account mismatch');
  const accounts=await getAccounts(session), probes=[];
  for(const account of accounts)for(const query of ['', '&account_id='+account.id, '&accountId='+account.id]) {
    const response=await fetch('/backend-api/conversations?offset=0&limit=1&order=updated&is_archived=false'+query,{headers:createHeaders({...session,accountId:account.id}),cache:'no-store'});
    const data=await response.json();
    probes.push({requestedWorkspace:account.id,query,status:response.status,total:data.total,firstId:data.items?.[0]?.id,keys:Object.keys(data),cacheControl:response.headers.get('cache-control'),vary:response.headers.get('vary')});
  }
  const savedAccount=document.cookie.match(/(?:^|;\s*)_account=([^;]+)/)?.[1], cookieProbes=[];
  try {
    for(const account of accounts){
      document.cookie='_account='+encodeURIComponent(account.id)+'; Path=/; Secure; SameSite=Lax';
      const s=await fetchSessionFromPage();
      if(s.email?.toLowerCase()!==session.email?.toLowerCase())throw new Error('Identity changed during workspace switch');
      const r=await fetch('/backend-api/conversations?offset=0&limit=1&order=updated&is_archived=false',{headers:createHeaders({...s,accountId:account.id}),cache:'no-store'}),d=await r.json();
      cookieProbes.push({requestedWorkspace:account.id,sessionWorkspace:s.accountId,reportedWorkspace:s.reportedAccountId,tokenWorkspace:tokenWorkspaceId(s.accessToken),status:r.status,total:d.total,firstId:d.items?.[0]?.id});
    }
  } finally {document.cookie=savedAccount===undefined?'_account=; Path=/; Secure; Max-Age=0':'_account='+savedAccount+'; Path=/; Secure; SameSite=Lax';}
  return {email:session.email,sessionWorkspace:session.accountId,tokenWorkspace:tokenWorkspaceId(session.accessToken),probes,cookieProbes,restoredWorkspace:document.cookie.match(/(?:^|;\s*)_account=([^;]+)/)?.[1],profileButtons:[...document.querySelectorAll('button')].filter(b=>/account|profile|workspace/.test(b.dataset.testid??'')).map(b=>({id:b.dataset.testid,label:b.textContent,aria:b.getAttribute('aria-label')})),scriptSources:[...document.scripts].map(s=>s.src).filter(Boolean),inlineAssets:[...document.scripts].filter(s=>!s.src).flatMap(s=>s.textContent.match(/(?:https:\/\/chatgpt.com)?\/cdn\/assets\/[^\s"'<>]+\.js/g)??[])};
}
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if(message.type==='backup-diagnostics'){diagnostics().then(result=>respond({ok:true,result})).catch(e=>respond({ok:false,error:safeError(e)}));return true;}
  if (message.type==='backup-identity') {
    fetchSessionFromPage().then(s=>respond({ok:true,email:s.email,loggedIn:!!s.accessToken})).catch(e=>respond({ok:false,error:safeError(e)}));
    return true;
  }
  if (message.type==='backup-run') {
    backup(message.trigger).then(result=>respond({ok:true,result})).catch(e=>respond({ok:false,error:safeError(e)}));
    return true;
  }
});
