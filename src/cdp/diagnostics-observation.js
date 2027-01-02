'use strict';
/* global window, document */

const { createTextPreview } = require('../shared/task-preview');

const SEVERITIES = ['error', 'warning', 'info', 'hint', 'unknown'];

function markerSeverityName(severity) {
  switch (severity) {
    case 1: case '1': case 'hint': return 'hint';
    case 2: case '2': case 'info': return 'info';
    case 4: case '4': case 'warning': return 'warning';
    case 8: case '8': case 'error': return 'error';
    default: return 'unknown';
  }
}

function nonnegativeInteger(value) {
  if (typeof value === 'string' && value.trim()) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function coordinate(value) {
  const number = nonnegativeInteger(value);
  return number > 0 ? number : null;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function failure(error) {
  return { ok: false, error };
}

function normalizeListObservation(result, scope) {
  if (!isRecord(result) || result.ok !== true) {
    return failure(result?.ok === false && typeof result.error === 'string' ? result.error : 'invalid diagnostic observation');
  }
  if (!Array.isArray(result.items) || !result.items.every(isRecord) || result.count !== result.items.length) {
    return failure('invalid diagnostic observation');
  }
  // Older renderer fixtures/consumers may omit additive observation metadata.
  // A malformed reported total is never silently accepted as a complete read.
  if (['observedTotal', 'truncated', 'scope'].some(key => key in result) &&
      (!Number.isSafeInteger(result.observedTotal) || result.observedTotal < result.count ||
        result.truncated !== (result.observedTotal > result.count) || result.scope !== scope)) {
    return failure('invalid diagnostic observation');
  }
  return { ...result, items: result.items.map(item => ({ ...item, severity: markerSeverityName(item.severity) })) };
}

function normalizeCountObservation(result) {
  if (!isRecord(result) || result.ok !== true) {
    return failure(result?.ok === false && typeof result.error === 'string' ? result.error : 'invalid diagnostic count');
  }
  const counts = { error: result.error, warning: result.warning, info: result.info, hint: result.hint };
  if ('unknown' in result) counts.unknown = result.unknown;
  if (!Number.isSafeInteger(result.total) || result.total < 0 ||
      !Object.values(counts).every(count => Number.isSafeInteger(count) && count >= 0) ||
      Object.values(counts).reduce((sum, count) => sum + count, 0) !== result.total) {
    return failure('invalid diagnostic count');
  }
  return { ok: true, total: result.total, ...counts };
}

function normalizeHoverObservation(result) {
  if (!isRecord(result) || result.ok !== true) {
    return failure(result?.ok === false && typeof result.error === 'string' ? result.error : 'invalid hover observation');
  }
  const { position, word, lineContent } = result;
  if (!isRecord(position) || !Number.isSafeInteger(position.lineNumber) || position.lineNumber < 1 ||
      !Number.isSafeInteger(position.column) || position.column < 1 || typeof lineContent !== 'string' ||
      (word !== null && (!isRecord(word) || typeof word.text !== 'string'))) {
    return failure('invalid hover observation');
  }
  return result;
}

// These functions execute inside the existing read-only renderer call.
// They use only data already acquired by the original DiagnosticsDriver.
function observeModelMarkers(max, previewText, severityName) {
  if (!window.monaco?.editor) return { ok: false, error: 'monaco not present' };
  const markers = window.monaco.editor.getModelMarkers({});
  if (!Array.isArray(markers)) return { ok: false, error: 'invalid Monaco marker snapshot' };
  for (const marker of markers) {
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) {
      return { ok: false, error: 'invalid Monaco marker snapshot' };
    }
  }
  if (max === null) {
    // Count the same already-observed array, not a serialized sample.
    // No additional marker messages or files cross the CDP boundary.
    const counts = { error: 0, warning: 0, info: 0, hint: 0 };
    for (const marker of markers) {
      const severity = severityName(marker.severity);
      counts[severity] = (counts[severity] || 0) + 1;
    }
    return { ok: true, total: markers.length, ...counts };
  }
  const text = value => typeof value === 'string' ? value : '';
  const codeText = code => {
    const value = code && typeof code === 'object' ? code.value : code;
    return typeof value === 'string' || typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
  };
  const resourceText = resource => {
    const file = text(resource?.fsPath);
    if (file) return file;
    if (typeof resource?.toString !== 'function' || resource.toString === Object.prototype.toString) return '';
    const uri = text(resource.toString());
    return uri === '[object Object]' ? '' : uri;
  };
  const items = markers.slice(0, max).map(m => ({
    severity: severityName(m.severity),
    message: previewText(m.message, 300),
    source: text(m.source),
    code: codeText(m.code),
    file: resourceText(m.resource),
    startLine: m.startLineNumber,
    startColumn: m.startColumn,
    endLine: m.endLineNumber,
    endColumn: m.endColumn
  }));
  return { ok: true, items, count: items.length, observedTotal: markers.length,
    truncated: items.length < markers.length, scope: 'model-markers' };
}

function observeProblemsPanel(max, previewText, _severityName, severityNames) {
  const visible = node => {
    const rect = node.getBoundingClientRect();
    const style = window.getComputedStyle(node);
    return rect.width > 0 && rect.height > 0 &&
      style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse';
  };
  // An editor decoration containing the substring "markers" is not a panel.
  const panel = Array.from(document.querySelectorAll('.markers-panel')).find(visible) ||
    Array.from(document.querySelectorAll('[class*="problems-panel"]')).find(visible);
  if (!panel) return { ok: false, error: 'problems panel not open' };

  // A marker wrapper and its message/icon belong to their logical list row.
  // A standalone explicit marker is also supported by older panel layouts.
  const owner = node => node.closest('.monaco-list-row') || node.closest('.marker');
  const rows = Array.from(panel.querySelectorAll('.monaco-list-row, .marker'))
    .filter(row => owner(row) === row && visible(row));
  const candidates = (row, selector) => [
    ...(row.matches(selector) ? [row] : []),
    ...Array.from(row.querySelectorAll(selector)).filter(node => owner(node) === row && visible(node))
  ];
  const node = (row, selector) => candidates(row, selector)[0];
  const text = value => typeof value === 'string' ? value : '';
  const nodeText = value => text(value?.innerText);
  const firstText = (row, selector) => candidates(row, selector).map(nodeText).find(value => value.trim()) || '';
  const items = [];
  let observedTotal = 0;
  for (const row of rows) {
    const severity = severityNames.find(name => name !== 'unknown' &&
      node(row, '.severity-' + name + ', .codicon-' + name)) || 'unknown';
    const marker = node(row, '.marker');
    const message = node(row, '.marker-message');
    const description = node(row, '.description');
    const file = node(row, '.file');
    const line = node(row, '.line');
    const source = node(row, '.source');
    // Resource group headers and bare description/path rows are not problems.
    const ownSeverity = severity !== 'unknown' && row.matches('.severity-' + severity + ', .codicon-' + severity);
    if (!ownSeverity && !marker && !message && !(description && (line || source)) &&
        !(severity !== 'unknown' && (line || source || description && !file))) continue;
    observedTotal++;
    if (items.length >= max) continue;
    const content = firstText(row, '.marker-message') || firstText(row, '.description') || nodeText(row);
    items.push({
      severity,
      file: nodeText(file),
      line: nodeText(line),
      source: nodeText(source),
      message: previewText(content.trim(), 300)
    });
  }
  return { ok: true, items, count: items.length, observedTotal,
    truncated: items.length < observedTotal, scope: 'visible-panel' };
}

function observationExpression(observer) {
  return `(max) => (${observer.toString()})(max, (${createTextPreview.toString()})().previewText, (${markerSeverityName.toString()}), ${JSON.stringify(SEVERITIES)})`;
}

module.exports = {
  nonnegativeInteger, coordinate, failure, normalizeListObservation, normalizeCountObservation, normalizeHoverObservation,
  markerObservationExpression: observationExpression(observeModelMarkers),
  panelObservationExpression: observationExpression(observeProblemsPanel)
};
