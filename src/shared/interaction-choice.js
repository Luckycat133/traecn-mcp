'use strict';

// Shared unattended-question policy. Callers must still verify that the
// selected answer exists in the exact current task checkpoint.
function defaultQuestionDialogAnswer(result = {}, action = 'auto') {
  if (action && !['auto', 'trust', 'allow', 'confirm', 'approve'].includes(String(action).toLowerCase())) {
    return String(action).replace(/^answer:/i, '').trim();
  }
  const labels = (Array.isArray(result.options) ? result.options : [])
    .map(option => typeof option === 'string' ? option : option?.label || option?.description || '')
    .filter(Boolean);
  return labels.find(label => /current|workspace|uncommitted|staged|工作区|未提交/i.test(label))
    || labels[0] || 'Current workspace changes';
}

module.exports = { defaultQuestionDialogAnswer };
