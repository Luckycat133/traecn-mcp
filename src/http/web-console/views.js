(function attachTraecnConsoleViews(root, factory) {
  'use strict';

  const stateApi =
    root?.TraecnConsoleState ||
    (typeof module === 'object' && module.exports ? require('./state') : null);
  const transportApi =
    root?.TraecnConsoleTransport ||
    (typeof module === 'object' && module.exports ? require('./transport') : null);
  const api = factory(stateApi, transportApi);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TraecnConsoleViews = api;
})(
  typeof globalThis === 'object' ? globalThis : this,
  function createTraecnConsoleViews(State, Transport) {
    'use strict';

    const { basename, compactTaskMessage, formattedTime, taskStatusLabel } =
      Transport;

    const CONSOLE_REF_IDS = Object.freeze([
      'runtime-status',
      'runtime-status-label',
      'header-workspace',
      'refresh-console',
      'open-advanced',
      'open-connection',
      'connection-banner',
      'connection-banner-copy',
      'context-freshness',
      'workspace-name',
      'workspace-path',
      'open-workspace',
      'model-select',
      'mode-select',
      'conversation-select',
      'composer-context-lock',
      'task-form',
      'task-message',
      'review-required',
      'submit-hint',
      'submit-task',
      'notice-stack',
      'attention-section',
      'attention-count',
      'attention-list',
      'active-count',
      'active-task-list',
      'result-task-list',
      'refresh-history',
      'history-health',
      'history-list',
      'load-more-history',
      'connection-dialog',
      'connection-form',
      'gateway-token',
      'connection-error',
      'disconnect-gateway',
      'workspace-dialog',
      'workspace-form',
      'workspace-input',
      'workspace-error',
      'task-detail-dialog',
      'task-detail-state',
      'task-detail-title',
      'task-detail-body',
      'task-detail-actions',
      'advanced-drawer',
      'runtime-diagnostics',
      'durability-diagnostics',
      'metrics-diagnostics',
      'openapi-link',
      'toast-region',
      'live-region',
    ]);

    const VIEW_METHODS = {
      byId(id) {
        return this.document.getElementById(id);
      },

      element(tag, className, text) {
        const node = this.document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = String(text);
        return node;
      },

      button(label, className, handler) {
        const button = this.element('button', className, label);
        button.type = 'button';
        button.addEventListener('click', handler);
        return button;
      },

      rememberRefs() {
        for (const id of CONSOLE_REF_IDS) this.refs[id] = this.byId(id);
      },

      setInlineError(id, message) {
        const node = this.refs[id];
        node.textContent = message || '';
        node.hidden = !message;
      },

      render() {
        this.renderConnection();
        this.renderContext();
        this.renderNotices();
        this.renderTaskGroups();
        this.renderHistory();
        this.renderDiagnostics();
      },

      renderConnection() {
        const auth = this.state.connection.auth;
        const socket = this.state.connection.socket;
        let label = '未连接';
        let tone = 'neutral';
        if (auth === 'checking') label = '正在验证';
        else if (auth === 'ready' && socket === 'open') {
          label = '已连接';
          tone = 'success';
        } else if (auth === 'ready') {
          label = 'HTTP 降级';
          tone = 'warning';
        } else if (auth === 'unavailable') {
          label = '网关不可用';
          tone = 'danger';
        } else if (auth === 'locked') {
          label = '需要连接';
          tone = 'warning';
        }
        if (auth === 'ready' && this.state.runtime?.mockBridge === true) label = `Mock · ${label}`;
        this.refs['runtime-status'].dataset.tone = tone;
        this.refs['runtime-status-label'].textContent = label;
        const locked = auth !== 'ready';
        this.refs['connection-banner'].hidden = !locked;
        this.refs['connection-banner-copy'].textContent =
          auth === 'locked'
            ? '输入当前网关令牌；令牌仅保存在此标签页。'
            : '正在核对本机网关与 TraeCN 状态。';
        this.refs['open-connection'].textContent = auth === 'ready' ? '连接设置' : '连接';
      },

      renderSelect(select, options, selected, placeholder) {
        const current = selected || '';
        select.replaceChildren();
        const empty = this.element('option', '', placeholder);
        empty.value = '';
        select.append(empty);
        for (const option of options) {
          const node = this.element('option', '', option.label);
          node.value = option.value;
          if (option.value === current) node.selected = true;
          select.append(node);
        }
        if (current && !options.some((option) => option.value === current)) {
          const unknown = this.element('option', '', current);
          unknown.value = current;
          unknown.selected = true;
          select.append(unknown);
        }
      },

      renderContext() {
        const workspace = this.catalog.workspace;
        const verified = workspace?.verified === true;
        const ready = this.state.connection.auth === 'ready';
        const pathValue =
          workspace?.rootPath || workspace?.selectedPath || this.state.context.workspace;
        this.refs['workspace-name'].textContent = workspace?.folderName || basename(pathValue);
        this.refs['workspace-path'].textContent = pathValue || '尚未验证精确路径';
        this.refs['header-workspace'].textContent = verified
          ? basename(pathValue)
          : '工作区尚未验证';
        this.refs['context-freshness'].textContent = verified ? '精确路径已验证' : '等待验证';
        this.refs['composer-context-lock'].textContent = verified
          ? '上下文已锁定到提交'
          : '上下文未就绪';
        this.renderSelect(
          this.refs['model-select'],
          this.catalog.models.map((model) => ({ value: model, label: model })),
          this.state.context.model,
          '选择模型'
        );
        this.renderSelect(
          this.refs['mode-select'],
          [
            { value: 'solo', label: 'SOLO' },
            { value: 'ide', label: 'IDE / Agent' },
          ],
          this.state.context.mode,
          '选择模式'
        );
        const conversations = this.catalog.conversations.map((item) => ({
          value: item.id,
          label: item.title || item.id,
        }));
        if (this.state.context.mode === 'solo') {
          conversations.unshift({ value: '__new__', label: '+ 新建对话' });
        }
        this.renderSelect(
          this.refs['conversation-select'],
          conversations,
          this.state.context.conversation,
          '使用当前对话'
        );
        this.refs['open-workspace'].disabled = !ready;
        this.refs['model-select'].disabled = !ready || this.catalog.models.length === 0;
        this.refs['mode-select'].disabled = !ready;
        this.refs['conversation-select'].disabled = !ready || this.state.context.mode !== 'solo';
        const canSubmit = ready && verified;
        this.refs['task-message'].disabled = !canSubmit;
        this.refs['submit-task'].disabled =
          this.submissionInFlight || !canSubmit || !this.refs['task-message'].value.trim();
        this.refs['submit-hint'].textContent = canSubmit
          ? '任务将绑定当前精确上下文'
          : '连接并验证工作区后可提交';
        this.refs['task-message'].oninput = () => {
          this.refs['submit-task'].disabled =
            this.submissionInFlight || !canSubmit || !this.refs['task-message'].value.trim();
        };
      },

      renderNotices() {
        const stack = this.refs['notice-stack'];
        stack.replaceChildren();
        for (const notice of this.state.ui.notices) {
          const node = this.element('article', 'notice');
          node.dataset.tone = notice.tone;
          const copy = this.element('div');
          copy.append(
            this.element('strong', '', notice.title),
            this.element('div', '', notice.message)
          );
          const dismiss = this.button('关闭', 'button button-quiet', () =>
            this.dispatch({ type: 'DISMISS_NOTICE', id: notice.id })
          );
          node.append(copy, dismiss);
          stack.append(node);
        }
      },

      renderTaskGroups() {
        const groups = State.selectTaskGroups(this.state);
        const { attention, active } = groups;
        const terminal = groups.terminal.slice(0,8);
        this.refs['attention-section'].hidden = attention.length === 0;
        this.refs['attention-count'].textContent = String(attention.length);
        this.refs['active-count'].textContent = String(active.length);
        this.renderTaskList(this.refs['attention-list'], attention, true, '没有待处理交互');
        this.renderTaskList(this.refs['active-task-list'], active, false, '没有进行中的任务');
        this.renderTaskList(this.refs['result-task-list'], terminal, false, '尚无结果');
      },

      renderTaskList(container, tasks, attention, emptyCopy) {
        container.replaceChildren();
        if (tasks.length === 0) {
          const empty = this.element('article', 'empty-card');
          empty.append(this.element('span', 'empty-glyph', attention ? '!' : '·'));
          const copy = this.element('div');
          copy.append(
            this.element('strong', '', emptyCopy),
            this.element('p', '', '网关状态变化会在这里更新。')
          );
          empty.append(copy);
          container.append(empty);
          return;
        }
        for (const task of tasks) container.append(this.renderTaskCard(task));
      },

      renderTaskCard(task) {
        const card = this.element('article', 'task-card');
        card.dataset.status = task.status;
        const header = this.element('div', 'task-card-header');
        const title = this.element('div', 'task-card-title');
        title.append(
          this.element('strong', '', compactTaskMessage(task)),
          this.element('span', 'task-id', task.taskId)
        );
        header.append(title, this.element('span', 'task-state', taskStatusLabel(task)));
        card.append(header);
        const context = this.element('div', 'task-context-row');
        const contextValues = [
          task.context?.model,
          task.context?.mode,
          task.context?.workspace ? basename(task.context.workspace) : null,
          task.stale ? '状态可能过期' : null,
        ].filter(Boolean);
        for (const value of contextValues) context.append(this.element('span', '', value));
        card.append(context);
        if (task.status === 'approval_required' && !task.stale && !State.isPersistencePending(task)) {
          this.renderInteraction(card, task);
        } else if (task.result?.text || task.error) {
          card.append(this.element('p', 'task-summary', task.error || task.result.text));
        }
        const actions = this.element('div', 'task-card-actions');
        if (State.isActiveStatus(task.status)) {
          actions.append(
            this.button('刷新', 'button button-quiet', () => this.fetchTask(task.taskId))
          );
          if (!State.isPersistencePending(task) || task.cancelPersistencePending) {
            actions.append(
              this.button(
                task.cancelPersistencePending ? '重试取消' : '取消',
                'button button-danger',
                () => this.taskAction(task, 'cancel')
              )
            );
          }
        }
        if (task.status === 'awaiting_review' && task.interactionRequestId && !task.stale && !State.isPersistencePending(task)) {
          actions.append(
            this.button('拒绝', 'button button-danger', () =>
              this.taskAction(task, 'review', {
                decision: 'reject',
                notes: 'Rejected from Web Control Console',
              })
            )
          );
          actions.append(
            this.button('继续', 'button button-quiet', () =>
              this.taskAction(task, 'review', {
                decision: 'continue',
                notes: 'Continue from Web Control Console',
              })
            )
          );
          actions.append(
            this.button('批准结果', 'button button-primary', () =>
              this.taskAction(task, 'review', {
                decision: 'approve',
                notes: 'Approved from Web Control Console',
              })
            )
          );
        }
        actions.append(
          this.button('详情', 'button button-quiet', (event) =>
            this.openTaskDetail(task, event.currentTarget)
          )
        );
        card.append(actions);
        return card;
      },

      renderInteraction(card, task) {
        const interaction = task.interaction || {};
        const form = this.element('div', 'interaction-form');
        if (interaction.question) {
          form.append(this.element('p', 'task-summary', interaction.question));
        }
        const options = interaction.options?.length ? interaction.options : interaction.buttons;
        if (Array.isArray(options) && options.length > 0) {
          const row = this.element('div', 'interaction-options');
          for (const option of options) {
            row.append(
              this.button(option.label, 'button button-quiet', () =>
                this.resolveInteraction(task, 'answer', { answer: option.label })
              )
            );
          }
          form.append(row);
        }
        if (interaction.command) {
          form.append(this.element('div', 'command-block', interaction.command));
          if (interaction.riskReasons?.length) {
            form.append(this.element('p', 'task-summary', interaction.riskReasons.join(' · ')));
          }
          const reason = this.element('input', 'approval-reason');
          reason.type = 'text';
          reason.maxLength = 500;
          reason.placeholder = '填写批准理由（1–500 字）';
          reason.setAttribute('aria-label', '命令批准理由');
          const riskLabel = this.element('label', 'check-control');
          const acknowledge = this.element('input');
          acknowledge.type = 'checkbox';
          riskLabel.append(acknowledge, this.element('span', '', '我已核对可见命令及其风险'));
          const approve = this.button('批准命令', 'button button-primary', () => {
            this.approveCommandInteraction(
              task,
              interaction.command,
              acknowledge.checked,
              reason.value
            );
          });
          form.append(reason, riskLabel, approve);
        }
        const decisions = this.element('div', 'interaction-options');
        decisions.append(
          this.button('拒绝', 'button button-danger', () => this.resolveInteraction(task, 'deny')),
          this.button('关闭弹窗', 'button button-quiet', () =>
            this.resolveInteraction(task, 'dismiss')
          )
        );
        form.append(decisions);
        card.append(form);
      },

      renderHistory() {
        const history = this.state.history;
        const health = history.loading ? '加载中' : history.failed ? '更新失败'
          : history.newerAvailable ? '有更新，请刷新' : '';
        this.refs['history-health'].textContent = history.loaded
          ? `${history.items.length} 条已加载${health ? ' · '+health : ''}`
          : health || '未加载';
        const list = this.refs['history-list'];
        list.setAttribute('aria-busy',String(history.loading));
        const emptyCopy = history.loading ? '正在加载历史。' : history.failed
          ? '历史加载失败，请刷新重试。'
          : history.loaded ? '没有持久化任务。' : '连接后加载最近任务。';
        // Unrelated live task updates should not destroy the archive rows and
        // lose the user's row focus or scroll position while browsing.
        const previous = this.renderedHistoryItems;
        if (previous !== history.items ||
            (!history.items.length && this.renderedHistoryEmptyCopy !== emptyCopy)) {
          const scrollTop = list.scrollTop;
          const appended = previous?.length > 0 && history.items.length > previous.length &&
            previous.every((item,index)=>item.taskId === history.items[index]?.taskId);
          list.replaceChildren();
          if (history.items.length === 0) list.append(this.element('p','rail-empty',emptyCopy));
          for (const item of history.items) {
            const button = this.button('', 'history-item', (event) =>
              this.openTaskDetail(State.historyDisplayTask(this.state,item.taskId) || item,event.currentTarget)
            );
            button.setAttribute('aria-label', `查看任务 ${item.taskId}`);
            button.append(this.element('strong', '', compactTaskMessage(item)));
            const meta = this.element('span', 'history-meta');
            meta.append(
              this.element('span', '', taskStatusLabel(item)),
              this.element('span', '', formattedTime(item.createdAtMs ?? item.createdAt))
            );
            button.append(meta);
            list.append(button);
          }
          if (appended && Number.isFinite(scrollTop)) list.scrollTop = scrollTop;
          this.renderedHistoryItems = history.items;
          this.renderedHistoryEmptyCopy = emptyCopy;
        }
        const pagination = history.pagination || {};
        this.refs['load-more-history'].disabled = history.loading || !pagination.hasNext;
      },

      renderDefinitionList(node, entries) {
        node.replaceChildren();
        for (const [label, value] of entries) {
          node.append(this.element('dt', '', label), this.element('dd', '', value ?? '未知'));
        }
      },

      renderDiagnostics() {
        const runtime = this.state.runtime || {};
        const readiness = this.catalog.readiness || {};
        this.renderDefinitionList(this.refs['runtime-diagnostics'], [
          [
            'Runtime',
            runtime.mockBridge === true
              ? 'Mock'
              : runtime.mockBridge === false
                ? 'Live TraeCN'
                : 'unknown',
          ],
          ['Adapter', runtime.traeAdapter?.adapter || 'unknown'],
          [
            'Gateway',
            runtime.status ||
              runtime.state ||
              (this.state.connection.auth === 'ready' ? 'reachable' : 'unknown'),
          ],
          ['WebSocket', this.state.connection.socket],
          ['TraeCN ready', readiness.ready ?? readiness.success ?? 'unknown'],
          ['Workspace verified', this.catalog.workspace?.verified ?? false],
          ['Model', this.state.context.model || 'unknown'],
          ['Mode', this.state.context.mode || 'unknown'],
        ]);
        this.renderDefinitionList(this.refs['durability-diagnostics'], [
          ['History loaded', this.state.history.loaded],
          ['History items', this.state.history.items.length],
          ['Active tasks', State.selectActiveTasks(this.state).length],
          ['Attention tasks', State.selectAttentionTasks(this.state).length],
          ['Client diagnostics', this.state.ui.diagnostics.length],
        ]);
        const metricCount =
          this.catalog.metrics && typeof this.catalog.metrics === 'object'
            ? Object.keys(this.catalog.metrics).length
            : 0;
        const openapiPaths = this.catalog.openapi?.paths
          ? Object.keys(this.catalog.openapi.paths).length
          : 0;
        const diffCount =
          this.catalog.configDiff && typeof this.catalog.configDiff === 'object'
            ? Object.keys(this.catalog.configDiff).length
            : 0;
        this.refs['metrics-diagnostics'].textContent =
          `Metrics：${metricCount} 个顶层字段 · OpenAPI：${openapiPaths} 条路径 · Config diff：${diffCount} 个顶层字段。敏感值不会呈现在此面板。`;
      },
    };

    return {
      CONSOLE_REF_IDS,
      VIEW_METHODS,
    };
  }
);
