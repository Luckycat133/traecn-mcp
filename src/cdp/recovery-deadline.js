'use strict';

const { operationDeadline, raceAbort, waitDelay, deadlineError } = require('../shared/operation-deadline');

function usableTarget(found) {
  const target = found?.target || found;
  if (!target?.id || !target.url || (target.type && target.type !== 'page')) {
    throw new Error('No usable Trae CN page target after restart');
  }
  return { ...target, type:target.type || 'page' };
}

// Shared post-launch policy for confirmed restarts and automatic recovery.
// Each discovery inherits the same absolute deadline and abort signal. A
// failed probe may wait only the remaining budget; an overdue result cannot
// turn a previously timed-out operation into successful readiness.
async function waitForRecoveredTarget({
  discover, timeoutMs, signal, options = {}, retryMs = 1000, onProgress,
  wait = (ms, childSignal) => waitDelay(ms,childSignal)
}) {
  const scope=operationDeadline(timeoutMs,{signal,label:'CDP recovery'});
  let lastError=null;
  try {
    while(scope.remaining()>0) {
      try {
        scope.check();
        const found=await raceAbort(Promise.resolve().then(()=>{
          scope.check();
          return discover({...options,deadlineAt:scope.deadlineAt,
            timeoutMs:Math.min(30000,scope.remaining()),signal:scope.signal});
        }),scope.signal);
        scope.check();
        return {target:usableTarget(found),error:null};
      } catch(error) {
        if(signal?.aborted) signal.throwIfAborted();
        if(scope.signal.aborted) break;
        lastError=error?.message || 'CDP discovery failed';
        try { onProgress?.({elapsedMs:Math.max(0,timeoutMs-scope.remaining()),error:lastError}); } catch { /* observers cannot own recovery */ }
      }
      const remaining=scope.remaining();
      if(remaining<=0) break;
      try { await raceAbort(wait(Math.min(retryMs,remaining),scope.signal),scope.signal); }
      catch(error) {
        if(signal?.aborted) signal.throwIfAborted();
        if(scope.signal.aborted) break;
        throw error;
      }
    }
    if(signal?.aborted) signal.throwIfAborted();
    if(!scope.signal.aborted) scope.abort(deadlineError('CDP recovery'));
    return {target:null,error:lastError || 'Timed out waiting for CDP'};
  } finally { scope.dispose(); }
}

module.exports={waitForRecoveredTarget,usableTarget};
