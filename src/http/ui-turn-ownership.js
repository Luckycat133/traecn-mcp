'use strict';

const { TraeCNAutomationError } = require('../cdp/errors');

function uiError(code, message, statusCode = 409) {
  return Object.assign(new Error(message), { code, statusCode });
}

function ensureGatewayActive(ctx) {
  if (ctx._shutdownInProgress) throw TraeCNAutomationError.cdpDisconnected('Gateway is shutting down');
}

function ensureRequestActive(req, res) {
  if (req?.aborted || res?.destroyed) {
    throw uiError('REQUEST_ABANDONED', 'Request ended before its UI action was accepted.', 408);
  }
}

/**
 * Connection-scoped ownership for legacy multi-step UI operations. The
 * facade blocks every subsequent CDP send on a retired transport, including
 * calls nested inside a child driver's command-palette operation. Never
 * assign the facade to the real driver's client or cache a facade globally.
 */
function captureUiOwner(ctx) {
  const driver = ctx.driver;
  const client = ctx.client;
  if (!driver) throw uiError('DRIVER_NOT_READY', 'The connected TraeCN driver is unavailable.', 503);
  const driverClient = driver.client;
  const identity = client?.connectionIdentity;
  const driverIdentity = driverClient?.connectionIdentity;
  const clients = new WeakMap();
  const views = new WeakMap();
  const subscriptions=[];
  const contextChanged = () => uiError('UI_CONTEXT_CHANGED',
    'The original TraeCN connection changed. Inspect the original operation before retrying.');

  const check = () => {
    ensureGatewayActive(ctx);
    if (ctx.driver !== driver || ctx.client !== client || driver.client !== driverClient ||
        client?.connectionIdentity !== identity || driverClient?.connectionIdentity !== driverIdentity) {
      throw contextChanged();
    }
  };

  const wrapClient = original => {
    if (!original || typeof original !== 'object') return original;
    if (driverClient && original !== driverClient) throw contextChanged();
    if (clients.has(original)) return clients.get(original);
    const originalIdentity = original.connectionIdentity;
    const assertClient = () => {
      check();
      if (original.connectionIdentity !== originalIdentity) throw contextChanged();
    };
    // DOM caches see this operation-local facade. Subscribe for document
    // invalidation only where the original transport can also detach.
    const facade = {
      get connectionIdentity() { return original.connectionIdentity; },
      get isConnected() { return original.isConnected; },
      async send(method, params, timeoutMs) {
        assertClient();
        return original.send(method, params, timeoutMs);
      },
    };
    if (typeof original.on === 'function' && typeof original.off === 'function') {
      facade.on=(event,listener)=>{assertClient();original.on(event,listener);subscriptions.push([original,event,listener]);};
    }
    clients.set(original, facade);
    return facade;
  };

  const wrapDriver = target => {
    if (!target || typeof target !== 'object') return target;
    if (views.has(target)) return views.get(target);
    const view = new Proxy(target, {
      get(object, key) {
        // Evaluate lazy child getters against the real instance so no
        // ephemeral guarded client is installed in its long-lived caches.
        const value = Reflect.get(object, key, object);
        if (key === 'client') return wrapClient(value);
        if (value && typeof value === 'object' &&
            ['palette','editor','file','terminal','git','search','diagnostics','snapshot','extension','settings'].includes(key)) {
          return wrapDriver(value);
        }
        return value;
      },
      set(object, key, value) {
        return Reflect.set(object, key, value, object);
      },
    });
    views.set(target, view);
    return view;
  };

  const view = wrapDriver(driver);
  const call = async (method, ...args) => {
    check();
    try {
      const result = await view[method](...args);
      check();
      return result;
    } catch (error) {
      // A rejected response from a retired connection is not evidence about
      // the current native surface either (including its review gate).
      check();
      throw error;
    }
  };
  return { driver, client, view, check, call, wrapDriver,
    dispose() { for(const [transport,event,listener] of subscriptions.splice(0)) {
      try { transport.off(event,listener); } catch { /* retired listener */ }
    } },
    isCurrent() { try { check(); return true; } catch { return false; } } };
}

/** Admission and connection ownership are separate. A durable local receipt
 * may be retried without ever reconnecting to the desktop. Callers which do
 * native work check the admission until their original dispatch boundary. */
async function withUiTurnAdmission(ctx,req,res,action) {
  ensureGatewayActive(ctx);
  ensureRequestActive(req,res);
  const controller=new AbortController();
  const abandon=()=>controller.abort(uiError('REQUEST_ABANDONED',
    'Request ended before its UI action was accepted.',408));
  req?.once?.('aborted',abandon);
  res?.once?.('close',abandon);
  const detach=()=>{
    req?.removeListener?.('aborted',abandon);
    res?.removeListener?.('close',abandon);
  };
  const checkAdmission=()=>{
    controller.signal.throwIfAborted();
    ensureGatewayActive(ctx);
    ensureRequestActive(req,res);
  };
  const run=async()=>{checkAdmission();return action(checkAdmission,detach);};
  try {
    return typeof ctx._withUiActionLock==='function'
      ? await ctx._withUiActionLock(run,{signal:controller.signal}) : await run();
  }finally{detach();}
}

/** Lock first, then connect. A queued HTTP disconnect only cancels admission;
 * once an operation has durably accepted work, the native turn still owns it. */
async function withOwnedUiTurn(ctx,req,res,action) {
  return withUiTurnAdmission(ctx,req,res,async(checkAdmission,detach)=>{
    await ctx._ensureConnection();
    checkAdmission();
    detach();
    const owner=captureUiOwner(ctx);
    try{owner.check();return await action(owner);}
    finally{owner.dispose();}
  });
}

module.exports = { uiError, ensureGatewayActive, ensureRequestActive, captureUiOwner, withUiTurnAdmission, withOwnedUiTurn };
