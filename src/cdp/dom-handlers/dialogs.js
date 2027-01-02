'use strict';

/**
 * dialogs handlers.
 *
 * Moved verbatim from src/cdp/dom-driver.js. Each method is now an
 * exported function with signature `function method(driver, ...args)`
 * taking the DomDriver instance as `driver`. Behavior is preserved 1:1.
 *
 * Covers: approval dialog detection + answering + restricted-mode trust
 * + readiness probe.
 *
 * The DomDriver retains thin delegating shims so existing
 * dom-driver.test.js cases that call `driver.checkForApprovalDialog()`,
 * `driver.approveDialog()`, `driver.answerQuestionDialog()`,
 * `driver.checkRestrictedMode()`, `driver.clickRestrictedModeTrust()`,
 * `driver.checkReadiness()`, and the `_getButtonLabelsForAction` /
 * `_summarizeRestrictedModeState` helpers continue to work unchanged.
 */

const { sleep, safeJsValue } = require('../../shared/utils');
const { activeSessionMatches, inspectInlineCommandCard, exactReviewCards, reviewCardIdentity } = require('./interaction-dom-binding');

const DIALOG_BUTTON_SELECTOR = [
  'button',
  'a[role="button"]',
  '[role="button"].monaco-button',
  '.monaco-button',
  '.monaco-text-button',
  '[role="button"]'
].join(', ');

const REVIEW_QUESTION_CARD_SELECTOR = '.ask-user-question-bottom-panel, .ask-user-question-card-container, [class*="ask-user-question-card"]';
const NATIVE_REVIEW_OPTION_SELECTOR = '[class*="optionItem-"]:not([class*="optionItemOther-"])';
const {
  NATIVE_COMMAND_PANEL_SELECTOR,
  NOTIFICATION_SELECTOR,
  EXCLUDED_PANEL_CLOSEST_SELECTOR,
  nativeApprovalVisible,
  inspectNativeCommandPanel,
  isReviewScopeQuestionCard,
  reviewQuestionButtonText,
  _assessCommandApproval
} = require('./dialog-assessment');

const NATIVE_COMMAND_PANEL = Symbol('nativeCommandPanel');

function _buildApprovalSnapshot(dialog) {
  const commandAssessment = dialog.isCommandExec
    ? _assessCommandApproval(dialog.command)
    : null;
  const snapshot = {
    needsApproval: true,
    question: dialog.title || 'Trae需要您确认',
    ...(dialog.questionIdentity ? { questionIdentity: dialog.questionIdentity } : {}),
    dialogType: dialog.type || 'approval',
    buttons: dialog.buttons || [],
    options: dialog.options || [],
    isCommandExec: dialog.isCommandExec || false,
    canAutoApprove: dialog.isCommandExec ? false : dialog.canAutoApprove === true,
    command: dialog.command ? String(dialog.command) : null,
    approvalDecision: commandAssessment?.decision || null,
    commandRisk: commandAssessment?.risk || null,
    riskReasons: commandAssessment?.reasonCodes || [],
  };
  // Keep the observed DOM kind private; clients retain command_execution.
  if (dialog.nativePanel) Object.defineProperty(snapshot, NATIVE_COMMAND_PANEL, { value: true });
  return snapshot;
}

async function _confirmNativePanelDismissal(driver, expectedCommand, action, buttonText) {
  const probe = {
    expression: `(function() {
      var nativeApprovalVisible = ${nativeApprovalVisible.toString()};
      var excludedSelector = ${safeJsValue(EXCLUDED_PANEL_CLOSEST_SELECTOR)};
      return Array.from(document.querySelectorAll(${safeJsValue(NATIVE_COMMAND_PANEL_SELECTOR)})).some(function(panel) {
        var command = panel.querySelector('.commandText-rHrSgO');
        return nativeApprovalVisible(panel, true) && command
          && !panel.closest(excludedSelector)
          && String(command.textContent || '').trim() === ${JSON.stringify(expectedCommand)};
      });
    })()`,
    returnByValue: true
  };
  const deadline = Date.now() + Math.max(800, driver.config.postActionDelayMs || 0);
  let remaining = await driver.client.send('Runtime.evaluate', probe);
  while (remaining.result?.value === true && Date.now() < deadline) {
    await sleep(50);
    remaining = await driver.client.send('Runtime.evaluate', probe);
  }
  if (remaining.result?.value !== false) {
    return { success: false, action, buttonClicked: buttonText, error: 'Native command approval panel disappearance could not be confirmed' };
  }
  return null;
}

async function checkForApprovalDialog(driver, options = {}) {
  try {
    const result = await driver.client.send('Runtime.evaluate', {
      expression: `
        (function() {
          var activeSessionMatches = ${activeSessionMatches.toString()};
          if (!activeSessionMatches(${safeJsValue(options.expectedSessionId || null)}, ${JSON.stringify(options.expectedPrompt || null)})) return { transient: true, error: 'Active conversation changed before dialog observation' };
          var reviewButtonText = ${reviewQuestionButtonText.toString()};
          var isReviewScopeQuestionCard = ${isReviewScopeQuestionCard.toString()};
          var reviewCardIdentity = ${reviewCardIdentity.toString()};
          var notificationSelector = ${safeJsValue(NOTIFICATION_SELECTOR)};
          var excludedPanelSelector = ${safeJsValue(EXCLUDED_PANEL_CLOSEST_SELECTOR)};
          var nativeApprovalVisible = ${nativeApprovalVisible.toString()};
          var rawInspectNativeCommandPanel = ${inspectNativeCommandPanel.toString()};
          var inspectNativeCommandPanel = function(panel) {
            return rawInspectNativeCommandPanel(panel, excludedPanelSelector, null);
          };
          var nativePanels = document.querySelectorAll(${safeJsValue(NATIVE_COMMAND_PANEL_SELECTOR)});
          for (var np = 0; np < nativePanels.length; np++) {
            var nativePanel = inspectNativeCommandPanel(nativePanels[np]);
            if (nativePanel) return {
              found: true, title: nativePanel.question,
              command: nativePanel.command, buttons: nativePanel.actions.map(function(item) { return item.label; }),
              type: 'command_execution', isCommandExec: true, canAutoApprove: false, nativePanel: true
            };
          }
          function isApplicationNotification(el) {
            return !!el && (!!el.closest(notificationSelector)
              || (el.matches('.monaco-list-row') && !!el.querySelector('.notification-list-item')));
          }
          var indicatorSelectors = [
            '[role="dialog"]',
            '[role="alertdialog"]',
            '.modal',
            '.modal-overlay',
            '[class*="dialog"]',
            'button[aria-label*="\\u6279\\u51c6"]',
            'button[aria-label*="Approve"]',
            'button[aria-label*="\\u5141\\u8bb8"]',
            'button[aria-label*="Allow"]',
            'button[class*="approve"]',
            '.ipc-overlay',
            '.monaco-dialog',
            '[aria-label*="\\u9700\\u8981\\u786e\\u8ba4"]'
          ];
          var indicators = [];
          indicatorSelectors.forEach(function(selector) {
            document.querySelectorAll(selector).forEach(function(el) {
              if (!isApplicationNotification(el)
                && !el.closest('pre, code, .markdown-renderer, ' + ${safeJsValue(NATIVE_COMMAND_PANEL_SELECTOR)})
                && !el.querySelector(${safeJsValue(NATIVE_COMMAND_PANEL_SELECTOR)})
                && !indicators.includes(el)) indicators.push(el);
            });
          });

          for (var i = 0; i < indicators.length; i++) {
            var el = indicators[i];
            if (el && el.offsetParent !== null && el.getBoundingClientRect().width > 0) {
              var titleEl = el.querySelector('.monaco-dialog-title') || el.querySelector('[class*="title"]') || el.querySelector('[role="heading"]') || el;
              var buttons = el.querySelectorAll(${safeJsValue(DIALOG_BUTTON_SELECTOR)});
              var buttonTexts = [];
              buttons.forEach(function(b) {
                if (!b || b.offsetParent === null) return;
                var text = (b.innerText || b.textContent || '').trim();
                if (!text) return;
                if (!buttonTexts.includes(text)) buttonTexts.push(text);
              });
              var fullText = (titleEl.textContent || '').trim().substring(0, 200);
              // Detect if this is a command execution approval dialog
              var cmdKeywords = ['执行', '运行', '命令', 'command'];
              var isCmdExec = false;
              for (var p = 0; p < cmdKeywords.length; p++) {
                if (fullText.toLowerCase().includes(cmdKeywords[p].toLowerCase())) {
                  isCmdExec = true; break;
                }
              }
              return {
                found: true,
                title: fullText,
                buttons: buttonTexts.slice(0, 5),
                type: el.className || 'modal',
                isCommandExec: isCmdExec
              };
            }
          }

          var visibleReviewCards = document.querySelectorAll(${safeJsValue(REVIEW_QUESTION_CARD_SELECTOR)});
          for (var vc = 0; vc < visibleReviewCards.length; vc++) {
            var visibleCard = visibleReviewCards[vc];
            if (!visibleCard || visibleCard.offsetParent === null || isApplicationNotification(visibleCard)) continue;
            var visibleRect = visibleCard.getBoundingClientRect();
            if (visibleRect.width < 100 || visibleRect.height < 40) continue;
            if (visibleRect.bottom < 0 || visibleRect.top > window.innerHeight) continue;
            var visibleCardText = visibleCard.textContent || '';
            var nativeBottomPanel = visibleCard.matches('.ask-user-question-bottom-panel');
            var isReviewScopeCard = isReviewScopeQuestionCard(visibleCard);
            var isPendingQuestion = /\\u6b63\\u5728\\u7b49\\u5f85\\u4f60\\u7684\\u64cd\\u4f5c|Cancel|Next|\\u53d6\\u6d88|\\u4e0b\\u4e00\\u4e2a/i.test(visibleCardText);
            if (!isReviewScopeCard) continue;
            var visibleReviewButtons = [];
            var visibleOptions = [];
            var visibleReviewButtonNodes = visibleCard.querySelectorAll(${safeJsValue(`${DIALOG_BUTTON_SELECTOR}, [class*="button"], [class*="btn"], div, span`)});
            visibleReviewButtonNodes.forEach(function(b) {
              if (!b || b.offsetParent === null) return;
              var text = reviewButtonText(b);
              if (!text) return;
              if (/^(\\u53d6\\u6d88|\\u4e0b\\u4e00\\u4e2a|\\u63d0\\u4ea4|Cancel|Next|Submit)$/i.test(text) && !visibleReviewButtons.includes(text)) {
                if (/^(\\u63d0\\u4ea4|Submit)$/i.test(text) && !b.closest(${safeJsValue(`${DIALOG_BUTTON_SELECTOR}, [class*="button"], [class*="btn"]`)})) return;
                visibleReviewButtons.push(text);
              }
            });
            if (!isPendingQuestion && !visibleReviewButtons.some(function(text) { return /^(\\u63d0\\u4ea4|Submit)$/i.test(text); })) continue;
            var knownLabels = [
              'Latest commit changes',
              'Uncommitted changes',
              'Current workspace changes',
              'Changes compared to a branch',
              'A specific MR/PR',
              'Specific files',
              'Specific files or folder',
              'Compare with a branch',
              '\\u5176\\u4ed6'
            ];
            var optionNodes = visibleCard.querySelectorAll(nativeBottomPanel
              ? ${safeJsValue(NATIVE_REVIEW_OPTION_SELECTOR)}
              : '.ask-user-single-choice-item, .icd-checkbox-item-container, [class*="single-choice"], [class*="checkbox-item"], [role="radio"], [role="option"]');
            optionNodes.forEach(function(option) {
              if (!option || option.offsetParent === null) return;
              var rect = option.getBoundingClientRect();
              if (rect.width < 50 || rect.height < 20) return;
              var text = (option.innerText || option.textContent || '').replace(/\\s+/g, ' ').trim();
              if (!text) return;
              var label = '';
              for (var ko = 0; ko < knownLabels.length; ko++) {
                if (text.includes(knownLabels[ko])) {
                  label = knownLabels[ko];
                  break;
                }
              }
              if (!label) return;
              var nativeLabel = nativeBottomPanel ? option.querySelector('[class*="optionLabel-"]') : null;
              if (nativeLabel) label = (nativeLabel.innerText || nativeLabel.textContent || '').trim();
              var nativeDescription = nativeBottomPanel ? option.querySelector('[class*="optionDescription-"]') : null;
              var description = nativeDescription
                ? (nativeDescription.innerText || nativeDescription.textContent || '').trim()
                : text.replace(label, '').trim();
              if (!visibleOptions.some(function(item) { return item.label === label; })) {
                visibleOptions.push({ label: label, description: description });
              }
            });
            var compactText = visibleCardText.replace(/\\s+/g, ' ').trim();
            var hits = [];
            knownLabels.forEach(function(label) {
              var idx = compactText.indexOf(label);
              if (idx >= 0) hits.push({ label: label, index: idx });
            });
            hits.sort(function(a, b) { return a.index - b.index; });
            var parsedOptions = [];
            for (var hi = 0; hi < hits.length; hi++) {
              var start = hits[hi].index + hits[hi].label.length;
              var end = hi + 1 < hits.length ? hits[hi + 1].index : compactText.length;
              var desc = compactText.slice(start, end)
                .replace(/^(What would you like me to review\\?|Review scope|Review Scope|1\\/2|Cancel|Next|\\u53d6\\u6d88|\\u4e0b\\u4e00\\u4e2a|\\u6b63\\u5728\\u7b49\\u5f85\\u4f60\\u7684\\u64cd\\u4f5c)\\s*/i, '')
                .replace(/\\s*(1\\/2|Review scope|Review Scope|Cancel|Next|\\u53d6\\u6d88|\\u4e0b\\u4e00\\u4e2a|\\u6b63\\u5728\\u7b49\\u5f85\\u4f60\\u7684\\u64cd\\u4f5c).*$/i, '')
                .trim();
              if (!parsedOptions.some(function(item) { return item.label === hits[hi].label; })) {
                parsedOptions.push({ label: hits[hi].label, description: desc });
              }
            }
            if (!nativeBottomPanel && parsedOptions.length >= 2) {
              visibleOptions = parsedOptions;
            }
            return {
              found: true,
              title: 'Review Scope',
              questionIdentity: reviewCardIdentity(visibleCard),
              buttons: visibleReviewButtons.slice(0, 5),
              options: visibleOptions.slice(0, 8),
              type: 'review_scope_question',
              isCommandExec: false,
              canAutoApprove: false
            };
          }

          var bodyText = document.body.textContent || '';
          var legacyExcludedSelector = ${safeJsValue(EXCLUDED_PANEL_CLOSEST_SELECTOR)} + ', ' + ${safeJsValue(NATIVE_COMMAND_PANEL_SELECTOR)};
          if (document.querySelector(legacyExcludedSelector)) {
            // Known panels and quoted/notification content must not become a
            // pending approval through the legacy whole-page text fallback.
            var textWalker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
              acceptNode: function(node) {
                return isApplicationNotification(node.parentElement) || node.parentElement.closest(legacyExcludedSelector)
                  ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
              }
            });
            bodyText = '';
            var textNode;
            while ((textNode = textWalker.nextNode())) bodyText += textNode.textContent;
          }
          var reviewScopePatterns = [
            'What would you like me to review?',
            'Review Scope',
            'Latest commit changes',
            'Uncommitted changes',
            'Specific files or folder',
            '\\u6b63\\u5728\\u7b49\\u5f85\\u4f60\\u7684\\u64cd\\u4f5c'
          ];
          var reviewScopeHits = 0;
          for (var r = 0; r < reviewScopePatterns.length; r++) {
            if (bodyText.includes(reviewScopePatterns[r])) reviewScopeHits++;
          }
          var pendingReviewCard = Array.from(document.querySelectorAll('.ask-user-question-card-status-pending'))
            .some(function(card) { return !isApplicationNotification(card); });
          if (reviewScopeHits >= 2 && pendingReviewCard) {
            var reviewButtons = [];
            var reviewButtonNodes = document.querySelectorAll(${safeJsValue(DIALOG_BUTTON_SELECTOR)});
            reviewButtonNodes.forEach(function(b) {
              if (!b || b.offsetParent === null || isApplicationNotification(b)) return;
              var text = (b.innerText || b.textContent || '').trim();
              if (!text) return;
              if (/^(\\u53d6\\u6d88|\\u4e0b\\u4e00\\u4e2a|\\u63d0\\u4ea4|Cancel|Next|Submit)$/i.test(text) && !reviewButtons.includes(text)) {
                reviewButtons.push(text);
              }
            });
            return {
              found: true,
              title: 'Review Scope',
              buttons: reviewButtons.slice(0, 5),
              type: 'review_scope_question',
              isCommandExec: false,
              canAutoApprove: false
            };
          }

          var inlineCommandButtons = document.querySelectorAll(${safeJsValue(DIALOG_BUTTON_SELECTOR)});
          for (var ic = 0; ic < inlineCommandButtons.length; ic++) {
            var runButton = inlineCommandButtons[ic];
            if (!runButton || runButton.offsetParent === null || isApplicationNotification(runButton)) continue;
            var runText = (runButton.innerText || runButton.textContent || '').replace(/\\s+/g, ' ').trim();
            if (!/^(\\u8fd0\\u884c|Run)$/i.test(runText)) continue;
            var commandCard = runButton;
            var commandText = '';
            for (var up = 0; up < 8 && commandCard; up++) {
              commandText = (commandCard.innerText || commandCard.textContent || '').replace(/\\s+/g, ' ').trim();
              var isActiveCommandCard = commandCard.matches('.icd-run-command-card-v2.icd-card-container-active, [class*="run-command-card"][class*="active"]');
              if (isActiveCommandCard
                && /\\u547d\\u4ee4\\u5728\\u6c99\\u7bb1\\u4e2d\\u8fd0\\u884c\\u4e0d\\u901a\\u8fc7|\\u68c0\\u6d4b\\u5230\\u9ad8\\u98ce\\u9669\\u547d\\u4ee4|outside (?:the )?sandbox|run .*outside/i.test(commandText)) {
                var commandButtons = [];
                var commandInput = commandCard.querySelector('textarea, input[type="text"], [contenteditable="true"]');
                var commandValue = commandInput
                  ? (commandInput.value || commandInput.innerText || commandInput.textContent || '').trim()
                  : '';
                commandCard.querySelectorAll(${safeJsValue(DIALOG_BUTTON_SELECTOR)}).forEach(function(button) {
                  if (!button || button.offsetParent === null) return;
                  var label = (button.innerText || button.textContent || '').replace(/\\s+/g, ' ').trim();
                  if (label && !commandButtons.includes(label)) commandButtons.push(label);
                });
                return {
                  found: true,
                  title: commandText.substring(0, 200),
                  buttons: commandButtons.slice(0, 5),
                  type: 'command_execution',
                  isCommandExec: true,
                  canAutoApprove: false,
                  command: commandValue
                };
              }
              commandCard = commandCard.parentElement;
            }
          }

          var approvalPatterns = ['\\u9700\\u8981\\u60a8\\u6388\\u6743', '\\u9700\\u8981\\u60a8\\u7684\\u6279\\u51c6', '\\u662f\\u5426\\u5141\\u8bb8', 'Do you want to proceed', 'requires your confirmation'];
          for (var j = 0; j < approvalPatterns.length; j++) {
            if (bodyText.includes(approvalPatterns[j])) {
              return { found: true, title: approvalPatterns[j], buttons: [], type: 'text-pattern', isCommandExec: false };
            }
          }

          return { found: false };
        })()
      `,
      returnByValue: true
    });

    const dialog = result.result?.value;
    if (dialog?.transient) return { needsApproval: false, transient: true, error: dialog.error };
    if (!dialog || typeof dialog.found !== 'boolean') return { needsApproval: false, transient: true, error: 'Approval observation did not return a complete result' };
    if (dialog.found) {
      return _buildApprovalSnapshot(dialog);
    }
    return { needsApproval: false };
  } catch (e) {
    const errorCode = e.code || 0;
    const isConnectionError = errorCode === -32603 || errorCode === -32000 || /disconnect|connection|websocket/i.test(e.message);
    if (isConnectionError) {
      throw e;
    }
    return { needsApproval: false, error: e.message, transient: true };
  }
}

async function approveDialog(driver, action, options = {}) {
  let actionDispatched = false;
  try {
    const dialog = await driver.checkForApprovalDialog({ expectedSessionId: options.expectedSessionId, ...(options.expectedPrompt ? { expectedPrompt: options.expectedPrompt } : {}) });
    if (dialog.transient) {
      return { success: false, action, actionDispatched, error: dialog.error, transient: true };
    }
    if (!dialog.needsApproval) {
      return { success: false, action, actionDispatched, error: 'No dialog found to approve' };
    }

    const targetLabels = _getButtonLabelsForAction(action);
    const nativePanel = dialog[NATIVE_COMMAND_PANEL] === true;
    const requestedCommand = options.expectedCommand === undefined ? dialog.command : options.expectedCommand;
    const expectedCommand = typeof requestedCommand === 'string' ? requestedCommand.trim() : requestedCommand;
    if (options.expectedCommand !== undefined
      && (typeof expectedCommand !== 'string' || !expectedCommand
        || typeof dialog.command !== 'string' || dialog.command.trim() !== expectedCommand)) {
      return { success: false, action, actionDispatched, error: 'Current command approval no longer matches the authorized command' };
    }
    if (dialog.isCommandExec && (typeof expectedCommand !== 'string' || !expectedCommand)) {
      return { success: false, action, actionDispatched, error: 'Native command approval requires the complete expected command' };
    }

    const expectedNonCommand = options.expectedNonCommand;
    if (expectedNonCommand && (dialog.isCommandExec || dialog.dialogType !== expectedNonCommand.dialogType ||
        String(dialog.question || '').trim() !== expectedNonCommand.question)) {
      return { success: false, action, actionDispatched, error: 'Non-command modal changed before click' };
    }
    const expectedQuestion = options.expectedQuestion;
    const expectedOptions = options.expectedOptions || [];
    const labels = (dialog.options || []).map(item => typeof item === 'string' ? item : item.label);
    if (expectedQuestion !== undefined && (dialog.isCommandExec ||
        String(dialog.question || '').replace(/\s+/g, ' ').trim() !== expectedQuestion ||
        dialog.dialogType !== options.expectedDialogType ||
        (options.expectedQuestionIdentity && options.expectedQuestionIdentity !== dialog.questionIdentity) ||
        JSON.stringify(labels) !== JSON.stringify(expectedOptions))) {
      return { success: false, action, actionDispatched, error: 'Current question changed before click' };
    }

    if (options.shouldProceed && !options.shouldProceed()) return { success: false, action, actionDispatched, error: 'Task interaction changed before native dispatch' };
    // A lost Runtime.evaluate response is not proof that the event was never
    // dispatched. Only a structured, explicit clicked:false clears the guard.
    actionDispatched = true;
    const result = await driver.client.send('Runtime.evaluate', {
      expression: `
        (function() {
          var reviewButtonText = ${reviewQuestionButtonText.toString()};
          var targetLabels = ${JSON.stringify(targetLabels)};
          var action = ${JSON.stringify(action)};
          var activeSessionMatches = ${activeSessionMatches.toString()};
          if (!activeSessionMatches(${safeJsValue(options.expectedSessionId || null)}, ${JSON.stringify(options.expectedPrompt || null)})) {
            return { clicked: false, error: 'Active conversation changed before click' };
          }

          if (${nativePanel}) {
            var nativeApprovalVisible = ${nativeApprovalVisible.toString()};
            var excludedPanelSelector = ${safeJsValue(EXCLUDED_PANEL_CLOSEST_SELECTOR)};
            var rawInspectNativeCommandPanel = ${inspectNativeCommandPanel.toString()};
            var inspectNativeCommandPanel = function(panel) {
              return rawInspectNativeCommandPanel(panel, excludedPanelSelector, null);
            };
            // Exact authorization includes internal newlines and tabs. JSON
            // serialization preserves them, unlike the generic text sanitizer.
            var expectedCommand = ${JSON.stringify(expectedCommand)};
            var pendingPanels = Array.from(document.querySelectorAll(${safeJsValue(NATIVE_COMMAND_PANEL_SELECTOR)}))
              .map(inspectNativeCommandPanel).filter(Boolean);
            if (pendingPanels.length !== 1 || pendingPanels[0].command !== expectedCommand) {
              return { clicked: false, error: 'Native command approval changed or is no longer pending' };
            }
            var target = pendingPanels[0].actions.find(function(item) {
              return targetLabels.some(function(label) { return label.toLowerCase() === item.label.toLowerCase(); });
            });
            if (!target) return { clicked: false, error: 'No enabled native approval action found' };
            target.node.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
            return { clicked: true, buttonText: target.label };
          }
          if (${dialog.isCommandExec === true}) {
            var inspectInlineCommandCard = ${inspectInlineCommandCard.toString()};
            var cards = Array.from(document.querySelectorAll('.icd-run-command-card-v2.icd-card-container-active, [class*="run-command-card"][class*="active"]'))
              .map(function(card) { return inspectInlineCommandCard(card, ${safeJsValue(EXCLUDED_PANEL_CLOSEST_SELECTOR)}, ${safeJsValue(DIALOG_BUTTON_SELECTOR)}); })
              .filter(Boolean);
            if (cards.length !== 1 || cards[0].command !== ${JSON.stringify(expectedCommand)}) {
              return { clicked: false, error: 'Inline command approval changed before click' };
            }
            var scopedTargets = cards[0].actions.filter(function(item) {
              return targetLabels.some(function(label) { return label.toLowerCase() === item.label.toLowerCase(); });
            });
            if (scopedTargets.length !== 1) return { clicked: false, error: 'No unique enabled inline approval action' };
            scopedTargets[0].node.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
            return { clicked: true, buttonText: scopedTargets[0].label };
          }
          if (${expectedQuestion !== undefined}) {
            var exactReviewCards = ${exactReviewCards.toString()};
            var reviewCardIdentity = ${reviewCardIdentity.toString()};
            var isReviewScopeQuestionCard = ${isReviewScopeQuestionCard.toString()};
            var exactCards = exactReviewCards(${safeJsValue(REVIEW_QUESTION_CARD_SELECTOR)},
              '.icd-checkbox-item-container, .icd-ask-user-question-option-container, .ask-user-single-choice-item, [class*="single-choice"], [class*="checkbox-item"], [role="radio"], [role="option"]',
              ${safeJsValue(NATIVE_REVIEW_OPTION_SELECTOR)}, ${safeJsValue(EXCLUDED_PANEL_CLOSEST_SELECTOR)}, isReviewScopeQuestionCard, reviewButtonText, reviewCardIdentity);
            if (exactCards.length !== 1 || ${safeJsValue(expectedQuestion)} !== 'Review Scope' ||
                (${safeJsValue(options.expectedQuestionIdentity || null)} && exactCards[0].identity !== ${safeJsValue(options.expectedQuestionIdentity || null)}) ||
                JSON.stringify(exactCards[0].options.map(function(item) { return item.label; })) !== JSON.stringify(${safeJsValue(expectedOptions)})) {
              return { clicked: false, error: 'Question options changed before click' };
            }
            var cancelTargets = exactCards[0].actions.filter(function(item) {
              return targetLabels.some(function(label) { return label.toLowerCase() === item.label.toLowerCase(); });
            });
            if (cancelTargets.length !== 1 || !/^(取消|Cancel|Dismiss|Close)$/i.test(cancelTargets[0].label)) {
              return { clicked: false, error: 'No unique enabled question dismissal action' };
            }
            cancelTargets[0].node.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
            return { clicked: true, buttonText: cancelTargets[0].label };
          }
          if (${Boolean(expectedNonCommand)}) {
            var expectedModal = ${safeJsValue(expectedNonCommand || null)};
            var modalCandidates = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], .modal, .modal-overlay, [class*="dialog"], .monaco-dialog'))
              .filter(function(modal) {
                if (!modal || modal.offsetParent === null || modal.closest(${safeJsValue(EXCLUDED_PANEL_CLOSEST_SELECTOR)}) ||
                    (modal.className || 'modal') !== expectedModal.dialogType) return false;
                var title = modal.querySelector('.monaco-dialog-title') || modal.querySelector('[class*="title"]') || modal.querySelector('[role="heading"]') || modal;
                var text = (title.textContent || '').trim().substring(0, 200);
                return text === expectedModal.question && !/执行|运行|命令|command/i.test(text);
              });
            if (modalCandidates.length !== 1) return { clicked: false, error: 'Non-command modal is no longer unique' };
            var modalActions = Array.from(modalCandidates[0].querySelectorAll(${safeJsValue(DIALOG_BUTTON_SELECTOR)})).filter(function(button) {
              var text = (button.innerText || button.textContent || '').trim();
              return button.offsetParent !== null && !button.disabled && button.getAttribute('disabled') == null &&
                button.getAttribute('aria-disabled') !== 'true' &&
                targetLabels.some(function(label) { return label.toLowerCase() === text.toLowerCase(); });
            });
            if (modalActions.length !== 1) return { clicked: false, error: 'No unique enabled modal action' };
            modalActions[0].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
            return { clicked:true, buttonText:(modalActions[0].innerText || modalActions[0].textContent || '').trim() };
          }
          function isNegativeMatch(text) {
            if (!text) return false;
            if (action !== 'trust' && action !== 'approve') return false;
            return /不信任|deny|cancel|关闭|dismiss/i.test(text);
          }

          // Find all clickable elements in visible dialogs
          var dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"], .modal, .modal-overlay, [class*="dialog"], [class*="overlay"], .monaco-dialog');
          var buttonsToSearch = [];

          if (dialogs.length > 0) {
            for (var d = 0; d < dialogs.length; d++) {
              if (dialogs[d].offsetParent === null) continue;
              var btns = dialogs[d].querySelectorAll(${safeJsValue(DIALOG_BUTTON_SELECTOR)});
              for (var b = 0; b < btns.length; b++) {
                var btn = btns[b];
                if (!btn || btn.offsetParent === null) continue;
                var text = (btn.innerText || btn.textContent || '').trim();
                var rect = btn.getBoundingClientRect();
                if (!text || rect.width < 12 || rect.height < 12) continue;
                buttonsToSearch.push(btn);
              }
            }
          } else {
            // Fallback: search all buttons
            var allButtons = document.querySelectorAll(${safeJsValue(DIALOG_BUTTON_SELECTOR)});
            for (var b = 0; b < allButtons.length; b++) {
              var fallbackBtn = allButtons[b];
              if (!fallbackBtn || fallbackBtn.offsetParent === null) continue;
              var fallbackText = (fallbackBtn.innerText || fallbackBtn.textContent || '').trim();
              var fallbackRect = fallbackBtn.getBoundingClientRect();
              if (!fallbackText || fallbackRect.width < 12 || fallbackRect.height < 12) continue;
              buttonsToSearch.push(fallbackBtn);
            }
          }

          var reviewCards = document.querySelectorAll(${safeJsValue(REVIEW_QUESTION_CARD_SELECTOR)});
          for (var rc = 0; rc < reviewCards.length; rc++) {
            var card = reviewCards[rc];
            if (!card || card.offsetParent === null) continue;
            var cardText = card.textContent || '';
            if (!/Review Scope|What would you like me to review\\?|\\u6b63\\u5728\\u7b49\\u5f85\\u4f60\\u7684\\u64cd\\u4f5c/i.test(cardText)) continue;
            var cardNodes = card.querySelectorAll('button, [role="button"], [class*="button"], [class*="btn"], div, span');
            for (var cn = 0; cn < cardNodes.length; cn++) {
              var node = cardNodes[cn];
              if (!node || node.offsetParent === null) continue;
              var nodeText = reviewButtonText(node);
              if (!/^(\\u53d6\\u6d88|\\u4e0b\\u4e00\\u4e2a|Cancel|Next)$/i.test(nodeText)) continue;
              var clickable = node.closest('button, a[role="button"], [role="button"], .monaco-button, .monaco-text-button, [class*="button"], [class*="btn"]') || node;
              var nodeRect = clickable.getBoundingClientRect();
              if (nodeRect.width < 12 || nodeRect.height < 12) continue;
              if (!buttonsToSearch.includes(clickable)) buttonsToSearch.push(clickable);
            }
          }

          var inlineRunButtons = document.querySelectorAll(${safeJsValue(DIALOG_BUTTON_SELECTOR)});
          for (var ir = 0; ir < inlineRunButtons.length; ir++) {
            var inlineButton = inlineRunButtons[ir];
            if (!inlineButton || inlineButton.offsetParent === null) continue;
            var inlineText = (inlineButton.innerText || inlineButton.textContent || '').replace(/\\s+/g, ' ').trim();
            if (!/^(\\u8fd0\\u884c|Run)$/i.test(inlineText)) continue;
            var inlineCard = inlineButton;
            for (var iu = 0; iu < 8 && inlineCard; iu++) {
              var inlineCardText = (inlineCard.innerText || inlineCard.textContent || '').replace(/\\s+/g, ' ').trim();
              var isActiveInlineCard = inlineCard.matches('.icd-run-command-card-v2.icd-card-container-active, [class*="run-command-card"][class*="active"]');
              if (isActiveInlineCard
                && /\\u547d\\u4ee4\\u5728\\u6c99\\u7bb1\\u4e2d\\u8fd0\\u884c\\u4e0d\\u901a\\u8fc7|\\u68c0\\u6d4b\\u5230\\u9ad8\\u98ce\\u9669\\u547d\\u4ee4|outside (?:the )?sandbox|run .*outside/i.test(inlineCardText)) {
                var inlineCardButtons = inlineCard.querySelectorAll(${safeJsValue(DIALOG_BUTTON_SELECTOR)});
                for (var ib = 0; ib < inlineCardButtons.length; ib++) {
                  var inlineCardButton = inlineCardButtons[ib];
                  if (!inlineCardButton || inlineCardButton.offsetParent === null) continue;
                  var inlineCardButtonText = (inlineCardButton.innerText || inlineCardButton.textContent || '').trim();
                  var inlineCardButtonRect = inlineCardButton.getBoundingClientRect();
                  if (!inlineCardButtonText || inlineCardButtonRect.width < 12 || inlineCardButtonRect.height < 12) continue;
                  if (!buttonsToSearch.includes(inlineCardButton)) buttonsToSearch.push(inlineCardButton);
                }
                break;
              }
              inlineCard = inlineCard.parentElement;
            }
          }

          function dispatchClick(btn) {
            var rect = btn.getBoundingClientRect();
            var cx = rect.x + rect.width / 2;
            var cy = rect.y + rect.height / 2;
            btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1, pointerType: 'mouse' }));
            btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1, pointerType: 'mouse' }));
            btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
            return { clicked: true, buttonText: (btn.innerText || btn.textContent || '').trim() };
          }

          // First pass: exact match
          for (var b = 0; b < buttonsToSearch.length; b++) {
            var btn = buttonsToSearch[b];
            if (btn.offsetParent === null) continue;
            var text = (btn.closest(${safeJsValue(REVIEW_QUESTION_CARD_SELECTOR)}) ? reviewButtonText(btn) : (btn.innerText || btn.textContent || '').trim()).toLowerCase();
            if (isNegativeMatch(text)) continue;
            for (var t = 0; t < targetLabels.length; t++) {
              if (text === targetLabels[t].toLowerCase() || text.includes(targetLabels[t].toLowerCase())) return dispatchClick(btn);
            }
          }

          // Second pass: partial match
          for (var b = 0; b < buttonsToSearch.length; b++) {
            var btn = buttonsToSearch[b];
            if (btn.offsetParent === null) continue;
            var text = (btn.innerText || btn.textContent || '').trim().toLowerCase();
            if (isNegativeMatch(text)) continue;
            for (var t = 0; t < targetLabels.length; t++) {
              if (text.includes(targetLabels[t].toLowerCase()) || targetLabels[t].toLowerCase().includes(text)) return dispatchClick(btn);
            }
          }

          return { clicked: false, error: 'No matching button found', searchedLabels: targetLabels };
        })()
      `,
      returnByValue: true
    });

    const clickResult = result.result?.value || {};
    actionDispatched = clickResult.clicked !== false;
    if (clickResult.clicked) {
      if (nativePanel) {
        const dismissalFailure = await _confirmNativePanelDismissal(driver, expectedCommand, action, clickResult.buttonText);
        if (dismissalFailure) return { ...dismissalFailure, actionDispatched: true };
      } else {
        await sleep(driver.config.postActionDelayMs);
      }
      const dialogAfter = await driver.checkForApprovalDialog({ expectedSessionId: options.expectedSessionId, ...(options.expectedPrompt ? { expectedPrompt: options.expectedPrompt } : {}) });
      if (dialogAfter.transient || dialogAfter.needsApproval !== false) {
        return {
          success: false,
          actionDispatched,
          action,
          buttonClicked: clickResult.buttonText,
          error: dialogAfter.error || 'Dialog remained visible after click'
        };
      }
      return {
        success: true,
        actionDispatched,
        action,
        buttonClicked: clickResult.buttonText
      };
    }

    return {
      success: false,
      actionDispatched,
      action,
      error: clickResult.error || 'Failed to click button',
      searchedLabels: clickResult.searchedLabels
    };
  } catch (e) {
    return { success: false, action, actionDispatched, error: e.message };
  }
}

/**
 * Map an approve action to the list of button label patterns to search for.
 * Supports CN and EN labels.
 */
function _getButtonLabelsForAction(action) {
  switch (action) {
    case 'trust':
      return ['是，我信任此作者', '信任此作者', '信任', 'Trust', '信任此文件夹', '信任文件夹', '打开', '运行', 'Run'];
    case 'allow':
      return ['允许', 'Allow', '批准', 'Approve', '允许此操作'];
    case 'confirm':
      return ['确认', 'Confirm', '确定', 'OK', '确认执行', '运行'];
    case 'approve':
      return ['是，我信任此作者', '批准', 'Approve', '允许', 'Allow', '确认', 'Confirm', '信任', 'Trust', '运行', 'Run'];
    case 'deny':
      return ['跳过', 'Skip', '拒绝', 'Deny', '不允许', '禁止', '拒绝此操作'];
    case 'cancel':
      return ['取消', 'Cancel', '关闭', 'Close', 'Dismiss'];
    case 'dismiss':
      return ['取消', 'Cancel', '关闭', 'Close', 'Dismiss', '不'];
    default:
      return ['确认', 'Confirm', '允许', 'Allow', '批准', 'Approve', '信任', 'Trust', '确定', 'OK'];
  }
}

async function checkReadiness(driver) {
  let composer = await driver.findComposer();
  let sendBtn = await driver.findSendButton();
  let response = await driver.findResponseRegion();
  let workspaceGuide = null;
  let composerFallback = null;
  let sendBtnFallback = null;

  if (!(composer && sendBtn)) {
    workspaceGuide = await driver.dismissWorkspaceGuideIfPresent();
    if (workspaceGuide.dismissed > 0 || workspaceGuide.success) {
      composer = await driver.findComposer();
      sendBtn = await driver.findSendButton();
      response = await driver.findResponseRegion();
    }
  }

  if (!composer) {
    composerFallback = await driver._findVisibleElementRuntime(driver.config.composerSelectors, { allowDisabled: true });
  }
  if (!sendBtn) {
    sendBtnFallback = await driver._findVisibleElementRuntime(driver.config.sendButtonSelectors, { allowDisabled: true });
  }

  // Include mode info
  let modeInfo;
  try {
    modeInfo = await driver.detectMode();
  } catch {
    modeInfo = { mode: 'unknown', confidence: 0, indicators: [] };
  }

  const blockers = await driver.inspectWorkspaceBlockers();
  const restricted = await driver.checkRestrictedMode();
  const dialog = await driver.checkForApprovalDialog();
  let blocker = null;
  const composerReady = !!(composer || composerFallback);
  const sendButtonReady = !!(sendBtn || sendBtnFallback);
  if (blockers.loginVisible) blocker = 'login_required';
  else if (!(composerReady && sendButtonReady)) {
    if (dialog.needsApproval) blocker = 'approval_dialog';
    else if (restricted.restricted) blocker = 'trust_workspace';
    else if (blockers.guideVisible) blocker = 'workspace_guide';
    else if (blockers.newTaskVisible) blocker = 'open_task_panel';
    else blocker = 'composer_unavailable';
  }

  return {
    ready: !blocker && composerReady && sendButtonReady,
    composer: composer ? { matchedSelector: composer.matchedSelector } : (composerFallback ? {
      matchedSelector: composerFallback.matchedSelector,
      runtimeFallback: true
    } : null),
    sendButton: sendBtn ? { matchedSelector: sendBtn.matchedSelector } : (sendBtnFallback ? {
      matchedSelector: sendBtnFallback.matchedSelector,
      runtimeFallback: true,
      disabled: sendBtnFallback.disabled === true
    } : null),
    responseRegion: response ? { matchedSelector: response.matchedSelector } : null,
    mode: modeInfo,
    blocker,
    workspaceGuide: workspaceGuide ? {
      success: workspaceGuide.success === true,
      dismissed: workspaceGuide.dismissed || 0,
      guideVisible: workspaceGuide.guideVisible === true,
      reason: workspaceGuide.reason || null
    } : null,
    blockers: {
      guideVisible: blockers.guideVisible === true,
      guideButtons: Array.isArray(blockers.guideButtons) ? blockers.guideButtons.map(item => item.text).slice(0, 6) : [],
      loginVisible: blockers.loginVisible === true,
      newTaskVisible: blockers.newTaskVisible === true
    }
  };
}

module.exports = {
  REVIEW_QUESTION_CARD_SELECTOR,
  NATIVE_REVIEW_OPTION_SELECTOR,
  isReviewScopeQuestionCard,
  reviewQuestionButtonText,
  checkForApprovalDialog,
  approveDialog,
  _assessCommandApproval,
  _getButtonLabelsForAction,
  checkReadiness
};
