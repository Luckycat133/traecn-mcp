'use strict';

/* global document, window */ // Serialized native renderer observation.
const { TraeCNAutomationError } = require('../errors');
const { sleep } = require('../../shared/utils');
const { confirmedReviewGateObservation } = require('./review-gate');

const canonicalPrompt = value => typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : '';
const isStandaloneAgent = driver => driver.traeAdapter?.environment?.target?.workspaceKind === 'agent';

/** Read the actual mounted standalone composer and submitted user turns in
 * one renderer evaluation. Sidebar titles, assistant text and page body text
 * are not submission evidence. No guessed session ID is created for a draft. */
function nativeSubmissionSurface(composerSelectors, buttonSelectors, expectedPrompt, focusComposer = false) {
  const visible = node => {
    if (!node || node.offsetParent === null) return false;
    const rect = node.getBoundingClientRect?.();
    const style = window.getComputedStyle?.(node);
    return Boolean(rect && rect.width > 0 && rect.height > 0 && style?.display !== 'none' && style?.visibility !== 'hidden');
  };
  const unique = selectors => [...new Set(selectors.flatMap(selector => Array.from(document.querySelectorAll(selector))))].filter(visible);
  const normalize = value => typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : '';
  const sidebar = document.querySelector('.task-list-panel');
  const rows = sidebar ? Array.from(sidebar.querySelectorAll('.task-list-row-wrapper[data-session-id]')) : [];
  const rowIds = [...new Set(rows.map(row => normalize(row.getAttribute('data-session-id'))).filter(Boolean))];
  const active = rows.filter(row => row.offsetParent !== null && row.querySelector('.taskItem.taskItemSelected'));
  if (active.length > 1) return null;
  const sessionId = active.length === 1 ? normalize(active[0].getAttribute('data-session-id')) : '';
  const initial = document.querySelector('.initial-chat-panel');
  const isDraft = !active.length && initial && initial.offsetParent !== null && initial.getClientRects?.().length > 0;
  if ((!sessionId && !isDraft) || (active.length && !sessionId)) return null;
  const composers = unique(composerSelectors);
  if (composers.length !== 1) return null;
  const composer = composers[0];
  const text = normalize(composer.innerText ?? composer.textContent ?? composer.value ?? '');
  // Never focus/erase another user's unsent draft on the strength of a
  // stale handle. The caller rechecks the same context after this read.
  if (focusComposer && !text) composer.focus();
  const focused = document.activeElement === composer || composer.contains?.(document.activeElement) === true;
  const readPrompt = turn => {
    const users = Array.from(turn.querySelectorAll('.turn__user-message[data-role="user"]'))
      .filter(user => user.offsetParent !== null && user.closest('.turn') === turn);
    if (users.length !== 1) return null;
    const bodies = Array.from(users[0].querySelectorAll('.user-message__text-content')).filter(body => body.offsetParent !== null);
    return bodies.length === 1 ? normalize(bodies[0].innerText || bodies[0].textContent || '') || null : null;
  };
  const turns = Array.from(document.querySelectorAll('.turn')).filter(turn => turn.offsetParent !== null);
  const latest = Array.from(document.querySelectorAll('.turn.turn--last')).filter(turn => turn.offsetParent !== null);
  if (latest.length > 1) return null;
  const latestPrompt = latest.length === 1 ? readPrompt(latest[0]) : null;
  const buttons = unique(buttonSelectors);
  let buttonPoint = null;
  if (buttons.length === 1) {
    const button = buttons[0];
    const box = button.getBoundingClientRect();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    const hit = document.elementFromPoint(x, y);
    const stopped = visible(button.querySelector?.('.chat-input-v2-send-button-stop-icon,.codicon-stop-circle,[class*="stop-circle"]'));
    if (!stopped && !button.disabled && !button.classList?.contains('disabled') && button.getAttribute('aria-disabled') !== 'true' &&
        hit && (hit === button || button.contains(hit))) buttonPoint = { x, y };
  }
  return { sessionId: sessionId || null, draft: Boolean(isDraft), rowIds, composerText: text, focused, latestPrompt,
    // Only a count leaves the renderer for older matching turns. Their
    // unrelated user-message bodies are not collected or logged.
    matchingPromptCount: turns.reduce((count,turn)=>count+(readPrompt(turn)===expectedPrompt?1:0),0),
    turnCount: turns.length, buttonPoint };
}

function sameContext(before, current) {
  return Boolean(before && current && before.sessionId === current.sessionId && before.draft === current.draft &&
    before.latestPrompt === current.latestPrompt && before.turnCount === current.turnCount);
}
function acceptedTurn(before, after, expected) {
  if (!after?.sessionId || after.draft || after.composerText !== '' || after.latestPrompt !== expected) return false;
  if (before.sessionId ? before.sessionId !== after.sessionId : before.rowIds.includes(after.sessionId)) return false;
  if (before.latestPrompt === expected) {
    // The adapter does not expose a verified durable turn ID. For identical
    // repeated prompts require visible additional turn evidence instead of
    // treating a cleared draft or an unchanged previous user body as ACK.
    if (after.turnCount <= before.turnCount || after.matchingPromptCount <= before.matchingPromptCount) return false;
  }
  return true;
}
async function readSurface(driver, expectedPrompt, focusComposer = false, timeoutMs) {
  // The supported standalone adapter exposes these native controls. Generic
  // Workbench fallback selectors also match editors and unrelated inputs;
  // they cannot authorize a standalone submission.
  const composerSelectors = ['.chat-input-v2-input-box-editable'];
  const buttonSelectors = ['button.chat-input-v2-send-button'];
  const result = await driver.client.send('Runtime.evaluate', {
    expression: `(${nativeSubmissionSurface.toString()})(${JSON.stringify(composerSelectors)},${JSON.stringify(buttonSelectors)},${JSON.stringify(expectedPrompt)},${focusComposer})`,
    returnByValue: true
  },timeoutMs);
  return result?.exceptionDetails ? null : result?.result?.value || null;
}
async function verifyNativeAdmission(driver, state, check) {
  check?.();
  const nativeOptions=state.sessionId?{expectedSessionId:state.sessionId}:{};
  const gate=await driver.checkTaskReviewGate(nativeOptions);
  check?.();
  if (!confirmedReviewGateObservation(gate)) throw TraeCNAutomationError.reviewGateBlocked('native review observation is unconfirmed');
  if (gate.awaitingReview && gate.reviewCount !== 0) throw TraeCNAutomationError.reviewGateBlocked('the current native file review must be resolved before submitting another request');
  const dialog=await driver.checkForApprovalDialog(nativeOptions);
  check?.();
  if (!dialog || typeof dialog.needsApproval !== 'boolean' || dialog.transient || dialog.error || dialog.needsApproval) {
    throw TraeCNAutomationError.reviewGateBlocked('native approval observation is pending or unconfirmed');
  }
}

async function sendNativeMessage(driver, text, {check,beforeDispatch,expectedSessionId,expectDraft=false}={}) {
  const clock=driver._submissionClock || {now:()=>performance.now(),sleep};
  const expected=canonicalPrompt(text);
  if (!expected) throw TraeCNAutomationError.composerInputFailed('native submission text is empty');
  const observe=async(focus,timeoutMs)=>{check?.();const state=await readSurface(driver,expected,focus,timeoutMs);check?.();return state;};
  const before=await observe(false);
  if (!before || (expectDraft && !before.draft) || (expectedSessionId && before.sessionId!==expectedSessionId)) {
    throw TraeCNAutomationError.sendFailed('the original native composer or requested draft could not be confirmed');
  }
  if (before.composerText) throw TraeCNAutomationError.composerInputFailed('an unsent native draft is already present');
  await verifyNativeAdmission(driver,before,check);
  const focused=await observe(true);
  if (!sameContext(before,focused) || !focused.focused || focused.composerText) {
    throw TraeCNAutomationError.composerFocusFailed('native composer changed before typing');
  }
  check?.();
  // The composer is confirmed empty. Do not erase an unsent human draft or
  // fall back to retyping into whichever element happens to be focused.
  await driver.client.send('Input.insertText',{text});
  await clock.sleep(100);
  const typed=await observe(false);
  if (!sameContext(before,typed) || !typed.focused || typed.composerText!==expected) {
    throw TraeCNAutomationError.composerInputFailed('the exact native composer text or focus could not be confirmed');
  }
  if (driver.config.postActionDelayMs>0)await clock.sleep(driver.config.postActionDelayMs*2);
  await verifyNativeAdmission(driver,before,check);
  let current=await observe(false);
  if (!sameContext(before,current) || !current.focused || current.composerText!==expected) {
    throw TraeCNAutomationError.sendFailed('native composer changed before dispatch');
  }
  let submissionDispatched=false;
  try {
    if (driver.config.sendTrigger==='keyboard') {
      check?.();beforeDispatch?.();submissionDispatched=true;
      await driver.client.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',modifiers:2});
      await driver.client.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',modifiers:2});
    } else {
      const point=current.buttonPoint;
      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) throw TraeCNAutomationError.sendFailed('a unique enabled native send control was not confirmed');
      await driver.client.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point,buttons:0});
      // Hover can expose a new native gate or move a control. Recheck both
      // authority and the actual target before the first trusted press.
      await verifyNativeAdmission(driver,before,check);
      current=await observe(false);
      if (!sameContext(before,current) || current.composerText!==expected || !current.focused ||
          current.buttonPoint?.x!==point.x || current.buttonPoint?.y!==point.y) {
        throw TraeCNAutomationError.sendFailed('the original native send control or composer changed after hover');
      }
      check?.();beforeDispatch?.();submissionDispatched=true;
      await driver.client.send('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',buttons:1,clickCount:1});
      await driver.client.send('Input.dispatchMouseEvent',{type:'mouseReleased',...point,button:'left',buttons:0,clickCount:1});
    }
    if(driver.config.postActionDelayMs>0)await clock.sleep(driver.config.postActionDelayMs);
    const deadline=clock.now()+5000;
    while(clock.now()<deadline) {
      const after=await observe(false,Math.max(1,Math.ceil(deadline-clock.now())));
      if(clock.now()<=deadline && acceptedTurn(before,after,expected)) {
        driver._pendingUserTask=expected;
        return {version:1,sessionId:after.sessionId,promptText:after.latestPrompt};
      }
      const remaining=deadline-clock.now();if(remaining<=0)break;
      await clock.sleep(Math.min(200,remaining));
    }
    throw TraeCNAutomationError.sendFailed('the exact submitted native user turn could not be confirmed');
  } catch(error) {
    if(!submissionDispatched)throw error;
    const cause=error?.code==='SEND_FAILED' && error.details?.cause!==undefined?error.details.cause:error?.message || String(error);
    throw TraeCNAutomationError.sendFailed(cause,{...error?.details,submissionDispatched:true});
  }
}
module.exports={canonicalPrompt,isStandaloneAgent,sendNativeMessage};
