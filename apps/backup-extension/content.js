import {
  downloadFile,
  fetchConversation,
  fetchConversationIndexPage,
  fetchCustomInstructions,
  fetchMemories,
  fetchProjects,
  fetchProjectConversationPage,
  fetchSessionFromPage,
  createHeaders,
  Throttle,
} from '../../packages/core/dist/index.js';

const send = async (op, args={}) => {
  const reply = await chrome.runtime.sendMessage({ type:'backup-native', op, ...args });
  if (!reply?.ok) throw new Error(reply?.error || 'Local backup component unavailable');
  return reply.result;
};
let running = false;
const safeError = error => String(error?.message || error).replace(/https?:\/\/[^\s]+/g, '[URL omitted]').replace(/Bearer\s+\S+|eyJ[A-Za-z0-9_.-]+/g, '[credential omitted]').slice(0,600);
const encoder = new TextEncoder();

async function sha256(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (const byte of digest) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

function pushError(errors, category, error) {
  errors.push({ category, message:safeError(error) });
}

// The active tab's URL is the only trustworthy "current conversation" signal:
// projects use /g/<id>/c/<conversation> and the plain view uses /c/<id>.
// Parsing never calls the network; anything else is not a conversation page.
function currentConversationId(pathname=location.pathname) {
  const match=String(pathname??'').match(/(?:^|\/)c\/([a-zA-Z0-9_-]{1,180})(?:\/|$)/);
  return match?match[1]:null;
}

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
  // The API can expose the same personal workspace under both 'default' and its
  // UUID. These are aliases, not separate workspaces.
  return [...new Map(accounts.map(account=>[account.id,account])).values()];
}

function tokenWorkspaceId(token) {
  try {return JSON.parse(atob(token.split('.')[1].replace(/-/g,'+').replace(/_/g,'/')))['https://api.openai.com/auth']?.chatgpt_account_id;} catch {return undefined;}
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

function listingItem(item, extra = {}) {
  return {
    id:item.id,
    title:typeof item.title==='string'?item.title:null,
    create_time:typeof item.create_time==='number'?item.create_time:null,
    update_time:typeof item.update_time==='number'?item.update_time:null,
    is_archived:extra.archived===true || item.is_archived===true || item._archived===true,
    _projectId:extra.projectId ?? item._projectId ?? item.projectId ?? null,
    _projectName:extra.projectName ?? item._projectName ?? item.projectName ?? null,
  };
}

async function sendIndexPage(workspaceId, items, indexRequests) {
  if (!items.length) return;
  await send('index-page',{ workspaceId, items, done:false, indexRequests });
}

// Scan the ordinary, archived and project listings without ever reducing scope.
// A failed list keeps every page already discovered and is reported as an index
// error; only an error-free, done scan can reconcile cloud-missing state.
async function inventoryWorkspace(session, workspaceId, throttle, errors) {
  let indexRequests = 0;
  for (const archived of [false, true]) {
    let offset = 0;
    let hasMore = true;
    let previousPage = null;
    try {
      while (hasMore) {
        await throttle.wait();
        indexRequests += 1;
        const { items, has_more:pageHasMore } = await fetchConversationIndexPage(session,{ offset, limit:100, archived });
        const signature = items.map(item => item.id).join('\0');
        if (signature && signature === previousPage) throw new Error('Repeated conversation page; index changed or pagination failed');
        previousPage = signature;
        await sendIndexPage(workspaceId, items.map(item => listingItem(item,{ archived })), indexRequests);
        offset += items.length;
        hasMore = pageHasMore;
        if (hasMore && !items.length) throw new Error('Empty conversation page before end of index');
      }
    } catch (error) {
      pushError(errors,'index',error);
      if (error?.authError) throw error;
    }
  }

  let projects = [];
  try {
    await throttle.wait();
    indexRequests += 1;
    projects = await fetchProjects(session);
  } catch (error) {
    pushError(errors,'index',error);
    if (error?.authError) throw error;
    projects = [];
  }

  for (const project of projects) {
    let cursor = null;
    let hasMore = true;
    let previousPage = null;
    try {
      while (hasMore) {
        await throttle.wait();
        indexRequests += 1;
        const { items, nextCursor } = await fetchProjectConversationPage(session, project.id, cursor);
        const signature = items.map(item => item.id).join('\0');
        if (signature && signature === previousPage) throw new Error('Repeated project conversation page');
        previousPage = signature;
        await sendIndexPage(workspaceId, items.map(item => listingItem(item,{
          archived:item.is_archived===true || item._archived===true,
          projectId:project.id,
          projectName:project.name,
        })), indexRequests);
        if (nextCursor && nextCursor === cursor) throw new Error('Repeated project cursor');
        if (nextCursor && !items.length) throw new Error('Empty project conversation page before end');
        cursor = nextCursor;
        hasMore = Boolean(nextCursor);
      }
    } catch (error) {
      pushError(errors,'index',error);
      if (error?.authError) throw error;
      break;
    }
  }

  const complete = errors.length === 0;
  await send('index-page',{ workspaceId, items:[], done:true, complete, errors, indexRequests });
  return complete;
}

function attachmentNeedsRepair(state) {
  // `unavailable` is a permanent negative fact (404/410): retrying it every run
  // would only burn requests, so it is surfaced in reports instead.
  return state === undefined || state === null
    || ['missing','failed','corrupt','unverified'].includes(state);
}

async function downloadReference(session, workspaceId, ref, throttle) {
  await throttle.wait();
  const downloaded = await downloadFile(session, ref);
  if (downloaded && 'unavailable' in downloaded) {
    // Permanent failure: record it once so the host/plan stop retrying.
    await send('file-unavailable',{ workspaceId, id:ref.fileId, reason:downloaded.reason });
    return;
  }
  if (!downloaded || !('data' in downloaded)) throw new Error(`Attachment unavailable (${ref.fileId})`);
  const bytes = downloaded.data;
  const digest = await sha256(bytes);
  await transfer(workspaceId,'file',ref.fileId,bytes,{
    fileName:downloaded.fileName,
    contentType:downloaded.contentType,
    bytes:bytes.length,
    sha256:digest,
  });
}

// A clean snapshot needs no detail request: only the broken file ids are fetched.
async function repairAttachments(session, workspaceId, id, throttle, errors) {
  let refs;
  try {
    ({ refs } = await send('conversation-refs',{ workspaceId, id }));
  } catch (error) {
    pushError(errors,'attachment',error);
    return;
  }
  for (const ref of refs ?? []) {
    if (!attachmentNeedsRepair(ref.state)) continue;
    try {
      await downloadReference(session, workspaceId, ref, throttle);
    } catch (error) {
      pushError(errors,'attachment',error);
    }
  }
}

async function commitConversation(session, workspaceId, item, throttle, errors) {
  const id = item.id;
  const summary = item.summary ?? {};
  let conversation;
  try {
    await throttle.wait();
    conversation = await fetchConversation(session, id);
  } catch (error) {
    pushError(errors,'detail',error);
    if (error?.authError) throw error;
    return;
  }
  const actualId = conversation?.conversation_id ?? conversation?.id;
  if (actualId !== id || !conversation?.mapping || typeof conversation.mapping !== 'object') {
    pushError(errors,'detail',new Error('Conversation payload does not match the requested id'));
    return;
  }
  if (summary.projectId) {
    conversation._projectId = summary.projectId;
    conversation._projectName = summary.projectName ?? null;
    if (!conversation.gizmo_id) conversation.gizmo_id = summary.projectId;
  }
  if (summary.archived === true || summary.is_archived === true || summary._archived === true) conversation.is_archived = true;

  const bytes = encoder.encode(JSON.stringify(conversation));
  try {
    await transfer(workspaceId,'conversation',id,bytes);
  } catch (error) {
    // A failed transfer leaves the host protocol state incomplete; abort the run
    // rather than continuing with a scope that cannot be finished safely.
    throw error;
  }
  const digest = await sha256(bytes);
  try {
    await send('conversation-commit',{ workspaceId, id, summary, sha256:digest, bytes:bytes.length });
  } catch (error) {
    pushError(errors,'commit',error);
    return;
  }
  // The body is durable even when one of its attachments cannot be downloaded.
  await repairAttachments(session, workspaceId, id, throttle, errors);
}

async function planWorkspace(session, workspaceId, throttle, errors, onItem) {
  let offset = 0;
  let current = 0;
  for (;;) {
    const page = await send('plan',{ workspaceId, offset, limit:200 });
    for (const item of page.items ?? []) {
      current += 1;
      onItem?.(item);
      if (item.reason === 'attachment-repair') {
        await repairAttachments(session, workspaceId, item.id, throttle, errors);
      } else {
        await commitConversation(session, workspaceId, item, throttle, errors);
      }
      await send('progress',{ phase:'downloading', current });
    }
    if (page.nextOffset === null || page.nextOffset === undefined) return;
    offset = page.nextOffset;
  }
}

async function syncAuxiliary(session, workspaceId, kind, load, throttle, errors) {
  try {
    await throttle.wait();
    const data = await load(session);
    await send('aux',{ workspaceId, kind, status:'updated', data });
  } catch (error) {
    const unsupported = error?.noRetry === true || error?.status === 404;
    try {
      await send('aux',{ workspaceId, kind, status:unsupported?'unsupported':'failed', error:safeError(error) });
    } catch (auxError) {
      pushError(errors,'auxiliary',auxError);
    }
    if (!unsupported) pushError(errors,'auxiliary',error);
  }
}

function throttleFor(config) {
  const requested = Number(config.throttleMs) || 0;
  return new Throttle(Math.min(60000, Math.max(1500, requested)));
}

async function backup(trigger='manual', options={}) {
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
    const runOptions = options && typeof options==='object' ? options : {};
    // Force current is scoped to exactly one conversation; force all needs no
    // ids. Rejecting here keeps a malformed options object away from the host.
    if (runOptions.forceCurrent && (!Array.isArray(runOptions.forceConversationIds) || runOptions.forceConversationIds.length !== 1)) {
      throw new Error('强制当前对话需要一个有效的对话 ID');
    }
    const forcedIds = new Set(runOptions.forceCurrent ? runOptions.forceConversationIds : []);
    const forcedScopes = new Set();
    await send('repo-begin',{email:session.email,accounts,trigger,routing,options:runOptions}); began=true;
    for (const account of accounts) {
      const errors=[];
      let indexComplete=false;
      try {
        document.cookie='_account='+encodeURIComponent(account.id)+'; Path=/; Secure; SameSite=Lax';
        const workspaceSession=await fetchSessionFromPage();
        if(workspaceSession.email?.toLowerCase()!==session.email?.toLowerCase())throw new Error('Identity changed during workspace validation');
        if(workspaceSession.reportedAccountId!==account.id)throw new Error('Server session did not select the requested workspace');
        const throttle=throttleFor(config);
        indexComplete=await inventoryWorkspace(workspaceSession,account.id,throttle,errors);
        if(indexComplete || errors.some(error=>error.category==='index')) {
          await planWorkspace(workspaceSession,account.id,throttle,errors,item=>{
            // A forced id must resolve to exactly one workspace before any
            // full-range success pointer may be considered.
            if (runOptions.forceCurrent && forcedIds.has(item.id)) forcedScopes.add(account.id);
          });
        }
        await syncAuxiliary(workspaceSession,account.id,'memory',fetchMemories,throttle,errors);
        await syncAuxiliary(workspaceSession,account.id,'customInstructions',fetchCustomInstructions,throttle,errors);
      } catch(error) {
        indexComplete=false;
        pushError(errors,error?.authError?'auth':'workspace',error);
      } finally {
        // Every scope opened by repo-begin must be finished, even when identity,
        // the index or an auxiliary endpoint failed for that scope only.
        await send('workspace-finish',{ workspaceId:account.id, errors:errors.filter(error=>error.category!=='index'), indexComplete });
      }
    }
    // Force-current is scoped to exactly one conversation, but failing that
    // check must not discard an otherwise completed run. Record a run-level
    // error and finish normally so completed work is reported as partial.
    const forceCurrentError = runOptions.forceCurrent && forcedScopes.size !== 1
      ? (forcedScopes.size === 0
        ? '当前对话不在任何可访问的备份范围中；请确认已打开本账号的对话并完成索引后重试'
        : '当前对话同时属于多个备份范围，无法确定范围；请改用“强制全部”备份')
      : null;
    const finished=await send('run-finish', forceCurrentError ? {forceCurrentError} : {}); began=false;
    return {state:finished.state,...(forceCurrentError ? {forceCurrentError} : {})};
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
  if(message.type==='backup-current-conversation'){
    const id=currentConversationId();
    if(!id){respond({ok:false,error:'当前页面不是可识别的 ChatGPT 对话'});return;}
    respond({ok:true,id});
    return;
  }
  if(message.type==='backup-diagnostics'){diagnostics().then(result=>respond({ok:true,result})).catch(e=>respond({ok:false,error:safeError(e)}));return true;}
  if (message.type==='backup-identity') {
    fetchSessionFromPage().then(s=>respond({ok:true,email:s.email,loggedIn:!!s.accessToken})).catch(e=>respond({ok:false,error:safeError(e)}));
    return true;
  }
  if (message.type==='backup-run') {
    backup(message.trigger,message.options).then(result=>respond({ok:true,result})).catch(e=>respond({ok:false,error:safeError(e)}));
    return true;
  }
});
