(function attachTraecnTaskPreview(root, factory) {
  'use strict';

  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (root) root.TraecnTaskPreview = api;
})(typeof globalThis === 'object' ? globalThis : this, function createTaskPreview() {
  'use strict';

  // Only presentation text is accepted here. Do not stringify objects,
  // truncate identifiers, or apply these helpers to task control evidence.
  function firstDisplayText(...values) {
    return values.find(value => typeof value === 'string' && value.trim()) || '';
  }

  function displayErrorText(value) {
    return firstDisplayText(value, value?.message);
  }

  // A self-contained factory can also run inside read-only renderer snapshots,
  // so message limits are enforced before the CDP return-by-value boundary.
  function createTextPreview() {
    function wellFormedText(value) {
      if (typeof value !== 'string') return '';
      if (typeof value.toWellFormed === 'function') return value.toWellFormed();
      // Old browser fallback: for-of already keeps valid surrogate pairs
      // together. Replace only existing isolated surrogates.
      return Array.from(value, character => {
        const unit = character.charCodeAt(0);
        return character.length === 1 && unit >= 0xD800 && unit <= 0xDFFF ? '\uFFFD' : character;
      }).join('');
    }

    let segmenter;
    const EXTEND = /[\p{Mark}\p{Emoji_Modifier}\uFE0E\uFE0F\u{E0020}-\u{E007F}]/u;
    const REGIONAL = /\p{Regional_Indicator}/u;

    function* fallbackSegments(text) {
      // Modern Node and browser builds use Intl.Segmenter. On older browsers
      // keep code points and common combining, flag and joined emoji clusters
      // together rather than falling back to UTF-16 slicing.
      let cluster = '';
      let previous = '';
      let regionalRun = 0;
      for (const character of text) {
        const regional = REGIONAL.test(character);
        const joined = cluster && (
          EXTEND.test(character) || character === '\u200D' || previous === '\u200D' ||
          (previous === '\r' && character === '\n') ||
          (regional && REGIONAL.test(previous) && regionalRun % 2 === 1)
        );
        if (!joined && cluster) {
          yield cluster;
          cluster = '';
        }
        cluster += character;
        regionalRun = regional ? regionalRun + 1 : 0;
        previous = character;
      }
      if (cluster) yield cluster;
    }

    function* displaySegments(text) {
      if (segmenter === undefined) {
        try {
          segmenter = typeof Intl.Segmenter === 'function'
            ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
            : null;
        } catch {
          segmenter = null;
        }
      }
      if (segmenter) {
        for (const item of segmenter.segment(text)) yield item.segment;
      } else {
        yield* fallbackSegments(text);
      }
    }

    // Preserve the existing UTF-16 unit budgets, not an unbounded count of
    // graphemes. Use the longest complete display prefix which fits. Human
    // previews may reserve space for a suffix; compact wire prefixes may not.
    function previewText(value, limit, { singleLine = false, suffix = '' } = {}) {
      if (typeof value !== 'string' || !Number.isSafeInteger(limit) || limit < 0) return '';
      const text = wellFormedText(singleLine ? value.replace(/\s+/g, ' ').trim() : value);
      if (text.length <= limit) return text;
      const marker = wellFormedText(suffix);
      const budget = limit - marker.length;
      if (budget < 0) return '';

      let end = 0;
      for (const cluster of displaySegments(text)) {
        if (end + cluster.length > budget) break;
        end += cluster.length;
      }
      return text.slice(0, end) + marker;
    }
    return { wellFormedText, previewText };
  }

  const { wellFormedText, previewText } = createTextPreview();

  const EVENT_STATUS = Object.freeze({
    'task.approval_required': 'approval_required',
    'task.review_required': 'awaiting_review',
    'task.completed': 'done',
    'task.error': 'error',
    'task.queue_timeout': 'queue_timeout',
    'task.review_rejected': 'review_rejected',
    'task.cancelled': 'cancelled'
  });
  const FAILURE_STATES = new Set(['error', 'failed', 'queue_timeout', 'review_rejected', 'cancelled']);
  const MISSING_QUESTION = '（未提供确认问题，请查看任务详情）';

  function eventSummaryText(task = {}, extra = {}, eventType = null) {
    const status = Object.hasOwn(EVENT_STATUS, eventType) ? EVENT_STATUS[eventType] : task?.status;
    const result = task?.result;
    if (status === 'approval_required') {
      // Partial output is not an observed confirmation question.
      return firstDisplayText(result?.question, extra?.message, displayErrorText(task?.error), MISSING_QUESTION);
    }
    if (FAILURE_STATES.has(status)) {
      return firstDisplayText(displayErrorText(task?.error), displayErrorText(result?.error), extra?.message, result?.text, result?.question);
    }
    return firstDisplayText(result?.text, result?.question, displayErrorText(task?.error), extra?.message);
  }

  return { firstDisplayText, displayErrorText, wellFormedText, previewText, createTextPreview, eventSummaryText, MISSING_QUESTION };
});
