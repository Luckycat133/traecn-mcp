'use strict';

const { safeJsValue } = require('../../shared/utils');

/**
 * Query the chat panel or the standalone Agent's latest turn for task state.
 */
async function readIdeTaskPanel(driver) {
  const safePanelSels = driver.config.ideTaskPanelSelectors.map(s => safeJsValue(s));
  const standalone = driver.traeAdapter?.environment?.target?.workspaceKind === 'agent';

  const result = await driver.client.send('Runtime.evaluate', {
    expression: `
      (function() {
        var standalone = ${standalone};
        var sels = [${safePanelSels.join(', ')}];
        var panel = null;
        var sessionId = '';
        if (standalone) {
          var selected = document.querySelectorAll('.task-list-panel .taskItem.taskItemSelected');
          if (selected.length === 1) {
            var row = selected[0].closest('.task-list-row-wrapper[data-session-id]');
            sessionId = (row?.getAttribute('data-session-id') || '').trim();
          }
          var latestTurns = Array.from(document.querySelectorAll('.turn.turn--last')).filter(function(el) {
            return el.offsetParent !== null;
          });
          if (latestTurns.length !== 1) return { structuredPanel: true, turns: [], sessionId: sessionId };
          panel = latestTurns[0];
        } else {
          for (var i = 0; i < sels.length; i++) {
            var el = document.querySelector(sels[i]);
            if (el && el.offsetParent !== null && el !== document.body && el !== document.documentElement
              && !/(?:^|\\s)monaco-workbench(?:\\s|$)/.test(String(el.className || ''))) {
              panel = el;
              break;
            }
          }
        }
        if (!panel) return null;

        var fullText = (panel.innerText || panel.textContent || '').trim();
        var structuredPanel = /(?:^|\\s)virtualized-message-list-view__virtuoso(?:\\s|$)/.test(String(panel.className || ''));
        var turnSource = panel;
        if (structuredPanel) {
          var currentTurns = Array.from(panel.querySelectorAll('.turn')).filter(function(el) {
            return el.offsetParent !== null;
          });
          if (currentTurns.length) turnSource = currentTurns[currentTurns.length - 1];
        }
        var messageSelectors = standalone
          ? '.turn__user-message[data-role="user"], .turn__agent-message'
          : 'section.chat-turn, section[class*="chat-turn"], .chat-message, .agent-message, [class*="chat-message"], .turn__agent-message, [data-role="user"], [data-role="assistant"]';
        var turns = Array.from(turnSource.querySelectorAll(messageSelectors)).filter(function(el) {
          return el && el.offsetParent !== null && (!standalone || el.closest('.turn') === panel);
        }).map(function(el) {
          var className = (el.className || '').toString();
          var structuredTask = /(?:^|\\s)turn__agent-message(?:\\s|$)/.test(className);
          var userBodies = standalone && el.getAttribute('data-role') === 'user'
            ? Array.from(el.querySelectorAll('.user-message__text-content')).filter(function(body) { return body.offsetParent !== null; })
            : [];
          var summaries = Array.from(el.querySelectorAll('.core-finish-card__summary .markdown-renderer'))
            .filter(function(summary) { return summary.offsetParent !== null; })
            .map(function(summary) { return (summary.innerText || summary.textContent || '').trim(); })
            .filter(Boolean);
          var finalText = summaries.length ? summaries[summaries.length - 1] : '';
          var interrupted = Array.from(el.querySelectorAll('.latest-assistant-bar .status-text'))
            .some(function(status) {
              return status.offsetParent !== null
                && !status.closest('.markdown-renderer, .chat-markdown, pre, code')
                && (status.innerText || status.textContent || '').trim() === '手动终止输出';
            });
          return {
            className: className + ' ' + (el.getAttribute('data-role') || ''),
            ariaLabel: (el.getAttribute('aria-label') || '').toString(),
            text: ((el.innerText || el.textContent || '').trim() || ''),
            nativeUserText: userBodies.length === 1 ? (userBodies[0].innerText || userBodies[0].textContent || '').trim() : '',
            finalText: finalText,
            taskComplete: structuredTask ? !!finalText : null,
            interrupted: interrupted
          };
        }).filter(function(turn) {
          return !!turn.text;
        });

        var completeIndicator = Array.from(panel.querySelectorAll(
          '.latest-assistant-bar .status-text, [class*="latest-assistant-bar"] [class*="status-text"]'
        )).some(function(el) {
          return /\u4efb\u52a1\u5b8c\u6210|Task completed/i.test((el.innerText || el.textContent || '').trim());
        });
        var runningIndicator = Array.from((standalone ? document : panel).querySelectorAll(
          '.codicon-stop-circle, [class*="stop-circle"], .run-command-inline-header__status-label, [class*="status-label"]'
        )).some(function(el) {
          if (!el || el.offsetParent === null || !el.getBoundingClientRect) return false;
          if (standalone && el.closest('.turn') && !panel.contains(el)) return false;
          var rect = el.getBoundingClientRect();
          if (rect.width <= 4 || rect.height <= 4) return false;
          var text = (el.innerText || el.textContent || '').trim();
          var cls = String(el.className || '');
          return /stop-circle/i.test(cls) || /\u547d\u4ee4(?:\u8fd0\u884c|\u6267\u884c)\u4e2d|\u6b63\u5728\u6267\u884c|running/i.test(text);
        });

        return {
          fullText: fullText,
          turns: turns,
          standalone: standalone,
          sessionId: sessionId,
          structuredPanel: standalone || structuredPanel,
          taskComplete: completeIndicator && !runningIndicator,
          taskInProgress: runningIndicator
        };
      })()
    `,
    returnByValue: true
  });

  return result?.exceptionDetails ? null : result?.result?.value || null;
}

/** Recover the actual latest submitted user body, not the sidebar title or
 * the operator's optional label. Standalone Agent uses a unique latest turn
 * and native user-message body. No guessed identity is returned for drafts,
 * ambiguous rows, legacy panels, or unavailable DOM observations. */
async function getAdoptableTurn(driver, expectedSessionId) {
  if (driver.traeAdapter?.environment?.target?.workspaceKind !== 'agent' || !expectedSessionId) return null;
  const panel = await readIdeTaskPanel(driver);
  if (!panel?.standalone || panel.sessionId !== expectedSessionId || !Array.isArray(panel.turns)) return null;
  const users = panel.turns.filter(turn => String(turn.className || '').split(/\s+/).includes('turn__user-message'));
  const promptText = users.length === 1 && typeof users[0].nativeUserText === 'string' ? users[0].nativeUserText.trim() : '';
  if (!promptText) return null;
  const following = panel.turns.slice(panel.turns.indexOf(users[0]) + 1);
  const replies = following.filter(turn => String(turn.className || '').split(/\s+/).includes('turn__agent-message'));
  return { sessionId: panel.sessionId, promptText,
    completed: panel.taskInProgress !== true && replies.some(turn => turn.taskComplete === true),
    interrupted: replies.some(turn => turn.interrupted === true) };
}

async function _queryIdeTaskPanel(driver, skipText, options = {}) {
  const standalone = driver.traeAdapter?.environment?.target?.workspaceKind === 'agent';
  const panelState = await readIdeTaskPanel(driver);
  if (!standalone) return _extractLatestIdeAssistantState(panelState, skipText, options);
  const normalize = options.exactExpectedTask === true ? text => String(text || '').trim()
    : text => String(text || '').replace(/\s+/g, ' ').trim();
  const userMessages = (panelState?.turns || []).filter(turn => turn.className.split(/\s+/).includes('turn__user-message'));
  const expectedTask = normalize(options.expectedTask);
  const latestUser = userMessages.length === 1 ? userMessages[0] : null;
  const latestUserText = normalize(expectedTask ? latestUser?.nativeUserText : latestUser?.nativeUserText || latestUser?.text);
  const expectedSessionId = typeof options.expectedSessionId === 'string' ? options.expectedSessionId.trim() : '';
  const pendingUserText = normalize(driver._pendingUserTask);
  const matchedUser = expectedTask ? latestUserText === expectedTask : Boolean(pendingUserText && latestUserText.includes(pendingUserText));
  const nativeOwnershipPending = Boolean((expectedSessionId && panelState?.sessionId !== expectedSessionId)
    || (expectedTask && !matchedUser));
  if (!nativeOwnershipPending && (expectedTask || !pendingUserText || !latestUserText || matchedUser)) {
    const state = _extractLatestIdeAssistantState(panelState, matchedUser ? '' : skipText, options);
    if (state) {
      return {
        ...state,
        standalone: true,
        matchedUser,
        ...(state.nativeFinalReply && expectedSessionId && expectedTask
          ? { nativeTurnOwnership: { sessionId: panelState.sessionId, taskText: latestUserText } }
          : {})
      };
    }
  }
  return {
    text: '', inProgress: true, isComplete: false, hasResponse: false, awaitingAssistant: true, standalone: true,
    nativeOwnershipPending
  };
}

function _extractLatestIdeAssistantState(panelState, skipText, options = {}) {
  if (!panelState) return null;

  const turns = Array.isArray(panelState.turns) ? panelState.turns : [];
  const fullText = String(panelState.fullText || '').trim();
  const normalizedSkip = String(skipText || '').replace(/\s+/g, ' ').trim();
  if (!turns.length) {
    if (panelState.structuredPanel) {
      return { text: '', inProgress: true, isComplete: false, hasResponse: false, awaitingAssistant: true };
    }
    if (!fullText || (normalizedSkip && fullText.replace(/\s+/g, ' ').trim() === normalizedSkip)) {
      return null;
    }
    return {
      text: fullText.slice(0, 500),
      inProgress: panelState.taskInProgress === true,
      isComplete: panelState.taskInProgress !== true && (panelState.taskComplete === true || fullText.includes('任务完成') || fullText.includes('已完成')),
      hasResponse: panelState.taskInProgress !== true && fullText.length > 20
    };
  }

  const normalizedTurns = turns
    .map(turn => ({
      className: String(turn.className || ''),
      ariaLabel: String(turn.ariaLabel || ''),
      text: String(turn.text || '').trim(),
      finalText: String(turn.finalText || '').trim(),
      taskComplete: typeof turn.taskComplete === 'boolean' ? turn.taskComplete : null,
      interrupted: turn.interrupted === true
    }))
    .filter(turn => turn.text);

  let lastUserIdx = -1;
  for (let i = 0; i < normalizedTurns.length; i++) {
    const cls = normalizedTurns[i].className.toLowerCase();
    if (cls.includes('user')) lastUserIdx = i;
  }

  const assistantTurns = normalizedTurns.filter((turn, index) => {
    const cls = turn.className.toLowerCase();
    const aria = turn.ariaLabel.toLowerCase();
    let isAssistant = cls.includes('assistant') || cls.includes('agent') || aria.includes('assistant') || aria.includes('agent');
    if (!isAssistant && cls.includes('chat-turn')) {
      isAssistant = !cls.includes('user');
    }
    return isAssistant && index > lastUserIdx;
  });

  if (!assistantTurns.length && lastUserIdx >= 0) {
    return {
      text: '',
      inProgress: true,
      isComplete: false,
      hasResponse: false,
      awaitingAssistant: true,
      latestUserText: normalizedTurns[lastUserIdx].text
    };
  }

  const latestAssistant = assistantTurns.length ? assistantTurns[assistantTurns.length - 1] : normalizedTurns[normalizedTurns.length - 1];
  const latestText = String(
    options.detailLevel === 'trace'
      ? latestAssistant?.text
      : (latestAssistant?.finalText || latestAssistant?.text)
  ).trim();
  const normalizedLatest = latestText.replace(/\s+/g, ' ').trim();
  if (!latestText || (normalizedSkip && normalizedLatest === normalizedSkip)) {
    return null;
  }
  if (latestAssistant.interrupted) {
    return {
      text: latestAssistant.text,
      inProgress: false,
      isComplete: false,
      hasResponse: false,
      interrupted: true
    };
  }

  const latestLower = normalizedLatest.toLowerCase();
  const hasTaskCompletionState = typeof latestAssistant.taskComplete === 'boolean';
  const structurallyComplete = (hasTaskCompletionState ? latestAssistant.taskComplete : panelState.taskComplete) === true
    && panelState.taskInProgress !== true;
  const structurallyInProgress = panelState.taskInProgress === true
    || (hasTaskCompletionState && !latestAssistant.taskComplete);
  const percentageProgress = `${fullText} ${latestText}`.match(/(?:\u4efb\u52a1\u5b8c\u6210|completed?)\s*[:：]?\s*(\d{1,3})\s*%/i);
  const hasIncompletePercentage = Boolean(!structurallyComplete && percentageProgress && Number(percentageProgress[1]) < 100);
  const inProgress = (
    structurallyInProgress ||
    (!structurallyComplete && (
      hasIncompletePercentage ||
      fullText.includes('进行中') ||
      fullText.includes('正在思考') ||
      fullText.includes('正在分析') ||
      latestText.includes('正在分析') ||
      latestText.includes('等待中') ||
      latestText.includes('排队') ||
      latestText.includes('思考过程') ||
      latestText.includes('...') ||
      latestText.includes('…') ||
      latestLower.includes('analy') ||
      latestLower.includes('processing') ||
      latestLower.includes('waiting') ||
      latestLower.includes('queue')
    ))
  );
  const isComplete = (
    structurallyComplete || (!hasTaskCompletionState && !hasIncompletePercentage && (
      latestText.includes('任务完成') ||
      latestText.includes('已完成') ||
      fullText.includes('任务完成')
    ))
  );

  return {
    text: latestText,
    inProgress,
    isComplete: isComplete || (latestText.includes('完成') && !inProgress),
    hasResponse: (structurallyComplete && !!latestAssistant.finalText) || (!inProgress && latestText.length > 20),
    ...(panelState.standalone && structurallyComplete && latestAssistant.finalText ? { nativeFinalReply: true } : {}),
    // This is presentation provenance only, not a native ownership or
    // completion receipt. Legacy IDE finish cards also have exact text.
    ...(structurallyComplete && latestAssistant.finalText && options.detailLevel !== 'trace'
      ? { formattedFinalReply: true } : {}),
    // Keep the process and final summary from this one assistant snapshot.
    // Completion collection decides when they can be persisted for the task.
    ...(structurallyComplete && latestAssistant.finalText
      ? { traceText: latestAssistant.text } : {})
  };
}

function _isIncompleteResponseText(text) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return true;
  if (/^(agent|assistant|thought|思考过程)$/i.test(normalized)) return true;
  const lower = normalized.toLowerCase();
  if (/^solo\s*agent\s*思考中/i.test(normalized)) return true;
  const startupSignals = [
    "i'll start",
    'i will start',
    'start by',
    'invoking the relevant',
    'explore the project',
    '调用技能',
    '开始审查',
    '开始分析',
    '正在审查',
    '正在分析',
    '思考中',
    'solo agent思考中',
    'the user explicitly'
  ];
  const hasStartupSignal = startupSignals.some(signal => lower.includes(signal.toLowerCase()));
  const hasFindingSignal = /(^|\n)\s*(findings|finding|问题|风险|建议|结论|summary|审查结果|发现)[:：]/i.test(normalized)
    || /(^|\n)\s*[-*]?\s*\[?p[0-3]\]?/i.test(normalized);
  if (hasStartupSignal && !hasFindingSignal) return true;
  return false;
}

function _isModelErrorResponseText(text) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return false;
  return [
    '模型请求失败',
    '异常打断',
    'model request failed',
    'model service error',
    '服务商错误',
    '展开模型服务商错误信息',
    '今日对话额度已耗尽',
    '额度已耗尽',
    '额度重置'
  ].some(signal => normalized.toLowerCase().includes(signal.toLowerCase()));
}

module.exports = { _queryIdeTaskPanel, getAdoptableTurn, _extractLatestIdeAssistantState, _isIncompleteResponseText, _isModelErrorResponseText };
