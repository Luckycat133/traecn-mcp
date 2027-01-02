'use strict';

/*
 * Pure page-side helpers, serialized into the same Runtime.evaluate which
 * dispatches the interaction. A separate CDP read cannot bind a later click:
 * the active session, command card, or options may have changed in between.
 */

/* global document, window */
function activeSessionMatches(expectedSessionId, expectedPrompt) {
  if (!expectedSessionId) return !expectedPrompt;
  const sidebar = document.querySelector('.soloaisidebar, .task-list-panel');
  if (!sidebar) return false;
  const standalone = String(sidebar.className || '').split(/\s+/).includes('task-list-panel');
  const rows = Array.from(sidebar.querySelectorAll(standalone
    ? '.task-list-row-wrapper[data-session-id]' : '[data-session-id]'));
  const active = rows.filter(row => {
    if (row.offsetParent === null) return false;
    if (standalone) return Boolean(row.querySelector('.taskItem.taskItemSelected'));
    return /(?:^|[\s_-])(?:active|selected|current|focus)(?:$|[\s_-])/i.test(String(row.className || ''))
      || row.getAttribute('aria-selected') === 'true';
  });
  if (active.length !== 1 || active[0].getAttribute('data-session-id') !== expectedSessionId) return false;
  if (expectedPrompt === undefined || expectedPrompt === null) return true;
  // An adopted native request also owns the exact latest submitted user
  // body. Session identity alone cannot authorize a later turn in the same
  // chat. Read it synchronously inside the actual decision/stop operation.
  if (!standalone || typeof expectedPrompt !== 'string' || !expectedPrompt.trim()) return false;
  const turns = Array.from(document.querySelectorAll('.turn.turn--last')).filter(turn => turn.offsetParent !== null);
  if (turns.length !== 1) return false;
  const users = Array.from(turns[0].querySelectorAll('.turn__user-message[data-role="user"]'))
    .filter(user => user.offsetParent !== null && user.closest('.turn') === turns[0]);
  if (users.length !== 1) return false;
  const bodies = Array.from(users[0].querySelectorAll('.user-message__text-content')).filter(body => body.offsetParent !== null);
  return bodies.length === 1 && String(bodies[0].innerText || bodies[0].textContent || '').trim() === expectedPrompt.trim();
}

function inspectInlineCommandCard(card, excludedSelector, buttonSelector) {
  const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
  const visible = element => element && element.offsetParent !== null &&
    element.getBoundingClientRect().width >= 12 && element.getBoundingClientRect().height >= 12;
  if (!visible(card) || card.closest(excludedSelector) ||
      !/命令在沙箱中运行不通过|检测到高风险命令|outside (?:the )?sandbox|run .*outside/i.test(normalize(card.innerText || card.textContent))) return null;
  const input = card.querySelector('textarea, input[type="text"], [contenteditable="true"]');
  const command = input && String(input.value ?? input.innerText ?? input.textContent ?? '').trim();
  if (!command) return null;
  const actions = Array.from(card.querySelectorAll(buttonSelector))
    .filter(button => visible(button) && !button.disabled && button.getAttribute('disabled') == null &&
      button.getAttribute('aria-disabled') !== 'true')
    .map(node => ({ node, label: normalize(node.innerText || node.textContent) }))
    .filter(item => item.label);
  if (!actions.some(item => /^(运行|Run)$/i.test(item.label))) return null;
  return { command, actions };
}

function reviewCardIdentity(card) {
  const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
  const native = card.matches('.ask-user-question-bottom-panel');
  const heading = card.querySelector(native ? '[class*="title-"]' : '.ask-user-question-content-title-section, [class*="question-title"]');
  const text = normalize(heading?.textContent || card.textContent);
  const knownTitle = /What would you like me to review\?|Review Scope/i.exec(text);
  if (!knownTitle) return null;
  // Keep the actual heading when available. A page counter distinguishes
  // identical labels on consecutive pages without fabricating a new ID.
  const pageNode = card.querySelector('[class*="paginationText-"], [class*="pagination-text"], [class*="question-progress"]');
  const page = normalize(pageNode?.textContent || '');
  return JSON.stringify([heading ? text : knownTitle[0], page]);
}

function exactReviewCards(cardSelector, optionSelector, nativeOptionSelector, excludedSelector, isReviewCard, buttonText, cardIdentity) {
  const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
  const visible = element => {
    if (!element || element.offsetParent === null) return false;
    const rect = element.getBoundingClientRect();
    return rect.width >= 12 && rect.height >= 12 && rect.bottom >= 0 && rect.top <= window.innerHeight;
  };
  const knownLabels = [
    'Specific files or folder', 'Changes compared to a branch', 'Latest commit changes',
    'Current workspace changes', 'Compare with a branch', 'Uncommitted changes',
    'A specific MR/PR', 'Specific files', '其他'
  ];
  const result = [];
  for (const card of document.querySelectorAll(cardSelector)) {
    if (!visible(card) || card.closest(excludedSelector) || !isReviewCard(card)) continue;
    const identity = cardIdentity(card);
    if (!identity) continue;
    const native = card.matches('.ask-user-question-bottom-panel');
    // The native option's own label is authoritative. Older cards expose
    // known labels at the start of their visible option text.
    const nodes = Array.from(card.querySelectorAll(native ? nativeOptionSelector : optionSelector));
    const options = [];
    for (const node of nodes) {
      if (!visible(node)) continue;
      const text = normalize(node.innerText || node.textContent);
      const labelNode = native ? node.querySelector('[class*="optionLabel-"]') : null;
      const label = labelNode ? normalize(labelNode.innerText || labelNode.textContent)
        : knownLabels.find(candidate => text === candidate || text.startsWith(candidate + ' '));
      if (!label) continue;
      const existing = options.find(item => item.label === label);
      if (existing) {
        // Nested wrappers of one option are not separate choices. Prefer the
        // innermost clickable node, but reject genuinely duplicated labels.
        let parent = node.parentElement;
        while (parent && parent !== existing.node) parent = parent.parentElement;
        if (parent === existing.node) { existing.node = node; continue; }
        parent = existing.node.parentElement;
        while (parent && parent !== node) parent = parent.parentElement;
        if (parent === node) continue;
      }
      options.push({ node, label });
    }
    const actions = [];
    for (const node of card.querySelectorAll('button, [role="button"], [class*="button"], [class*="btn"]')) {
      if (!visible(node) || node.disabled || node.getAttribute('disabled') != null || node.getAttribute('aria-disabled') === 'true') continue;
      const label = buttonText(node);
      if (!/^(取消|下一个|提交|Cancel|Next|Submit)$/i.test(label)) continue;
      const clickable = node.closest('button, a[role="button"], [role="button"], .monaco-button, .monaco-text-button, [class*="button"], [class*="btn"]') || node;
      if (!actions.some(item => item.node === clickable)) actions.push({ node: clickable, label });
    }
    if (!actions.length || !options.length) continue;
    // One visible nested panel is a single card, not an ambiguity.
    const nested = result.findIndex(item => {
      let parent = card.parentElement;
      while (parent && parent !== item.card) parent = parent.parentElement;
      return parent === item.card;
    });
    if (nested >= 0) result.splice(nested, 1);
    result.push({ card, options, actions, identity });
  }
  return result;
}

module.exports = { activeSessionMatches, inspectInlineCommandCard, exactReviewCards, reviewCardIdentity };
