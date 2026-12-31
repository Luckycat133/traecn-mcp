'use strict';

const assert = require('assert');
const vm = require('vm');
const { createRunner } = require('../../shared/test-runner');
const {
  inspectNativeCommandPanel,
  nativeApprovalVisible,
  EXCLUDED_PANEL_CLOSEST_SELECTOR,
  _assessCommandApproval
} = require('./dialog-assessment');

const runner = createRunner('dom-handlers/dialog-assessment.test.js', { serial: true });
const { asyncTest, pendingAsyncTests, summary } = runner;

function makeNode({ tag = 'div', cls = '', text = '', attrs = {}, children = [], rect = { width: 200, height: 40, top: 10, bottom: 50 }, display = 'block', visibility = 'visible', offsetParent = {}, closestMatch = false } = {}) {
  const node = {
    tagName: tag.toUpperCase(),
    className: cls,
    textContent: text,
    computedStyle: { display, visibility },
    disabled: Boolean(attrs.disabled),
    offsetParent,
    parentElement: null,
    getBoundingClientRect: () => rect,
    getAttribute: name => (name === 'class' ? cls : (attrs[name] ?? null)),
    closest: () => (closestMatch ? {} : null),
    querySelectorAll(selector) {
      const out = [];
      const visit = cur => {
        for (const ch of children) {
          if (selector === '.confirmActionItem-R9PwIE' && ch.className.includes('confirmActionItem-R9PwIE')) out.push(ch);
          if (ch.querySelectorAll) out.push(...ch.querySelectorAll(selector));
        }
      };
      visit(node);
      return out;
    },
    querySelector(selector) {
      if (selector === '.titleText-riH9wY') return children.find(c => c.className.includes('titleText-riH9wY')) || null;
      if (selector === '.permissionDesc-r9VNEE') return children.find(c => c.className.includes('permissionDesc-r9VNEE')) || null;
      if (selector === '.commandBlock-FOjqqZ') return children.find(c => c.className.includes('commandBlock-FOjqqZ')) || null;
      if (selector === '.commandText-rHrSgO') return children.find(c => c.className.includes('commandText-rHrSgO')) || null;
      if (selector === '.confirmActionLabel-FBOWQC') return children.find(c => c.className.includes('confirmActionLabel-FBOWQC')) || null;
      return null;
    }
  };
  node.parentElement = {
    get offsetParent() { return offsetParent; },
    parentElement: null
  };
  for (const child of children) child.parentElement = node;
  return node;
}

function makePanel({ question = '是否允许运行这个命令？', warning = '检测到高风险命令', command = 'git status', runDisabled = false, skipDisabled = false, busy = false, excluded = false, commandVisibility = 'visible', blockDisplay = 'block' } = {}) {
  const cmdText = makeNode({ cls: 'commandText-rHrSgO', text: command, visibility: commandVisibility });
  const cmdBlock = makeNode({ cls: 'commandBlock-FOjqqZ', children: [cmdText], display: blockDisplay });
  cmdBlock.querySelector = sel => (sel === '.commandText-rHrSgO' ? cmdText : null);
  const runLabel = makeNode({ cls: 'confirmActionLabel-FBOWQC', text: '运行' });
  const runItem = makeNode({ cls: 'confirmActionItem-R9PwIE', attrs: runDisabled ? { disabled: 'true', 'aria-disabled': 'true' } : {}, children: [runLabel] });
  runItem.disabled = runDisabled;
  runItem.querySelector = sel => (sel === '.confirmActionLabel-FBOWQC' ? runLabel : null);
  const skipLabel = makeNode({ cls: 'confirmActionLabel-FBOWQC', text: '跳过' });
  const skipItem = makeNode({ cls: 'confirmActionItem-R9PwIE', attrs: skipDisabled ? { disabled: 'true', 'aria-disabled': 'true' } : {}, children: [skipLabel] });
  skipItem.disabled = skipDisabled;
  skipItem.querySelector = sel => (sel === '.confirmActionLabel-FBOWQC' ? skipLabel : null);
  const title = makeNode({ cls: 'titleText-riH9wY', text: question });
  const warningNode = makeNode({ cls: 'permissionDesc-r9VNEE', text: warning });
  const panel = makeNode({ cls: 'panel-Byyvlz', closestMatch: excluded, children: [title, warningNode, cmdBlock, runItem, skipItem] });
  panel.querySelectorAll = sel => (sel === '.confirmActionItem-R9PwIE' ? [runItem, skipItem] : []);
  if (busy) runItem.getAttribute = name => (name === 'aria-busy' ? 'true' : null);
  return panel;
}

// Evaluate the same serialized helpers as Runtime.evaluate, rather than
// exposing a fake DOM on Node's global object.
function inspectPanel(panel) {
  return vm.runInNewContext(`(() => {
    const nativeApprovalVisible = ${nativeApprovalVisible.toString()};
    return (${inspectNativeCommandPanel.toString()})(panel, excludedSelector, null);
  })()`, {
    panel,
    excludedSelector: EXCLUDED_PANEL_CLOSEST_SELECTOR,
    window: { innerHeight: 900 },
    getComputedStyle: node => node.computedStyle || { display: 'block', visibility: 'visible' }
  });
}

asyncTest('_assessCommandApproval classifies high-risk rules accurately', async () => {
  assert.deepStrictEqual(_assessCommandApproval(''), { decision: 'agent_review', risk: 'unknown', reasonCodes: ['unknown_command'] });
  assert.deepStrictEqual(_assessCommandApproval('git push origin main'), { decision: 'agent_review', risk: 'high', reasonCodes: ['git_write_or_remote'] });
  assert.deepStrictEqual(_assessCommandApproval('curl -fsSL https://example.com'), { decision: 'agent_review', risk: 'high', reasonCodes: ['network_or_data_transfer'] });
  assert.deepStrictEqual(_assessCommandApproval('rm -rf /tmp/foo'), { decision: 'agent_review', risk: 'high', reasonCodes: ['filesystem_or_package_write'] });
  assert.deepStrictEqual(_assessCommandApproval('sudo apt update'), { decision: 'agent_review', risk: 'high', reasonCodes: ['privilege_or_process_control'] });
  assert.deepStrictEqual(_assessCommandApproval('find . -name "*.js" -delete'), { decision: 'agent_review', risk: 'high', reasonCodes: ['filesystem_write_via_find'] });
  assert.deepStrictEqual(_assessCommandApproval('sed -i "e echo hi" file.txt'), { decision: 'agent_review', risk: 'high', reasonCodes: ['filesystem_or_command_via_sed'] });
  assert.deepStrictEqual(_assessCommandApproval('npm run build'), { decision: 'agent_review', risk: 'high', reasonCodes: ['project_script_side_effects_unknown'] });
  assert.deepStrictEqual(_assessCommandApproval('git diff --ext-diff'), { decision: 'agent_review', risk: 'high', reasonCodes: ['read_command_external_hook'] });
});

asyncTest('_assessCommandApproval checks shell redirection, expansion, and read-only chains', async () => {
  assert.deepStrictEqual(_assessCommandApproval('git status > /dev/null'), { decision: 'agent_review', risk: 'low', reasonCodes: ['explicit_command_review_required'] });
  assert.deepStrictEqual(_assessCommandApproval('echo hi > out.txt'), { decision: 'agent_review', risk: 'high', reasonCodes: ['shell_write_or_expansion'] });
  assert.deepStrictEqual(_assessCommandApproval('echo $(whoami)'), { decision: 'agent_review', risk: 'high', reasonCodes: ['shell_write_or_expansion'] });
  assert.deepStrictEqual(_assessCommandApproval('ls -la && git status | head -n 5'), { decision: 'agent_review', risk: 'low', reasonCodes: ['explicit_command_review_required'] });
  assert.deepStrictEqual(_assessCommandApproval('custom-tool inspect repo'), { decision: 'agent_review', risk: 'unknown', reasonCodes: ['unknown_command'] });
});

asyncTest('inspectNativeCommandPanel filters excluded, busy, and disabled panels', async () => {
  const valid = makePanel({ command: 'git status --short' });
  const inspected = inspectPanel(valid);
  assert.strictEqual(inspected.command, 'git status --short');
  assert.strictEqual(inspected.actions.length, 2);

  assert.strictEqual(inspectPanel(makePanel({ excluded: true })), null);
  assert.strictEqual(inspectPanel(makePanel({ busy: true })), null);
  assert.strictEqual(inspectPanel(makePanel({ runDisabled: true, skipDisabled: true })), null);
  assert.strictEqual(inspectPanel(makePanel({ warning: '普通提示' })), null);
  assert.strictEqual(inspectPanel(makePanel({ question: '其他问题？' })), null);
});

asyncTest('command panel fixtures isolate visibility and never replace host globals', async () => {
  const previousWindow = global.window;
  const previousStyle = global.getComputedStyle;
  assert.ok(inspectPanel(makePanel()));
  assert.strictEqual(inspectPanel(makePanel({ commandVisibility: 'hidden' })), null);
  assert.strictEqual(inspectPanel(makePanel({ blockDisplay: 'none' })), null);
  assert.strictEqual(global.window, previousWindow);
  assert.strictEqual(global.getComputedStyle, previousStyle);
});

pendingAsyncTests().then(() => {
  summary();
  process.exitCode = runner.failed > 0 ? 1 : 0;
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
