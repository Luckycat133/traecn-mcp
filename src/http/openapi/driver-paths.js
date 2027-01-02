'use strict';

const { driverActionPath } = require('./builders');

function buildDriverPaths() {
  return {
    '/api/editor': driverActionPath('invokeEditor', 'Invoke an editor driver action', {
      action: {
        type: 'string',
        description:
          'Editor action name. One of: acceptAll, rejectAll, acceptNext, rejectNext, readApplyState, save, saveAll, saveAs, revertFile, revertAll, closeActive, closeAll, newFile, revealInExplorer, copyPathOfActive, reloadWindow, toggleSidebar, togglePanel, splitEditor, showCommands, undo, redo, formatDocument, formatSelection, commentLine, copyLinesDown, copyLinesUp, moveLinesDown, moveLinesUp, insertCursorAbove, insertCursorBelow, insertCursorAtEachMatchSelection, expandLineSelection, shrinkSelection, addSelectionToNextFindMatch, addSelectionToPreviousFindMatch, selectAll, triggerSuggest, showHover, gotoLine, revealDefinition, peekDefinition, showReferences, renameSymbol, findAllReferences, implementInterface, quickFix, refactor, fold, unfold, foldAll, unfoldAll, foldRecursively, unfoldRecursively, readActive, writeActive, listActive.',
      },
      value: {
        type: 'string',
        description: 'Used by writeActive to set the active editor buffer contents.',
      },
    }),
    '/api/file': driverActionPath('invokeFile', 'Invoke a file driver action', {
      action: {
        type: 'string',
        description:
          'File action name. One of: closeActive, closeAll, closeOthers, newFile, revertFile, revealInExplorer, copyPath, save, saveAll, saveAs, openFileByPath, listOpenEditors, listExplorerVisible, readDisk, writeDisk, deleteDisk, mkdirDisk, listTreeDisk, renameDisk.',
      },
      filePath: {
        type: 'string',
        description: 'Used by openFileByPath, readDisk, writeDisk, deleteDisk.',
      },
      content: { type: 'string', description: 'Used by writeDisk.' },
      dirPath: { type: 'string', description: 'Used by mkdirDisk.' },
      rootPath: { type: 'string', description: 'Used by listTreeDisk.' },
      opts: {
        description: 'Options bag passed through to listTreeDisk.',
        oneOf: [{ type: 'object' }, { type: 'string' }],
      },
      oldPath: { type: 'string', description: 'Used by renameDisk.' },
      newPath: { type: 'string', description: 'Used by renameDisk.' },
    }),
    '/api/terminal': driverActionPath('invokeTerminal', 'Invoke a terminal driver action', {
      action: {
        type: 'string',
        description:
          'Terminal action name. One of: toggleTerminal, newTerminal, killTerminal, clearTerminal, splitTerminal, focusTerminal, snapshot, tail, send, sendLine, sendKey, sendCtrlC, sendCtrlD, sendCtrlL, sendCtrlZ, selectTab.',
      },
      lines: {
        type: 'number',
        description: 'Used by tail to specify how many trailing lines to read.',
      },
      text: { type: 'string', description: 'Used by send and sendLine.' },
      key: { type: 'string', description: 'Used by sendKey.' },
      code: { type: 'string', description: 'Used by sendKey.' },
      wvk: { description: 'Used by sendKey.' },
      modifiers: {
        type: 'array',
        items: { type: 'string' },
        description: 'Used by sendKey.',
      },
      title: { type: 'string', description: 'Used by selectTab.' },
    }),
    '/api/git': driverActionPath('invokeGit', 'Invoke a git driver action', {
      action: {
        type: 'string',
        description:
          'Git action name. One of: openSCM, focusSCM, refreshSCM, stageAll, unstageAll, commit, commitAmend, commitSignedOff, push, pull, sync, fetch, clone, init, checkout, branch, merge, rebase, stash, stashPop, stashApply, showOutput, showLog, diff, commitWithMessage, readStatus, readCurrentBranch, execGit.',
      },
      message: { type: 'string', description: 'Used by commitWithMessage.' },
      args: {
        type: 'array',
        items: { type: 'string' },
        description: 'Used by execGit to pass arbitrary git CLI arguments.',
      },
      opts: { type: 'object', description: 'Options bag for execGit.' },
    }),
    '/api/search': driverActionPath('invokeSearch', 'Invoke a search driver action', {
      action: {
        type: 'string',
        description:
          'Search action name. One of: openSearch, findInFiles, closeSearch, toggleCaseSensitive, toggleWholeWord, toggleRegex, collapseAll, find, readResults.',
      },
      query: { type: 'string', description: 'Used by find to specify the search query.' },
      opts: {
        type: 'object',
        description: 'Search options for find (e.g. include/exclude globs, maxResults).',
      },
      maxResults: {
        type: 'number',
        description: 'Used by readResults to cap returned matches.',
      },
    }),
    '/api/diagnostics': driverActionPath(
      'invokeDiagnostics',
      'Invoke a diagnostics driver action',
      {
        action: {
          type: 'string',
          description:
            'Diagnostics action name. One of: openProblems, focusProblems, nextProblem, prevProblem, nextInFiles, showErrors, readAll, readModelMarkers, count, hover.',
        },
        max: {
          type: 'number',
          description:
            'Non-negative integer cap (default 500) on returned Problems rows or Monaco markers; observedTotal and truncated describe the source observation.',
        },
        line: { type: 'number', description: 'One-based integer line coordinate for hover; provide both line and column or neither.' },
        column: { type: 'number', description: 'One-based integer column coordinate for hover; provide both line and column or neither.' },
      }
    ),
    '/api/snapshot': driverActionPath('invokeSnapshot', 'Invoke a snapshot driver action', {
      action: {
        type: 'string',
        description:
          'Snapshot action name. One of: dom, text, layout, pageHash, screenshot, screenshotElement.',
      },
      selector: {
        type: 'string',
        description: 'CSS selector for dom/text/screenshotElement.',
      },
      opts: {
        type: 'object',
        description: 'Layout options for layout (e.g. include/exclude, regions).',
      },
      targetPath: {
        type: 'string',
        description: 'Filesystem path for screenshot/screenshotElement output.',
      },
    }),
    '/api/extension': driverActionPath('invokeExtension', 'Invoke an extension driver action', {
      action: {
        type: 'string',
        description:
          'Extension action name. One of: openExtensions, focusExtensions, openMarketplace, install, uninstall, enable, enableAll, enableAllWorkspace, disable, disableAll, disableAllWorkspace, showInstalled, showEnabled, showDisabled, showOutdated, updateAll, searchMarketplace, readVisible, listViaCLI, installViaCLI, uninstallViaCLI.',
      },
      query: { type: 'string', description: 'Search query for searchMarketplace.' },
      opts: {
        description: 'Options bag for searchMarketplace/listViaCLI.',
        oneOf: [{ type: 'object' }, { type: 'string' }],
      },
      max: { type: 'number', description: 'Non-negative integer card cap (default 50) for readVisible; observedTotal/truncated describe rendered cards, not complete installed inventory.' },
      extensionId: {
        type: 'string',
        description: 'Extension identifier for installViaCLI/uninstallViaCLI.',
      },
      version: { type: 'string', description: 'Extension version for installViaCLI.' },
    }),
    '/api/command': driverActionPath('invokeCommand', 'Invoke a command palette action', {
      action: {
        type: 'string',
        description: 'Command action name. One of: open, close, run, runSequence.',
      },
      commandId: { type: 'string', description: 'Command identifier used by run.' },
      commandIds: {
        type: 'array',
        items: { type: 'string' },
        description: 'Ordered list of command identifiers used by runSequence.',
      },
      opts: { type: 'object', description: 'Options bag for run.' },
    }),
  };
}

module.exports = { buildDriverPaths };
