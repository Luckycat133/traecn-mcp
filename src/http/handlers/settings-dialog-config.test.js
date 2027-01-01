'use strict';

const assert = require('assert');
const {
  resolveSettingsSection,
  validateSettingsWriteRequest,
} = require('./settings');
const {
  formatRestrictedModeApproval,
  restrictedModeToDialog,
  approvalTaskMatchesActiveSession,
} = require('./dialog');
const {
  runProbe,
  compactReadiness,
  compactQueue,
  compactDialog,
  computePreflightNextAction,
} = require('./preflight');
const { defaultConfigFromSchema } = require('./config');
const {
  rejectConfirmationIfRequired,
  jsonSafeError,
  parseRequestUrl,
  withSettingsUiLock,
} = require('./helpers');
const { ConfigManager } = require('../../shared/config-manager');
const { createRunner } = require('../../shared/test-runner');

const r = createRunner('settings-dialog-config.test.js');
const { test, asyncTest, summary } = r;

console.log('\n[settings-dialog-config.test.js] Running tests...\n');

(async () => {
  test('resolveSettingsSection maps aliases and decodes URI components safely', () => {
    assert.strictEqual(resolveSettingsSection(null), null);
    assert.strictEqual(resolveSettingsSection('models'), '模型');
    assert.strictEqual(resolveSettingsSection('general'), '通用');
    assert.strictEqual(resolveSettingsSection('%E9%80%9A%E7%94%A8'), '通用');
    assert.strictEqual(resolveSettingsSection('%E0%A4%A'), '%E0%A4%A');
  });

  test('validateSettingsWriteRequest validates label, value presence, and control kind types', () => {
    assert.strictEqual(validateSettingsWriteRequest({}), 'label is required');
    assert.strictEqual(validateSettingsWriteRequest({ label: 'x' }), 'value is required');
    assert.strictEqual(
      validateSettingsWriteRequest({ label: 'x', value: 'y', kind: 'invalid' }),
      'kind must be auto, toggle, option, or text'
    );
    assert.strictEqual(
      validateSettingsWriteRequest({ label: 'x', value: 'yes', kind: 'toggle' }),
      'toggle value must be boolean'
    );
    assert.strictEqual(
      validateSettingsWriteRequest({ label: 'x', value: true, kind: 'option' }),
      'option value must be a string'
    );
    assert.strictEqual(
      validateSettingsWriteRequest({ label: 'x', value: true, kind: 'toggle' }),
      null
    );
  });

  test('dialog restricted-mode and session matching helpers preserve approval semantics', () => {
    const approval = formatRestrictedModeApproval('trust', {
      success: true,
      buttonText: '信任',
    });
    assert.strictEqual(approval.dialogType, 'restricted_mode_banner');
    assert.strictEqual(approval.buttonClicked, '信任');

    const dialog = restrictedModeToDialog({
      restricted: true,
      manageButtonFound: true,
    });
    assert.strictEqual(dialog.needsApproval, true);
    assert.deepStrictEqual(dialog.buttons, ['管理']);
    assert.strictEqual(dialog.canAutoApprove, true);

    assert.strictEqual(
      approvalTaskMatchesActiveSession(
        { soloChat: { sessionId: 's1' } },
        null,
        { activeSessionId: 's1' }
      ),
      true
    );
    assert.strictEqual(
      approvalTaskMatchesActiveSession(
        { soloChat: { sessionId: 's1' } },
        'task1',
        { activeSessionId: 's2' }
      ),
      false
    );
  });

  await asyncTest('preflight compactors, next-action resolver, and probe wrapper preserve diagnostics', async () => {
    const okProbe = await runProbe('readiness', async () => ({ ready: true }));
    assert.deepStrictEqual(okProbe, { name: 'readiness', ok: true, value: { ready: true } });

    const errProbe = await runProbe('queue', async () => {
      const err = new Error('offline');
      err.code = 'CDP_DISCONNECTED';
      throw err;
    });
    assert.strictEqual(errProbe.ok, false);
    assert.strictEqual(errProbe.code, 'CDP_DISCONNECTED');

    assert.strictEqual(compactReadiness({ ready: true, mode: 'solo' }).ready, true);
    assert.strictEqual(compactQueue({ queued: true, position: 2 }).queuePosition, 2);
    assert.strictEqual(compactDialog({ hasDialog: true, buttons: ['a', 'b'] }).buttonCount, 2);
    assert.strictEqual(
      computePreflightNextAction({ connected: false, status: { traeRunning: true } }),
      'restart_traecn_with_debug_existing_profile'
    );
    assert.strictEqual(
      computePreflightNextAction({
        connected: true,
        readiness: { ready: true },
        queue: { queued: false, running: false },
        dialog: { hasDialog: false },
      }),
      'delegate_async'
    );
  });

  await asyncTest('handler helpers enforce confirmation, wrap errors, parse URLs, and restore chat', async () => {
    const parsed = parseRequestUrl({ url: '/api/config/diff?previous=t1', headers: { host: '127.0.0.1:8788' } });
    assert.strictEqual(parsed.searchParams.get('previous'), 't1');

    let jsonOut = null;
    let backCalls = 0;
    const ctx = {
      _confirmationFailure: () => ({ error: 'Operation confirmation required', code: 'OPERATION_CONFIRMATION_REQUIRED' }),
      _json: (_req, _res, body, code) => {
        jsonOut = { body, code };
      },
      _withUiActionLock: (fn) => fn(),
      driver: {
        settings: {
          backToChat: async () => {
            backCalls++;
            return 'closed: 设置';
          },
        },
      },
    };
    assert.strictEqual(rejectConfirmationIfRequired({}, {}, ctx, {}, 'settings_set', {}), true);
    assert.strictEqual(jsonOut.code, 409);

    jsonSafeError({}, {}, ctx, new Error('boom'), 504, { sections: [] });
    assert.strictEqual(jsonOut.code, 504);
    assert.deepStrictEqual(jsonOut.body.sections, []);

    await withSettingsUiLock(ctx, true, async () => 'done');
    assert.strictEqual(backCalls, 1);

    const cm = new ConfigManager({ watchEnabled: false });
    const defaults = defaultConfigFromSchema(cm.getSchema());
    assert.strictEqual(typeof defaults.logLevel, 'string');
    assert.ok(defaults.rateLimit.maxRequests > 0);
  });

  summary();
  if (r.failed > 0) process.exit(1);
})();
