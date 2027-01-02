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
  const actionsApi =
    root?.TraecnConsoleActions ||
    (typeof module === 'object' && module.exports ? require('./actions') : null);
  const api = factory(stateApi, transportApi, viewsApi, dialogsApi, actionsApi);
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
  function createTraecnConsoleApp(State, Transport, Views, Dialogs, Actions) {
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

    const DEFAULT_TASK_SUBSCRIPTION_LIMIT = 128;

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
        this.realtimeAbort = new AbortController();
        this.realtimeReconcile = null;
        this.queueReadVersion = 0;
        this.taskReads = new Map();
        this.taskRefreshes = new Map();
        this.pendingTaskRefreshIds = new Set();
        this.reconnectAttempt = 0;
        this.disconnectedByUser = false;
        this.sessionVersion = 0;
        this.sessionAbort = new AbortController();
        this.hydrationAbort = null;
        this.contextRevision = 0;
        this.submissionInFlight = false;
        this.pendingSubmission = null;
        this.startedAt = Date.now();
        this.historyPage = 1;
        this.historyRequest = null;
        this.historyRevision = 0;
        this.taskDrafts = new Map();
        this.subscribedTaskIds = new Set();
        this.socketTaskSubscriptionLimit = null;
        this.socketSubscriptionDegraded = false;
        this.lastStatuses = new Map();
        this.lastFocus = null;
        this.drawerOpen = false;
        this.refs = {};
      }

      resetSession() {
        this.sessionVersion += 1;
        this.hydrationAbort?.abort();
        this.hydrationAbort = null;
        this.historyRequest?.abort.abort();
        this.historyRequest = null;
        this.state = State.reduceState(this.state,{type:'HISTORY_IDLE'});
        this.submissionInFlight = false;
        this.sessionAbort.abort();
        this.sessionAbort = new AbortController();
        this.taskReads.clear();
        this.pendingTaskRefreshIds.clear();
        this.stopRealtime();
      }

      async request(pathValue, options = {}) {
        const sessionVersion = this.sessionVersion;
        const isCurrent = () =>
          sessionVersion === this.sessionVersion && !options.signal?.aborted;
        if (this.disconnectedByUser || !isCurrent()) throw new SessionChangedError();
        try {
          const payload = await this.api.request(pathValue, {
            ...options,
            signal: options.signal
              ? AbortSignal.any([options.signal, this.sessionAbort.signal])
              : this.sessionAbort.signal,
          });
          if (!isCurrent()) throw new SessionChangedError();
          return payload;
        } catch (error) {
          if (!isCurrent()) throw new SessionChangedError();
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
        this.historyPage = 1;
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
        this.historyPage = 1;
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

      retireRealtimeReads() {
        if (this.pollTimer !== null) this.root.clearTimeout(this.pollTimer);
        this.pollTimer = null;
        this.realtimeAbort.abort();
        this.realtimeAbort = new AbortController();
        this.realtimeReconcile = null;
        this.taskRefreshes.clear();
      }

      stopRealtime() {
        if (this.socketReconnectTimer !== null) this.root.clearTimeout(this.socketReconnectTimer);
        this.socketReconnectTimer = null;
        this.retireRealtimeReads();
        this.subscribedTaskIds.clear();
        this.socketTaskSubscriptionLimit = null;
        this.socketSubscriptionDegraded = false;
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
        this.hydrationAbort?.abort();
        const hydration = new AbortController();
        this.hydrationAbort = hydration;
        const sessionVersion = this.sessionVersion;
        const isCurrent = () =>
          this.hydrationAbort === hydration && !hydration.signal.aborted &&
          sessionVersion === this.sessionVersion;
        const read = (path) => this.request(path, { signal: hydration.signal });

        try {
          try {
            const runtime = await read('/api/status');
            if (!isCurrent()) return;
            this.dispatch({ type: 'RUNTIME', runtime });
          } catch (error) {
            if (!isCurrent() || error instanceof SessionChangedError) return;
            this.notice('runtime-status-failed', 'warning', '状态不可用', safeErrorMessage(error));
          }
          if (!isCurrent() || this.state.connection.auth !== 'ready') return;

          const contextRevision = this.contextRevision;
          const queueReadVersion = ++this.queueReadVersion;
          const requests = [
            ['workspace', '/api/workspace'],
            ['models', '/api/models'],
            ['mode', '/api/detect-mode'],
            ['conversations', '/api/conversations'],
            ['queue', '/api/queue/status'],
            ['readiness', '/api/readiness'],
            ['config', '/api/config'],
            ['configDiff', '/api/config/diff'],
            ['metrics', '/metrics.json'],
            ['openapi', '/openapi.json'],
          ];
          const results = await Promise.allSettled([
            ...requests.map(([, path]) => read(path)),
            this.loadHistory(1, false, { hydration: true, signal: hydration.signal }),
          ]);
          if (!isCurrent()) return;
          let queueRefresh = null;
          for (let index = 0; index < requests.length; index += 1) {
            const [kind] = requests[index];
            // A snapshot collected before a confirmed workspace/model/mode/
            // conversation change cannot restore the preceding context.
            if (contextRevision !== this.contextRevision &&
                ['workspace', 'models', 'mode', 'conversations'].includes(kind)) continue;
            const result = results[index];
            if (kind === 'queue' && queueReadVersion !== this.queueReadVersion) continue;
            if (result.status === 'fulfilled') {
              const applied = this.applyHydration(kind, result.value, { signal: hydration.signal });
              if (kind === 'queue') queueRefresh = applied;
            } else this.handleHydrationError(kind, result.reason);
          }
          if (queueRefresh) {
            try { await queueRefresh; }
            catch (error) { if (isCurrent()) this.handleHydrationError('queue', error); }
          }
          if (!isCurrent()) return;
          this.dispatch({
            type: 'CONNECTION',
            connection: { auth: 'ready', lastSuccessAt: Date.now() },
          });
          if (options.announce) this.announce('控制台上下文与任务状态已刷新。');
          this.subscribeKnownTasks();
        } finally {
          if (this.hydrationAbort === hydration) this.hydrationAbort = null;
        }
      }

      applyHydration(kind, payload, options = {}) {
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
        if (kind === 'queue') return this.reconcileQueueSnapshot(payload, options);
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

      validateHistoryPage(payload, cursor, page) {
        if (!payload || !Array.isArray(payload.tasks) ||
            payload.tasks.some(item=>!item || typeof item.taskId !== 'string' || !item.taskId.trim() ||
              typeof item.status !== 'string' || !item.status.trim())) {
          throw new Error('Invalid history page');
        }
        const pagination = payload.pagination ?? {};
        if (!pagination || typeof pagination !== 'object' || Array.isArray(pagination) ||
            ('hasNext' in pagination && typeof pagination.hasNext !== 'boolean') ||
            ('page' in pagination && pagination.page !== page)) {
          throw new Error('Invalid history pagination');
        }
        const hasCursor = Object.hasOwn(pagination,'nextCursor');
        if ((cursor && !hasCursor) || (hasCursor &&
            (pagination.hasNext === true
              ? typeof pagination.nextCursor !== 'string' || !pagination.nextCursor ||
                pagination.nextCursor === cursor || payload.tasks.length === 0
              : pagination.nextCursor !== null))) {
          throw new Error('Invalid history continuation');
        }
        return { ...payload, pagination: { ...pagination, hasNext: pagination.hasNext === true } };
      }

      async loadHistory(page, append, { hydration = false, signal } = {}) {
        if (this.state.connection.auth !== 'ready' || signal?.aborted) return;
        const sessionVersion = this.sessionVersion;
        if (append && (page !== this.historyPage + 1 || !this.state.history.pagination?.hasNext ||
          this.historyRequest?.sessionVersion === sessionVersion)) return;
        const cursor = append ? this.state.history.pagination?.nextCursor : '';
        this.historyRequest?.abort.abort();
        const abort = new AbortController();
        const readSignal = signal ? AbortSignal.any([signal,abort.signal]) : abort.signal;
        const request = { sessionVersion, append, abort, revision:this.historyRevision };
        this.historyRequest = request;
        const isCurrent = () => this.historyRequest === request &&
          this.sessionVersion === sessionVersion && this.state.connection.auth === 'ready' &&
          !readSignal.aborted;
        this.dispatch({type:'HISTORY_LOADING'});
        try {
          // The first request opts into the stable cursor protocol. Older
          // gateways ignore it and return legacy offset pagination, which we
          // continue to support until that archive is explicitly refreshed.
          const continuation = !append || cursor ? '&cursor='+encodeURIComponent(cursor || '') : '';
          const payload = await this.request(`/api/tasks/history?page=${page}&limit=20${continuation}`, { signal:readSignal });
          if (!isCurrent()) return;
          const valid = this.validateHistoryPage(payload, cursor, page);
          this.historyPage = page;
          this.dispatch({ type: 'HISTORY', page: valid, append,
            newerAvailable: request.revision !== this.historyRevision });
        } catch (error) {
          if (!isCurrent() || error instanceof SessionChangedError) return;
          this.dispatch({type:'HISTORY_FAILED'});
          if (hydration) this.handleHydrationError('history', error);
          else this.notice('history-failed', 'warning', '历史加载失败', safeErrorMessage(error));
        } finally {
          if (this.historyRequest === request) {
            this.historyRequest = null;
            if (this.state.history.loading && this.sessionVersion === sessionVersion &&
                this.state.connection.auth === 'ready') this.dispatch({type:'HISTORY_IDLE'});
          }
        }
      }

      refreshHistoryAfterTask() {
        this.historyRevision++;
        // A background completion must not collapse a user's expanded
        // archive or replace a continuation already in flight.
        if (this.historyPage > 1 || this.historyRequest?.append) {
          this.dispatch({type:'HISTORY_DIRTY'});
          return;
        }
        return this.loadHistory(1,false);
      }

      realtimeCurrent(epoch = this.realtimeAbort) {
        return this.realtimeAbort === epoch && !epoch.signal.aborted &&
          !this.disconnectedByUser && !this.document.hidden && this.state.connection.auth === 'ready';
      }

      openSocket() {
        if (!this.realtimeCurrent()) return;
        if (!this.root.WebSocket) {
          this.startFallbackPolling();
          return;
        }
        if (this.socket && this.socket.readyState < 2) return;
        if (this.socketReconnectTimer !== null) this.root.clearTimeout(this.socketReconnectTimer);
        this.socketReconnectTimer = null;
        try {
          const protocols = websocketProtocols(this.token, {
            TextEncoder: this.root.TextEncoder,
            btoa: this.root.btoa?.bind(this.root),
          });
          const socket = new this.root.WebSocket(buildWebSocketUrl(this.location), protocols);
          this.socket = socket;
          this.subscribedTaskIds.clear();
          this.socketTaskSubscriptionLimit = null;
          const lost = (event) => {
            if (this.socket !== socket) return;
            // An oversized active-task snapshot can deterministically close
            // every reconnect when immediately resubscribed. Keep the global
            // invalidation stream and authoritative HTTP reads, but don't
            // request dedicated snapshots again in this realtime session.
            if (event?.code === 1009) this.socketSubscriptionDegraded = true;
            this.socket = null;
            if (this.socketReconnectTimer !== null) this.root.clearTimeout(this.socketReconnectTimer);
            this.socketReconnectTimer = null;
            this.retireRealtimeReads();
            this.subscribedTaskIds.clear();
            this.socketTaskSubscriptionLimit = null;
            try { if (socket.readyState < 2) socket.close(); } catch { /* socket already gone */ }
            if (!this.realtimeCurrent()) return;
            this.dispatch({ type: 'SOCKET_CLOSED', attempt: this.reconnectAttempt });
            this.scheduleReconnect();
            this.startFallbackPolling();
          };
          socket.addEventListener('open', () => {
            if (this.socket !== socket || !this.realtimeCurrent()) return;
            this.reconnectAttempt = 0;
            if (this.socketReconnectTimer !== null) this.root.clearTimeout(this.socketReconnectTimer);
            this.socketReconnectTimer = null;
            // An older fallback read is not proof of the newly opened stream.
            this.retireRealtimeReads();
            this.dispatch({ type: 'SOCKET_OPEN', at: Date.now() });
            // Wait for the application's connected frame before subscribing;
            // a server may advertise a smaller capacity than the default.
            return this.reconcileRealtime();
          });
          socket.addEventListener('message', (event) => {
            if (this.socket === socket && this.realtimeCurrent()) {
              return this.handleSocketMessage(event.data, { signal: this.realtimeAbort.signal });
            }
          });
          socket.addEventListener('close', lost);
          socket.addEventListener('error', () => {
            if (this.socket !== socket) return;
            this.dispatch({
              type: 'DIAGNOSTIC',
              code: 'socket_error',
              detail: { attempt: this.reconnectAttempt },
            });
            lost();
          });
          // An indefinitely connecting socket cannot suppress HTTP fallback.
          this.startFallbackPolling();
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
        if (!this.realtimeCurrent() || this.socketReconnectTimer !== null) return;
        const delay = reconnectDelay(this.reconnectAttempt);
        const epoch = this.realtimeAbort;
        this.reconnectAttempt += 1;
        const timer = this.root.setTimeout(() => {
          if (this.socketReconnectTimer !== timer || !this.realtimeCurrent(epoch)) return;
          this.socketReconnectTimer = null;
          this.openSocket();
        }, delay);
        this.socketReconnectTimer = timer;
      }

      // Keep a low-frequency authoritative sweep even with a healthy socket.
      // WebSockets are invalidations, not durable delivery: a lost status
      // notification or a pending terminal confirmation should self-heal.
      startFallbackPolling() {
        if (!this.realtimeCurrent() || this.pollTimer !== null || this.realtimeReconcile) return;
        const epoch = this.realtimeAbort;
        const connected = this.socket?.readyState === 1;
        const interval = connected || Date.now() - this.startedAt >= 300000 ? 15000 : 5000;
        const timer = this.root.setTimeout(() => {
          if (this.pollTimer !== timer || !this.realtimeCurrent(epoch)) return;
          this.pollTimer = null;
          return this.reconcileRealtime();
        }, interval);
        this.pollTimer = timer;
      }

      reconcileRealtime() {
        const epoch = this.realtimeAbort;
        if (!this.realtimeCurrent(epoch)) return;
        if (this.realtimeReconcile) return this.realtimeReconcile;
        const queueReadVersion = ++this.queueReadVersion;
        const reconciliation = (async () => {
          try {
            const queue = await this.request('/api/queue/status', { signal: epoch.signal });
            if (!this.realtimeCurrent(epoch) || queueReadVersion !== this.queueReadVersion) return;
            await this.reconcileQueueSnapshot(queue, { signal: epoch.signal });
          } catch (error) {
            if (!this.realtimeCurrent(epoch) || error instanceof SessionChangedError) return;
            this.handleHydrationError('queue', error);
            if (this.realtimeCurrent(epoch)) await this.readTaskDetails(this.trackedTaskIds(), { signal: epoch.signal });
          }
        })();
        this.realtimeReconcile = reconciliation;
        const finish = () => {
          if (this.realtimeReconcile !== reconciliation) return;
          this.realtimeReconcile = null;
          if (this.realtimeCurrent(epoch)) this.startFallbackPolling();
        };
        reconciliation.then(finish, finish);
        return reconciliation;
      }

      trackedTaskIds() {
        return new Set([
          ...Object.values(this.state.tasks).filter(task => State.isActiveStatus(task.status)).map(task => task.taskId),
          ...this.pendingTaskRefreshIds
        ]);
      }

      async reconcileQueueSnapshot(queue, { signal } = {}) {
        if (signal?.aborted) return;
        if (!Array.isArray(queue?.tasks)) throw new Error('Invalid queue snapshot');
        // Missing from the active queue does not mean missing from history.
        // Carry every previously active task into the detail-read union.
        const ids = this.trackedTaskIds();
        const tasks = queue.tasks.filter(task => typeof task?.taskId === 'string' && task.taskId);
        for (const task of tasks) ids.add(task.taskId);
        this.dispatch({ type: 'HYDRATE_TASKS', tasks, authoritativeActive: true, discoveryOnly: true });
        this.subscribeKnownTasks();
        await this.readTaskDetails(ids, { signal });
        if (!signal?.aborted) this.subscribeKnownTasks();
      }

      async readTaskDetails(ids, { signal } = {}) {
        const remaining = ids.values();
        const worker = async () => {
          for (const taskId of remaining) {
            if (signal?.aborted) return;
            await this.fetchTask(taskId, { signal });
          }
        };
        await Promise.all(Array.from({ length: Math.min(4, ids.size) }, worker));
      }

      subscribeKnownTasks() {
        if (!this.socket || this.socket.readyState !== 1 || this.socketTaskSubscriptionLimit === null) return;
        const tasks = Object.values(this.state.tasks);
        // Free terminal slots before considering other active tasks, even
        // when the terminal tasks appear later in insertion order.
        for (const task of tasks) {
          if (State.isTerminalStatus(task.status)) this.unsubscribeTask(task.taskId);
        }
        for (const task of tasks) {
          if (State.isActiveStatus(task.status)) this.subscribeTask(task.taskId);
        }
      }

      subscribeTask(taskId) {
        if (!taskId || !this.socket || this.socket.readyState !== 1) return;
        if (this.socketTaskSubscriptionLimit === null ||
            this.subscribedTaskIds.size >= this.socketTaskSubscriptionLimit || this.subscribedTaskIds.has(taskId)) return;
        try {
          this.socket.send(JSON.stringify({ type: 'subscribe', taskId }));
          this.subscribedTaskIds.add(taskId);
        } catch { /* retry during reconciliation */ }
      }

      unsubscribeTask(taskId) {
        if (!this.subscribedTaskIds.has(taskId) || this.socket?.readyState !== 1) return;
        try {
          this.socket.send(JSON.stringify({ type: 'unsubscribe', taskId }));
          this.subscribedTaskIds.delete(taskId);
        } catch { /* retry during reconciliation or clear on socket close */ }
      }

      async handleSocketMessage(raw, { signal = this.realtimeAbort.signal } = {}) {
        if (signal.aborted) return;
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
        if (event?.type === 'connected' && this.socket && this.socketTaskSubscriptionLimit === null) {
          const limit = event.taskSubscriptionLimit;
          this.socketTaskSubscriptionLimit = this.socketSubscriptionDegraded ? 0 :
            (Number.isInteger(limit) && limit >= 1 && limit <= 1024 ? limit : DEFAULT_TASK_SUBSCRIPTION_LIMIT);
          this.subscribeKnownTasks();
        } else if (event?.type === 'error' && event.code === 'WS_SUBSCRIPTION_LIMIT' && typeof event.taskId === 'string') {
          // The send completed locally but the server explicitly refused the
          // watch. Keep it eligible for the next authoritative reconciliation.
          this.subscribedTaskIds.delete(event.taskId);
        }
        const classified = State.classifySocketEvent(event);
        this.state = State.reduceSocketEvent(this.state, event);
        this.render();
        if (classified.taskId && (classified.kind === 'task' || classified.kind === 'refresh')) {
          await this.queueTaskRefresh(classified.taskId, signal);
        }
      }

      queueTaskRefresh(taskId, signal) {
        // A terminal event for an unseen task can disappear from the active
        // list immediately. Retain its identity until a detail read succeeds.
        this.pendingTaskRefreshIds.add(taskId);
        const existing = this.taskRefreshes.get(taskId);
        if (existing?.signal === signal) {
          existing.dirty = true;
          return existing.promise;
        }
        const refresh = { signal, dirty: true, promise: null };
        this.taskRefreshes.set(taskId, refresh);
        refresh.promise = (async () => {
          // A burst of socket hints needs at most one in-flight read per task
          // and one trailing refresh. A superseded read must not publish.
          while (refresh.dirty && !signal.aborted) {
            refresh.dirty = false;
            await this.fetchTask(taskId, { signal, isFresh: () => !refresh.dirty });
          }
        })();
        const finish = () => {
          if (this.taskRefreshes.get(taskId) === refresh) this.taskRefreshes.delete(taskId);
        };
        refresh.promise.then(finish, finish);
        return refresh.promise;
      }

      async fetchTask(taskId, { signal, isFresh = () => true } = {}) {
        if (!taskId || signal?.aborted) return null;
        const sessionVersion = this.sessionVersion;
        const latest = new AbortController();
        this.taskReads.get(taskId)?.abort();
        this.taskReads.set(taskId, latest);
        const readSignal = signal ? AbortSignal.any([signal, latest.signal]) : latest.signal;
        const isCurrent = () => !readSignal.aborted && sessionVersion === this.sessionVersion &&
          this.taskReads.get(taskId) === latest && isFresh();
        try {
          const payload = await this.request(`/api/task/${encodeURIComponent(taskId)}`, { signal: readSignal });
          if (!isCurrent()) return null;
          if (payload?.taskId !== taskId || typeof payload.status !== 'string' || !payload.status.trim()) {
            throw new Error('Invalid task detail identity or status');
          }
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
              (!payload.fromHistory ? payload?.message : null),
            ...(payload.fromHistory ? {message:undefined,displayStatus:history?.displayStatus} : {}),
            context: State.normalizeContext(payload,
              State.normalizeContext({context:draft?.context},
                State.normalizeContext({context:prior?.context},history?.context))),
          };
          const oldStatus = prior?.status;
          this.pendingTaskRefreshIds.delete(taskId);
          this.dispatch({ type: 'UPSERT_TASK', task, authoritative: true });
          const newStatus = this.state.tasks[taskId]?.status;
          if (newStatus && newStatus !== oldStatus) this.announceStatus(taskId, newStatus);
          if (State.isTerminalStatus(newStatus)) {
            this.taskDrafts.delete(taskId);
            this.unsubscribeTask(taskId);
            this.subscribeKnownTasks();
            if (!State.isTerminalStatus(oldStatus)) this.refreshHistoryAfterTask();
          } else if (State.isActiveStatus(newStatus)) {
            this.subscribeTask(taskId);
          }
          return task;
        } catch (error) {
          if (!isCurrent() || error instanceof SessionChangedError) return null;
          this.dispatch({ type: 'MARK_TASK_STALE', taskId });
          if (!(error instanceof ApiError && error.status === 404)) this.handleHydrationError('task', error);
          return null;
        } finally {
          if (this.taskReads.get(taskId) === latest) this.taskReads.delete(taskId);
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

    if (Actions && typeof Actions.installConsoleActions === 'function') {
      Actions.installConsoleActions(ConsoleController, {
        State,
        ApiError,
        SessionChangedError,
        createIdempotencyKey,
        idempotencyHeader: 'Idempotency-Key',
        interactionRequestIdKey: 'interactionRequestId',
        acknowledgeRiskKey: 'acknowledgeRisk',
        safeErrorMessage,
      });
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
