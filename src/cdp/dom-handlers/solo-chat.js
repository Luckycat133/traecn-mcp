'use strict';

/**
 * solo-chat handlers.
 *
 * Conversation sidebar handling shared by legacy Solo and standalone Agent.
 */

const { TraeCNAutomationError } = require('../errors');
const { sleep } = require('../../shared/utils');
const {
  STANDALONE_DELETE_VERIFY_MS,
  SIDEBAR_PAINT_WAIT_MS,
  waitForStandaloneUi,
  clickAt,
  buildListChatsExpression,
  buildSwitchChatExpression,
  buildOpenContextMenuExpression,
  buildLocateCandidateRowExpression,
  buildLocateDeleteMenuExpression,
  buildLocateConfirmExpression,
  isTitleMatch,
  buildStandaloneDeleteControlExpression
} = require('./solo-chat-helpers');

async function listSoloChats(driver, { visibleOnly = false, visibilityPrepared = false, standaloneAgent = false } = {}) {
  const canPrepareVisibility = !visibleOnly && !visibilityPrepared &&
    typeof driver._activateWindow === 'function' && typeof driver._ensureVisibleWindow === 'function';
  const result = await driver.client.send('Runtime.evaluate', {
    expression: buildListChatsExpression({ visibleOnly, canPrepareVisibility, standaloneAgent }),
    returnByValue: true,
    awaitPromise: true
  });
  const value = result.result?.value;
  if (value?.error === 'sidebar_visibility_required') {
    await driver._ensureVisibleWindow();
    return listSoloChats(driver, { visibleOnly, visibilityPrepared: true, standaloneAgent });
  }
  if (value?.error === 'sidebar_scan_timeout') {
    throw TraeCNAutomationError.cdpTimeout('Solo sidebar did not confirm a rendered scroll position', SIDEBAR_PAINT_WAIT_MS);
  }
  if (value?.error === 'sidebar_scan_incomplete') {
    throw TraeCNAutomationError.cdpTimeout('Solo sidebar scan could not reach the end of the list');
  }
  return value || { mode: 'unknown', chats: [], count: 0 };
}

async function getActiveSoloChat(driver) {
  // A mounted native identity does not require scrolling the whole history.
  // Keep legacy scans for rows without a native ID or an unmounted active row.
  const current = await driver.listSoloChats({ visibleOnly: true });
  if (!current || current.mode !== 'solo' || !Array.isArray(current.chats)) {
    return { mode: current?.mode || 'unknown', active: null, reason: current?.reason || 'solo_chats_unavailable' };
  }
  const currentActive = current.chats.filter(chat => chat.active);
  if (currentActive.length > 1) {
    return { mode: 'solo', active: null, count: current.count || current.chats.length, reason: 'active_solo_chat_ambiguous' };
  }
  if (currentActive.length === 1 && currentActive[0].sessionId) {
    return { mode: 'solo', active: currentActive[0], count: current.count || current.chats.length };
  }
  // Overrides may ignore the internal option and already return a complete
  // snapshot. Only our explicit visible snapshot needs the legacy full scan.
  const result = current.scanned === 'visible' ? await driver.listSoloChats() : current;
  if (!result || result.mode !== 'solo' || !Array.isArray(result.chats)) {
    return { mode: result?.mode || 'unknown', active: null, reason: result?.reason || 'solo_chats_unavailable' };
  }
  const activeChats = result.chats.filter(chat => chat.active);
  if (activeChats.length > 1) {
    return { mode: 'solo', active: null, count: result.count || result.chats.length, reason: 'active_solo_chat_ambiguous' };
  }
  const active = activeChats[0] || null;
  return {
    mode: 'solo',
    active,
    count: result.count || result.chats.length
  };
}

async function switchSoloChat(driver, criteria = {}) {
  const sessionId = typeof criteria.sessionId === 'string' ? criteria.sessionId.trim() : '';
  const index = Number.isInteger(criteria.index) ? criteria.index : null;
  const textIncludes = typeof criteria.textIncludes === 'string' ? criteria.textIncludes.trim() : '';
  const titleIncludes = typeof criteria.titleIncludes === 'string' ? criteria.titleIncludes.trim() : '';
  if (!sessionId && index === null && !textIncludes && !titleIncludes) {
    throw TraeCNAutomationError.soloChatQueryInvalid('switchSoloChat requires index, textIncludes, or titleIncludes');
  }
  if (sessionId) {
    const located = await _locateCandidateRow(driver, { sessionId });
    if (!located || located.error) return { success: false, reason: located?.error || 'chat_not_found' };
  }

  const result = await driver.client.send('Runtime.evaluate', {
    expression: buildSwitchChatExpression({ index, sessionId, textIncludes, titleIncludes }),
    returnByValue: true,
    awaitPromise: true
  });
  const { verifyNative, ...value } = result.result?.value || { success: false, reason: 'unknown' };
  if (value.success) {
    if (value.sessionId || verifyNative) {
      // A native row click is not a selected conversation until its exact
      // identity becomes active. Workbench-native IDs have the same post-
      // condition as the standalone surface, without inventing IDs for old rows.
      const state = await waitForStandaloneUi(async () => {
        const snapshot = await driver.listSoloChats({ visibleOnly: true, standaloneAgent: verifyNative===true });
        if (snapshot?.mode !== 'solo' || !Array.isArray(snapshot.chats)) return {};
        const active = snapshot.chats.filter(chat => chat.active);
        if (active.length > 1) return {};
        if (active[0]?.sessionId === value.sessionId) return { confirmed: true };
        return { pending: true };
      });
      if (!state.confirmed) return { success: false, reason: 'chat_switch_not_confirmed' };
    } else {
      await sleep(driver.config.postActionDelayMs || 500);
    }
    driver._lastTaskText = '';
    driver._pendingUserTask = '';
    driver._preSendSnapshot = '';
  }
  return value;
}

/**
 * Open the row's context menu by dispatching a `contextmenu` event on the
 * row element. This avoids `Input.dispatchMouseEvent` left-click that would
 * otherwise activate the chat and (in some Trae builds) auto-resubmit the
 * cached prompt — which is exactly what queue-probe spam relies on.
 */
async function _openRowContextMenu(driver, candidate) {
  const expression = buildOpenContextMenuExpression(candidate);
  const openRes = await driver.client.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true
  }).then(r => r.result?.value || { success: false, reason: 'evaluate_failed' });

  if (openRes && openRes.success && !openRes.domClicked && openRes.x && openRes.y) {
    // Trae v2 exposes a visible row action button at this point. A left click
    // opens its DOM menu; a context-menu/right click is ignored by this build.
    try {
      await driver.client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: openRes.x, y: openRes.y });
      await sleep(120);
      await driver.client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: openRes.x, y: openRes.y, button: 'left', clickCount: 1 });
      await driver.client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: openRes.x, y: openRes.y, button: 'left', clickCount: 1 });
    } catch { /* best-effort UI click */ }
  }
  return openRes;
}

/**
 * Locate the action point of a Solo sidebar candidate row.
 */
async function _locateCandidateRow(driver, candidate, visibilityPrepared = false, standaloneAgent = false) {
  const canPrepareVisibility = !visibilityPrepared &&
    typeof driver._activateWindow === 'function' && typeof driver._ensureVisibleWindow === 'function';
  const expression = buildLocateCandidateRowExpression({ candidate, canPrepareVisibility, standaloneAgent });
  const result = await driver.client.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true
  });
  const value = result.result?.value;
  if (value?.error === 'sidebar_visibility_required') {
    await driver._ensureVisibleWindow();
    return _locateCandidateRow(driver, candidate, true, standaloneAgent);
  }
  return value || null;
}

async function _locateDeleteMenuPoint(driver) {
  await new Promise(r => setTimeout(r, 800));
  const result = await driver.client.send('Runtime.evaluate', {
    expression: buildLocateDeleteMenuExpression(),
    returnByValue: true,
    awaitPromise: true
  });
  return result.result?.value || null;
}

async function _locateConfirmPoint(driver) {
  await new Promise(r => setTimeout(r, 350));
  const result = await driver.client.send('Runtime.evaluate', {
    expression: buildLocateConfirmExpression(),
    returnByValue: true,
    awaitPromise: true
  });
  return result.result?.value || null;
}

async function _locateStandaloneDeleteControl(driver, candidate, step) {
  const result = await driver.client.send('Runtime.evaluate', {
    expression: buildStandaloneDeleteControlExpression(candidate, step),
    returnByValue: true
  });
  return result.result?.value || { reason: 'delete_control_unavailable' };
}

async function _deleteStandaloneAgentConversation(driver, candidate, attempt) {
  if (!candidate.sessionId || !candidate.title) return 'standalone_agent_identity_required';
  const located = await _locateCandidateRow(driver, candidate, false, true);
  if (!located?.rowPoint) return located?.error || 'candidate_not_located';
  await driver.client.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: located.rowPoint.x, y: located.rowPoint.y, buttons: 0
  });

  let openedMenu = false;
  try {
    for (const [step, field] of [
      ['action', 'actionPoint'], ['menu', 'deletePoint'], ['confirm', 'confirmPoint']
    ]) {
      const control = await waitForStandaloneUi(() => _locateStandaloneDeleteControl(driver, candidate, step));
      if (control.reason) return control.reason;
      attempt[field] = control;
      if (step === 'confirm') openedMenu = false;
      await clickAt(driver, control.x, control.y);
      if (step === 'action') openedMenu = true;
    }
  } finally {
    if (openedMenu) {
      try {
        // The same active row button toggles its own menu closed.
        const control = await _locateStandaloneDeleteControl(driver, candidate, 'dismiss');
        if (!control.reason) await clickAt(driver, control.x, control.y);
      } catch { /* keep the original operation outcome */ }
    }
  }

  const ui = await waitForStandaloneUi(
    () => _locateStandaloneDeleteControl(driver, candidate, 'verify'), STANDALONE_DELETE_VERIFY_MS
  );
  if (ui.reason && ui.reason !== 'delete_verification_failed') return ui.reason;
  const after = await driver.listSoloChats({ standaloneAgent: true });
  if (after?.mode !== 'solo' || !Array.isArray(after.chats)) return 'delete_verification_unavailable';
  return after.chats.some(chat => chat?.sessionId === candidate.sessionId) ? 'delete_verification_failed' : null;
}

async function deleteSoloChats(driver, options = {}) {
  const candidates = Array.isArray(options.candidates) ? options.candidates : [];
  const attempts = [];
  let deleted = 0;

  for (const candidate of candidates) {
    const attempt = {
      candidate,
      success: false,
      reason: null,
      actionPoint: null,
      deletePoint: null,
      confirmPoint: null
    };

    try {
      if (options.standaloneAgent === true) {
        attempt.reason = await _deleteStandaloneAgentConversation(driver, candidate, attempt);
        attempt.success = attempt.reason === null;
        if (attempt.success) deleted += 1;
        attempts.push(attempt);
        continue;
      }
      const located = await _locateCandidateRow(driver, candidate);
      if (!located || located.error) {
        attempt.reason = located?.error || 'candidate_not_located';
        attempts.push(attempt);
        continue;
      }
      attempt.actionPoint = located.actionPoint || null;

      if (attempt.actionPoint) {
        await driver.client.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: attempt.actionPoint.x,
          y: attempt.actionPoint.y
        });
        await sleep(120);
      }

      // 1. Open the row menu through its dedicated action control. Clicking
      //    the row itself would activate the chat and can resubmit cached work.
      const open = await _openRowContextMenu(driver, candidate);
      attempt.openResult = open || null;
      attempt.contextMenuOpened = open && open.success === true;
      if (!open || open.success !== true) {
        attempt.reason = (open && open.reason) || 'context_menu_open_failed';
        attempts.push(attempt);
        continue;
      }
      await sleep(driver.config.postActionDelayMs || 200);

      // 2. Find and click the "删除任务" menu item.
      let deletePoint = await _locateDeleteMenuPoint(driver);
      if (!deletePoint && open?.domClicked && Number.isFinite(open.x) && Number.isFinite(open.y)) {
        attempt.menuOpenRetry = { method: 'native_action_click', x: open.x, y: open.y };
        await clickAt(driver, open.x, open.y, 'left');
        if (open.success === true) {
          await sleep(driver.config.postActionDelayMs || 200);
          deletePoint = await _locateDeleteMenuPoint(driver);
        }
      }
      attempt.deletePoint = deletePoint;
      if (!deletePoint) {
        attempt.reason = 'delete_menu_not_found';
        attempts.push(attempt);
        continue;
      }
      await clickAt(driver, deletePoint.x, deletePoint.y, 'left');
      await sleep(driver.config.postActionDelayMs || 200);

      // 3. Find and click the confirm "删除" button in the dialog.
      const confirmPoint = await _locateConfirmPoint(driver);
      attempt.confirmPoint = confirmPoint;
      if (confirmPoint) {
        await clickAt(driver, confirmPoint.x, confirmPoint.y, 'left');
        await sleep(driver.config.postActionDelayMs || 200);
      }

      // 4. Verify the candidate is no longer in the sidebar.
      const after = await driver.listSoloChats();
      if (!Array.isArray(after?.chats)) {
        attempt.reason = 'delete_verification_unavailable';
        attempts.push(attempt);
        continue;
      }
      const stillThere = Array.isArray(after.chats) && after.chats.some(chat =>
        candidate.sessionId
          ? chat?.sessionId === candidate.sessionId
          : chat && typeof chat.title === 'string' && isTitleMatch(candidate.title, chat.title)
      );
      if (stillThere) {
        attempt.reason = 'delete_verification_failed';
        attempts.push(attempt);
        continue;
      }
      if (!confirmPoint) {
        attempt.reason = 'confirm_dialog_not_found';
        attempts.push(attempt);
        continue;
      }
      attempt.success = true;
      deleted += 1;
    } catch (err) {
      attempt.reason = err && err.message ? err.message : 'unknown_error';
    }

    attempts.push(attempt);
  }

  return { deleted, attempts };
}

module.exports = { listSoloChats, getActiveSoloChat, switchSoloChat, deleteSoloChats };
