'use strict';
/* global window, document */

const { createTextPreview } = require('../shared/task-preview');

function inventoryCap(value) {
  if (typeof value === 'string' && value.trim()) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function unavailable(error) {
  return { ok: false, count: 0, items: [], error };
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeVisibleObservation(result) {
  if (!record(result) || result.ok !== true) {
    return unavailable(result?.ok === false && typeof result.error === 'string' ? result.error : 'extension list unavailable');
  }
  if (!Array.isArray(result.items) || !result.items.every(record) || result.count !== result.items.length) {
    return unavailable('invalid extension list observation');
  }
  const scoped = ['observedTotal', 'truncated', 'scope'].some(key => key in result);
  if (scoped &&
      (!Number.isSafeInteger(result.observedTotal) || result.observedTotal < result.count ||
        result.truncated !== (result.observedTotal > result.count) || result.scope !== 'visible-extensions')) {
    return unavailable('invalid extension list observation');
  }
  // Keep the existing item fields. When the renderer supplies explicit
  // installation evidence, its nullable legacy field must agree with it.
  for (const item of result.items) {
    if (![item.name, item.id].some(value => typeof value === 'string' && value.trim()) ||
        ['name', 'id', 'author', 'desc', 'version'].some(key => key in item && typeof item[key] !== 'string') ||
        ('installed' in item && item.installed !== null && typeof item.installed !== 'boolean')) {
      return unavailable('invalid extension card observation');
    }
    if ((scoped || 'installationStatus' in item) &&
        !((item.installationStatus === 'installed' && item.installed === true) ||
          (item.installationStatus === 'not-installed' && item.installed === false) ||
          (item.installationStatus === 'unknown' && item.installed === null))) {
      return unavailable('invalid extension installation observation');
    }
  }
  return result;
}

// This function runs inside the same read-only renderer evaluation as before.
// Only the already-rendered extension cards are considered; this is not an
// installed-inventory scan and never consults the marketplace or filesystem.
function observeExtensionCards(max, previewText) {
  const visible = node => {
    const box = node.getBoundingClientRect();
    const style = window.getComputedStyle(node);
    return box.width > 0 && box.height > 0 && style.display !== 'none' &&
      style.visibility !== 'hidden' && style.visibility !== 'collapse';
  };
  const view = Array.from(document.querySelectorAll('.extensions-viewlet')).find(visible);
  if (!view) return { ok: false, error: 'extensions view unavailable' };

  const selector = '.extension-list-item';
  const cards = Array.from(view.querySelectorAll(selector)).filter(visible);
  const owned = (card, sel) => [
    ...(card.matches(sel) ? [card] : []),
    ...Array.from(card.querySelectorAll(sel)).filter(node => node.closest(selector) === card && visible(node))
  ];
  const text = (card, sel) => owned(card, sel).map(node =>
    typeof node.innerText === 'string' ? node.innerText.trim() : '').find(Boolean) || '';
  const items = [];
  let observedTotal = 0;
  for (const card of cards) {
    const name = text(card, '.name');
    const id = text(card, '.identifier');
    // A placeholder, icon, description wrapper or blank row is not a card.
    if (!name && !id) continue;
    observedTotal++;
    if (items.length >= max) continue;

    // Exact state tokens, not substring matches such as "not-installed",
    // "installed-count" or action decorations. Hidden/nested card states
    // do not belong to this visible card.
    const positive = owned(card, '.extension-list-item__installed, .installed').length > 0;
    const negative = owned(card,
      '.extension-list-item__not-installed, .extension-list-item__uninstalled, .not-installed, .uninstalled').length > 0;
    const installed = positive === negative ? null : positive;
    const installationStatus = installed === null ? 'unknown' : installed ? 'installed' : 'not-installed';
    items.push({
      name, id,
      author: text(card, '.author'),
      desc: previewText(text(card, '.description'), 200),
      version: text(card, '.version'),
      installed, installationStatus
    });
  }
  return { ok: true, count: items.length, items, observedTotal,
    truncated: items.length < observedTotal, scope: 'visible-extensions' };
}

const visibleObservationExpression = `(max) => (${observeExtensionCards.toString()})(max, (${createTextPreview.toString()})().previewText)`;

// The existing CLI invocation supplies stdout and an exit code. Project
// ordinary extension identifiers and optional versions, not warning/progress
// lines. Preserve first reported spelling and order; repeated equivalent
// identifier/version records collapse, while distinct versions remain visible.
const EXTENSION_RECORD = /^([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+)(?:@([0-9][0-9A-Za-z.+-]*))?$/u;

function unavailableCli(error) {
  return { ...unavailable(error), complete: false };
}

function projectCliInventory(result) {
  if (!record(result) || typeof result.stdout !== 'string' ||
      (result.code !== null && (!Number.isSafeInteger(result.code) || result.code < 0))) {
    return unavailableCli('invalid extension inventory result');
  }
  const items = [];
  const seen = new Set();
  let unrecognizedLineCount = 0;
  let duplicateCount = 0;
  for (const raw of result.stdout.split(/\r\n|\n|\r/u)) {
    const line = raw.trim();
    if (!line) continue;
    const match = EXTENSION_RECORD.exec(line);
    if (!match) {
      unrecognizedLineCount++;
      continue;
    }
    const identity = match[1].toLowerCase() + '@' + (match[2] ?? '');
    if (seen.has(identity)) {
      duplicateCount++;
      continue;
    }
    seen.add(identity);
    items.push(line);
  }
  const complete = result.code === 0 && unrecognizedLineCount === 0;
  const response = { ok: complete, code: result.code, count: items.length, items, complete,
    unrecognizedLineCount, duplicateCount };
  if (!complete) response.error = result.code !== 0
    ? 'extension inventory command failed' : 'extension inventory contains unrecognized lines';
  return response;
}

module.exports = { inventoryCap, unavailable, unavailableCli, normalizeVisibleObservation, visibleObservationExpression, projectCliInventory };
