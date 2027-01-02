'use strict';

const { claimDesktopTransition, assertTransitionActive, releaseDesktopTransition }=require('../desktop-transition');
const { waitForGatewayDelay } = require('../task-lifecycle-guards');
const { raceAbort } = require('../../shared/operation-deadline');

const fs = require('node:fs');
const path = require('node:path');
const packageInfo = require('../../../package.json');
const { parseBody } = require('../request-gate');
const { rejectBadRequest } = require('./helpers');
const { readRuntimeEnv } = require('../../config/runtime-schema');
const {withOwnedUiTurn,captureUiOwner}=require('../ui-turn-ownership');
const {assertWorkspaceSnapshot,exactWorkspaceProof}=require('../workspace-proof');

/**
 * project handlers.
 *
 * Moved verbatim from src/http/gateway.js. Each handler is now an
 * exported function with signature `function handleX(req, res, ctx, ...pathParams)`
 * taking the gateway instance as `ctx`. Behavior is preserved 1:1.
 *
 * The Gateway retains thin delegating shims (e.g. `_handleCreateSession`) so
 * existing gateway.test.js cases that call `gateway._handleCreateSession(...)`
 * continue to work unchanged.
 */

const ROUTES = [
    {
      "method": "GET",
      "path": "/api/workspace",
      "handler": "_handleWorkspaceContext",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": false
    },
    {
      "method": "POST",
      "path": "/api/open-project",
      "handler": "_handleOpenProject",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": true
    },
    {
      "method": "POST",
      "path": "/api/update-self",
      "handler": "_handleUpdateSelf",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": true
    }
  ];

function cleanString(value, maxLength) {
  const cleaned = Array.from(String(value || ''), character => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127 ? ' ' : character;
  }).join('').trim();
  return cleaned ? cleaned.slice(0, maxLength) : null;
}

async function handleWorkspaceContext(req, res, ctx) {
  if (ctx.mockBridge) {
    const selectedPath = cleanString(ctx._selectedWorkspacePath, 4096) || '/mock/TRAECNclaw';
    return ctx._json(req, res, {
      folderName: 'TRAECNclaw',
      rootPath: selectedPath,
      selectedPath,
      title: 'TRAECNclaw — Mock workspace',
      hasExplorer: true,
      verified: true
    });
  }

  try {
    return await withOwnedUiTurn(ctx,req,res,async owner=>{
      const selectedPath=cleanString(ctx._selectedWorkspacePath,4096);
      if(typeof owner.view.getWorkspaceContext!=='function')return ctx._json(req,res,{
        error:'Workspace context is not supported by the active adapter',code:'WORKSPACE_CONTEXT_UNSUPPORTED',
        folderName:null,rootPath:null,selectedPath,title:null,hasExplorer:false,verified:false,
      },501);
      const workspace=await owner.call('getWorkspaceContext');
      const rootPath=cleanString(workspace?.rootPath,4096);
      let verified=false;
      // The returned root and its verification are one observation. A
      // second DOM read could describe a different workspace in the same page.
      if(rootPath && selectedPath)try{verified=exactWorkspaceProof(assertWorkspaceSnapshot(selectedPath,workspace,{requireExact:true}));}catch{/* unverified */}
      return ctx._json(req,res,{folderName:cleanString(workspace?.folderName,512),rootPath,selectedPath,
        title:cleanString(workspace?.title,512),hasExplorer:workspace?.hasExplorer===true,verified});
    });
  } catch {
    return ctx._json(req, res, {
      error: 'Workspace context is temporarily unavailable',
      code: 'WORKSPACE_CONTEXT_UNAVAILABLE',
      folderName: null,
      rootPath: null,
      selectedPath: cleanString(ctx._selectedWorkspacePath, 4096),
      title: null,
      hasExplorer: false,
      verified: false
    }, 503);
  }
}

async function openAgentProject(req, res, ctx, projectPath, { findTraeCNBinary, openProjectInExistingWindow, timeoutMs,lease,owner }) {
  let requested;
  try {
    if (typeof projectPath !== 'string' || !path.isAbsolute(projectPath)) throw new Error('absolute path required');
    requested = fs.realpathSync(projectPath);
    if (!fs.statSync(requested).isDirectory()) throw new Error('folder required');
  } catch {
    return rejectBadRequest(req, res, ctx, 'projectPath must be an existing absolute directory');
  }
  assertTransitionActive(ctx,lease);
  if (ctx.traeTarget?.workspaceKind !== 'agent') {
    return ctx._json(req, res, { success: false, code: 'WORKSPACE_CONTEXT_CHANGED', error: 'TraeCN Agent is no longer the active target.' }, 409);
  }
  owner.check();
  let selected=await owner.call('selectAgentWorkspace',requested);
  assertTransitionActive(ctx,lease);
  if (selected?.reason === 'agent_workspace_not_found') {
    const binPath = findTraeCNBinary();
    if (!binPath) return ctx._json(req, res, { success: false, error: 'TraeCN binary not found.' }, 404);
    await openProjectInExistingWindow({ binPath, projectPath: requested, timeoutMs,signal:lease.controller.signal });
    assertTransitionActive(ctx,lease);
    owner.check();
    await owner.view.client?.send('Page.bringToFront').catch(()=>{});owner.check();
    for (let attempt = 0; attempt < 3 && selected?.reason === 'agent_workspace_not_found'; attempt++) {
      await waitForGatewayDelay(ctx, 400);
      assertTransitionActive(ctx,lease);
      selected=await owner.call('selectAgentWorkspace',requested);
    }
  }
  assertTransitionActive(ctx,lease);owner.check();
  if (!selected?.success || selected.projectPath !== requested) {
    return ctx._json(req, res, {
      success: false, code: 'WORKSPACE_CONTEXT_UNAVAILABLE',
      error: selected?.reason === 'agent_workspace_draft_required'
        ? 'Open an empty Agent draft before changing its workspace.'
        : 'TraeCN Agent did not confirm the requested workspace.',
      reason: selected?.reason
    }, 409);
  }
  ctx._selectedWorkspacePath = requested;
  return ctx._json(req, res, {
    success: true, alreadyRunning: true, projectPath: requested,
    verifiedWorkspace: { folderName: path.basename(requested), rootPath: requested }
  });
}

async function handleOpenProject(req, res, ctx) {
  const body = await parseBody(req);
  if (typeof body.projectPath!=='string' || !body.projectPath.trim()) {
    return rejectBadRequest(req, res, ctx, 'projectPath is required');
  }

  let lease;
  try{lease=claimDesktopTransition(ctx,'project');}
  catch(error){return ctx._json(req,res,{success:false,error:error.message,code:error.code},error.statusCode||409);}
  try{return await ctx._withUiActionLock(async()=>{
    try{return await openProjectOwned(req,res,ctx,body,lease);}
    finally{
      // A detached launch is not cancellable once dispatched. Keep the same
      // UI turn until its pending native receipt settles (or shutdown).
      while(lease.nativeSettlements.size && !lease.controller.signal.aborted) {
        try{await raceAbort(Promise.all([...lease.nativeSettlements]),lease.controller.signal);}
        catch{break;}
      }
    }
  });}
  finally{releaseDesktopTransition(ctx,lease);}
}

async function openProjectOwned(req,res,ctx,body,lease) {
  const projectPath = body.projectPath;
  const newInstance = body.newInstance === true;
  let result;

  try {
    // Use the existing quickstart machinery so we honor TRAECN_BIN / platform-specific
    // binary resolution (.app bundles on macOS, .exe on Windows) instead of relying on
    // a `trae-cn` shim that does not exist on this machine.
    const {
      findTraeCNBinary,
      isTraeCNRunning,
      openProjectInExistingWindow,
      startTraeCN
    } = require('../../config/quickstart');

    const cdpHost = readRuntimeEnv('TRAECN_CDP_HOST');
    const cdpPort = readRuntimeEnv('TRAECN_REMOTE_DEBUGGING_PORT');

    const alreadyRunning = isTraeCNRunning();

    if (alreadyRunning && !newInstance) {
      let agentSurface=false;
      try {
        await ctx._ensureConnection();
        assertTransitionActive(ctx,lease);
        const owner=captureUiOwner(ctx);
        agentSurface=ctx.traeTarget?.workspaceKind==='agent';
        try {
          if (agentSurface &&
              (await owner.call('inspectWorkspaceBlockers')).loginVisible) {
            return ctx._json(req, res, {
              success: false,
              error: 'Sign in to TraeCN Agent before selecting a workspace.',
              code: 'LOGIN_REQUIRED'
            }, 409);
          }
          if (agentSurface && typeof owner.view.selectAgentWorkspace !== 'function') {
            return ctx._json(req,res,{success:false,code:'WORKSPACE_CONTEXT_UNAVAILABLE',error:'The active Agent does not provide workspace selection.'},409);
          }
          if (agentSurface) {
            return await openAgentProject(req,res,ctx,projectPath,{
              findTraeCNBinary,openProjectInExistingWindow,timeoutMs:body.timeoutMs,lease,owner
            });
          }
          const current=await ctx._assertProjectWorkspace(projectPath,{driver:owner.view,check:owner.check,requireExact:true});
          owner.check();assertTransitionActive(ctx,lease);
          if(exactWorkspaceProof(current)) {
            ctx._selectedWorkspacePath = projectPath;
            ctx._json(req, res, {
              success: true,
              alreadyRunning: true,
              alreadyOpen: true,
              reusedWindow: false,
              projectPath,
              verifiedWorkspace: {
                folderName: current.currentFolder,
                rootPath: current.currentPath
              },
              cdp: { host: cdpHost, port: cdpPort }
            }, 200);
            return;
          }
        }finally{owner.dispose();}
      } catch(error) {
        assertTransitionActive(ctx,lease);
        if(error?.code==='UI_CONTEXT_CHANGED' || error?.code==='TRAE_TRANSITION_IN_PROGRESS')throw error;
        if(agentSurface)return ctx._json(req,res,{success:false,code:'WORKSPACE_CONTEXT_UNAVAILABLE',error:'TraeCN Agent workspace selection could not be verified.'},503);
        // A mismatch or temporarily unavailable CDP surface means the requested
        // workspace still needs to be opened. The post-switch verification below
        // remains authoritative.
      }

      const binPath = findTraeCNBinary();
      if (!binPath) {
        ctx._json(req, res, {
          success: false,
          projectPath,
          error: 'TraeCN binary not found. Set TRAECN_BIN environment variable.'
        }, 404);
        return;
      }

      assertTransitionActive(ctx,lease);
      const switchResult = await openProjectInExistingWindow({
        binPath,
        projectPath,
        timeoutMs: body.timeoutMs,
        signal:lease.controller.signal
      });
      assertTransitionActive(ctx,lease);
      const verifyTimeoutMs = Number.isFinite(body.verifyTimeoutMs) && body.verifyTimeoutMs > 0
        ? body.verifyTimeoutMs
        : 15000;
      const deadline = Date.now() + verifyTimeoutMs;
      let verifiedWorkspace = null;
      let lastVerificationError = null;

      while (Date.now() < deadline) {
        try {
          await ctx._ensureConnection();
          assertTransitionActive(ctx,lease);
          const owner=captureUiOwner(ctx);
          let verified;
          try{verified=await ctx._assertProjectWorkspace(projectPath,{driver:owner.view,check:owner.check,requireExact:true});owner.check();assertTransitionActive(ctx,lease);}
          finally{owner.dispose();}
          if (!exactWorkspaceProof(verified)) {
            const error = new Error('TraeCN workspace root path is unavailable for exact verification');
            error.code = 'WORKSPACE_CONTEXT_UNAVAILABLE';
            throw error;
          }
          verifiedWorkspace = {
            folderName: verified.currentFolder,
            rootPath: verified.currentPath
          };
          break;
        } catch (error) {
          lastVerificationError = error;
          assertTransitionActive(ctx,lease);
          await waitForGatewayDelay(ctx, 250);
        }
      }

      if (!verifiedWorkspace) {
        const error = new Error(`Timed out verifying TraeCN workspace switch to ${projectPath}`);
        error.code = 'WORKSPACE_SWITCH_TIMEOUT';
        error.cause = lastVerificationError;
        throw error;
      }

      result = {
        success: true,
        alreadyRunning: true,
        reusedWindow: true,
        projectPath,
        binPath,
        command: switchResult.command,
        args: switchResult.args,
        verifiedWorkspace,
        cdp: { host: cdpHost, port: cdpPort }
      };
      ctx._selectedWorkspacePath = projectPath;
      ctx._json(req, res, result, 200);
      return;
    }

    // TraeCN is not running (or caller asked for a separate window). Start it
    // with the project via the canonical quickstart helper so we get the right
    // binary path, --remote-debugging-port, and platform-correct spawn args.
    const binPath = findTraeCNBinary();
    if (!binPath) {
      result = {
        success: false,
        projectPath,
        error: 'TraeCN binary not found. Set TRAECN_BIN environment variable.'
      };
      ctx._json(req, res, result, 404);
      return;
    }

    assertTransitionActive(ctx,lease);
    const startResult = await startTraeCN({ binPath, projectPath, newInstance,signal:lease.controller.signal,trackNative:lease.trackNative });
    assertTransitionActive(ctx,lease);
    result = {
      success: true,
      projectPath,
      binPath,
      pid: startResult.pid,
      command: startResult.command,
      args: startResult.args,
      cdp: { host: cdpHost, port: cdpPort },
      started: true,
      cdpReady: startResult.cdpReady
    };

    // Post-launch diagnostics may inspect only the configured endpoint of
    // this launch, not an arbitrary first page or a different CDP port.
    const { discoverTarget, connectToTarget } = require('../../cdp/discovery');
    const deadline = performance.now() + 15000;
    let pageTarget = null;
    while (!ctx._shutdownInProgress && performance.now() < deadline) {
      try {
        const target = await discoverTarget({
          host: cdpHost, port: cdpPort, strictPort: true,signal:lease.controller.signal,
          timeoutMs: Math.max(1, Math.min(5000, Math.ceil(deadline - performance.now())))
        });
        if (target.surface === 'workspace') { pageTarget = target; break; }
      } catch { /* CDP not ready yet — retry the same endpoint */ }
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining > 0 && !ctx._shutdownInProgress) await waitForGatewayDelay(ctx, Math.min(1000, remaining));
    }

    assertTransitionActive(ctx,lease);
    let cdpClient;
    try {
      if (pageTarget && !ctx._shutdownInProgress) {
        cdpClient = await connectToTarget(pageTarget, { timeoutMs: 5000,signal:lease.controller.signal });
        if (ctx._shutdownInProgress) throw new Error('Gateway is shutting down');
        const { DomDriver } = require('../../cdp/dom-driver');
        const tempDriver = new DomDriver(cdpClient);
        const restrictedCheck = await tempDriver.checkRestrictedMode();

        if (!ctx._shutdownInProgress && restrictedCheck?.restricted) {
          result.restrictedMode = true;
          result.restrictedInfo = restrictedCheck;
          result.message = '受限模式已启用，请在Trae CN窗口手动点击「信任」以继续';
        }
      }
    } catch (cdpErr) {
      // CDP not available yet (gateway just started, browser not ready) — non-fatal
      result._cdpCheckNote = 'CDP check skipped: ' + cdpErr.message;
    } finally {
      if (cdpClient) {
        try { await cdpClient.close({ force: true, waitForClose: true }); } catch { /* preserve launch result */ }
      }
    }
  } catch (err) {
    if(ctx._shutdownInProgress || lease.controller.signal.aborted) return ctx._json(req,res,{success:false,projectPath,error:'Gateway is shutting down',code:'CDP_DISCONNECTED'},503);
    if(err?.code==='UI_CONTEXT_CHANGED' || err?.code==='TRAE_TRANSITION_IN_PROGRESS')return ctx._json(req,res,{success:false,projectPath,error:err.message,code:err.code},409);
    result={success:false,projectPath,error:err.message};
  }
  // Starting a process is only a launch receipt, not proof that this gateway
  // owns that workspace; do not overwrite its previous exact selection.
  ctx._json(req,res,result);
}
async function handleUpdateSelf(req, res, ctx) {
  const body = await parseBody(req);
  ctx._json(req, res, {
    success: false,
    version: packageInfo.version,
    force: body.force === true,
    message: 'Automatic self-update is not enabled. Pull the latest repository revision and run npm install.',
    currentVersion: packageInfo.version
  }, 200);
}

module.exports = { ROUTES, handleWorkspaceContext, handleOpenProject, handleUpdateSelf };
