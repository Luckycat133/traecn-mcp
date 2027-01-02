'use strict';

/* global document, window */ // Serialized page-side helpers only.

/**
 * restricted-mode handlers.
 *
 * Moved verbatim from src/cdp/dom-driver.js. Each method is now an
 * exported function with signature `function method(driver, ...args)`
 * taking the DomDriver instance as `driver`. Behavior is preserved 1:1.
 *
 * Covers: VS Code "受限模式 / Restricted Mode" workspace-trust detection
 * + the manage/trust click flow that gets the Trae CN page out of
 * restricted mode automatically.
 *
 * The DomDriver retains thin delegating shims so existing
 * dom-driver.test.js cases that call `driver.checkRestrictedMode()`,
 * `driver.clickRestrictedModeTrust()`, and
 * `driver._summarizeRestrictedModeState()` continue to work unchanged.
 */

const {sleep,safeJsValue}=require('../../shared/utils');
const {activeSessionMatches}=require('./interaction-dom-binding');

function _summarizeRestrictedModeState(snapshot = {}) {
  const rawBody = String(snapshot.bodyText || '');
  const body = rawBody.trim();
  const bodyLower = body.toLowerCase();
  const buttonTexts = Array.isArray(snapshot.buttonTexts)
    ? snapshot.buttonTexts.map(text => String(text || '').trim()).filter(Boolean)
    : [];

  const hasAny = (haystack, needles) => needles.some(needle => haystack.includes(needle));
  const buttonMatches = (patterns) => buttonTexts.some(text => patterns.some(pattern => pattern.test(text)));

  const onWorkspaceTrustPage = hasAny(bodyLower, ['工作区信任', 'workspace trust']);
  const trustedCopyVisible=body.split(/\r?\n/).some(line=>
    /^(?:(?:你|您)信任此文件夹|you trust this folder(?: and all files in it)?|all files in the current window are trusted)[.!。！]?$/i.test(line.trim()));
  const untrustButtonVisible=buttonMatches([/^不信任(?:此文件夹)?$/, /^don't trust(?: this folder)?$/i, /^stop trusting(?: this folder)?$/i]);
  const trustButtonVisible=buttonMatches([/^(?:信任|信任此文件夹|信任父级)$/, /^(?:trust|trust this folder|trust parent)$/i]);
  const manageButtonVisible=buttonMatches([/^管理$/, /^manage$/i]);

  if(onWorkspaceTrustPage && !trustButtonVisible && (trustedCopyVisible || untrustButtonVisible)) {
    return {
      restricted: false,
      trusted: true,
      panelOpen: true,
      title: '工作区信任',
      trustButtonFound: false,
      trustButtonText: '',
      manageButtonFound: false,
      hasOverlay: snapshot.hasOverlay === true
    };
  }

  const hasRestrictedBanner = hasAny(bodyLower, [
    '受限模式',
    'restricted mode',
    '安全地浏览代码',
    'trust this folder',
    '信任此文件夹',
    '点击「信任」',
    '点击信任'
  ]);

  if (onWorkspaceTrustPage || hasRestrictedBanner) {
    const title = onWorkspaceTrustPage
      ? '工作区信任'
      : (snapshot.title || '受限模式');
    return {
      restricted: true,
      trusted: false,
      panelOpen: onWorkspaceTrustPage,
      title,
      trustButtonFound: trustButtonVisible,
      trustButtonText: trustButtonVisible
        ? buttonTexts.find(text=>/^(?:信任|trust|信任此文件夹|trust this folder|信任父级|trust parent)$/i.test(text)) || ''
        : '',
      manageButtonFound: manageButtonVisible,
      hasOverlay: snapshot.hasOverlay === true
    };
  }

  return {
    restricted: false,
    trusted: false,
    panelOpen: false,
    trustButtonFound: false,
    trustButtonText: '',
    manageButtonFound: false,
    hasOverlay: snapshot.hasOverlay === true
  };
}

function confirmedRestrictedMode(state) {
  return Boolean(state && typeof state.restricted==='boolean' && state.observationConfirmed!==false && !state.transient && !state.error);
}
function confirmedDialog(dialog) {
  return Boolean(dialog && typeof dialog.needsApproval==='boolean' && !dialog.transient && !dialog.error);
}
function workspaceTrustDialog(dialog) {
  if(!confirmedDialog(dialog) || !dialog.needsApproval || dialog.isCommandExec || dialog.command ||
      ['command','command_execution','command_approval','question','review_scope_question'].includes(dialog.dialogType))return false;
  const question=String(dialog.question || '');
  return /工作区信任|受限模式|信任.{0,16}(?:文件夹|工作区|作者)|workspace trust|restricted mode|trust.{0,80}(?:folder|workspace|authors)/i.test(question);
}

// The exact visible control is rechecked and clicked within one DOM
// evaluation. A modal in front of the banner or an ambiguous label cannot
// become the target of a broad manage/trust search.
function clickRestrictedControl(action,expectedSessionId,matchesSession,expectedPanelOpen) {
  if(!matchesSession(expectedSessionId))return {clicked:false,reason:'active_conversation_changed'};
  const body=String(document.body?.innerText || document.body?.textContent || '');
  const panel=/工作区信任|workspace trust/i.test(body);
  if(expectedPanelOpen && !panel)return {clicked:false,reason:'workspace_trust_panel_changed'};
  if(!panel && !/受限模式|restricted mode|安全地浏览代码|trust this folder|信任此文件夹|点击「?信任/i.test(body)) {
    return {clicked:false,reason:'restricted_workspace_changed'};
  }
  const exact=action==='manage'?/^(管理|manage)$/i:/^(信任|trust|信任此文件夹|trust this folder|信任父级|trust parent)$/i;
  const candidates=Array.from(document.querySelectorAll('button, a[role="button"], [role="button"], .monaco-button, .monaco-text-button')).filter(node=>{
    if(!node || node.offsetParent===null || node.disabled || node.getAttribute('disabled')!=null || node.getAttribute('aria-disabled')==='true')return false;
    const rect=node.getBoundingClientRect(),style=window.getComputedStyle(node);
    return rect.width>=12 && rect.height>=12 && rect.bottom>0 && rect.top<window.innerHeight &&
      style.display!=='none' && style.visibility!=='hidden' && exact.test(String(node.innerText || node.textContent || '').trim());
  });
  if(candidates.length!==1)return {clicked:false,reason:'restricted_control_not_unique'};
  const target=candidates[0],rect=target.getBoundingClientRect(),hit=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);
  if(!hit || (hit!==target && !target.contains?.(hit)))return {clicked:false,reason:'restricted_control_obscured'};
  target.click();
  return {clicked:true,text:String(target.innerText || target.textContent || '').trim()};
}

/** Explicit trust authorization is limited to the originally observed
 * restricted workspace. Never reinterpret a command or a transient dialog
 * absence as permission to click an unrelated modal. */
async function clickRestrictedModeTrust(driver,options={}) {
  const canProceed=()=>options.shouldProceed?.()!==false;
  const failed=(reason,extra={})=>({success:false,reason,...extra});
  const observe=async()=>{
    if(!canProceed())return null;
    const restricted=await driver.checkRestrictedMode();
    if(!canProceed() || !confirmedRestrictedMode(restricted))return null;
    if(typeof driver.checkForApprovalDialog!=='function')return null;
    const dialog=await driver.checkForApprovalDialog({expectedSessionId:options.expectedSessionId});
    if(!canProceed() || !confirmedDialog(dialog))return null;
    if(dialog.needsApproval && !workspaceTrustDialog(dialog))return null;
    return {restricted,dialog};
  };
  const dispatchControl=async(action,state)=>{
    if(!canProceed())return {clicked:false};
    const reply=await driver.client.send('Runtime.evaluate',{
      expression:'('+clickRestrictedControl.toString()+')('+safeJsValue(action)+','+safeJsValue(options.expectedSessionId || null)+','+
        activeSessionMatches.toString()+','+safeJsValue(state.panelOpen===true)+')',returnByValue:true
    });
    if(reply?.exceptionDetails)return {clicked:false,uncertain:true};
    return reply?.result?.value || {clicked:false,uncertain:true};
  };
  const waitForTrusted=async(buttonText,manageButtonText)=>{
    for(let attempt=0;attempt<8;attempt++){
      await sleep(Math.max(driver.config?.postActionDelayMs || 0,200));
      if(!canProceed())return failed('trust_outcome_unconfirmed');
      const state=await driver.checkRestrictedMode();
      if(!confirmedRestrictedMode(state))continue;
      if(state.restricted===false || state.trusted===true)return {success:true,action:'trust_clicked',buttonText,...(manageButtonText?{manageButtonText}:{})};
    }
    return failed('trust_outcome_unconfirmed');
  };
  const trust=async(observed,manageButtonText)=>{
    if(!observed || !canProceed())return failed('restricted_observation_unconfirmed');
    if(observed.dialog.needsApproval) {
      const modal=observed.dialog;
      const result=await driver.approveDialog('trust',{
        expectedSessionId:options.expectedSessionId,
        expectedNonCommand:{dialogType:modal.dialogType,question:String(modal.question || '').trim()},
        shouldProceed:canProceed
      });
      if(result?.success!==true)return failed('trust_modal_not_confirmed');
      return waitForTrusted(result.buttonClicked || result.buttonText,manageButtonText);
    }
    if(!observed.restricted.trustButtonFound)return failed('trust_button_not_found');
    const click=await dispatchControl('trust',observed.restricted);
    if(!click.clicked)return failed(click.reason || 'trust_button_not_confirmed');
    return waitForTrusted(click.text,manageButtonText);
  };
  try{
    const first=await observe();
    if(!first)return failed('restricted_observation_unconfirmed');
    const state=first.restricted;
    if(options.expectedRestricted && (state.restricted!==options.expectedRestricted.restricted ||
        String(state.title || '')!==String(options.expectedRestricted.title || '') ||
        Boolean(state.panelOpen)!==Boolean(options.expectedRestricted.panelOpen)))return failed('restricted_workspace_changed');
    if(!state.restricted)return state.trusted===true?
      {success:true,action:'already_trusted',panelOpen:state.panelOpen===true}:failed('no_restricted_mode_found');
    if(first.dialog.needsApproval || state.trustButtonFound)return trust(first);
    if(!state.manageButtonFound)return failed('trust_button_not_found_or_click_failed');
    const manage=await dispatchControl('manage',state);
    if(!manage.clicked)return failed(manage.reason || 'manage_button_not_confirmed');
    for(let attempt=0;attempt<8;attempt++){
      await sleep(Math.max(driver.config?.postActionDelayMs || 0,200));
      const after=await observe();
      if(!after)return failed('restricted_observation_unconfirmed');
      if(after.restricted.restricted===false || after.restricted.trusted===true)return {success:true,action:'trust_clicked',buttonText:manage.text};
      if(after.dialog.needsApproval || (after.restricted.panelOpen && after.restricted.trustButtonFound))return trust(after,manage.text);
    }
    return failed('workspace_trust_panel_not_confirmed');
  }catch(error){return failed('error',{error:error.message});}
}

async function checkRestrictedMode(driver) {
  try {
    const result = await driver.client.send('Runtime.evaluate', {
      expression: `
        (() => {
          const body = document.body ? (document.body.innerText || document.body.textContent || '') : '';
          const titleEl = document.querySelector('.monaco-dialog-title, [role="heading"], h1, h2, h3, .pane-header');
          const title = titleEl ? (titleEl.innerText || titleEl.textContent || '').trim() : '';
          const controls = Array.from(document.querySelectorAll('button, a[role="button"], [role="button"], .monaco-button, .monaco-text-button, [class*="button"], [class*="btn"]'));
          const buttonTexts = controls
            .filter(el => el && el.offsetParent !== null)
            .map(el => (el.innerText || el.textContent || '').trim())
            .filter(Boolean);
          const modals = document.querySelectorAll('[class*="modal"], [class*="dialog"], [class*="overlay"], [class*="mask"]');
          const hasOverlay = Array.from(modals).some(m => {
            const rect = m.getBoundingClientRect();
            return rect.width > 100 && rect.height > 50;
          });

          return {
            bodyText: body,
            title,
            buttonTexts,
            hasOverlay
          };
        })()
      `,
      returnByValue: true,
      timeout: 5000
    });

    const snapshot=result?.result?.value;
    if(result?.exceptionDetails || typeof snapshot?.bodyText!=='string' || !Array.isArray(snapshot.buttonTexts)) {
      return {restricted:false,observationConfirmed:false,transient:true,error:'Restricted workspace controls could not be observed'};
    }
    return _summarizeRestrictedModeState(snapshot);
  } catch (err) {
    return {restricted:false,observationConfirmed:false,transient:true,error:err.message};
  }
}

module.exports = {
  _summarizeRestrictedModeState,
  clickRestrictedModeTrust,
  checkRestrictedMode
};