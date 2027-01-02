'use strict';

const { withResultComparison } = require('../../shared/result-presentation');

/**
 * response-collection handlers.
 *
 * Moved verbatim from src/cdp/dom-driver.js. Each method is now an
 * exported function with signature `function method(driver, ...args)`
 * taking the DomDriver instance as `driver`. Behavior is preserved 1:1.
 *
 * Covers: response-text cleanup helpers (final-report extraction,
 * completion-marker detection, role wrappers) and the polling/collect
 * loop that streams the assistant reply out of the page.
 *
 * The DomDriver retains thin delegating shims so existing
 * dom-driver.test.js cases that call `driver._pollResponseState()`
 * and `driver.collectResponse()` continue to work unchanged.
 */

const { sleep, safeJsValue } = require('../../shared/utils');
const { sanitizeActivityText, isTruncationSignal } = require('../driver-config');
const {confirmedReviewGateObservation}=require('./review-gate');
const confirmedApproval=dialog=>Boolean(dialog && typeof dialog.needsApproval==='boolean' && !dialog.transient && !dialog.error);
const NATIVE_TURN_OWNERSHIP = Symbol('nativeTurnOwnership');

function addNativeTurnOwnership(result, state) {
  if (state.nativeFinalReply && state.nativeTurnOwnership) {
    Object.defineProperty(result, NATIVE_TURN_OWNERSHIP, { value: state.nativeTurnOwnership });
  }
  return result;
}

async function readCompletedNativeTurn(driver, options) {
  if (!options.expectedSessionId || !options.expectedTask || options.shouldStop?.()) return null;
  const state = await driver._pollResponseState(options);
  if (!state.taskComplete || !state.nativeFinalReply || !state.nativeTurnOwnership) return null;
  const nativeOptions={expectedSessionId:options.expectedSessionId,...(options.exactExpectedTask?{expectedPrompt:options.expectedTask}:{})};
  const dialog=await driver.checkForApprovalDialog(nativeOptions);
  if(!confirmedApproval(dialog) || dialog.needsApproval || options.shouldStop?.())return null;
  const review=await driver.checkTaskReviewGate(nativeOptions);
  if(!confirmedReviewGateObservation(review) || (review.awaitingReview && review.reviewCount!==0) || options.shouldStop?.())return null;
  if(options.reviewGateAuthority && !await options.reviewGateAuthority.observe(review))return null;
  if(options.shouldStop?.())return null;
  return addNativeTurnOwnership({
    text: state.taskText, stable: true, elapsedMs: 0,
    ...(state.traceText ? { traceText: state.traceText } : {})
  }, state);
}

const { hasCompletionMarker, chooseReviewGateAction, extractFinalAssistantResultText, cleanAssistantResultText, legacyCompactAssistantResultText } = require('./response-text');

// Comparison text retains the previous legacy heuristics verbatim. The
// independently retained presentation text is never used to authorize a
// review, infer completion, accept stale output, or lower polling thresholds.
function responseProjection(value, provenance = {}) {
  const source = String(value || '');
  const control = provenance.nativeFinalReply
    ? source
    : legacyCompactAssistantResultText(sanitizeActivityText(source));
  const text = provenance.nativeFinalReply || provenance.formattedFinalReply
    ? source
    : control ? cleanAssistantResultText(source,{legacyCompletedEnvelope:provenance.taskComplete===true}) || control : '';
  return { control, text };
}

/**
 * Core polling method. Checks multiple response sources in priority order:
 * 1. Mode-specific response selectors (current turn, sidebar or chat panel)
 * 2. Configured response selectors (generic fallback)
 * 3. Broad content area scan (heuristic-based)
 * 4. Body text diffing (last resort)
 */
async function _pollResponseState(driver, options = {}) {
  const skipText = driver._lastTaskText;
  const safeResponseSelectors = driver.config.responseSelectors.map(s => safeJsValue(s));
  const safeActivitySelectors = driver.config.activitySelectors.map(s => safeJsValue(s));
  const safeIdeResponseSelectors = driver.config.ideResponseSelectors.map(s => safeJsValue(s));

  const modeInfo = await driver.detectMode();
  const isIdeMode = modeInfo.mode === 'ide';

  const taskSourceResult = await driver._queryTaskSource(skipText, options);
  if (taskSourceResult?.interrupted === true) {
    return {
      taskComplete: false,
      taskText: taskSourceResult.text || '',
      taskInProgress: false,
      responseText: '',
      interrupted: true
    };
  }
  if (taskSourceResult?.standalone) {
    return {
      taskComplete: taskSourceResult.isComplete,
      taskText: taskSourceResult.text,
      taskInProgress: taskSourceResult.inProgress,
      responseText: '',
      awaitingAssistant: taskSourceResult.awaitingAssistant,
      nativeOwnershipPending: taskSourceResult.nativeOwnershipPending,
      nativeFinalReply: taskSourceResult.nativeFinalReply,
      formattedFinalReply: taskSourceResult.formattedFinalReply,
      nativeTurnOwnership: taskSourceResult.nativeTurnOwnership,
      matchedUser: taskSourceResult.matchedUser,
      ...(taskSourceResult.traceText ? { traceText: taskSourceResult.traceText } : {})
    };
  }

  const result = await driver.client.send('Runtime.evaluate', {
    expression: `
      (function() {
        var result = { taskComplete: false, taskText: '', taskInProgress: false, responseText: '' };

        ${isIdeMode ? `
        // IDE mode: try IDE response selectors first
        var ideSels = [${safeIdeResponseSelectors.join(', ')}];
        for (var i = 0; i < ideSels.length; i++) {
          var el = document.querySelector(ideSels[i]);
          if (el && el.textContent.trim() && el.textContent.trim().length > 10) {
            result.responseText = el.textContent.trim();
            break;
          }
        }
        ` : ''}

        // Layer 1: Try configured response selectors
        if (!result.responseText) {
          var selectors = [${safeResponseSelectors.join(', ')}];
          for (var i = 0; i < selectors.length; i++) {
            var el = document.querySelector(selectors[i]);
            if (el && el.textContent.trim()) {
              result.responseText = el.textContent.trim();
              break;
            }
          }
        }

        // Layer 2: Try activity selectors
        if (!result.responseText) {
          var actSels = [${safeActivitySelectors.join(', ')}];
          for (var j = 0; j < actSels.length; j++) {
            var actEl = document.querySelector(actSels[j]);
            if (actEl && actEl.textContent.trim()) {
              result.responseText = actEl.textContent.trim();
              break;
            }
          }
        }

        // Layer 3: Heuristic scan - find any large text-containing element
        if (!result.responseText) {
          var allElements = document.querySelectorAll('div, p, pre, code, article, section');
          var best = null;
          var bestScore = 0;
          for (var k = 0; k < allElements.length; k++) {
            var el = allElements[k];
            var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
            if (!rect) continue;
            if (rect.width < 10 || rect.height < 10) continue;
            if (document.querySelector('.soloaisidebar') && document.querySelector('.soloaisidebar').contains(el)) continue;
            var text = (el.textContent || '').trim();
            if (text.length < 30) continue;
            var score = text.length;
            if (rect.width > 300) score += 50;
            if (rect.y < 50) score -= 100;
            if (text.includes('function') || text.includes('import')) score += 100;
            if (text.indexOf('##') >= 0 || text.indexOf('*') >= 0) score += 30;
            if (text.indexOf('<') >= 0 && text.indexOf('>') >= 0) score += 200;
            if (score > bestScore) {
              bestScore = score;
              best = text;
            }
          }
          if (best && bestScore > 50) {
            result.responseText = best;
          }
        }

        // Layer 4: Full body text scan as last resort
        if (!result.responseText || result.responseText.length < 20) {
          var body = document.body;
          if (body) {
            var bodyText = (body.innerText || body.textContent || '').trim();
            var sidebar = document.querySelector('.soloaisidebar');
            if (sidebar) {
              var sidebarText = sidebar.innerText || sidebar.textContent || '';
              bodyText = bodyText.replace(sidebarText, '').trim();
            }
            if (bodyText.length > 50) {
              result.responseText = bodyText.slice(0, 5000);
            }
          }
        }

        return result;
      })()
    `,
    returnByValue: true
  });

  const state = result.result?.value || { taskComplete: false, taskText: '', taskInProgress: false, responseText: '' };

  // Merge mode-specific task source result
  if (taskSourceResult && taskSourceResult.text) {
    state.taskText = taskSourceResult.text;
    state.taskInProgress = taskSourceResult.inProgress;
    state.taskComplete = taskSourceResult.isComplete;
    if (taskSourceResult.formattedFinalReply) state.formattedFinalReply = true;
    if (typeof taskSourceResult.traceText === 'string' && taskSourceResult.traceText.trim()) {
      state.traceText = taskSourceResult.traceText;
    }
  }
  if (taskSourceResult && taskSourceResult.awaitingAssistant) {
    state.taskText = '';
    state.taskInProgress = true;
    state.taskComplete = false;
    state.responseText = '';
    state.awaitingAssistant = true;
    state.latestUserText = taskSourceResult.latestUserText || '';
    return state;
  }

  if (!state.responseText || state.responseText.length < 20) {
    const contentScan = await driver._scanContentArea();
    if (contentScan && contentScan.areaFound && contentScan.text && contentScan.text.length > 20) {
      state.responseText = contentScan.text;
    }
  }

  if (!state.responseText || state.responseText.length < 10) {
    const bodyText = await driver._captureVisibleText();
    if (bodyText && bodyText.length > 20) {
      state.responseText = bodyText;
    }
  }

  return state;
}

/**
 * Mode-aware response collection.
 * In standalone Agent: reads the latest turn and its native finish summary.
 * In legacy SOLO mode: reads the sidebar and uses text heuristics.
 * In IDE mode: reads chat panel messages + body text diff.
 */
async function collectResponse(driver, options = {}, clock = { now: Date.now, sleep }) {
  const now = () => clock.now();
  const startTime = now();
  const shouldStop = typeof options.shouldStop === 'function' ? options.shouldStop : () => false;
  const stoppedResult = (text, control = text) => withResultComparison({ text: text || '', stable: false, cancelled: true, elapsedMs: now() - startTime }, control);
  const pause = async ms => {
    const deadline = now() + ms;
    while (!shouldStop()) {
      const remaining = deadline - now();
      if (remaining <= 0) break;
      await clock.sleep(Math.min(250, remaining));
    }
  };
  const pollOptions = { expectedTask: options.expectedTask, expectedSessionId: options.expectedSessionId, exactExpectedTask: options.exactExpectedTask === true };
  const nativeOptions={expectedSessionId:options.expectedSessionId,...(options.exactExpectedTask?{expectedPrompt:options.expectedTask}:{})};
  const requiresNativeSession = Boolean(options.expectedSessionId
    && driver.traeAdapter?.environment?.target?.workspaceKind === 'agent');
  if (shouldStop()) return stoppedResult('');
  const dialog=requiresNativeSession?null:await driver.checkForApprovalDialog(nativeOptions);
  if (shouldStop()) return stoppedResult('');
  if(dialog && !confirmedApproval(dialog))driver._lastApprovalCheckAt=undefined;
  if(confirmedApproval(dialog) && dialog.needsApproval) {
    return {
      text: '',
      stable: false,
      elapsedMs: 0,
      needsApproval: true,
      question: dialog.question,
      ...(dialog.questionIdentity ? { questionIdentity: dialog.questionIdentity } : {}),
      dialogType: dialog.dialogType,
      buttons: dialog.buttons || [],
      options: dialog.options || [],
      approvalDecision: dialog.approvalDecision || null,
      commandRisk: dialog.commandRisk || null,
      riskReasons: dialog.riskReasons || [],
      command: dialog.command || null
    };
  }

  const modeInfo = await driver.detectMode();
  if (shouldStop()) return stoppedResult('');
  const isIdeMode = modeInfo.mode === 'ide';

  const warmupMs = 3000;
  const requiredStable = 2;
  const pollInterval = driver.config.pollIntervalMs || 350;
  const queuePollInterval = driver.config.queuePollIntervalMs || 15000;
  let stableCount = 0;
  let warmingUp = true;
  let lastText = '';
  let lastResultText = '';
  const remember = (control, text) => { lastText=control; lastResultText=text; };
  let initialText = null;
  let inQueueSince = null;
  let truncationSince = null;
  const truncationTimeout = 20000;
  let hasCheckedInitialSnapshot=false;
  let observationPending=false,unresolvedReview=false;

  const streamingBuffer = [];
  let collectingLogs = true;
  let streamingGrowthFrames = 0;
  const STREAMING_GROWTH_THRESHOLD = 3;

  const logHandler = (params) => {
    if (!collectingLogs) return;
    if (params.entry && params.entry.type === 'log' && params.entry.text) {
      const text = params.entry.text.trim();
      if (text.length > 0 && text.length < 10000) {
        streamingBuffer.push(text);
      }
    }
  };

  const consoleHandler = (params) => {
    if (!collectingLogs) return;
    if (params.type === 'log' || params.type === 'debug') {
      const args = params.args || [];
      for (const arg of args) {
        if (arg.value && typeof arg.value === 'string') {
          const text = arg.value.trim();
          if (text.length > 0 && text.length < 10000) {
            streamingBuffer.push(text);
          }
        }
      }
    }
  };

  // Retain the transport and each subscription independently. Optional log
  // setup may fail after registering one (or even after adding the failing
  // listener), and later recovery may replace driver.client.
  const client = driver.client;
  const subscriptions = [];
  const subscribe = (event, handler) => {
    subscriptions.push([event, handler]);
    client.on(event, handler);
  };

  try {
    try {
      await client.send('Log.enable', {});
      if (shouldStop()) return stoppedResult('');
      subscribe('Log.entryAdded', logHandler);
      subscribe('Runtime.consoleAPICalled', consoleHandler);
      await pause(50);
    } catch {
      // Optional log collection must not prevent native response polling.
    }

    while (now() - startTime < driver.config.timeoutMs) {
      if (shouldStop()) return stoppedResult(lastResultText,lastText);
      const state = await driver._pollResponseState(pollOptions);
      if (shouldStop()) return stoppedResult(lastResultText,lastText);
      if (state.nativeOwnershipPending) {
        if(options.exactExpectedTask===true)return {text:'',stable:false,elapsedMs:now()-startTime,interactionObservationPending:true};
        remember('', '');
        stableCount = 0;
        await pause(pollInterval);
        continue;
      }
      if (state.interrupted === true) {
        const partial=responseProjection(state.taskText);
        return withResultComparison({
          text: partial.text,
          stable: false,
          interrupted: true,
          error: 'Trae task output was interrupted before completion',
          elapsedMs: now() - startTime
        },partial.control);
      }
      if (state.awaitingAssistant) {
        remember('', '');
        stableCount = 0;
      }
      const completion = responseProjection(state.nativeFinalReply ? state.taskText : (state.taskText || state.responseText || ''), state);
      const completionCandidate = completion.control;
      const completionResult = completion.text;
      const completionLooksStale = completionCandidate && !state.matchedUser && (
        (driver._preSendSnapshot && driver._preSendSnapshot.includes(completionCandidate)) ||
        (driver._lastTaskText && driver._lastTaskText.includes(completionCandidate))
      );
      const hasTaskText = !!String(state.taskText || '').trim();
      const reviewGate=state.awaitingAssistant?null:await driver.checkTaskReviewGate(nativeOptions);
      observationPending=!state.awaitingAssistant && !confirmedReviewGateObservation(reviewGate);
      unresolvedReview=confirmedReviewGateObservation(reviewGate) && reviewGate.awaitingReview && reviewGate.reviewCount!==0;
      if (shouldStop()) return stoppedResult(lastResultText,lastText);
      const pendingReview=()=>addNativeTurnOwnership(withResultComparison({text:completionResult,stable:false,
        elapsedMs:now()-startTime,timedOut:false,needsApproval:false,reviewGatePending:true},completionCandidate),state);
      const reviewAuthority=options.reviewGateAuthority;
      if(reviewGate && reviewAuthority && !await reviewAuthority.observe(reviewGate))return pendingReview();
      if(shouldStop())return stoppedResult(lastResultText,lastText);
      if(unresolvedReview && !completionLooksStale && hasTaskText && state.taskComplete===true) {
        // Before the native gate decision, verify absence of a separate
        // pending approval in the same conversation.
        const gateDialog=await driver.checkForApprovalDialog(nativeOptions);
        if(shouldStop())return stoppedResult(lastResultText,lastText);
        if(!confirmedApproval(gateDialog))return pendingReview();
        if(gateDialog.needsApproval) {
          return addNativeTurnOwnership(withResultComparison({text:completionResult,stable:false,elapsedMs:now()-startTime,needsApproval:true,
            question:gateDialog.question,dialogType:gateDialog.dialogType,
            ...(gateDialog.questionIdentity?{questionIdentity:gateDialog.questionIdentity}:{}),options:gateDialog.options || [],
            buttons:gateDialog.buttons || [],approvalDecision:gateDialog.approvalDecision || null,
            commandRisk:gateDialog.commandRisk || null,riskReasons:gateDialog.riskReasons || [],command:gateDialog.command || null},completionCandidate),state);
        }
        const action=chooseReviewGateAction(state);
        if(reviewAuthority && !reviewAuthority.prepare(reviewGate,action))return pendingReview();
        const gateResolution=await driver.resolveTaskReviewGate(action,{
          ...nativeOptions,expectedGate:reviewGate,shouldProceed:()=>!shouldStop()
        });
        const settled=!reviewAuthority || reviewAuthority.settle(gateResolution);
        if(gateResolution?.success!==true || !settled)return pendingReview();
        unresolvedReview=false;
        await pause(Math.max(driver.config.postActionDelayMs * 2, 500));
        if(shouldStop())return stoppedResult(lastResultText,lastText);
      }
      let currentText = completionCandidate;
      let currentResultText = completionResult;
      // Once the native turn is verified, release the UI lock promptly for its pending interaction.
      const approvalCheckInterval = driver.config.approvalPollIntervalMs || 3000;
      if (requiresNativeSession || state.taskComplete===true || unresolvedReview || driver._lastApprovalCheckAt === undefined
        || (now() - driver._lastApprovalCheckAt) >= approvalCheckInterval) {
        const approvalDialog=await driver.checkForApprovalDialog(nativeOptions);
        if (shouldStop()) return stoppedResult(lastResultText,lastText);
        if(!confirmedApproval(approvalDialog)) {
          observationPending=true;
          // Failure to observe is not approval absence. Retry on the next
          // regular poll instead of throttling it as a successful check.
          driver._lastApprovalCheckAt = undefined;
          await pause(pollInterval);
          continue;
        }
        driver._lastApprovalCheckAt = now();
        if (approvalDialog.needsApproval) {
          const approvalDuration = now() - (driver._approvalDialogFirstSeenAt || now());
          if (driver._approvalDialogFirstSeenAt === undefined) {
            driver._approvalDialogFirstSeenAt = now();
          }
          const approvalTimeoutMs = driver.config.approvalTimeoutMs || 120000;
          if (approvalDuration >= approvalTimeoutMs) {
            driver._approvalDialogFirstSeenAt = undefined;
            driver._lastApprovalCheckAt = undefined;
            return withResultComparison({
              text: currentResultText || '',
              stable: false,
              elapsedMs: now() - startTime,
              needsApproval: true,
              question: approvalDialog.question,
              ...(approvalDialog.questionIdentity ? { questionIdentity: approvalDialog.questionIdentity } : {}),
              dialogType: approvalDialog.dialogType,
              approvalDecision: approvalDialog.approvalDecision || null,
              commandRisk: approvalDialog.commandRisk || null,
              riskReasons: approvalDialog.riskReasons || [],
              command: approvalDialog.command || null,
              approvalTimedOut: true
            },currentText);
          }
          driver._approvalDialogFirstSeenAt = undefined;
          driver._lastApprovalCheckAt = undefined;
          return withResultComparison({
            text: currentResultText || '',
            stable: false,
            elapsedMs: now() - startTime,
            needsApproval: true,
            question: approvalDialog.question,
            ...(approvalDialog.questionIdentity ? { questionIdentity: approvalDialog.questionIdentity } : {}),
            dialogType: approvalDialog.dialogType,
            buttons: approvalDialog.buttons,
            approvalDecision: approvalDialog.approvalDecision || null,
            commandRisk: approvalDialog.commandRisk || null,
            riskReasons: approvalDialog.riskReasons || [],
            command: approvalDialog.command || null
          },currentText);
        }
      }

      if(observationPending || unresolvedReview) {
        // Missing review/approval evidence cannot make a reply complete.
        if(completionCandidate)remember(completionCandidate,completionResult);
        stableCount=0;
        await pause(pollInterval);continue;
      }
      if (state.awaitingAssistant || (state.nativeFinalReply && completionLooksStale)) {
        await pause(pollInterval);
        continue;
      }

      if (!completionLooksStale && hasTaskText && state.taskComplete === true) {
        if (!state.nativeFinalReply && driver._isModelErrorResponseText(completionCandidate)) {
          return withResultComparison({ text: completionResult, stable: false, elapsedMs: now() - startTime, modelError: true, error: 'Trae model request failed' },completionCandidate);
        }
        if (completionCandidate && (state.nativeFinalReply || !driver._isIncompleteResponseText(completionCandidate))) {
          return addNativeTurnOwnership(withResultComparison({
            text: completionResult,
            stable: true,
            elapsedMs: now() - startTime,
            ...(state.traceText ? { traceText: state.traceText } : {})
          },completionCandidate), state);
        }
      }

      if (options.exactExpectedTask === true) {
        // An adopted native turn cannot fall back to document-wide text or
        // a stable partial answer. Require its actual finish receipt.
        remember(completionCandidate || '', completionResult || '');
        await pause(pollInterval);
        continue;
      }

      const pendingTask = String(driver._pendingUserTask || '').replace(/\s+/g, ' ').trim();
      const normalizedCurrent = String(currentText || '').replace(/\s+/g, ' ').trim();
      const currentLooksLikePromptEcho = pendingTask && normalizedCurrent && (
        normalizedCurrent === pendingTask ||
        normalizedCurrent.endsWith(pendingTask) ||
        (normalizedCurrent.includes(pendingTask) && normalizedCurrent.length <= pendingTask.length + 24)
      );
      if (currentLooksLikePromptEcho) {
        currentText = '';
        currentResultText = '';
      }

      if (state.taskInProgress) {
        remember(currentText,currentResultText);
        stableCount = 0;
        await pause(pollInterval);
        continue;
      }

      if ((!currentText || currentText.length <= 10 || driver._isIncompleteResponseText(currentText)) && isIdeMode) {
        // IDE mode fallback: prefer the chat panel before any broad content
        // scan, otherwise editor text can be mistaken for the assistant reply.
        const panelText = await driver._captureIdePanelText();
        if (panelText) {
          const projection=responseProjection(panelText);
          currentText=projection.control; currentResultText=projection.text;
        }
      }

      if ((!currentText || currentText.length <= 10 || driver._isIncompleteResponseText(currentText)) && !isIdeMode) {
        const contentScan = await driver._scanContentArea();
        if (contentScan && contentScan.areaFound && contentScan.text) {
          const projection=responseProjection(contentScan.text);
          currentText=projection.control; currentResultText=projection.text;
        }
      }

      if (initialText === null && currentText) initialText = currentText;

      if (warmingUp) {
        if (currentText !== initialText) { remember(currentText,currentResultText); stableCount = 0; }
        if (now() - startTime >= warmupMs) { warmingUp = false; remember(currentText,currentResultText); }
        await pause(pollInterval);
        continue;
      }

      if (!hasCheckedInitialSnapshot && driver._preSendSnapshot) {
        hasCheckedInitialSnapshot = true;
        if (currentText && driver._preSendSnapshot.includes(currentText)) {
          currentText = '';
          currentResultText = '';
        }
      }

      let queuePosition = null;
      const queueMatch = currentText && currentText.match(/排在第\s*(\d+)\s*位/);
      if (queueMatch) queuePosition = parseInt(queueMatch[1], 10);

      const isQueued = currentText && (
        queuePosition !== null ||
        currentText.includes('排队') ||
        currentText.includes('等待') ||
        currentText.includes('队列') ||
        currentText.includes('等待中')
      );

      if (isQueued) {
        if (!inQueueSince) inQueueSince = now();
        // Wait indefinitely until queue clears - no timeout on queue
        // The point is to persist until the request goes through
        remember(currentText,currentResultText); await pause(queuePollInterval); continue;
      }

      inQueueSince = null;

      if (isTruncationSignal(currentText)) {
        if (!truncationSince) truncationSince = now();
        if (now() - truncationSince > truncationTimeout) {
          return withResultComparison({ text: currentResultText, stable: false, elapsedMs: now() - startTime, truncated: true, timedOut: false },currentText);
        }
        remember(currentText,currentResultText); await pause(pollInterval); continue;
      }

      truncationSince = null;

      const endMarkerDetected = hasCompletionMarker(currentText);
      const effectiveRequiredStable = endMarkerDetected ? 1 : requiredStable;

      const isGrowing = currentText && lastText &&
        currentText.startsWith(lastText) &&
        currentText.length > lastText.length;

      if (isGrowing) {
        streamingGrowthFrames++;
        if (streamingGrowthFrames >= STREAMING_GROWTH_THRESHOLD && currentText.length >= 50) {
          return withResultComparison({
            text: currentResultText,
            stable: false,
            streaming: true,
            elapsedMs: now() - startTime
          },currentText);
        }
      } else {
        streamingGrowthFrames = 0;
      }

      const isStable = currentText && currentText === lastText && currentText.length >= 1;
      if (isStable) {
        stableCount++;
        if (stableCount >= effectiveRequiredStable && driver._isModelErrorResponseText(currentText)) {
          return withResultComparison({ text: currentResultText, stable: false, elapsedMs: now() - startTime, modelError: true, error: 'Trae model request failed' },currentText);
        }
        if (stableCount >= effectiveRequiredStable && !driver._isIncompleteResponseText(currentText)) {
          return withResultComparison({ text: currentResultText, stable: true, elapsedMs: now() - startTime },currentText);
        }
      } else {
        stableCount = 0;
      }
      remember(currentText,currentResultText);
      await pause(pollInterval);
    }

    if (shouldStop()) return stoppedResult(lastResultText,lastText);
    const legacyFinalText = lastText || (!requiresNativeSession ? streamingBuffer.join(' ') : '');
    const finalText = lastResultText || legacyFinalText;
    driver._pendingUserTask = '';
    return withResultComparison({text:finalText,stable:false,elapsedMs:now()-startTime,timedOut:true,...(observationPending?{interactionObservationPending:true}:{}),...(unresolvedReview?{reviewGatePending:true}:{})},legacyFinalText);
  } catch (err) {
    driver._pendingUserTask = '';
    throw err;
  } finally {
    // Even an adapter that permanently refuses removal must not keep a
    // retired collector accumulating logs or retaining their text.
    collectingLogs = false;
    streamingBuffer.length = 0;
    const detach = ([event, handler]) => {
      try {
        client.off(event, handler);
        return true;
      } catch {
        return false;
      }
    };
    const failed = subscriptions.filter(subscription => !detach(subscription));
    // Retry each failure once, after every other subscription was attempted.
    for (const subscription of failed) detach(subscription);
  }
}

module.exports = {
  NATIVE_TURN_OWNERSHIP,
  readCompletedNativeTurn,
  hasCompletionMarker,
  chooseReviewGateAction,
  extractFinalAssistantResultText,
  cleanAssistantResultText,
  _pollResponseState,
  collectResponse
};
