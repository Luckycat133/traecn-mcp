'use strict';

const NATIVE_COMMAND_PANEL_SELECTOR = '.panel-Byyvlz';
const NOTIFICATION_SELECTOR = '.notifications-toasts, .notifications-list-container, .notification-toast, .notification-toast-container, .notification-list-item';
const EXCLUDED_PANEL_CLOSEST_SELECTOR = NOTIFICATION_SELECTOR + ', pre, code, .markdown-renderer';

const NATIVE_QUESTION_TITLE_RE = /^是否允许运行这个命令[？?]$/;
const NATIVE_HIGH_RISK_WARNING_RE = /检测到高风险命令/;
const NATIVE_ACTION_LABEL_RE = /^(运行|跳过)$/;
const REVIEW_SCOPE_TITLE_RE = /What would you like me to review\?|Review Scope/i;
const REVIEW_SCOPE_CARD_RE = /What would you like me to review\?|Review Scope|Latest commit changes|Uncommitted changes|Specific files or folder/i;
const WHITESPACE_RE = /\s+/g;

const COMMAND_RISK_RULES = [
  {
    pattern: /\bgit\s+(?:push|commit|reset|checkout|switch|clean|restore|rebase|merge|cherry-pick|tag)\b/i,
    code: 'git_write_or_remote'
  },
  {
    pattern: /\b(?:curl|wget|scp|sftp|ssh|nc|netcat|rsync)\b/i,
    code: 'network_or_data_transfer'
  },
  {
    pattern: /\b(?:rm|mv|cp|install|unlink|truncate|dd)\b|\b(?:npm|pnpm|yarn)\s+(?:install|add|remove|uninstall|publish)\b/i,
    code: 'filesystem_or_package_write'
  },
  {
    pattern: /\b(?:sudo|su|chmod|chown|launchctl|kill|pkill|killall)\b/i,
    code: 'privilege_or_process_control'
  },
  {
    pattern: /\bfind\b[^;&|]*(?:-delete|-exec(?:dir)?|-ok(?:dir)?|-fprint|-fprintf|-fls)\b/i,
    code: 'filesystem_write_via_find'
  },
  {
    pattern: /\bsed\b[^;&|]*(?:^|[;'"])[^;'"]*(?:w\s+\S+|e\s+\S+)/i,
    code: 'filesystem_or_command_via_sed'
  },
  {
    pattern: /\b(?:npm|pnpm|yarn)\s+(?:test|run)\b|\bnode\s+--test\b/i,
    code: 'project_script_side_effects_unknown'
  },
  {
    pattern: /\brg\b[^;&|]*--pre(?:-glob)?\b|\bgit\s+(?:diff|show|log)\b[^;&|]*(?:--ext-diff|--textconv)\b/i,
    code: 'read_command_external_hook'
  }
];

const DEV_NULL_REDIRECT_RE = /\s*\d?>\s*\/dev\/null\b/g;
const SHELL_WRITE_OR_EXPANSION_RE = /(^|[^<])>{1,2}(?!\s*\/dev\/null)|<<|\x60|\$\(/;
const COMMAND_CHAIN_SPLIT_RE = /\s*(?:&&|\|\||;|\|)\s*/;
const READ_ONLY_SEGMENT_PATTERNS = [
  /^cd\s+\S+(?:\s+\S+)*$/i,
  /^(?:pwd|ls|rg|grep|cat|head|tail|wc|stat)\b/i,
  /^git\s+(?:status|diff|log|show|branch|rev-parse|ls-files)\b/i,
  /^echo\b/i
];

function nativeApprovalVisible(node, allowOffscreen = false) {
  if (!node || node.offsetParent === null) return false;
  const rect = node.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0
    || (!allowOffscreen && (rect.bottom < 0 || rect.top > window.innerHeight))) return false; // eslint-disable-line no-undef -- Serialized page-side helper.
  for (let current = node; current; current = current.parentElement) {
    const style = getComputedStyle(current); // eslint-disable-line no-undef -- Serialized page-side helper.
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
}

function inspectNativeCommandPanel(panel, excludedSelector = EXCLUDED_PANEL_CLOSEST_SELECTOR, selectors = null) {
  const defaultQuestionTitleRe = /^是否允许运行这个命令[？?]$/;
  const defaultHighRiskWarningRe = /检测到高风险命令/;
  const defaultActionLabelRe = /^(运行|跳过)$/;
  const cfg = selectors || {
    title: '.titleText-riH9wY',
    warning: '.permissionDesc-r9VNEE',
    commandBlock: '.commandBlock-FOjqqZ',
    commandText: '.commandText-rHrSgO',
    actionItem: '.confirmActionItem-R9PwIE',
    actionLabel: '.confirmActionLabel-FBOWQC',
    questionTitleRe: defaultQuestionTitleRe,
    highRiskWarningRe: defaultHighRiskWarningRe,
    actionLabelRe: defaultActionLabelRe
  };
  const MAX_FALLBACK_PATTERN_LENGTH = 512;
  function resolvePattern(explicitRegex, source, flags, fallbackRegex) {
    if (explicitRegex instanceof RegExp) return explicitRegex;
    if (typeof source !== 'string' || !source || source.length > MAX_FALLBACK_PATTERN_LENGTH) return fallbackRegex;
    const safeFlags = typeof flags === 'string' ? flags.replace(/[^gimsuy]/g, '') : '';
    try {
      return new RegExp(source, safeFlags);
    } catch {
      return fallbackRegex;
    }
  }
  const questionTitleRe = resolvePattern(
    cfg.questionTitleRe,
    cfg.questionTitleReSource,
    cfg.questionTitleReFlags,
    defaultQuestionTitleRe
  );
  const highRiskWarningRe = resolvePattern(
    cfg.highRiskWarningRe,
    cfg.highRiskWarningReSource,
    cfg.highRiskWarningReFlags,
    defaultHighRiskWarningRe
  );
  const actionLabelRe = resolvePattern(
    cfg.actionLabelRe,
    cfg.actionLabelReSource,
    cfg.actionLabelReFlags,
    defaultActionLabelRe
  );
  if (!nativeApprovalVisible(panel)
    || panel.closest(excludedSelector)) return null;
  const title = panel.querySelector(cfg.title);
  const warning = panel.querySelector(cfg.warning);
  const block = panel.querySelector(cfg.commandBlock);
  const commandNode = block?.querySelector(cfg.commandText);
  if (!nativeApprovalVisible(title) || !nativeApprovalVisible(warning) || !nativeApprovalVisible(commandNode)) return null;
  const question = String(title.textContent || '').trim();
  const command = String(commandNode.textContent || '').trim();
  if (!questionTitleRe.test(question)
    || !highRiskWarningRe.test(warning.textContent || '') || !command) return null;
  const actions = Array.from(panel.querySelectorAll(cfg.actionItem)).flatMap(node => {
    const labelNode = node.querySelector(cfg.actionLabel);
    const label = nativeApprovalVisible(labelNode) ? String(labelNode.textContent || '').trim() : '';
    return nativeApprovalVisible(node) && actionLabelRe.test(label) ? [{ node, label }] : [];
  });
  if (!actions.some(item => item.label === '运行') || !actions.some(item => item.label === '跳过')
    || actions.some(item => item.node.getAttribute('aria-busy') === 'true')) return null;
  const enabled = actions.filter(item => !item.node.disabled && item.node.getAttribute('disabled') === null
    && item.node.getAttribute('aria-disabled') !== 'true' && item.node.getAttribute('data-disabled') !== 'true');
  return enabled.length ? { question, command, actions: enabled } : null;
}

function isReviewScopeQuestionCard(card) {
  if (card.matches('.ask-user-question-bottom-panel')) {
    const title = card.querySelector('[class*="title-"]');
    return /What would you like me to review\?|Review Scope/i.test(title?.textContent || '');
  }
  return /What would you like me to review\?|Review Scope|Latest commit changes|Uncommitted changes|Specific files or folder/i.test(card.textContent || '');
}

function reviewQuestionButtonText(node) {
  function textWithoutKeyboardHint(current) {
    if (!current || current.tagName === 'KBD') return '';
    if (current.nodeType === 3) return current.textContent || '';
    const children = Array.from(current.childNodes || []);
    return children.length ? children.map(textWithoutKeyboardHint).join('') : (current.innerText || current.textContent || '');
  }
  return textWithoutKeyboardHint(node).replace(/\s+/g, ' ').trim();
}

function _assessCommandApproval(command) {
  const value = String(command || '').replace(WHITESPACE_RE, ' ').trim();
  if (!value) {
    return { decision: 'agent_review', risk: 'unknown', reasonCodes: ['unknown_command'] };
  }

  for (const rule of COMMAND_RISK_RULES) {
    if (rule.pattern.test(value)) {
      return { decision: 'agent_review', risk: 'high', reasonCodes: [rule.code] };
    }
  }

  const withoutDevNull = value.replace(DEV_NULL_REDIRECT_RE, '');
  if (SHELL_WRITE_OR_EXPANSION_RE.test(withoutDevNull)) {
    return { decision: 'agent_review', risk: 'high', reasonCodes: ['shell_write_or_expansion'] };
  }

  const segments = withoutDevNull
    .split(COMMAND_CHAIN_SPLIT_RE)
    .map(segment => segment.trim())
    .filter(Boolean);
  if (segments.length > 0 && segments.every(segment => READ_ONLY_SEGMENT_PATTERNS.some(pattern => pattern.test(segment)))) {
    return { decision: 'agent_review', risk: 'low', reasonCodes: ['explicit_command_review_required'] };
  }

  return { decision: 'agent_review', risk: 'unknown', reasonCodes: ['unknown_command'] };
}

module.exports = {
  NATIVE_COMMAND_PANEL_SELECTOR,
  NOTIFICATION_SELECTOR,
  EXCLUDED_PANEL_CLOSEST_SELECTOR,
  NATIVE_QUESTION_TITLE_RE,
  NATIVE_HIGH_RISK_WARNING_RE,
  NATIVE_ACTION_LABEL_RE,
  REVIEW_SCOPE_TITLE_RE,
  REVIEW_SCOPE_CARD_RE,
  COMMAND_RISK_RULES,
  READ_ONLY_SEGMENT_PATTERNS,
  nativeApprovalVisible,
  inspectNativeCommandPanel,
  isReviewScopeQuestionCard,
  reviewQuestionButtonText,
  _assessCommandApproval
};
