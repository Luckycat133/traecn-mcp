(function attachTraecnConsoleApp(root, factory) {
  'use strict';

  const stateApi =
    root?.TraecnConsoleState ||
    (typeof module === 'object' && module.exports ? require('./state') : null);
  const transportApi =
    root?.TraecnConsoleTransport ||
    (typeof module === 'object' && module.exports ? require('./transport') : null);
  const viewsApi =
    root?.TraecnConsoleViews ||
    (typeof module === 'object' && module.exports ? require('./views') : null);
  const dialogsApi =
    root?.TraecnConsoleDialogs ||
    (typeof module === 'object' && module.exports ? require('./dialogs') : null);
  const api = factory(stateApi, transportApi, viewsApi, dialogsApi);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TraecnConsoleApp = api;
  if (root?.document && stateApi) {
    api.bootstrap({ root }).catch(() => {
      const shell = root.document.querySelector('.console-shell');
      if (shell) shell.dataset.appState = 'failed';
    });
  }
})(
  typeof globalThis === 'object' ? globalThis : this,
  function createTraecnConsoleApp(State, Transport, Views, Dialogs) {
    'use strict';

    const {
      ApiError,
      LEGACY_TOKEN_KEY,
      RECONNECT_DELAYS_MS,
      SESSION_TOKEN_KEY,
      STATUS_LABELS,
      SessionChangedError,
      WS_BEARER_PROTOCOL_PREFIX,
      WS_PUBLIC_PROTOCOL,
      basename,
      buildWebSocketUrl,
      createApiClient,
      createIdempotencyKey,
      createTokenStore,
      encodeUtf8Base64Url,
      listFromModels,
      reconnectDelay,
      safeErrorMessage,
      safeText,
      terminalHistoryTasks,
      websocketProtocols,
    } = Transport;

    class ConsoleController {
      constructor(options) {
        this.root = options.root;
        this.document = options.root.document;
        this.location = options.root.location;
        this.storage = createTokenStore(options.root.sessionStorage, options.root.localStorage);
        this.storage.removeLegacy();
        this.api = createApiClient({
          fetch: options.root.fetch.bind(options.root),
          origin: this.location.origin,
        });
        this.state = State.createInitialState();
        this.catalog = {
          workspace: null,
          models: [],
          conversations: [],
          readiness: null,
          config: null,
          configDiff: null,
          metrics: null,
          openapi: null,
        };
        this.token = '';
        this.socket = null;
        this.socketReconnectTimer = null;
        this.pollTimer = null;
        this.reconnectAttempt = 0;
        this.disconnectedByUser = false;
        this.sessionVersion = 0;
        this.sessionAbort = new AbortController();
        this.submissionInFlight = false;
        this.pendingSubmission = null;
        this.startedAt = Date.now();
        this.historyPage = 1;
        this.taskDrafts = new Map();
        this.subscribedTaskIds = new Set();
        this.lastStatuses = new Map();
        this.lastFocus = null;
        this.drawerOpen = false;
        this.refs = {};
      }

      resetSession() {
        this.sessionVersion += 1;
        this.submissionInFlight = false;
        this.sessionAbort.abort();
        this.sessionAbort = new AbortController();
        this.stopRealtime();
      }

      async request(pathValue, options = {}) {
        const sessionVersion = this.sessionVersion;
        if (this.disconnectedByUser) throw new SessionChangedError();
        try {
          const payload = await this.api.request(pathValue, {
            ...options,
            signal: options.signal
              ? AbortSignal.any([options.signal, this.sessionAbort.signal])
              : this.sessionAbort.signal,
          });
          if (sessionVersion !== this.sessionVersion) throw new SessionChangedError();
          return payload;
        } catch (error) {
          if (sessionVersion !== this.sessionVersion) throw new SessionChangedError();
          if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
            this.lockProtected();
          }
          throw error;
        }
      }

      clearCatalog() {
        for (const key of Object.keys(this.catalog)) {
          this.catalog[key] = Array.isArray(this.catalog[key]) ? [] : null;
        }
        this.taskDrafts.clear();
        this.lastStatuses.clear();
      }

      lockProtected() {
        this.resetSession();
        this.storage.clear();
        this.token = '';
        this.api.setToken('');
        this.clearCatalog();
        this.dispatch({ type: 'LOCK_PROTECTED' });
      }

      dispatch(action) {
        this.state = State.reduceState(this.state, action);
        this.render();
      }

      findOpenDialog() {
        return this.document.querySelector('dialog[open]');
      }

      bind() {
        this.rememberRefs();
        this.refs['open-connection'].addEventListener('click', (event) =>
          this.openDialog(this.refs['connection-dialog'], event.currentTarget)
        );
        for (const button of this.document.querySelectorAll('[data-open-connection]')) {
          button.addEventListener('click', (event) =>
            this.openDialog(this.refs['connection-dialog'], event.currentTarget)
          );
        }
        for (const button of this.document.querySelectorAll('[data-close-dialog]')) {
          button.addEventListener('click', () => button.closest('dialog')?.close());
        }
        for (const dialog of this.document.querySelectorAll('dialog')) {
          dialog.addEventListener('close', () => {
            if (this.lastFocus?.isConnected) this.lastFocus.focus();
            this.lastFocus = null;
          });
        }
        this.refs['connection-form'].addEventListener('submit', (event) =>
          this.handleConnectionSubmit(event)
        );
        this.refs['disconnect-gateway'].addEventListener('click', () => this.disconnect());
        this.refs['refresh-console'].addEventListener('click', () =>
          this.hydrate({ announce: true })
        );
        this.refs['refresh-history'].addEventListener('click', () => this.loadHistory(1, false));
        this.refs['load-more-history'].addEventListener('click', () =>
          this.loadHistory(this.historyPage + 1, true)
        );
        this.refs['open-workspace'].addEventListener('click', (event) => {
          this.refs['workspace-input'].value = this.catalog.workspace?.rootPath || '';
          this.openDialog(this.refs['workspace-dialog'], event.currentTarget);
        });
        this.refs['workspace-form'].addEventListener('submit', (event) =>
          this.handleWorkspaceSubmit(event)
        );
        this.refs['model-select'].addEventListener('change', () => this.changeModel());
        this.refs['mode-select'].addEventListener('change', () => this.changeMode());
        this.refs['conversation-select'].addEventListener('change', () =>
          this.changeConversation()
        );
        this.refs['task-form'].addEventListener('submit', (event) => this.submitTask(event));
        this.refs['task-message'].addEventListener('keydown', (event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            this.refs['task-form'].requestSubmit();
          }
        });
        this.refs['open-advanced'].addEventListener('click', (event) =>
          this.openAdvanced(event.currentTarget)
        );
        for (const button of this.document.querySelectorAll('[data-close-advanced]')) {
          button.addEventListener('click', () => this.closeAdvanced());
        }
        this.document.addEventListener('keydown', (event) => this.handleGlobalKeydown(event));
        this.document.addEventListener('visibilitychange', () => this.handleVisibilityChange());
        this.refs['openapi-link'].addEventListener('click', (event) =>
          this.downloadProtectedJson(event, '/openapi.json', 'traecnclaw-openapi.json')
        );
      }

      async init() {
        this.bind();
        this.document.querySelector('.console-shell').dataset.appState = 'ready';
        this.render();
        const storedToken = this.storage.load();
        await this.connect(storedToken, { quiet: true });
      }

      async handleConnectionSubmit(event) {
        event.preventDefault();
        const token = this.refs['gateway-token'].value.trim();
        this.refs['gateway-token'].value = '';
        this.setInlineError('connection-error', '');
        await this.connect(token);
      }

      async connect(token, options = {}) {
        this.resetSession();
        const sessionVersion = this.sessionVersion;
        this.disconnectedByUser = false;
        this.token = safeText(token, '');
        this.api.setToken(this.token);
        this.dispatch({ type: 'CONNECTION', connection: { auth: 'checking', stale: true } });
        try {
          await this.request('/api/queue/status');
          this.storage.save(this.token);
          this.dispatch({
            type: 'CONNECTION',
            connection: { auth: 'ready', lastSuccessAt: Date.now() },
          });
          if (this.refs['connection-dialog'].open) this.refs['connection-dialog'].close();
          await this.hydrate({ announce: !options.quiet });
          if (sessionVersion !== this.sessionVersion) return;
          this.openSocket();
        } catch (error) {
          if (error instanceof SessionChangedError) return;
          if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
            this.setInlineError('connection-error', safeErrorMessage(error));
            if (!this.refs['connection-dialog'].open) {
              this.openDialog(this.refs['connection-dialog'], this.refs['open-connection']);
            }
          } else {
            this.dispatch({
              type: 'CONNECTION',
              connection: { auth: 'unavailable', stale: true },
            });
            this.notice('connection-failed', 'danger', '无法连接网关', safeErrorMessage(error));
          }
        }
      }

      disconnect() {
        this.disconnectedByUser = true;
        this.resetSession();
        this.storage.clear();
        this.token = '';
        this.api.setToken('');
        this.state = State.createInitialState();
        this.state.connection.auth = 'locked';
        this.clearCatalog();
        this.refs['gateway-token'].value = '';
        if (this.refs['connection-dialog'].open) this.refs['connection-dialog'].close();
        this.render();
        this.announce('已断开网关并清除当前标签页令牌。');
      }

      stopRealtime() {
        if (this.socketReconnectTimer) this.root.clearTimeout(this.socketReconnectTimer);
        if (this.pollTimer) this.root.clearTimeout(this.pollTimer);
        this.socketReconnectTimer = null;
        this.pollTimer = null;
        this.subscribedTaskIds.clear();
        if (this.socket) {
          const socket = this.socket;
          this.socket = null;
          try {
            socket.close(1000, 'client closing');
          } catch {
            /* already closed */
          }
        }
      }

      async hydrate(options = {}) {
        const sessionVersion = this.sessionVersion;
        try {
          const runtime = await this.request('/api/status');
          this.dispatch({ type: 'RUNTIME', runtime });
        } catch (error) {
          if (error instanceof SessionChangedError) return;
          this.notice('runtime-status-failed', 'warning', '状态不可用', safeErrorMessage(error));
        }
        if (sessionVersion !== this.sessionVersion || this.state.connection.auth !== 'ready') {
          return;
        }

        const requests = [
          ['workspace', '/api/workspace'],
          ['models', '/api/models'],
          ['mode', '/api/detect-mode'],
          ['conversations', '/api/conversations'],
          ['queue', '/api/queue/status'],
          ['history', '/api/tasks/history?page=1&limit=20'],
          ['readiness', '/api/readiness'],
          ['config', '/api/config'],
          ['configDiff', '/api/config/diff'],
          ['metrics', '/metrics.json'],
          ['openapi', '/openapi.json'],
        ];
        const results = await Promise.allSettled(requests.map(([, path]) => this.request(path)));
        if (sessionVersion !== this.sessionVersion) return;
        for (let index = 0; index < requests.length; index += 1) {
          const [kind] = requests[index];
          const result = results[index];
          if (result.status === 'fulfilled') this.applyHydration(kind, result.value);
          else this.handleHydrationError(kind, result.reason);
        }
        this.dispatch({
          type: 'CONNECTION',
          connection: { auth: 'ready', lastSuccessAt: Date.now() },
        });
        if (options.announce) this.announce('控制台上下文与任务状态已刷新。');
        this.subscribeKnownTasks();
      }

      applyHydration(kind, payload) {
        if (kind === 'workspace') {
          this.catalog.workspace = payload;
          this.dispatch({
            type: 'CONTEXT',
            context: { workspace: payload?.rootPath || payload?.selectedPath || null },
          });
          return;
        }
        if (kind === 'models') {
          this.catalog.models = listFromModels(payload);
          this.dispatch({
            type: 'CONTEXT',
            context: { model: safeText(payload?.current || payload?.currentModel, '') || null },
          });
          return;
        }
        if (kind === 'mode') {
          this.dispatch({ type: 'CONTEXT', context: { mode: payload?.mode || null } });
          return;
        }
        if (kind === 'conversations') {
          this.catalog.conversations = Array.isArray(payload?.conversations)
            ? payload.conversations
            : [];
          const active = this.catalog.conversations.find((item) => item.active === true);
          this.dispatch({ type: 'CONTEXT', context: { conversation: active?.id || null } });
          return;
        }
        if (kind === 'queue') {
          const tasks = Array.isArray(payload?.tasks) ? payload.tasks : [];
          this.dispatch({ type: 'HYDRATE_TASKS', tasks, authoritativeActive: true });
          Promise.allSettled(tasks.map((task) => this.fetchTask(task.taskId))).then(() =>
            this.render()
          );
          return;
        }
        if (kind === 'history') {
          this.historyPage = 1;
          this.dispatch({ type: 'HISTORY', page: payload, append: false });
          this.mergeHistoryTasks(payload?.tasks || []);
          return;
        }
        this.catalog[kind] = payload;
        this.render();
      }

      handleHydrationError(kind, error) {
        if (error instanceof SessionChangedError) return;
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          if (this.state.connection.auth !== 'locked') this.lockProtected();
          return;
        }
        if (kind === 'workspace') this.catalog.workspace = { verified: false };
        this.dispatch({
          type: 'DIAGNOSTIC',
          code: `hydrate_${kind}_failed`,
          detail: { status: error?.status || 0, code: error?.code || null },
        });
      }

      mergeHistoryTasks(items) {
        const historyItems = Array.isArray(items) ? items : [];
        for (const item of terminalHistoryTasks(historyItems)) {
          if (this.state.tasks[item.taskId]) continue;
          this.state = State.reduceState(this.state, { type: 'UPSERT_TASK', task: item });
        }
        for (const item of historyItems) {
          if (!item?.taskId || !this.state.tasks[item.taskId]) continue;
          const current = this.state.tasks[item.taskId];
          this.state = State.reduceState(this.state, {
            type: 'UPSERT_TASK',
            task: {
              ...item,
              task: item.task || current.message,
              context: current.context,
              revision: current._revision,
            },
          });
        }
        this.render();
      }

      async loadHistory(page, append) {
        if (this.state.connection.auth !== 'ready') return;
        try {
          const payload = await this.request(`/api/tasks/history?page=${page}&limit=20`);
          this.historyPage = page;
          this.dispatch({ type: 'HISTORY', page: payload, append });
          this.mergeHistoryTasks(payload?.tasks || []);
        } catch (error) {
          if (error instanceof SessionChangedError) return;
          this.notice('history-failed', 'warning', '历史加载失败', safeErrorMessage(error));
        }
      }

      openSocket() {
        if (
          this.disconnectedByUser ||
          this.state.connection.auth !== 'ready' ||
          this.document.hidden
        ) {
          return;
        }
        if (!this.root.WebSocket) {
          this.startFallbackPolling();
          return;
        }
        if (this.socket && this.socket.readyState < 2) return;
        try {
          const protocols = websocketProtocols(this.token, {
            TextEncoder: this.root.TextEncoder,
            btoa: this.root.btoa?.bind(this.root),
          });
          const socket = new this.root.WebSocket(buildWebSocketUrl(this.location), protocols);
          this.socket = socket;
          this.subscribedTaskIds.clear();
          socket.addEventListener('open', () => {
            if (this.socket !== socket) return;
            this.reconnectAttempt = 0;
            this.dispatch({ type: 'SOCKET_OPEN', at: Date.now() });
            this.subscribeKnownTasks();
            if (this.pollTimer) this.root.clearTimeout(this.pollTimer);
            this.pollTimer = null;
          });
          socket.addEventListener('message', (event) => {
            if (this.socket === socket) this.handleSocketMessage(event.data);
          });
          socket.addEventListener('close', () => {
            if (this.socket !== socket) return;
            this.socket = null;
            if (this.disconnectedByUser) return;
            this.dispatch({ type: 'SOCKET_CLOSED', attempt: this.reconnectAttempt });
            this.scheduleReconnect();
            this.startFallbackPolling();
          });
          socket.addEventListener('error', () => {
            if (this.socket !== socket) return;
            this.dispatch({
              type: 'DIAGNOSTIC',
              code: 'socket_error',
              detail: { attempt: this.reconnectAttempt },
            });
          });
        } catch (error) {
          if (error instanceof SessionChangedError) return;
          this.dispatch({
            type: 'DIAGNOSTIC',
            code: 'socket_open_failed',
            detail: { message: safeErrorMessage(error) },
          });
          this.scheduleReconnect();
          this.startFallbackPolling();
        }
      }

      scheduleReconnect() {
        if (this.disconnectedByUser || this.document.hidden || this.socketReconnectTimer) return;
        const delay = reconnectDelay(this.reconnectAttempt);
        this.reconnectAttempt += 1;
        this.socketReconnectTimer = this.root.setTimeout(() => {
          this.socketReconnectTimer = null;
          this.openSocket();
        }, delay);
      }

      startFallbackPolling() {
        if (
          this.disconnectedByUser ||
          this.document.hidden ||
          this.pollTimer ||
          this.state.connection.auth !== 'ready'
        ) {
          return;
        }
        const sessionVersion = this.sessionVersion;
        const tick = async () => {
          if (sessionVersion !== this.sessionVersion) return;
          this.pollTimer = null;
          if (
            this.disconnectedByUser ||
            this.document.hidden ||
            this.state.connection.auth !== 'ready' ||
            this.state.connection.socket === 'open'
          ) {
            return;
          }
          try {
            const queue = await this.request('/api/queue/status');
            const tasks = Array.isArray(queue?.tasks) ? queue.tasks : [];
            this.dispatch({ type: 'HYDRATE_TASKS', tasks, authoritativeActive: true });
            await Promise.allSettled(tasks.map((task) => this.fetchTask(task.taskId)));
          } catch (error) {
            if (error instanceof SessionChangedError) return;
            this.handleHydrationError('queue', error);
          }
          if (
            sessionVersion !== this.sessionVersion ||
            this.document.hidden ||
            this.state.connection.auth !== 'ready' ||
            this.state.connection.socket === 'open'
          ) {
            return;
          }
          const interval = Date.now() - this.startedAt < 300000 ? 5000 : 15000;
          this.pollTimer = this.root.setTimeout(tick, interval);
        };
        this.pollTimer = this.root.setTimeout(tick, 5000);
      }

      subscribeKnownTasks() {
        if (!this.socket || this.socket.readyState !== 1) return;
        for (const task of Object.values(this.state.tasks)) {
          if (State.isActiveStatus(task.status)) this.subscribeTask(task.taskId);
        }
      }

      subscribeTask(taskId) {
        if (!taskId || !this.socket || this.socket.readyState !== 1) return;
        if (this.subscribedTaskIds.has(taskId)) return;
        this.socket.send(JSON.stringify({ type: 'subscribe', taskId }));
        this.subscribedTaskIds.add(taskId);
      }

      async handleSocketMessage(raw) {
        let event;
        try {
          event = JSON.parse(String(raw));
        } catch {
          this.dispatch({
            type: 'DIAGNOSTIC',
            code: 'invalid_socket_json',
            detail: { size: String(raw).length },
          });
          return;
        }
        const classified = State.classifySocketEvent(event);
        const previousStatus = classified.taskId
          ? this.state.tasks[classified.taskId]?.status
          : null;
        this.state = State.reduceSocketEvent(this.state, event);
        if (classified.kind === 'refresh' && classified.taskId) {
          await this.fetchTask(classified.taskId);
        } else {
          this.render();
        }
        const nextStatus = classified.taskId ? this.state.tasks[classified.taskId]?.status : null;
        if (nextStatus && nextStatus !== previousStatus) {
          this.announceStatus(classified.taskId, nextStatus);
        }
      }

      async fetchTask(taskId) {
        if (!taskId) return null;
        try {
          const payload = await this.request(`/api/task/${encodeURIComponent(taskId)}`);
          const prior = this.state.tasks[taskId];
          const draft = this.taskDrafts.get(taskId);
          const history = this.state.history.items.find((item) => item.taskId === taskId);
          const task = {
            ...payload,
            task:
              draft?.message ||
              history?.message ||
              prior?.message ||
              payload?.task ||
              payload?.message,
            context: draft?.context || prior?.context || history?.context,
          };
          const oldStatus = prior?.status;
          this.dispatch({ type: 'UPSERT_TASK', task });
          const newStatus = this.state.tasks[taskId]?.status;
          if (newStatus && newStatus !== oldStatus) this.announceStatus(taskId, newStatus);
          if (State.isTerminalStatus(newStatus)) {
            this.taskDrafts.delete(taskId);
            this.loadHistory(1, false);
          }
          return task;
        } catch (error) {
          if (error instanceof SessionChangedError) return;
          if (!(error instanceof ApiError && error.status === 404)) {
            this.handleHydrationError('task', error);
          }
          return null;
        }
      }

      announceStatus(taskId, status) {
        if (this.lastStatuses.get(taskId) === status) return;
        this.lastStatuses.set(taskId, status);
        this.announce(`任务 ${taskId}：${STATUS_LABELS[status] || status}。`);
      }

      announce(message) {
        this.refs['live-region'].textContent = '';
        this.root.setTimeout(() => {
          this.refs['live-region'].textContent = message;
        }, 20);
      }

      notice(id, tone, title, message) {
        this.dispatch({ type: 'NOTICE', notice: { id, tone, title, message } });
      }

      async handleWorkspaceSubmit(event) {
        event.preventDefault();
        const projectPath = this.refs['workspace-input'].value.trim();
        this.setInlineError('workspace-error', '');
        try {
          await this.request('/api/open-project', { method: 'POST', body: { projectPath } });
          const workspace = await this.request('/api/workspace');
          this.applyHydration('workspace', workspace);
          if (!workspace?.verified) {
            throw new ApiError('工作区切换后未通过精确路径验证', { status: 409 });
          }
          this.refs['workspace-dialog'].close();
          this.announce(`工作区已验证：${workspace.rootPath}`);
        } catch (error) {
          if (error instanceof SessionChangedError) return;
          this.setInlineError('workspace-error', safeErrorMessage(error));
        }
      }

      async changeModel() {
        const model = this.refs['model-select'].value;
        if (!model || model === this.state.context.model) return;
        this.setContextBusy(true);
        try {
          const result = await this.request('/api/switch-model', {
            method: 'POST',
            body: { model, waitForQueue: false },
          });
          this.dispatch({ type: 'CONTEXT', context: { model: result?.model || model } });
          this.announce(`模型已切换为 ${result?.model || model}。`);
        } catch (error) {
          if (error instanceof SessionChangedError) return;
          this.notice('model-switch-failed', 'danger', '模型切换失败', safeErrorMessage(error));
        } finally {
          this.setContextBusy(false);
        }
      }

      async changeMode() {
        const mode = this.refs['mode-select'].value;
        if (!mode || mode === this.state.context.mode) return;
        this.setContextBusy(true);
        try {
          const result = await this.request('/api/switch-mode', {
            method: 'POST',
            body: { mode },
          });
          this.dispatch({
            type: 'CONTEXT',
            context: { mode: result?.mode || mode, conversation: null },
          });
          const conversations = await this.request('/api/conversations');
          this.applyHydration('conversations', conversations);
          this.announce(`模式已切换为 ${mode.toUpperCase()}。`);
        } catch (error) {
          if (error instanceof SessionChangedError) return;
          this.notice('mode-switch-failed', 'danger', '模式切换失败', safeErrorMessage(error));
        } finally {
          this.setContextBusy(false);
        }
      }

      async changeConversation() {
        const conversationId = this.refs['conversation-select'].value;
        if (conversationId === '__new__') {
          try {
            await this.request('/api/conversations/manage', {
              method: 'POST',
              body: { action: 'create' },
            });
            const conversations = await this.request('/api/conversations');
            this.applyHydration('conversations', conversations);
            this.announce('已创建新的 TraeCN 对话。');
          } catch (error) {
            if (error instanceof SessionChangedError) return;
            this.notice(
              'conversation-create-failed',
              'danger',
              '新对话创建失败',
              safeErrorMessage(error)
            );
          }
          return;
        }
        if (!conversationId || conversationId === this.state.context.conversation) return;
        try {
          await this.request('/api/conversations/manage', {
            method: 'POST',
            body: { action: 'select', conversationId },
          });
          this.dispatch({ type: 'CONTEXT', context: { conversation: conversationId } });
          this.announce('TraeCN 对话已切换。');
        } catch (error) {
          if (error instanceof SessionChangedError) return;
          this.notice(
            'conversation-switch-failed',
            'danger',
            '对话切换失败',
            safeErrorMessage(error)
          );
        }
      }

      setContextBusy(busy) {
        for (const id of [
          'model-select',
          'mode-select',
          'conversation-select',
          'open-workspace',
        ]) {
          this.refs[id].disabled = busy || this.state.connection.auth !== 'ready';
        }
      }

      async submitTask(event) {
        const sessionVersion = this.sessionVersion;
        event.preventDefault();
        const message = this.refs['task-message'].value.trim();
        if (!message || !this.catalog.workspace?.verified || this.submissionInFlight) return;
        const context = { ...this.state.context };
        const body = {
          message,
          workspace: context.workspace,
          model: context.model,
          mode: context.mode,
          conversationId: context.conversation,
          reviewRequired: this.refs['review-required'].checked,
        };
        const fingerprint = JSON.stringify(body);
        if (this.pendingSubmission?.fingerprint !== fingerprint) {
          this.pendingSubmission = {
            fingerprint,
            key: createIdempotencyKey({
              randomUUID: this.root.crypto?.randomUUID?.bind(this.root.crypto),
            }),
          };
        }
        this.submissionInFlight = true;
        this.refs['submit-task'].disabled = true;
        try {
          const response = await this.request('/api/tasks/submit', {
            method: 'POST',
            headers: {
              'Idempotency-Key': this.pendingSubmission.key,
            },
            body,
          });
          this.pendingSubmission = null;
          this.taskDrafts.set(response.taskId, { message, context });
          this.dispatch({
            type: 'UPSERT_TASK',
            task: {
              taskId: response.taskId,
              status: response.status,
              task: message,
              context,
              createdAt: Date.now(),
            },
          });
          this.refs['task-message'].value = '';
          this.subscribeTask(response.taskId);
          await this.fetchTask(response.taskId);
          if (sessionVersion !== this.sessionVersion) return;
          this.announce(`任务已提交，任务 ID ${response.taskId}。`);
        } catch (error) {
          if (error instanceof SessionChangedError) return;
          this.notice('submit-failed', 'danger', '任务提交失败', safeErrorMessage(error));
        } finally {
          if (sessionVersion === this.sessionVersion) this.submissionInFlight = false;
          this.render();
        }
      }

      async taskAction(task, action, body) {
        try {
          await this.request(`/api/task/${encodeURIComponent(task.taskId)}/${action}`, {
            method: 'POST',
            body,
          });
          await this.fetchTask(task.taskId);
        } catch (error) {
          if (error instanceof SessionChangedError) return;
          this.notice(
            `task-action-${task.taskId}`,
            'danger',
            '任务操作未完成',
            safeErrorMessage(error)
          );
          if (error instanceof ApiError && [409, 503].includes(error.status)) {
            await this.fetchTask(task.taskId);
          }
        }
      }

      async resolveInteraction(task, action, extra = {}) {
        if (!task.interaction?.interactionRequestId) {
          this.notice(
            `interaction-${task.taskId}`,
            'warning',
            '交互已变化',
            '缺少精确交互 ID，已刷新任务。'
          );
          await this.fetchTask(task.taskId);
          return;
        }
        await this.taskAction(task, 'interaction', {
          interactionRequestId: task.interaction.interactionRequestId,
          action,
          ...extra,
        });
      }

      approveCommandInteraction(task, command, acknowledged, rawReason) {
        const trimmedReason = String(rawReason || '').trim();
        if (!acknowledged || !trimmedReason) {
          this.notice(
            `approval-context-${task.taskId}`,
            'warning',
            '需要明确授权上下文',
            '核对风险并填写批准理由后才能批准命令。'
          );
          return Promise.resolve();
        }
        return this.resolveInteraction(task, 'approve', {
          expectedCommand: command,
          acknowledgeRisk: true,
          reason: trimmedReason,
        });
      }

      handleVisibilityChange() {
        if (this.document.hidden) {
          this.stopRealtime();
          this.dispatch({ type: 'SOCKET_CLOSED', attempt: this.reconnectAttempt });
        } else if (!this.disconnectedByUser && this.state.connection.auth === 'ready') {
          this.hydrate().then(() => this.openSocket());
        }
      }
    }

    if (Views?.VIEW_METHODS) Object.assign(ConsoleController.prototype, Views.VIEW_METHODS);
    if (Dialogs?.DIALOG_METHODS) Object.assign(ConsoleController.prototype, Dialogs.DIALOG_METHODS);

    async function bootstrap(options = {}) {
      if (!State) throw new Error('TraecnConsoleState is required');
      const root = options.root;
      if (!root?.document || !root?.location || typeof root.fetch !== 'function') {
        throw new Error('Browser dependencies are unavailable');
      }
      const controller = new ConsoleController({ root });
      await controller.init();
      return controller;
    }

    return {
      ApiError,
      ConsoleController,
      LEGACY_TOKEN_KEY,
      RECONNECT_DELAYS_MS,
      SESSION_TOKEN_KEY,
      WS_BEARER_PROTOCOL_PREFIX,
      WS_PUBLIC_PROTOCOL,
      basename,
      bootstrap,
      buildWebSocketUrl,
      createApiClient,
      createIdempotencyKey,
      createTokenStore,
      encodeUtf8Base64Url,
      listFromModels,
      reconnectDelay,
      safeErrorMessage,
      terminalHistoryTasks,
      websocketProtocols,
    };
  }
);
