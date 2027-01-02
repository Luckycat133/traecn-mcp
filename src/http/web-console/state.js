(function attachTraecnConsoleState(root, factory) {
  'use strict';
  const previewApi = typeof module === 'object' && module.exports
    ? require('../../shared/task-preview') : root?.TraecnTaskPreview;
  const api = factory(previewApi);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TraecnConsoleState = api;
})(typeof globalThis === 'object' ? globalThis : this, function createTraecnConsoleState(Preview) {
  'use strict';

  const STATUS_ALIASES = Object.freeze({
    accepted: 'queued',
    completed: 'done',
    failed: 'error',
    running: 'executing',
    pending: 'queued',
  });
  const TERMINAL_STATUSES = new Set([
    'done',
    'error',
    'cancelled',
    'queue_timeout',
    'review_rejected',
  ]);
  const ATTENTION_STATUSES = new Set(['approval_required', 'awaiting_review']);
  const ACTIVE_STATUSES = new Set(['queued', 'executing', 'approval_required', 'awaiting_review']);
  const STATUS_PRIORITY = Object.freeze({
    approval_required: 0,
    awaiting_review: 1,
    executing: 2,
    queued: 3,
    error: 4,
    queue_timeout: 5,
    review_rejected: 6,
    cancelled: 7,
    done: 8,
    unknown: 9,
  });
  const MAX_DIAGNOSTICS = 20;
  const MAX_NOTICES = 8;
  const SENSITIVE_KEY = /authorization|token|password|secret|credential|cookie/i;

  function hasOwn(value, key) {
    return Object.prototype.hasOwnProperty.call(value || {}, key);
  }

  function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }

  function asString(value, fallback = null) {
    if (typeof value !== 'string') return fallback;
    const normalized = value.trim();
    return normalized || fallback;
  }

  function asNumber(value, fallback = null) {
    if (value === null) return null;
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return fallback;
    const normalized = Number(value);
    return Number.isFinite(normalized) ? normalized : fallback;
  }

  function displayText(...values) {
    return values.find(value => typeof value === 'string' && value.trim()) ?? null;
  }

  function toTimestamp(value, fallback = 0) {
    if (typeof value === 'number' && Number.isFinite(new Date(value).getTime())) return value;
    if (typeof value === 'string' && value) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    return fallback;
  }

  function normalizeStatus(status, fallback = 'unknown') {
    const value = asString(status, fallback);
    return hasOwn(STATUS_ALIASES, value) ? STATUS_ALIASES[value] : value;
  }

  function isTerminalStatus(status) {
    return TERMINAL_STATUSES.has(normalizeStatus(status));
  }

  function isAttentionStatus(status) {
    return ATTENTION_STATUSES.has(normalizeStatus(status));
  }

  function isActiveStatus(status) {
    return ACTIVE_STATUSES.has(normalizeStatus(status));
  }

  function isPersistencePending(task) {
    return task?.statePersistencePending === true || task?.cancelPersistencePending === true ||
      task?.acceptancePersistencePending === true || task?.submissionPending === true ||
      task?.interactionResolutionPending === true || task?.batchControlPending === true;
  }

  function normalizeOption(option) {
    if (typeof option === 'string') {
      const label = asString(option);
      return label ? { label, description: null } : null;
    }
    const value = asObject(option);
    const label = asString(value.label || value.text || value.value);
    if (!label) return null;
    return {
      label,
      description: asString(value.description || value.detail),
    };
  }

  function normalizeOptions(value) {
    if (!Array.isArray(value)) return [];
    return value.map(normalizeOption).filter(Boolean).slice(0, 40);
  }

  function normalizeContext(payload, previous = {}) {
    previous = asObject(previous);
    const value = asObject(payload);
    const explicit = asObject(value.context);
    const metadata = asObject(value.metadata);
    const soloChat = asObject(value.soloChat || metadata.soloChat);
    return {
      workspace: asString(
        explicit.workspace || value.workspace || value.projectPath || metadata.projectPath,
        previous.workspace || null
      ),
      model: asString(
        explicit.model ||
          value.currentModel ||
          metadata.currentModel ||
          value.model ||
          value.desiredModel ||
          metadata.model,
        previous.model || null
      ),
      mode: asString(explicit.mode || value.mode || metadata.mode, previous.mode || null),
      conversation: asString(
        explicit.conversation ||
          value.conversation ||
          value.conversationId ||
          soloChat.sessionId ||
          metadata.conversationId ||
          soloChat.titleIncludes ||
          soloChat.textIncludes,
        previous.conversation || null
      ),
    };
  }

  function normalizeResult(payload, previous = null) {
    const value = asObject(payload);
    const explicit = hasOwn(value, 'result') ? value.result : previous;
    if (explicit === null || explicit === undefined) return null;
    if (typeof explicit === 'string') {
      return { text: explicit, stable: null, elapsedMs: null, timedOut: false };
    }
    const prior = asObject(previous);
    const result = asObject(explicit);
    return {
      ...prior,
      ...result,
      text: hasOwn(result,'text')
        ? (typeof result.text === 'string' ? result.text : '')
        : (typeof prior.text === 'string' ? prior.text : ''),
      stable: hasOwn(result,'stable')
        ? (typeof result.stable === 'boolean' ? result.stable : null) : prior.stable ?? null,
      elapsedMs: hasOwn(result,'elapsedMs') ? asNumber(result.elapsedMs) : asNumber(prior.elapsedMs),
      timedOut: hasOwn(result,'timedOut') ? result.timedOut === true : prior.timedOut === true,
    };
  }

  // Archive display labels may be more precise than legacy stored status, but
  // they never reclassify the lifecycle state used by actions/subscriptions.
  function displayStatusFor(status, candidate) {
    if ((status === 'error' && candidate === 'queue_timeout') ||
        (status === 'cancelled' && candidate === 'review_rejected')) return candidate;
    return status;
  }

  function explicitInteractionIdentity(payload) {
    const result = asObject(payload.result);
    if (hasOwn(payload, 'interactionRequestId')) return asString(payload.interactionRequestId);
    if (hasOwn(result, 'interactionRequestId')) return asString(result.interactionRequestId);
    return undefined;
  }

  function normalizeInteraction(payload, status, previous = null) {
    if (status !== 'approval_required') return null;
    const value = asObject(payload);
    const result = asObject(value.result);
    const identity = explicitInteractionIdentity(value);
    const prior = identity !== undefined && identity !== previous?.interactionRequestId
      ? {} : asObject(previous);
    return {
      interactionRequestId: identity === undefined ? prior.interactionRequestId || null : identity,
      dialogType: asString(result.dialogType || value.dialogType, prior.dialogType || null),
      question: asString(result.question || value.question, prior.question || null),
      command: asString(result.command || value.command, prior.command || null),
      commandRisk: asString(result.commandRisk || value.commandRisk, prior.commandRisk || null),
      riskReasons: Array.isArray(result.riskReasons)
        ? result.riskReasons
            .map((item) => asString(item))
            .filter(Boolean)
            .slice(0, 20)
        : prior.riskReasons || [],
      options: normalizeOptions(result.options || value.options || prior.options),
      buttons: normalizeOptions(result.buttons || value.buttons || prior.buttons),
    };
  }

  function taskRevision(payload, previous = null) {
    const value = asObject(payload);
    const explicit = asNumber(value.revision ?? value.sequence ?? value.eventSequence);
    if (explicit !== null) return explicit;
    return toTimestamp(
      value.updatedAt || value.timestamp || value.completedAt,
      previous ? previous._revision || 0 : 0
    );
  }

  function normalizeTask(payload, previous = null, { authoritative = false } = {}) {
    const value = asObject(payload);
    const prior = asObject(previous);
    const taskId = asString(value.taskId || value.id, prior.taskId || null);
    if (!taskId) return null;

    const snapshotUpdate = hasOwn(value, 'status');
    const statePersistencePending =
      hasOwn(value, 'statePersistencePending') || snapshotUpdate
        ? value.statePersistencePending === true
        : prior.statePersistencePending === true;
    const cancelPersistencePending =
      hasOwn(value, 'cancelPersistencePending') || snapshotUpdate
        ? value.cancelPersistencePending === true
        : prior.cancelPersistencePending === true;
    const acceptancePersistencePending =
      hasOwn(value, 'acceptancePersistencePending') || snapshotUpdate
        ? value.acceptancePersistencePending === true : prior.acceptancePersistencePending === true;
    const submissionPending =
      hasOwn(value, 'submissionPending') || snapshotUpdate
        ? value.submissionPending === true : prior.submissionPending === true;
    const interactionResolutionPending =
      hasOwn(value, 'interactionResolutionPending') || snapshotUpdate
        ? value.interactionResolutionPending === true : prior.interactionResolutionPending === true;
    const interactionRecoveryRequired = interactionResolutionPending &&
      (hasOwn(value, 'interactionRecoveryRequired') || snapshotUpdate
        ? value.interactionRecoveryRequired === true : prior.interactionRecoveryRequired === true);
    const batchControlPending = hasOwn(value,'batchControlPending') || snapshotUpdate
      ? value.batchControlPending === true : prior.batchControlPending === true;
    const pending = statePersistencePending || cancelPersistencePending || acceptancePersistencePending || submissionPending || interactionResolutionPending || batchControlPending;
    let status = normalizeStatus(value.status, prior.status || 'unknown');
    if (pending && isTerminalStatus(status)) {
      status = isActiveStatus(prior.status) ? prior.status : 'executing';
    }
    const revision = taskRevision(value, prior);
    if (!authoritative && prior.taskId && revision && prior._revision && revision < prior._revision) return previous;
    if (prior.taskId && isTerminalStatus(prior.status) && !isTerminalStatus(status))
      return previous;

    const createdAt = hasOwn(value, 'createdAt')
      ? value.createdAt
      : prior.createdAt ?? value.timestamp ?? null;
    const createdAtMs = hasOwn(value,'createdAtMs')
      ? toTimestamp(asNumber(value.createdAtMs), toTimestamp(createdAt,null))
      : hasOwn(value,'createdAt') || !previous
        ? toTimestamp(createdAt,null) : prior.createdAtMs ?? toTimestamp(createdAt,null);
    const identity = explicitInteractionIdentity(value);
    const priorIdentity = prior.interactionRequestId || prior.interaction?.interactionRequestId || null;
    const interactionRequestId = pending || !isAttentionStatus(status) ? null
      : identity !== undefined ? identity
        : authoritative || status !== prior.status ? null : priorIdentity;
    const identityChanged = interactionRequestId !== priorIdentity;
    const resetResult = authoritative || identityChanged || (snapshotUpdate && status !== prior.status);
    const result = pending ? null : normalizeResult(value, resetResult ? null : prior.result || null);
    const message = displayText(value.task, value.message, value.title, value.summary, prior.message);
    const error = pending ? null : hasOwn(value, 'error')
      ? displayText(value.error, asObject(value.error).message)
      : resetResult ? null : prior.error || null;

    return {
      ...prior,
      taskId,
      status,
      displayStatus: displayStatusFor(status, value.displayStatus ?? prior.displayStatus ?? prior.status),
      fromHistory: value.fromHistory === true || (!snapshotUpdate && prior.fromHistory === true),
      message,
      createdAt,
      createdAtMs,
      completedAt: hasOwn(value, 'completedAt') ? value.completedAt : prior.completedAt ?? null,
      elapsed: hasOwn(value,'elapsed') ? asNumber(value.elapsed)
        : hasOwn(value,'elapsedMs') ? asNumber(value.elapsedMs) : prior.elapsed ?? null,
      progress: hasOwn(value,'progress') ? asNumber(value.progress) : prior.progress ?? null,
      result,
      error,
      statePersistencePending,
      cancelPersistencePending,
      acceptancePersistencePending,
      submissionPending,
      interactionResolutionPending,
      interactionRecoveryRequired,
      batchControlPending,
      interactionRequestId,
      reviewRequired: value.reviewRequired === true || status === 'awaiting_review',
      context: normalizeContext(value, prior.context),
      interaction: pending ? null : normalizeInteraction({ ...value, interactionRequestId }, status, authoritative || identityChanged ? null : prior.interaction),
      queueDetails: hasOwn(value, 'queueDetails')
        ? asObject(value.queueDetails)
        : prior.queueDetails || null,
      stale: value.stale === true,
      _revision: Math.max(revision, prior._revision || 0),
    };
  }

  function normalizeHistoryItem(payload) {
    const task = normalizeTask(payload);
    if (!task) return null;
    return {
      ...task,
      fromHistory: true,
      hasResult: hasOwn(payload,'hasResult') ? payload.hasResult === true : Boolean(task.result),
      stepCount: asNumber(payload.stepCount, 0) ?? 0,
      sessionId: asString(payload.sessionId),
    };
  }

  function createInitialState() {
    return {
      connection: {
        auth: 'unknown',
        socket: 'closed',
        stale: true,
        lastSuccessAt: null,
        reconnectAttempt: 0,
      },
      runtime: null,
      context: {
        workspace: null,
        model: null,
        mode: null,
        conversation: null,
      },
      tasks: {},
      history: {
        items: [],
        pagination: null,
        loaded: false,
        loading: false,
        failed: false,
        newerAvailable: false,
      },
      ui: {
        notices: [],
        diagnostics: [],
      },
    };
  }

  function withTask(state, payload, options = {}) {
    const taskId = asString(asObject(payload).taskId || asObject(payload).id);
    if (!taskId) return state;
    const previous = state.tasks[taskId] || null;
    const task = normalizeTask(payload, previous, options);
    if (!task || task === previous) return state;
    return {
      ...state,
      tasks: {
        ...state.tasks,
        [taskId]: task,
      },
    };
  }

  function sanitizeDiagnostic(value, depth = 0) {
    if (depth > 3) return '[TRUNCATED]';
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return Preview.previewText(value, 500);
    if (typeof value !== 'object') return value;
    if (Array.isArray(value))
      return value.slice(0, 20).map((item) => sanitizeDiagnostic(item, depth + 1));
    const output = {};
    for (const [key, item] of Object.entries(value).slice(0, 30)) {
      output[key] = SENSITIVE_KEY.test(key) ? '[REDACTED]' : sanitizeDiagnostic(item, depth + 1);
    }
    return output;
  }

  function reduceState(currentState, action) {
    const state = currentState || createInitialState();
    const input = asObject(action);
    switch (input.type) {
      case 'CONNECTION':
        return {
          ...state,
          connection: {
            ...state.connection,
            ...asObject(input.connection),
          },
        };
      case 'SOCKET_OPEN':
        return {
          ...state,
          connection: {
            ...state.connection,
            socket: 'open',
            stale: false,
            reconnectAttempt: 0,
            lastSuccessAt: input.at || state.connection.lastSuccessAt,
          },
        };
      case 'SOCKET_CLOSED':
        return {
          ...state,
          connection: {
            ...state.connection,
            socket: 'closed',
            stale: true,
            reconnectAttempt: asNumber(input.attempt, state.connection.reconnectAttempt),
          },
          tasks: Object.fromEntries(
            Object.entries(state.tasks).map(([taskId, task]) => [
              taskId,
              isActiveStatus(task.status) ? { ...task, stale: true } : task,
            ])
          ),
        };
      case 'RUNTIME':
        return { ...state, runtime: asObject(input.runtime) };
      case 'CONTEXT':
        return {
          ...state,
          context: {
            ...state.context,
            ...asObject(input.context),
          },
        };
      case 'UPSERT_TASK':
        return withTask(state, input.task, { authoritative: input.authoritative === true });
      case 'MARK_TASK_STALE': {
        const task = state.tasks[input.taskId];
        if (!task || isTerminalStatus(task.status) || task.stale) return state;
        return { ...state, tasks: { ...state.tasks, [task.taskId]: { ...task, stale: true } } };
      }
      case 'HYDRATE_TASKS': {
        let next = state;
        const seen = new Set();
        for (const payload of Array.isArray(input.tasks) ? input.tasks : []) {
          const taskId = asString(asObject(payload).taskId || asObject(payload).id);
          if (taskId) seen.add(taskId);
          // A queue list is discovery, not a complete status/interaction read.
          // Existing detailed snapshots must not be overwritten by an older
          // list response or lose pending flags while a detail read is underway.
          if (input.discoveryOnly && next.tasks[taskId]) continue;
          next = withTask(next, { ...asObject(payload), stale: input.discoveryOnly === true });
        }
        if (input.authoritativeActive === true) {
          const tasks = { ...next.tasks };
          for (const [taskId, task] of Object.entries(tasks)) {
            if (isActiveStatus(task.status) && !seen.has(taskId)) {
              tasks[taskId] = { ...task, stale: true };
            }
          }
          next = { ...next, tasks };
        }
        return next;
      }
      case 'REMOVE_TASK': {
        const taskId = asString(input.taskId);
        if (!taskId || !state.tasks[taskId]) return state;
        const tasks = { ...state.tasks };
        delete tasks[taskId];
        return { ...state, tasks };
      }
      case 'HISTORY_LOADING':
        return { ...state, history: { ...state.history, loading: true, failed: false } };
      case 'HISTORY_IDLE':
        return { ...state, history: { ...state.history, loading: false } };
      case 'HISTORY_FAILED':
        return { ...state, history: { ...state.history, loading: false, failed: true } };
      case 'HISTORY_DIRTY':
        return { ...state, history: { ...state.history, newerAvailable: true } };
      case 'HISTORY': {
        const page = asObject(input.page);
        const incoming = (Array.isArray(page.tasks) ? page.tasks : [])
          .map(normalizeHistoryItem)
          .filter(Boolean);
        const items = Array.from(new Map([
          ...(input.append === true ? state.history.items : []), ...incoming,
        ].map(item => [item.taskId,item])).values());
        return {
          ...state,
          history: {
            items,
            pagination: asObject(page.pagination),
            loaded: true,
            loading: false,
            failed: false,
            newerAvailable: input.newerAvailable === true || (input.append === true && state.history.newerAvailable),
          },
        };
      }
      case 'NOTICE': {
        const notice = {
          id: asString(input.notice?.id, `notice-${Date.now()}`),
          tone: asString(input.notice?.tone, 'neutral'),
          title: asString(input.notice?.title, 'Notice'),
          message: asString(input.notice?.message, '') || '',
        };
        return {
          ...state,
          ui: {
            ...state.ui,
            notices: [notice, ...state.ui.notices.filter((item) => item.id !== notice.id)].slice(
              0,
              MAX_NOTICES
            ),
          },
        };
      }
      case 'DISMISS_NOTICE':
        return {
          ...state,
          ui: {
            ...state.ui,
            notices: state.ui.notices.filter((item) => item.id !== input.id),
          },
        };
      case 'DIAGNOSTIC': {
        const entry = {
          at: input.at || Date.now(),
          code: asString(input.code, 'client_event'),
          detail: sanitizeDiagnostic(input.detail),
        };
        return {
          ...state,
          ui: {
            ...state.ui,
            diagnostics: [entry, ...state.ui.diagnostics].slice(0, MAX_DIAGNOSTICS),
          },
        };
      }
      case 'LOCK_PROTECTED':
        return {
          ...state,
          connection: {
            ...state.connection,
            auth: 'locked',
            socket: 'closed',
            stale: true,
          },
          runtime: null,
          context: createInitialState().context,
          history: createInitialState().history,
          tasks: Object.fromEntries(
            Object.entries(state.tasks).map(([taskId, task]) => [taskId, { ...task, stale: true }])
          ),
        };
      default:
        return state;
    }
  }

  function classifySocketEvent(event) {
    const value = asObject(event);
    const nested = value.type === 'event' ? asObject(value.data) : value;
    const eventType = value.type === 'event' ? asString(value.eventType) : asString(value.type);
    const taskId = asString(nested.taskId || value.taskId);

    if (eventType === 'connected') return { kind: 'connected', taskId: null, payload: null };
    if (eventType === 'subscribed' && value.status === 'not_found') {
      return { kind: 'refresh', taskId, payload: { taskId } };
    }
    if (eventType === 'subscribed' || eventType === 'unsubscribed' || eventType === 'pong') {
      return { kind: 'control', taskId, payload: null };
    }
    if (eventType === 'taskUpdate') {
      return { kind: 'task', taskId, payload: { ...value, taskId } };
    }
    if (
      eventType === 'taskStatusChanged' ||
      eventType === 'approvalRequired' ||
      eventType === 'task_completed' ||
      eventType === 'task_failed' ||
      eventType === 'task.completed' ||
      eventType === 'task.error' ||
      eventType === 'task.cancelled' ||
      eventType === 'task.queue_timeout' ||
      eventType === 'task.review_rejected' ||
      eventType === 'task.review_required' ||
      eventType === 'task.approval_required' ||
      eventType === 'task_cancelled' ||
      eventType === 'review_required'
    ) {
      return {
        kind: 'refresh',
        taskId,
        payload: { ...nested, ...value, taskId, timestamp: value.timestamp },
      };
    }
    if (eventType === 'aiResponse') {
      return { kind: 'refresh', taskId, payload: { ...value, taskId } };
    }
    return { kind: 'unknown', taskId, payload: sanitizeDiagnostic(value) };
  }

  function reduceSocketEvent(state, event) {
    const classified = classifySocketEvent(event);
    if (classified.kind === 'connected') {
      return reduceState(state, { type: 'SOCKET_OPEN', at: Date.now() });
    }
    if (classified.kind === 'task' || classified.kind === 'refresh') {
      return reduceState(state, { type: 'MARK_TASK_STALE', taskId: classified.taskId });
    }
    if (classified.kind === 'unknown') {
      return reduceState(state, {
        type: 'DIAGNOSTIC',
        code: 'unknown_socket_event',
        detail: classified.payload,
      });
    }
    return state;
  }

  function withHistoryDisplay(task, history) {
    if (!task) return history || null;
    if (!history) return task;
    return {
      ...task,
      message: displayText(task.message, history.message),
      context: normalizeContext({context:task.context},history.context),
      displayStatus: displayStatusFor(task.status, task.fromHistory && task.displayStatus === task.status
        ? history.displayStatus : task.displayStatus),
    };
  }

  function historyDisplayTask(state, taskId) {
    return withHistoryDisplay(state.tasks[taskId], state.history.items.find(item => item.taskId === taskId));
  }

  function sortedTasks(state) {
    const current = asObject(state?.tasks);
    const history = new Map((state?.history?.items || []).map(item=>[item.taskId,item]));
    const historyRank = new Map(Array.from(history.keys(), (id,index)=>[id,index]));
    // Archive summaries do not become a second copy in the live task map.
    // A live record always owns lifecycle state, even if a history row lags.
    const tasks = Object.values(current).map(task=>withHistoryDisplay(task,history.get(task.taskId)));
    for (const item of history.values()) {
      if (!hasOwn(current,item.taskId) && isTerminalStatus(item.status) && !isPersistencePending(item)) tasks.push(item);
    }
    return tasks.sort((left, right) => {
      const priority = (STATUS_PRIORITY[left.status] ?? 99) - (STATUS_PRIORITY[right.status] ?? 99);
      if (priority !== 0) return priority;
      const time = isTerminalStatus(left.status)
        ? (right.createdAtMs ?? -Infinity) - (left.createdAtMs ?? -Infinity)
        : (left.createdAtMs ?? Infinity) - (right.createdAtMs ?? Infinity);
      if (time) return time;
      if (historyRank.has(left.taskId) || historyRank.has(right.taskId)) {
        return (historyRank.get(left.taskId) ?? Infinity)-(historyRank.get(right.taskId) ?? Infinity);
      }
      return left.taskId < right.taskId ? -1 : left.taskId > right.taskId ? 1 : 0;
    });
  }

  function selectTaskGroups(state) {
    const attention = [], active = [], terminal = [];
    for (const task of sortedTasks(state)) {
      if (isTerminalStatus(task.status)) terminal.push(task);
      else if (isAttentionStatus(task.status) && !isPersistencePending(task)) attention.push(task);
      else if (isActiveStatus(task.status)) active.push(task);
    }
    return {attention, active, terminal};
  }

  function selectAttentionTasks(state) { return selectTaskGroups(state).attention; }
  function selectActiveTasks(state) { return selectTaskGroups(state).active; }
  function selectTerminalTasks(state) { return selectTaskGroups(state).terminal; }

  return {
    ACTIVE_STATUSES,
    ATTENTION_STATUSES,
    MAX_DIAGNOSTICS,
    MAX_NOTICES,
    STATUS_ALIASES,
    TERMINAL_STATUSES,
    classifySocketEvent,
    createInitialState,
    displayStatusFor,
    historyDisplayTask,
    isActiveStatus,
    isAttentionStatus,
    isPersistencePending,
    isTerminalStatus,
    normalizeContext,
    normalizeHistoryItem,
    normalizeStatus,
    normalizeTask,
    reduceSocketEvent,
    reduceState,
    sanitizeDiagnostic,
    selectActiveTasks,
    selectAttentionTasks,
    selectTerminalTasks,
    selectTaskGroups,
    sortedTasks,
  };
});
