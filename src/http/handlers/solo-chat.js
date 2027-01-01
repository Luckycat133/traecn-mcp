'use strict';

const { parseBody } = require('../request-gate');
const { legacyTaskBody } = require('../response-idempotency');
const { isGenericQueueProbeTask } = require('../../shared/utils');
const { withOwnedUiTurn, uiError } = require('../ui-turn-ownership');
const { resolveLegacySession } = require('../legacy-session-scope');
const { submitSoloConversation } = require('../solo-submission');
const { waitForGatewayDelay } = require('../task-lifecycle-guards');

/**
 * Legacy Solo conversation routes. Even a list may scroll a virtualized
 * sidebar or activate the window, so native reads and mutations share the
 * gateway's exclusive UI turn. Submission lifecycle lives in solo-submission.
 */

const ROUTES = [
    {
      "method": "POST",
      "path": "/api/new-chat",
      "handler": "_handleNewChat",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": true
    },
    {
      "method": "GET",
      "path": "/api/solo/chats",
      "handler": "_handleListSoloChats",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": false
    },
    {
      "method": "POST",
      "path": "/api/solo/chats/switch",
      "handler": "_handleSwitchSoloChat",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": true
    },
    {
      "method": "POST",
      "path": "/api/solo/chats/submit",
      "handler": "_handleSubmitSoloChatTask",
      "idempotency": "legacy-task",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": true
    },
    {
      "method": "POST",
      "path": "/api/solo/chats/delete",
      "handler": "_handleDeleteSoloChats",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": true
    },
    {
      "method": "POST",
      "path": "/api/solo/chats/cleanup-foreign-queue",
      "handler": "_handleCleanupForeignQueue",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": true
    },
    {
      "method": "POST",
      "path": "/api/solo/chats/cleanup_foreign_solo_queue",
      "handler": "_handleCleanupForeignQueue",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": true
    }
  ];

async function handleNewChat(req, res, ctx) {
  return withOwnedUiTurn(ctx,req,res,async owner=>{
    const success=await owner.call('newChat');
    return ctx._json(req,res,{success});
  });
}
async function handleListSoloChats(req, res, ctx) {
  return withOwnedUiTurn(ctx,req,res,async owner=>{
    const result=typeof owner.view.listSoloChats==='function'
      ? await owner.call('listSoloChats')
      : {mode:'unsupported',chats:[],count:0,reason:'driver_does_not_support_solo_chats'};
    return ctx._json(req,res,result);
  });
}
async function handleSwitchSoloChat(req, res, ctx) {
  const body=await parseBody(req);
  return withOwnedUiTurn(ctx,req,res,async owner=>{
    const result=typeof owner.view.switchSoloChat==='function'
      ? await owner.call('switchSoloChat',{
        sessionId:body.sessionId,index:Number.isInteger(body.index)?body.index:null,
        textIncludes:body.textIncludes,titleIncludes:body.titleIncludes,
      })
      : {success:false,reason:'driver_does_not_support_solo_chats'};
    return ctx._json(req,res,result,result.success===false?404:200);
  });
}
async function handleSubmitSoloChatTask(req, res, ctx) {
  const body=legacyTaskBody(req,await parseBody(req));
  if(isGenericQueueProbeTask(body.task))return ctx._json(req,res,{
    error:'generic_queue_probe_task_rejected',
    message:'Do not send queue probe prompts to Trae. Use /api/queue-status, /api/preflight, or wait_task for local waiting.'
  },400);
  if(!body.task)return ctx._json(req,res,{error:'task is required'},400);
  if(typeof body.task!=='string' || body.task.length>100000)return ctx._json(req,res,{error:'task must be a string with max 100000 characters'},400);
  const scope=resolveLegacySession(ctx,body);
  const rawTarget=body.soloChat ?? body.soloChatTarget ?? {
    index:body.soloChatIndex,titleIncludes:body.soloChatTitleIncludes,textIncludes:body.soloChatTextIncludes,
  };
  const requested=ctx._normalizeSoloChatTarget(rawTarget);
  const criteria=ctx._soloChatSwitchCriteria(requested);
  const explicitTarget=body.soloChat!=null || body.soloChatTarget!=null ||
    body.soloChatIndex!=null || body.soloChatTitleIncludes!=null || body.soloChatTextIncludes!=null;
  if((requested || explicitTarget) && !criteria?.sessionId && !criteria?.titleIncludes && !criteria?.textIncludes && !Number.isInteger(criteria?.index)) {
    throw uiError('INVALID_SOLO_CHAT_QUERY','A Solo conversation target requires a native ID, title, text, or index.',400);
  }
  return withOwnedUiTurn(ctx,req,res,async owner=>{
    const outcome=await submitSoloConversation(ctx,owner,req,res,body,scope,requested);
    return ctx._json(req,res,outcome.data,outcome.status);
  });
}

function sanitizeCandidates(candidates,{observed=false}={}) {
  return candidates.map(c=>({
    index:Number.isInteger(c?.index)?c.index:null,
    title:typeof c?.title==='string'?c.title:'',
    // Only internally observed identities are used by the legacy auto-
    // discovery path. Explicit old clients still supply index plus title.
    ...(observed && typeof c?.sessionId==='string' && c.sessionId?{sessionId:c.sessionId}:{}),
  })).filter(c=>c.index!==null && c.title);
}
function noDeleteResult(req,res,ctx,dryRun,candidates) {
  return ctx._json(req,res,{deleted:0,attempted:candidates.length,dryRun,
    candidates,message:candidates.length?`dryRun=true; would attempt to delete ${candidates.length} candidate(s)`:'no candidates to delete'});
}
async function handleDeleteSoloChats(req, res, ctx) {
  const body=await parseBody(req);
  const dryRun=body.dryRun===true;
  const candidatesIn=Array.isArray(body.candidates)?body.candidates:[];
  // An explicit dry-run is a pure response and doesn't need to open a UI.
  const explicit=sanitizeCandidates(candidatesIn);
  if(candidatesIn.length>0 && (dryRun || explicit.length===0))return noDeleteResult(req,res,ctx,dryRun,explicit);
  return withOwnedUiTurn(ctx,req,res,async owner=>{
    let candidates=explicit;
    if(candidatesIn.length===0) {
      const listed=typeof owner.view.listSoloChats==='function'
        ? await owner.call('listSoloChats'):{mode:'unsupported',chats:[],count:0};
      if(!Array.isArray(listed.chats))return ctx._json(req,res,{
        error:'solo_chats_unavailable',mode:listed.mode,reason:listed.reason || 'no_chats_returned',
      },404);
      candidates=sanitizeCandidates(listed.chats.filter(c=>isQueueProbeChatTitle(c?.title)),{observed:true});
    }
    if(candidates.length===0 || dryRun)return noDeleteResult(req,res,ctx,dryRun,candidates);
    if(typeof owner.view.deleteSoloChats!=='function')return ctx._json(req,res,{error:'driver_does_not_support_delete_solo_chats'},501);
    const result=await owner.call('deleteSoloChats',{candidates});
    return ctx._json(req,res,{deleted:result.deleted,attempted:candidates.length,dryRun:false,attempts:result.attempts,
      message:result.deleted===candidates.length?`deleted ${result.deleted}/${candidates.length} candidate(s)`:
        `deleted ${result.deleted}/${candidates.length}; see attempts[] for failures`,
    },result.deleted===candidates.length?200:207);
  });
}

function isQueueProbeChatTitle(title) {
  if (typeof title !== 'string') return false;
  // Do not automatically delete a legitimate task merely because its
  // title mentions queues. Preserve only the exact historical probe labels.
  return isGenericQueueProbeTask(title) || /^queue\s*(probe|status|wait)$/i.test(title.trim());
}

function isForeignQueueConversation(chat) {
  if (!chat || typeof chat !== 'object') return false;
  return isGenericQueueProbeTask(chat.title) || isGenericQueueProbeTask(chat.text);
}

function extractForeignSoloChatCandidates(soloChatsResult) {
  const result = (soloChatsResult && typeof soloChatsResult === 'object')
    ? soloChatsResult
    : { mode: 'unknown', chats: [], count: 0, reason: 'solo_chats_unavailable' };
  const chats = Array.isArray(result.chats) ? result.chats : [];
  const candidates = chats.filter(isForeignQueueConversation)
    .map(chat => ({
      index: chat.index,
      ...(typeof chat.sessionId==='string' && chat.sessionId?{sessionId:chat.sessionId}:{}),
      title: chat.title || '',
      text: chat.text || '',
      status: chat.status || null,
      active: !!chat.active
    }));
  return {
    mode: result.mode || 'unknown',
    reason: result.reason || (candidates.length === 0 ? 'none_found' : null),
    count: chats.length,
    candidates
  };
}

function isRetryableCdpError(err, ctx) {
  const message = String(err && err.message ? err.message : err || '').toLowerCase();
  return message.includes('client is undefined')
    || message.includes('client is null')
    || message.includes('cannot read properties of undefined')
    || message.includes('target has no web socket debugger url')
    || message.includes('connection')
    || !ctx.client
    || !ctx.client.isConnected;
}

function clampInt(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

async function listCleanupCandidates(ctx,owner) {
  let listResult;
  try {
    listResult = await owner.call('listSoloChats');
  } catch (err) {
    owner.check();
    const retryable = isRetryableCdpError(err, ctx);
    return {
      error: {
        body: {
          error: 'Failed to list Solo chats during cleanup',
          code: retryable ? 'CDP_DRIVER_NOT_READY' : 'SOLO_LIST_FAILED',
          retryable,
          details: err.message,
          ready: !!(ctx.client && ctx.client.isConnected)
        },
        status: retryable ? 503 : 500
      }
    };
  }
  return { match: extractForeignSoloChatCandidates(listResult) };
}

async function handleCleanupForeignQueue(req, res, ctx) {
  const body=await parseBody(req);
  let admitted=false;
  try {
    return await withOwnedUiTurn(ctx,req,res,async owner=>{
      admitted=true;
      return cleanupForeignQueue(req,res,ctx,body,owner);
    });
  } catch(err) {
    if(admitted || err?.code==='REQUEST_ABANDONED' || err?.code==='CDP_DISCONNECTED')throw err;
    if(err?.code==='DRIVER_NOT_READY')return ctx._json(req,res,{
      error:'CDP driver not initialized; TraeCN may not be reachable',code:'CDP_DRIVER_MISSING',ready:false,
    },503);
    const retryable=isRetryableCdpError(err,ctx);
    return ctx._json(req,res,{
      error:'Failed to ensure CDP connection for cleanup',
      code:retryable?'CDP_DRIVER_NOT_READY':'CDP_CONNECTION_ERROR',retryable,
      details:String(err && err.message?err.message:'unknown error'),
    },retryable?503:500);
  }
}

async function cleanupForeignQueue(req,res,ctx,body,owner) {
  if(typeof owner.view.listSoloChats!=='function')return ctx._json(req,res,{error:'driver does not support listSoloChats'},501);

  const executeDelete = body.execute === true && body.dryRun !== true;
  const maxPasses = executeDelete ? clampInt(body.maxPasses, 1, 1, 20) : 1;
  const settleMs = clampInt(body.settleMs, 250, 0, 5000);
  const canDelete = ctx.traeTarget?.workspaceKind !== 'agent' && typeof owner.view.deleteSoloChats === 'function';
  const support = canDelete ? 'delete_supported' : 'delete_unsupported';
  const first = await listCleanupCandidates(ctx,owner);
  if (first.error) {
    return ctx._json(req, res, first.error.body, first.error.status);
  }

  if (!executeDelete) {
    return ctx._json(req, res, {
      mode: first.match.mode,
      reason: first.match.reason,
      matched: first.match.candidates.length,
      total: first.match.count,
      candidates: first.match.candidates,
      support,
      deleted: 0,
      dryRun: true,
      message: canDelete ? 'Dry-run cleanup result. Set { "execute": true } to attempt deletion.'
        : 'Dry-run cleanup result. Deletion is unavailable in this workspace.'
    }, 200);
  }

  if (!canDelete) {
    return ctx._json(req, res, {
      error: 'driver does not support deleteSoloChats',
      code: 'DRIVER_METHOD_MISSING',
      candidates: first.match.candidates,
      message: 'Matched candidates are listed above; delete is not supported by current driver.'
    }, 501);
  }

  const passes = [];
  let deleted = 0;
  let latest = first.match;
  try {
    for (let pass = 1; pass <= maxPasses; pass++) {
      if (pass > 1) {
        const next = await listCleanupCandidates(ctx,owner);
        if (next.error) {
          return ctx._json(req, res, {...next.error.body,deleted,passes}, next.error.status);
        }
        latest = next.match;
      }
      if (latest.candidates.length === 0) break;

      let deleteResult;
      try {
        deleteResult = await owner.call('deleteSoloChats',{candidates:latest.candidates});
      } catch (err) {
        owner.check();
        const retryable = isRetryableCdpError(err, ctx);
        return ctx._json(req, res, {
          error: 'Failed to delete Solo chats during cleanup',
          code: retryable ? 'CDP_DRIVER_NOT_READY' : 'SOLO_DELETE_FAILED',
          retryable,
          details: err.message,
          ready: !!(ctx.client && ctx.client.isConnected),
          candidates: latest.candidates,deleted,passes
        }, retryable ? 503 : 500);
      }

      const passDeleted = Number(deleteResult && deleteResult.deleted) || 0;
      deleted += passDeleted;
      passes.push({
        pass,
        matched: latest.candidates.length,
        deleted: passDeleted,
        attempts: Array.isArray(deleteResult && deleteResult.attempts) ? deleteResult.attempts : []
      });

      if (passDeleted === 0 || pass >= maxPasses) break;
      if (settleMs > 0) await waitForGatewayDelay(ctx,settleMs);
      owner.check();
    }
  } catch(error) {
    if(error?.code!=='UI_CONTEXT_CHANGED')throw error;
    return ctx._json(req,res,{error:error.message,code:error.code,deleted,passes,partial:true},409);
  }

  return ctx._json(req, res, {
    mode: first.match.mode,
    reason: first.match.reason,
    matched: first.match.candidates.length,
    total: first.match.count,
    candidates: first.match.candidates,
    support,
    deleted,
    dryRun: false,
    passes,
    message: deleted > 0
      ? `Cleanup deleted ${deleted} queue-probe Solo chat(s).`
      : 'Cleanup found no deletable queue-probe Solo chats.'
  }, 200);
}

module.exports = {
  ROUTES,
  handleNewChat,
  handleListSoloChats,
  handleSwitchSoloChat,
  handleSubmitSoloChatTask,
  handleDeleteSoloChats,
  handleCleanupForeignQueue
};
