'use strict';

const { TraeCNAutomationError } = require('./errors');
const { evaluateJSON } = require('./browser-dom');

const {
  nonnegativeInteger, coordinate, failure, normalizeListObservation, normalizeCountObservation, normalizeHoverObservation,
  markerObservationExpression, panelObservationExpression
} = require('./diagnostics-observation');

/**
 * DiagnosticsDriver — read problems, errors, warnings from the workspace.
 *
 * Implementation strategy:
 *  - Open Problems panel via CommandPalette (`workbench.actions.view.problems`).
 *  - Read problems by walking the rendered DOM rows.
 *  - Also read Monaco markers (per-file diagnostics) directly via
 *    `monaco.editor.getModelMarkers({})`.
 */
class DiagnosticsDriver {
  constructor(client, config = {}, deps = {}) {
    this.client = client;
    this.config = config;
    this.palette = deps.palette || null;
  }

  setPalette(palette) { this.palette = palette; }

  _viaPalette(commandId) {
    if (!this.palette) {
      throw new TraeCNAutomationError('CommandPaletteDriver required', 'PALETTE_REQUIRED', { commandId });
    }
    return this.palette.run(commandId);
  }

  openProblems() { return this._viaPalette('workbench.actions.view.problems'); }
  focusProblems() { return this._viaPalette('workbench.actions.focusProblemsPanel'); }
  nextProblem() { return this._viaPalette('editor.action.marker.next'); }
  prevProblem() { return this._viaPalette('editor.action.marker.prev'); }
  nextInFiles() { return this._viaPalette('workbench.action.problems.focus'); }
  showErrors() { return this._viaPalette('workbench.action.showErrors'); }

  /** Read the currently rendered Problems rows (not a workspace-wide count). */
  readAll(max = 500) {
    return this._readList(panelObservationExpression, max, 'visible-panel');
  }

  /** Read bounded Monaco model markers from the existing editor snapshot. */
  readModelMarkers(max = 500) {
    return this._readList(markerObservationExpression, max, 'model-markers');
  }

  async _readList(expression, max, scope) {
    const limit = nonnegativeInteger(max);
    if (limit === null) return failure('max must be a non-negative integer');
    try {
      return normalizeListObservation(await evaluateJSON(this.client, expression, [limit]), scope);
    } catch (err) {
      return failure(err.message);
    }
  }

  /** Aggregate the full observed Monaco array without returning its messages. */
  async count() {
    try {
      return normalizeCountObservation(await evaluateJSON(this.client, markerObservationExpression, [null]));
    } catch (err) {
      return failure(err.message);
    }
  }

  /**
   * Read the word and containing line at the current cursor or at an
   * explicit one-based Monaco coordinate. Does not move the cursor.
   */
  async hover(line, column) {
    const explicit = line !== undefined || column !== undefined;
    const lineNumber = coordinate(line);
    const columnNumber = coordinate(column);
    if (explicit && (lineNumber === null || columnNumber === null)) {
      return failure('line and column must be positive integers');
    }
    const pos = explicit ? { lineNumber, column: columnNumber } : null;
    try {
      return normalizeHoverObservation(await evaluateJSON(
        this.client,
        `(pos) => {
          const editors = window.monaco?.editor?.getEditors?.() || [];
          const ed = editors.find(e => e.hasTextFocus && e.hasTextFocus()) || editors[0];
          if (!ed) return { ok: false, error: 'no editor' };
          const position = pos || ed.getPosition();
          if (!position) return { ok: false, error: 'no position' };
          const model = ed.getModel();
          if (!model) return { ok: false, error: 'no model' };
          if (!Number.isSafeInteger(position.lineNumber) || position.lineNumber < 1 ||
              !Number.isSafeInteger(position.column) || position.column < 1 ||
              (typeof model.getLineCount === 'function' && position.lineNumber > model.getLineCount()) ||
              (typeof model.getLineMaxColumn === 'function' && position.column > model.getLineMaxColumn(position.lineNumber))) {
            return { ok: false, error: 'position outside model' };
          }
          const word = model.getWordAtPosition(position);
          return {
            ok: true,
            position: pos ? { ...position, line: position.lineNumber } : position,
            word: word ? { text: word.word, startColumn: word.startColumn, endColumn: word.endColumn } : null,
            lineContent: model.getLineContent(position.lineNumber) || ''
          };
        }`,
        [pos]
      ));
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
}

module.exports = { DiagnosticsDriver };
