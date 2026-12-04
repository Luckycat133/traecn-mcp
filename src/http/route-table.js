'use strict';

/**
 * Route Table — single source of truth for URL -> handler mapping and
 * direct handler function resolution.
 */

const statusHandlers = require('./handlers/status');
const tasksHandlers = require('./handlers/tasks');
const delegateHandlers = require('./handlers/delegate');
const taskEventHandlers = require('./handlers/task-events');
const unifiedAgentHandlers = require('./handlers/unified-agent');
const batchHandlers = require('./handlers/batch');
const sessionsHandlers = require('./handlers/sessions');
const soloChatHandlers = require('./handlers/solo-chat');
const traeControlHandlers = require('./handlers/trae-control');
const queueHandlers = require('./handlers/queue');
const projectHandlers = require('./handlers/project');
const taskActionsHandlers = require('./handlers/task-actions');
const settingsHandlers = require('./handlers/settings');
const dialogHandlers = require('./handlers/dialog');
const preflightHandlers = require('./handlers/preflight');
const configHandlers = require('./handlers/config');
const driverDispatchHandlers = require('./handlers/driver-dispatch');
const surfaceHandlers = require('./handlers/surface');

const handlerModules = [
  statusHandlers,
  tasksHandlers,
  delegateHandlers,
  taskEventHandlers,
  unifiedAgentHandlers,
  batchHandlers,
  sessionsHandlers,
  soloChatHandlers,
  traeControlHandlers,
  queueHandlers,
  projectHandlers,
  taskActionsHandlers,
  settingsHandlers,
  dialogHandlers,
  preflightHandlers,
  configHandlers,
  driverDispatchHandlers,
  surfaceHandlers,
];

const DIRECT_HANDLERS = Object.freeze({
  _handleStatus: statusHandlers.handleStatus,
  _handleCapabilities: statusHandlers.handleCapabilities,
  _handleReadiness: statusHandlers.handleReadiness,
  _handleMetrics: statusHandlers.handleMetrics,
  _handleMetricsJson: statusHandlers.handleMetricsJson,
  _handleTasksHistory: tasksHandlers.handleTasksHistory,
  _handleTasksHistoryClear: tasksHandlers.handleTasksHistoryClear,
  _handleTaskReplay: tasksHandlers.handleTaskReplay,
  _handleGetTask: tasksHandlers.handleGetTask,
  _handleDelegateAsync: delegateHandlers.handleDelegateAsync,
  _handleListTaskEvents: taskEventHandlers.handleListTaskEvents,
  _handleAckTaskEvent: taskEventHandlers.handleAckTaskEvent,
  _handleUnifiedSubmit: unifiedAgentHandlers.handleSubmit,
  _handleListModels: unifiedAgentHandlers.handleListModels,
  _handleListConversations: unifiedAgentHandlers.handleListConversations,
  _handleManageConversation: unifiedAgentHandlers.handleManageConversation,
  _handleResolveInteraction: unifiedAgentHandlers.handleResolveInteraction,
  _handleBatchSubmit: batchHandlers.handleBatchSubmit,
  _handleBatchStatus: batchHandlers.handleBatchStatus,
  _handleBatchCancel: batchHandlers.handleBatchCancel,
  _handleCreateSession: sessionsHandlers.handleCreateSession,
  _handleListSessions: sessionsHandlers.handleListSessions,
  _handleGetSession: sessionsHandlers.handleGetSession,
  _handleDelegate: sessionsHandlers.handleDelegate,
  _handleNewChat: soloChatHandlers.handleNewChat,
  _handleListSoloChats: soloChatHandlers.handleListSoloChats,
  _handleSwitchSoloChat: soloChatHandlers.handleSwitchSoloChat,
  _handleSubmitSoloChatTask: soloChatHandlers.handleSubmitSoloChatTask,
  _handleDeleteSoloChats: soloChatHandlers.handleDeleteSoloChats,
  _handleCleanupForeignQueue: soloChatHandlers.handleCleanupForeignQueue,
  _handleStopGeneration: traeControlHandlers.handleStopGeneration,
  _handleRestartTraeDebug: traeControlHandlers.handleRestartTraeDebug,
  _handleReviewGateStatus: traeControlHandlers.handleReviewGateStatus,
  _handleReviewGateResolve: traeControlHandlers.handleReviewGateResolve,
  _handleDetectMode: traeControlHandlers.handleDetectMode,
  _handleSwitchMode: traeControlHandlers.handleSwitchMode,
  _handleSwitchModel: traeControlHandlers.handleSwitchModel,
  _handleQueueStatus: queueHandlers.handleQueueStatus,
  _handleQueueStatusList: queueHandlers.handleQueueStatusList,
  _handleWorkspaceContext: projectHandlers.handleWorkspaceContext,
  _handleOpenProject: projectHandlers.handleOpenProject,
  _handleUpdateSelf: projectHandlers.handleUpdateSelf,
  _handleTaskStatus: taskActionsHandlers.handleTaskStatus,
  _handleTaskReview: taskActionsHandlers.handleTaskReview,
  _handleTaskCancel: taskActionsHandlers.handleTaskCancel,
  _handleTaskInteraction: taskActionsHandlers.handleTaskInteraction,
  _handleAdoptCurrentTask: taskActionsHandlers.handleAdoptCurrentTask,
  _handleSettingsListSections: settingsHandlers.handleSettingsListSections,
  _handleSettingsListOptions: settingsHandlers.handleSettingsListOptions,
  _handleSettingsReadAll: settingsHandlers.handleSettingsReadAll,
  _handleSettingsRead: settingsHandlers.handleSettingsRead,
  _handleSettingsSet: settingsHandlers.handleSettingsSet,
  _handleSettingsSwitchTab: settingsHandlers.handleSettingsSwitchTab,
  _handleSettingsBackToChat: settingsHandlers.handleSettingsBackToChat,
  _handleDialogApprove: dialogHandlers.handleDialogApprove,
  _handleDialogDismiss: dialogHandlers.handleDialogDismiss,
  _handleDialogStatus: dialogHandlers.handleDialogStatus,
  _handleConfirmPlan: preflightHandlers.handleConfirmPlan,
  _handlePreflight: preflightHandlers.handlePreflight,
  _handleDebugAutomation: preflightHandlers.handleDebugAutomation,
  _handleGetConfig: configHandlers.handleGetConfig,
  _handleGetConfigSchema: configHandlers.handleGetConfigSchema,
  _handleUpdateConfig: configHandlers.handleUpdateConfig,
  _handleResetConfig: configHandlers.handleResetConfig,
  _handleConfigDiff: configHandlers.handleConfigDiff,
  _handleRoot: surfaceHandlers.handleRoot,
  _handleWebConsoleAsset: surfaceHandlers.handleWebConsoleAsset,
  _handleOpenApiSpec: surfaceHandlers.handleOpenApiSpec,
  _handleCheckIn: surfaceHandlers.handleCheckIn,
});

const ROUTES = handlerModules.flatMap((mod) => mod.ROUTES || []);

function compilePath(pattern) {
  const segments = pattern.split('/').filter(Boolean);
  const paramNames = [];
  const parts = segments.map((seg) => {
    if (seg.startsWith(':')) {
      paramNames.push(seg.slice(1));
      return '([^/]+)';
    }
    return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  const re = new RegExp('^/' + parts.join('/') + '/?$');
  return { re, paramNames };
}

const COMPILED_ROUTES = ROUTES.map((route) => ({
  ...route,
  ...compilePath(route.path),
}));

function matchRoute(method, pathname) {
  if (!method || !pathname) return null;
  let exactPathname;
  try {
    exactPathname = decodeURI(pathname);
  } catch {
    exactPathname = pathname;
  }

  for (const route of COMPILED_ROUTES) {
    if (route.method !== method) continue;
    if (route.path === exactPathname) {
      return { route, params: {} };
    }
  }

  for (const route of COMPILED_ROUTES) {
    if (route.method !== method) continue;
    const m = pathname.match(route.re);
    if (!m) continue;
    const params = {};
    try {
      route.paramNames.forEach((name, idx) => {
        params[name] = decodeURIComponent(m[idx + 1]);
      });
    } catch {
      return null;
    }
    return { route, params };
  }

  return null;
}

function resolveHandler(gateway, handlerName) {
  if (!handlerName) return null;
  if (handlerName.startsWith('_handleDriverAction:')) {
    const driverName = handlerName.slice('_handleDriverAction:'.length);
    const fn = gateway?._handleDriverAction;
    if (typeof fn === 'function') {
      return (req, res) => fn.call(gateway, req, res, driverName);
    }
    if (gateway?._useRouteTableHandlers) {
      return (req, res) =>
        driverDispatchHandlers.handleDriverAction(req, res, gateway, driverName);
    }
    return null;
  }
  if (typeof gateway?.[handlerName] === 'function') {
    return gateway[handlerName].bind(gateway);
  }
  if (gateway?._useRouteTableHandlers && typeof DIRECT_HANDLERS[handlerName] === 'function') {
    const directFn = DIRECT_HANDLERS[handlerName];
    return (req, res, ...params) => directFn(req, res, gateway, ...params);
  }
  return null;
}

module.exports = {
  ROUTES,
  COMPILED_ROUTES,
  DIRECT_HANDLERS,
  matchRoute,
  resolveHandler,
  compilePath,
};
