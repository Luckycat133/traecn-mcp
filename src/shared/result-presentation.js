'use strict';

// The legacy collector's compact text is control evidence, not another
// user-visible result. Store it only when it differs from the presentation
// text, so retry/ownership decisions remain identical even after a JSON
// snapshot reload. Public result projections remove this internal field.
const LEGACY_COMPARISON_TEXT = 'legacyComparisonText';

function withResultComparison(result, control) {
  if (typeof control === 'string' && typeof result?.text === 'string' && control !== result.text) {
    result[LEGACY_COMPARISON_TEXT] = control;
  }
  return result;
}

function hasResultComparison(result) {
  return !!result && Object.hasOwn(result, LEGACY_COMPARISON_TEXT) &&
    typeof result[LEGACY_COMPARISON_TEXT] === 'string';
}

function resultComparisonText(result) {
  return hasResultComparison(result)
    ? result[LEGACY_COMPARISON_TEXT]
    : typeof result?.text === 'string' ? result.text : '';
}

module.exports = { LEGACY_COMPARISON_TEXT, withResultComparison, hasResultComparison, resultComparisonText };
