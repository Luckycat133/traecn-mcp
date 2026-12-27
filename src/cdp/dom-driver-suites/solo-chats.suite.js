'use strict';
const { assert, vm, DomDriver, getConfig, sanitizeActivityText, isTruncationSignal, DEFAULT_COMPOSER_SELECTORS, DEFAULT_SEND_BUTTON_SELECTORS, DEFAULT_RESPONSE_SELECTORS, cleanAssistantResultText, NATIVE_TURN_OWNERSHIP, _normalizeModelName, windowVisibilityFixture, workspaceFixture, capturedWorkbenchNoise, capturedFinishSummary, responseDomElement, responseDomMatches, capturedResponseFixture, capturedInterruptedPartial, interruptedResponseFixture, nativeSoloSidebarFixture, soloSidebarRafFixture, withinSidebarDeadline, fractionalSoloSidebarFixture, createDeleteHappyPathDriver, DELETE_CANDIDATE } = require('./helpers');

function register(runner) {
  const { test, asyncTest } = runner;
test('listSoloChats returns Solo sidebar conversations from runtime evaluation', async () => {
  let expression = '';
  const driver = new DomDriver({
    async send(method, payload) {
      assert.strictEqual(method, 'Runtime.evaluate');
      assert.strictEqual(payload.awaitPromise, true);
      expression = payload.expression || '';
      return {
        result: {
          value: {
            mode: 'solo',
            chats: [
              { index: 0, title: 'Implement feature', text: 'Implement feature 任务完成', active: true, status: 'done' }
            ],
            count: 1
          }
        }
      };
    }
  }, getConfig());

  const result = await driver.listSoloChats();
  assert.strictEqual(result.mode, 'solo');
  assert.strictEqual(result.count, 1);
  assert.strictEqual(result.chats[0].title, 'Implement feature');
  assert.ok(expression.includes('.soloaisidebar'));
  assert.ok(expression.includes('conversation-item'));
  assert.ok(expression.includes('task-items-list'));
  assert.ok(expression.includes('task-item-info'));
  assert.ok(expression.includes('findScrollHost'));
  assert.ok(expression.includes('parentElement'));
  assert.ok(expression.includes('document.scrollingElement'));
  assert.ok(expression.includes('scrollTop'));
  assert.ok(expression.includes("scanned: 'scroll'"));
});


test('listSoloChats keeps duplicate titles separate through native sessions and reads the title node', async () => {
  const fixture = nativeSoloSidebarFixture();
  const result = await fixture.driver.listSoloChats();
  assert.strictEqual(result.count, 2);
  assert.deepStrictEqual(Array.from(result.chats, chat => chat.sessionId), fixture.rows.map(row => row.sessionId));
  assert.ok(result.chats.every(chat => chat.title === 'Same title'));
});

test('standalone Agent discovers and switches conversations by native row identity', async () => {
  const ids = ['agent-session-a', 'agent-session-b'];
  let active = ids[0];
  let switchUpdatesActive = true;
  let pendingSelection;
  let selectionReads = 0;
  const clicks = [];
  const rows = ids.map(id => {
    const item = {
      classList: { contains: name => name === 'taskItemSelected' && active === id },
      click() {
        clicks.push(id);
        if (switchUpdatesActive) pendingSelection = id;
      }
    };
    return {
      className: 'task-list-row-wrapper',
      innerText: 'New Task · 进行中',
      getAttribute: name => name === 'data-session-id' ? id : null,
      querySelector: selector => ({
        '.taskText': { innerText: 'New Task' },
        '.taskItem': item,
        '.taskItem.taskItemSelected': active === id ? item : null
      })[selector] || null,
      getBoundingClientRect: () => ({ y: 100, width: 200, height: 40 }),
      scrollIntoView() {}
    };
  });
  const sidebar = {
    classList: { contains: name => name === 'task-list-panel' },
    offsetParent: {},
    getBoundingClientRect: () => ({ right: 250, width: 250 }),
    querySelectorAll: selector => selector === '.task-list-row-wrapper[data-session-id]' ? rows : []
  };
  const sandbox = {
    document: { querySelector: selector => selector.includes('.task-list-panel') ? sidebar : null },
    window: { innerHeight: 800 }
  };
  const driver = new DomDriver({
    async send(method, params) {
      assert.strictEqual(method, 'Runtime.evaluate');
      if (pendingSelection && params.expression.includes('collectVisible(scrollInfo)') && ++selectionReads === 2) {
        active = pendingSelection;
        pendingSelection = null;
      }
      return { result: { value: await vm.runInNewContext(params.expression, sandbox) } };
    }
  }, { ...getConfig(), postActionDelayMs: 1 });
  const list = await driver.listSoloChats();
  assert.deepStrictEqual(Array.from(list.chats, chat => [chat.sessionId, chat.title, chat.active, chat.status]), [
    [ids[0], 'New Task', true, 'unknown'], [ids[1], 'New Task', false, 'unknown']
  ]);
  const selected = await driver.switchSoloChat({ sessionId: ids[1] });
  assert.strictEqual(selected.success, true);
  assert.strictEqual(selectionReads, 2, 'selection should wait for the exact native row to become active');
  assert.strictEqual((await driver.getActiveSoloChat()).active.sessionId, ids[1]);
  assert.strictEqual((await driver.switchSoloChat({ sessionId: ids[1] })).success, true);
  assert.deepStrictEqual(clicks, [ids[1]]);
  switchUpdatesActive = false;
  const notSelected = await driver.switchSoloChat({ sessionId: ids[0] });
  assert.deepStrictEqual(notSelected, { success: false, reason: 'chat_switch_not_confirmed' });
});


test('listSoloChats rejects an unpainted hidden virtualized scan and restores scroll', async () => {
  for (const raf of ['never', 'first-only', 'after-first-settle', 'absent']) {
    const fixture = soloSidebarRafFixture({ raf });
    await assert.rejects(withinSidebarDeadline(fixture.driver.listSoloChats()), error => error.code === 'CDP_TIMEOUT');
    assert.strictEqual(fixture.sidebar.scrollTop, 150);
    assert.deepStrictEqual(fixture.events.clicks, []);
    if (raf !== 'absent') assert.ok(fixture.events.cancelledFrames.length > 0);
  }
});

test('listSoloChats still scans painted virtualized native rows and restores scroll', async () => {
  const fixture = soloSidebarRafFixture({ raf: 'normal' });
  const result = await withinSidebarDeadline(fixture.driver.listSoloChats());
  assert.strictEqual(result.mode, 'solo');
  assert.strictEqual(result.scanned, 'scroll');
  assert.strictEqual(result.count, 2);
  assert.deepStrictEqual(Array.from(result.chats, chat => chat.sessionId), fixture.rows.map(row => row.sessionId));
  assert.ok(result.chats.every(chat => chat.title === 'Same title'));
  assert.strictEqual(fixture.sidebar.scrollTop, 150);
});

test('getActiveSoloChat reads the mounted native identity without scroll, RAF, or window activation', async () => {
  const fixture = soloSidebarRafFixture({ activate: () => { throw new Error('active identity must not activate a window'); } });
  const result = await withinSidebarDeadline(fixture.driver.getActiveSoloChat());
  assert.strictEqual(result.mode, 'solo');
  assert.strictEqual(result.active.sessionId, fixture.rows[1].sessionId);
  assert.strictEqual(result.active.title, 'Same title');
  assert.strictEqual(result.active.text, 'Same title 进行中 09:41');
  assert.strictEqual(result.active.status, 'running');
  assert.strictEqual(result.active.scanned, 'visible');
  assert.strictEqual(result.count, 1, 'fast snapshots count only the mounted conversations');
  assert.strictEqual(fixture.events.evaluate, 1);
  assert.strictEqual(fixture.events.raf, 0);
  assert.strictEqual(fixture.events.activations, 0);
  assert.deepStrictEqual(fixture.events.scrollWrites, []);
});

test('getActiveSoloChat safely rejects conflicting active native identities', async () => {
  const fixture = soloSidebarRafFixture({ scrollable: false, bothActive: true });
  const result = await withinSidebarDeadline(fixture.driver.getActiveSoloChat());
  assert.strictEqual(result.active, null);
  assert.strictEqual(result.reason, 'active_solo_chat_ambiguous');
  assert.strictEqual(result.count, 2);
  assert.strictEqual(fixture.events.evaluate, 1);
  assert.deepStrictEqual(fixture.events.scrollWrites, []);
});

test('getActiveSoloChat keeps the full legacy scan response without fabricating native IDs from titles', async () => {
  const fixture = soloSidebarRafFixture({ scrollable: false, native: false, sameTitle: false });
  const legacy = { index: 5, sessionId: null, title: 'Legacy title 1', text: 'Legacy title 1 进行中', active: true, status: 'running' };
  let scans = 0;
  fixture.driver.listSoloChats = async () => { scans++; return { mode: 'solo', chats: [legacy], count: 6 }; };
  const result = await withinSidebarDeadline(fixture.driver.getActiveSoloChat());
  assert.strictEqual(result.active, legacy);
  assert.strictEqual(result.active.sessionId, null);
  assert.strictEqual(result.count, 6);
  assert.strictEqual(scans, 1);
  assert.strictEqual(fixture.events.raf, 0);
});

test('getActiveSoloChat can still find an unmounted native active row through a confirmed full scan', async () => {
  const fixture = soloSidebarRafFixture({ raf: 'normal', activeIndex: 0 });
  const result = await withinSidebarDeadline(fixture.driver.getActiveSoloChat());
  assert.strictEqual(result.active.sessionId, fixture.rows[0].sessionId);
  assert.strictEqual(result.count, 2);
  assert.strictEqual(result.active.scanned, 'scroll');
  assert.strictEqual(fixture.sidebar.scrollTop, 150);
});

test('getActiveSoloChat preserves the non-Solo reason without guessing from a title', async () => {
  const fixture = soloSidebarRafFixture({ sidebarPresent: false });
  const result = await fixture.driver.getActiveSoloChat();
  assert.strictEqual(result.mode, 'not_solo');
  assert.strictEqual(result.active, null);
  assert.strictEqual(result.reason, 'sidebar_element_not_found');
  assert.strictEqual(fixture.events.evaluate, 1);
});

test('getActiveSoloChat returns unavailable when runtime has no snapshot', async () => {
  const driver = new DomDriver({ send: async () => ({ result: {} }) }, getConfig());
  const result = await driver.getActiveSoloChat();
  assert.strictEqual(result.active, null);
  assert.strictEqual(result.mode, 'unknown');
  assert.strictEqual(result.reason, 'solo_chats_unavailable');
});

test('listSoloChats keeps no-scroll legacy reads independent of RAF and window activation', async () => {
  const fixture = soloSidebarRafFixture({ scrollable: false, native: false,
    activate: () => { throw new Error('no-scroll reads must not activate a window'); } });
  const result = await fixture.driver.listSoloChats();
  assert.strictEqual(result.scanned, 'visible');
  assert.strictEqual(result.count, 1);
  assert.strictEqual(result.chats[0].sessionId, null);
  assert.strictEqual(fixture.events.raf, 0);
  assert.strictEqual(fixture.events.activations, 0);
  assert.deepStrictEqual(fixture.events.scrollWrites, []);
});

test('listSoloChats prepares a hidden renderer once through the existing hook before a full scan', async () => {
  const fixture = soloSidebarRafFixture({ activate: document => {
    document.visibilityState = 'visible'; document.hidden = false;
    return true;
  } });
  const result = await withinSidebarDeadline(fixture.driver.listSoloChats());
  assert.strictEqual(result.count, 2);
  assert.strictEqual(result.scanned, 'scroll');
  assert.strictEqual(fixture.events.activations, 1);
  assert.strictEqual(fixture.sidebar.scrollTop, 150);
});

test('listSoloChats fails before scrolling when native activation fails or leaves the renderer hidden', async () => {
  for (const activationResult of [false, true]) {
    const fixture = soloSidebarRafFixture({ activate: () => activationResult });
    fixture.driver._waitForExpression = async (expression, timeout, poll) => {
      assert.strictEqual(expression, 'document.visibilityState === "visible"');
      assert.strictEqual(timeout, 5000);
      assert.strictEqual(poll, 200);
      return false;
    };
    await assert.rejects(withinSidebarDeadline(fixture.driver.listSoloChats()), error => error.code === 'WINDOW_NOT_VISIBLE');
    assert.strictEqual(fixture.events.activations, 1);
    assert.strictEqual(fixture.events.raf, 0);
    assert.deepStrictEqual(fixture.events.scrollWrites, []);
    assert.strictEqual(fixture.sidebar.scrollTop, 150);
  }
});

test('native row location with missing RAF stops safely and restores scroll without selecting a legacy match', async () => {
  const fixture = soloSidebarRafFixture();
  const result = await withinSidebarDeadline(fixture.driver.switchSoloChat({ sessionId: 'missing-native-session', index: 0, titleIncludes: 'Same title' }));
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.reason, 'sidebar_scan_timeout');
  assert.strictEqual(fixture.sidebar.scrollTop, 150);
  assert.deepStrictEqual(fixture.events.clicks, []);
});

test('native deletion cannot proceed after an unconfirmed virtualized row scan', async () => {
  const fixture = soloSidebarRafFixture();
  const result = await withinSidebarDeadline(fixture.driver.deleteSoloChats({ candidates: [
    { sessionId: 'missing-native-session', index: 0, title: 'Same title' }
  ] }));
  assert.strictEqual(result.deleted, 0);
  assert.strictEqual(result.attempts[0].reason, 'sidebar_scan_timeout');
  assert.deepStrictEqual(fixture.events.clicks, []);
  assert.strictEqual(fixture.sidebar.scrollTop, 150);
});

test('native row location prepares the hidden renderer once and selects only the painted exact ID', async () => {
  const fixture = soloSidebarRafFixture({ activate: document => {
    document.visibilityState = 'visible'; document.hidden = false;
    return true;
  } });
  const result = await withinSidebarDeadline(fixture.driver.switchSoloChat({ sessionId: fixture.rows[0].sessionId, index: 1 }));
  assert.strictEqual(result.success, true);
  assert.strictEqual(result.sessionId, fixture.rows[0].sessionId);
  assert.strictEqual(fixture.events.activations, 1);
  assert.ok(fixture.events.clicks.length > 0);
  assert.ok(fixture.events.clicks.every(sessionId => sessionId === fixture.rows[0].sessionId));
});

test('native row location restores scroll after a complete painted scan finds no exact ID', async () => {
  const fixture = soloSidebarRafFixture({ raf: 'normal' });
  const result = await withinSidebarDeadline(fixture.driver.switchSoloChat({ sessionId: 'missing-native-session' }));
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.reason, 'candidate_not_found');
  assert.strictEqual(fixture.sidebar.scrollTop, 150);
  assert.deepStrictEqual(fixture.events.clicks, []);
});

test('listSoloChats never reports a complete list after reaching the virtualized scan limit', async () => {
  const fixture = soloSidebarRafFixture({ raf: 'normal' });
  fixture.sidebar.scrollHeight = 40000;
  await assert.rejects(withinSidebarDeadline(fixture.driver.listSoloChats()), error => error.code === 'CDP_TIMEOUT');
  assert.strictEqual(fixture.sidebar.scrollTop, 150);
  assert.ok(fixture.events.scrollWrites.at(-2) < 39800);
});

test('native row location safely distinguishes an incomplete bounded scan from proven absence', async () => {
  const fixture = soloSidebarRafFixture({ raf: 'normal' });
  fixture.sidebar.scrollHeight = 40000;
  const result = await withinSidebarDeadline(fixture.driver.switchSoloChat({ sessionId: 'missing-native-session' }));
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.reason, 'sidebar_scan_incomplete');
  assert.strictEqual(fixture.sidebar.scrollTop, 150);
  assert.deepStrictEqual(fixture.events.clicks, []);
});


test('listSoloChats accepts the measured fractional bottom and the exact one-pixel boundary', async () => {
  for (const actualMax of [114.5, 114]) {
    const fixture = fractionalSoloSidebarFixture(actualMax);
    const result = await withinSidebarDeadline(fixture.driver.listSoloChats());
    assert.strictEqual(result.scanned, 'scroll');
    assert.strictEqual(result.count, 2);
    assert.deepStrictEqual(Array.from(result.chats, chat => chat.sessionId), fixture.rows.map(row => row.sessionId));
    assert.strictEqual(fixture.sidebar.scrollTop, 0);
    assert.strictEqual(fixture.events.scrollWrites.at(-2), actualMax);
  }
});

test('native row location at the measured fractional bottom proves absence without a title fallback click', async () => {
  const fixture = fractionalSoloSidebarFixture();
  const result = await withinSidebarDeadline(fixture.driver.switchSoloChat({ sessionId: 'missing-native-session', index: 0, titleIncludes: 'Same title' }));
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.reason, 'candidate_not_found');
  assert.strictEqual(fixture.sidebar.scrollTop, 0);
  assert.deepStrictEqual(fixture.events.clicks, []);
});

test('fractional bottom tolerance cannot accept a true shortfall beyond one pixel', async () => {
  for (const actualMax of [113.99, 110]) {
    const fixture = fractionalSoloSidebarFixture(actualMax);
    await assert.rejects(withinSidebarDeadline(fixture.driver.listSoloChats()), error => error.code === 'CDP_TIMEOUT');
    assert.strictEqual(fixture.sidebar.scrollTop, 0);
    const located = await withinSidebarDeadline(fixture.driver.switchSoloChat({ sessionId: 'missing-native-session' }));
    assert.strictEqual(located.success, false);
    assert.strictEqual(located.reason, 'sidebar_scan_incomplete');
    assert.strictEqual(fixture.sidebar.scrollTop, 0);
    assert.deepStrictEqual(fixture.events.clicks, []);
  }
});

test('a confirmed fractional-bottom full list restores an original nonzero scroll position', async () => {
  const fixture = fractionalSoloSidebarFixture(114.5, 75);
  await withinSidebarDeadline(fixture.driver.listSoloChats());
  assert.strictEqual(fixture.sidebar.scrollTop, 75);
});

test('switchSoloChat selects only the exact native session even when legacy criteria match another row', async () => {
  const fixture = nativeSoloSidebarFixture();
  const sessionId = fixture.rows[1].sessionId;
  const result = await fixture.driver.switchSoloChat({ sessionId, index: 0, titleIncludes: 'Same title' });
  assert.strictEqual(result.success, true);
  assert.strictEqual(result.sessionId, sessionId);
  assert.ok(fixture.actions.length > 0);
  assert.ok(fixture.actions.every(action => action[1] === sessionId));
});

test('switchSoloChat never falls back from a missing native session to title or index', async () => {
  const fixture = nativeSoloSidebarFixture();
  const result = await fixture.driver.switchSoloChat({ sessionId: 'missing-native-session', index: 0, titleIncludes: 'Same title' });
  assert.strictEqual(result.success, false);
  assert.strictEqual(fixture.actions.length, 0);
});

test('deleteSoloChats never opens another row menu when the native session is missing', async () => {
  const fixture = nativeSoloSidebarFixture();
  const result = await fixture.driver.deleteSoloChats({ candidates: [
    { sessionId: 'missing-native-session', index: 0, title: 'Same title' }
  ] });
  assert.strictEqual(result.deleted, 0);
  assert.strictEqual(result.attempts[0].reason, 'candidate_not_found');
  assert.strictEqual(fixture.actions.length, 0);
});

test('deleteSoloChats verifies exact native identity when titles change or duplicate titles remain', async () => {
  for (const targetRemains of [true, false]) {
    const fixture = nativeSoloSidebarFixture();
    const sessionId = fixture.rows[1].sessionId;
    const evaluate = fixture.client.send;
    fixture.client.send = async (method, params) => {
      if (method === 'Input.dispatchMouseEvent') return {};
      if (params.expression.includes('[role="dialog"]') || params.expression.includes("querySelectorAll('.context-menu-container")) {
        return { result: { value: { x: 100, y: 100 } } };
      }
      return evaluate(method, params);
    };
    fixture.driver.listSoloChats = async () => ({ mode: 'solo', chats: [targetRemains
      ? { sessionId, title: 'Renamed after the menu opened' }
      : { sessionId: fixture.rows[0].sessionId, title: 'Same title' }] });
    const result = await fixture.driver.deleteSoloChats({ candidates: [{ sessionId, index: 0, title: 'Same title' }] });
    assert.strictEqual(result.deleted, targetRemains ? 0 : 1);
    assert.strictEqual(result.attempts[0].reason, targetRemains ? 'delete_verification_failed' : null);
    assert.ok(fixture.actions.length > 0);
    assert.ok(fixture.actions.every(action => action[1] === sessionId), 'only the native target row menu may open');
  }
});

test('switchSoloChat clicks matching Solo conversation and clears task state', async () => {
  let expression = '';
  const driver = new DomDriver({
    async send(method, payload) {
      assert.strictEqual(method, 'Runtime.evaluate');
      expression = payload.expression || '';
      return {
        result: {
          value: {
            success: true,
            index: 1,
            title: 'Second chat',
            text: 'Second chat details'
          }
        }
      };
    }
  }, { ...getConfig(), postActionDelayMs: 0 });
  driver._lastTaskText = 'old task';
  driver._pendingUserTask = 'pending task';
  driver._preSendSnapshot = 'snapshot';

  const result = await driver.switchSoloChat({ index: 1 });
  assert.strictEqual(result.success, true);
  assert.strictEqual(result.index, 1);
  assert.ok(expression.includes('var targetIndex = 1'));
  assert.ok(expression.includes('dispatchEvent'));
  assert.strictEqual(driver._lastTaskText, '');
  assert.strictEqual(driver._pendingUserTask, '');
  assert.strictEqual(driver._preSendSnapshot, '');
});

test('switchSoloChat requires a selection criterion', async () => {
  const driver = new DomDriver({ send: async () => ({ result: { value: {} } }) }, getConfig());
  await assert.rejects(() => driver.switchSoloChat({}), /requires index, textIncludes, or titleIncludes/);
});

// Shared fake client factory for the deleteSoloChats happy path.
// Returns { driver, mouseEvents, runtimeExpressions } so each focused
// test can assert on one aspect without duplicating the ~80-line setup.

test('deleteSoloChats reports successful deletion with correct delete and confirm points', async () => {
  const { driver } = createDeleteHappyPathDriver();
  const result = await driver.deleteSoloChats({ candidates: [DELETE_CANDIDATE] });
  assert.strictEqual(result.deleted, 1);
  assert.strictEqual(result.attempts[0].success, true);
  assert.strictEqual(result.attempts[0].deletePoint.nodeText, '删除任务');
  assert.strictEqual(result.attempts[0].confirmPoint.nodeText, '删除');
});

test('deleteSoloChats opens the Trae v2 row action menu through its dedicated DOM control', async () => {
  const { driver, runtimeExpressions } = createDeleteHappyPathDriver();
  await driver.deleteSoloChats({ candidates: [DELETE_CANDIDATE] });
  assert.ok(
    runtimeExpressions.some(expression => expression.includes('task-item-action___')
      && expression.includes('actionButton.click()')),
    'should click the dedicated row action control'
  );
});

test('deleteSoloChats clicks delete and confirm buttons at computed coordinates', async () => {
  const { driver, mouseEvents } = createDeleteHappyPathDriver();
  await driver.deleteSoloChats({ candidates: [DELETE_CANDIDATE] });
  assert.ok(mouseEvents.some(event => event.type === 'mousePressed' && event.x === 99 && event.y === 273));
  assert.ok(mouseEvents.some(event => event.type === 'mousePressed' && event.x === 879 && event.y === 488));
});

test('deleteSoloChats re-queries sidebar to verify deletion by title', async () => {
  const { driver, runtimeExpressions } = createDeleteHappyPathDriver();
  await driver.deleteSoloChats({ candidates: [DELETE_CANDIDATE] });
  assert.ok(runtimeExpressions.some(expression => expression.includes('.soloaisidebar')));
});

test('deleteSoloChats does not treat menu text insertion as deletion success', async () => {
  const driver = new DomDriver({
    async send(method, payload) {
      if (method === 'Input.dispatchMouseEvent') return {};
      assert.strictEqual(method, 'Runtime.evaluate');
      const expression = payload.expression || '';
      if (expression.includes('openRowActionMenu')) {
        return {
          result: {
            value: { success: true, domClicked: true, x: 169, y: 150, title: 'Wait for Trae Queue 进行中 14:11' }
          }
        };
      }
      if (expression.includes('var candidate =')) {
        return {
          result: {
            value: {
              index: 0,
              title: 'Wait for Trae Queue 进行中 14:11',
              actionPoint: { x: 169, y: 150, kind: 'action' },
              rowPoint: { x: 100, y: 162, kind: 'row' }
            }
          }
        };
      }
      if (expression.includes('var anchor =') || expression.includes("querySelectorAll('.context-menu-container")) {
        return {
          result: {
            value: {
              x: 99,
              y: 273,
              score: 160,
              nodeText: '删除任务',
              nodeClass: 'context-menu-container-delete',
              clickClass: 'context-menu-container-delete'
            }
          }
        };
      }
      if (expression.includes('querySelectorAll') && expression.includes('[role="dialog"]')) {
        return { result: { value: null } };
      }
      if (expression.includes('.soloaisidebar')) {
        return {
          result: {
            value: {
              mode: 'solo',
              chats: [
                {
                  index: 0,
                  title: 'Wait for Trae Queue 重命名 导出 复制会话 删除任务 进行中 14:11',
                  text: 'Wait for Trae Queue 重命名 导出 复制会话 删除任务 进行中 14:11'
                }
              ],
              count: 1
            }
          }
        };
      }
      throw new Error(`unexpected expression: ${expression.slice(0, 120)}`);
    }
  }, { ...getConfig(), postActionDelayMs: 0 });

  const result = await driver.deleteSoloChats({
    candidates: [
      {
        index: 0,
        title: 'Wait for Trae Queue 进行中 14:11',
        text: 'Wait for Trae Queue 进行中 14:11'
      }
    ]
  });

  assert.strictEqual(result.deleted, 0);
  assert.strictEqual(result.attempts[0].success, false);
  assert.strictEqual(result.attempts[0].reason, 'delete_verification_failed');
});

}

module.exports = { register };
