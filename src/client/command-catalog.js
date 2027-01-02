'use strict';

const { freezeCatalog } = require('../shared/catalog-snapshot');

const COMMANDS = Object.freeze({
  CAPABILITIES: 'capabilities',
  PREFLIGHT: 'preflight',
  CONFIRM_PLAN: 'confirm_plan',
  RESTART_TRAE_DEBUG: 'restart_trae_debug',
  STATUS: 'status',
  READINESS: 'readiness',
  NEW_CHAT: 'new_chat',
  LIST_SOLO_CHATS: 'list_solo_chats',
  SWITCH_SOLO_CHAT: 'switch_solo_chat',
  CLEANUP_FOREIGN_SOLO_QUEUE: 'cleanup_foreign_solo_queue',
  CLEANUP_QUEUE_WATCH_STATUS: 'cleanup_queue_watch_status',
  SUBMIT_SOLO_CHAT_TASK: 'submit_solo_chat_task',
  DELEGATE: 'delegate',
  DELEGATE_ASYNC: 'delegate_async',
  TASK_STATUS: 'task_status',
  WAIT_TASK: 'wait_task',
  TASK_REVIEW: 'review_task',
  ADOPT_CURRENT_TASK: 'adopt_current_task',
  CANCEL_TASK: 'cancel_task',
  STOP_GENERATION: 'stop_generation',
  REVIEW_GATE_STATUS: 'review_gate_status',
  RESOLVE_REVIEW_GATE: 'resolve_review_gate',
  SWITCH_MODE: 'switch_mode',
  SWITCH_MODEL: 'switch_model',
  QUEUE_STATUS: 'queue_status',
  OPEN_PROJECT: 'open_project',
  SETTINGS_READ: 'settings_read',
  SETTINGS_READ_ALL: 'settings_read_all',
  SETTINGS_SET: 'settings_set',
  SETTINGS_NAVIGATE: 'settings_navigate',
  SETTINGS_BACK: 'settings_back',
  DIALOG_STATUS: 'dialog_status',
  APPROVE_DIALOG: 'approve_dialog',
  DISMISS_DIALOG: 'dismiss_dialog',
  BATCH_SUBMIT: 'batch_submit',
  BATCH_STATUS: 'batch_status',
  BATCH_CANCEL: 'batch_cancel',
  LONG_QUEUE_PROOF_START: 'long_queue_proof_start',
  LONG_QUEUE_PROOF_STATUS: 'long_queue_proof_status',
  LONG_QUEUE_PROOF_CANCEL: 'long_queue_proof_cancel',
  REVIEW_CODE: 'review_code',
  VIBE_WORKFLOW: 'vibe_workflow',
  // v0.4.0 — new driver-level commands. Each takes an `action` param that
  // routes to a specific method on the corresponding driver.
  EDITOR: 'editor',
  FILE: 'file',
  TERMINAL: 'terminal',
  GIT: 'git',
  SEARCH: 'search',
  DIAGNOSTICS: 'diagnostics',
  SNAPSHOT: 'snapshot',
  EXTENSION: 'extension',
  COMMAND: 'command'
});

const SOLO_TARGET_OPTIONAL_PARAMS = Object.freeze([
  'projectPath',
  'chatId',
  'soloChat',
  'soloChatIndex',
  'soloChatTitleIncludes',
  'soloChatTextIncludes',
  'newChat',
  'includeProcessText',
  'reviewRequired',
  'autoContinue',
  'followupTasks',
  'completionChecks',
  'autoApproveDialog',
  'notifyUrl',
  'fallbackModels',
  'autoModelFallback',
  'modelProbeIntervalMs',
  'maxQueueWaitMs',
  'queueMaxWaitMs'
]);

const DELEGATE_OPTIONAL_PARAMS = Object.freeze([
  'projectPath',
  'sessionId',
  'allowAutoStart',
  'includeProcessText',
  'waitForQueue',
  'background',
  'autoApproveDialog',
  'fallbackModels',
  'autoModelFallback',
  'modelProbeIntervalMs'
]);

const COMMAND_DEFINITIONS = freezeCatalog([
  {
    command: COMMANDS.CAPABILITIES,
    summary: '返回面向 agent 的紧凑能力目录，用于低 token 发现 HTTP、MCP、命令和 TraeCN 控制范围',
    required: [],
    optional: []
  },
  {
    command: COMMANDS.PREFLIGHT,
    summary: '一次性返回状态、就绪度、队列、弹窗和可选命令确认计划，减少 agent 的预检 token 与往返',
    required: [],
    optional: ['command', 'params', 'forceConfirm']
  },
  {
    command: COMMANDS.CONFIRM_PLAN,
    summary: '为即将执行的命令生成副作用、风险等级、确认要求和预检步骤，不执行实际操作',
    required: ['command'],
    optional: ['params', 'forceConfirm']
  },
  {
    command: COMMANDS.RESTART_TRAE_DEBUG,
    summary: '在明确确认后关闭 Trae CN，并用已登录 existing profile 和 CDP 调试端口重新启动',
    required: [],
    optional: ['confirmationPhrase', 'confirmationId', 'projectPath', 'quitTimeoutMs', 'pollMs', 'cdpWaitMs', 'profileMode']
  },
  {
    command: COMMANDS.STATUS,
    summary: '检查 TraeCN MCP 网关和 TraeCN 自动化状态',
    required: [],
    optional: ['allowAutoStart']
  },
  {
    command: COMMANDS.READINESS,
    summary: '检查 TraeCN 输入框、发送按钮、响应区域等关键 UI 就绪状态',
    required: [],
    optional: []
  },
  {
    command: COMMANDS.NEW_CHAT,
    summary: '在 TraeCN 中创建并切换到一个新对话',
    required: [],
    optional: ['allowAutoStart']
  },
  {
    command: COMMANDS.LIST_SOLO_CHATS,
    summary: '列出 Solo 模式侧边栏中的真实 TraeCN 对话/任务项',
    required: [],
    optional: []
  },
  {
    command: COMMANDS.SWITCH_SOLO_CHAT,
    summary: '在 Solo 模式下按 index、标题片段或文本片段切换到指定真实对话',
    required: [],
    optional: ['index', 'titleIncludes', 'textIncludes']
  },
  {
    command: COMMANDS.CLEANUP_FOREIGN_SOLO_QUEUE,
    summary: '查找并可选删除误发的排队探测 Solo 对话；执行删除前会先停止仍在 running 的探测项',
    required: [],
    optional: ['dryRun', 'execute', 'maxPasses', 'settleMs']
  },
  {
    command: COMMANDS.CLEANUP_QUEUE_WATCH_STATUS,
    summary: '只读检查本地排队探针对话 cleanup watcher 的 lock、PID 与 stale 状态，不访问 TraeCN',
    required: [],
    optional: ['lockFile']
  },
  {
    command: COMMANDS.SUBMIT_SOLO_CHAT_TASK,
    summary: '提交任务到一个真实 Solo 对话并立即返回 taskId；后台会切回该对话收集排队后的结果。projectPath 仅作为网关工作区校验，不会注入模型提示词',
    required: ['task'],
    optional: SOLO_TARGET_OPTIONAL_PARAMS
  },
  {
    command: COMMANDS.DELEGATE,
    summary: '向 TraeCN 发送任务并等待最终响应',
    required: ['task'],
    optional: DELEGATE_OPTIONAL_PARAMS
  },
  {
    command: COMMANDS.DELEGATE_ASYNC,
    summary: '向 TraeCN 提交异步任务，返回 taskId 或直接返回结果',
    required: ['task'],
    optional: ['sessionId', 'forceBackground', ...SOLO_TARGET_OPTIONAL_PARAMS]
  },
  {
    command: COMMANDS.TASK_STATUS,
    summary: '查询异步任务状态',
    required: ['taskId'],
    optional: []
  },
  {
    command: COMMANDS.WAIT_TASK,
    summary: '在本地等待异步任务直到终态或需要代码决策的停点，适合长队列期间释放 agent 上下文',
    required: ['taskId'],
    optional: ['pollMs', 'timeoutMs', 'autoApproveDialog']
  },
  {
    command: COMMANDS.TASK_REVIEW,
    summary: '批准、继续或拒绝处于 awaiting_review 的网关任务检查点；与 Trae 内部 keep/revert review gate 不同',
    required: ['taskId', 'decision'],
    optional: ['notes']
  },
  {
    command: COMMANDS.ADOPT_CURRENT_TASK,
    summary: '接管 TraeCN 当前已经提交但本地丢失追踪的排队/生成请求，只等待并收集现有结果，不重新发送任务',
    required: [],
    optional: ['task', 'reviewRequired', 'followupTasks', 'chatId', 'includeProcessText', 'autoApproveDialog', 'notifyUrl', 'fallbackModels', 'autoModelFallback', 'modelProbeIntervalMs', 'submittedAt', 'force']
  },
  {
    command: COMMANDS.CANCEL_TASK,
    summary: '取消仍在排队的异步任务',
    required: ['taskId'],
    optional: []
  },
  {
    command: COMMANDS.STOP_GENERATION,
    summary: '仅停止指定且当前激活的 Solo 对话生成；可能影响非网关任务并写入安全审计日志',
    required: ['conversationId', 'acknowledgeUntrackedWork', 'reason'],
    optional: []
  },
  {
    command: COMMANDS.REVIEW_GATE_STATUS,
    summary: '检查 TraeCN 是否停在内部任务审查闸口（全部保留/全部撤销）',
    required: [],
    optional: []
  },
  {
    command: COMMANDS.RESOLVE_REVIEW_GATE,
    summary: '处理 TraeCN 内部任务审查闸口，可全部保留或全部撤销以恢复自动化流程',
    required: [],
    optional: ['action']
  },
  {
    command: COMMANDS.SWITCH_MODE,
    summary: '切换 TraeCN SOLO/IDE 模式',
    required: ['mode'],
    optional: ['allowAutoStart']
  },
  {
    command: COMMANDS.SWITCH_MODEL,
    summary: '切换 TraeCN 当前模型',
    required: ['model'],
    optional: ['waitForQueue']
  },
  {
    command: COMMANDS.QUEUE_STATUS,
    summary: '检查当前模型是否排队或忙碌',
    required: [],
    optional: []
  },
  {
    command: COMMANDS.OPEN_PROJECT,
    summary: '让 TraeCN 打开指定本地项目路径；默认复用并核验现有窗口，可选择新建窗口',
    required: ['projectPath'],
    optional: ['newInstance']
  },
  {
    command: COMMANDS.SETTINGS_READ,
    summary: '读取设置页当前或指定分区内容',
    required: [],
    optional: ['section']
  },
  {
    command: COMMANDS.SETTINGS_READ_ALL,
    summary: '读取所有设置分区快照',
    required: [],
    optional: []
  },
  {
    command: COMMANDS.SETTINGS_SET,
    summary: '按设置项标签写入字符串、布尔值或下拉选项',
    required: ['label', 'value'],
    optional: ['section', 'kind', 'restoreChat', 'confirmationId', 'requireConfirmation', 'forceConfirm']
  },
  {
    command: COMMANDS.SETTINGS_NAVIGATE,
    summary: '跳转到设置页指定分区',
    required: ['section'],
    optional: []
  },
  {
    command: COMMANDS.SETTINGS_BACK,
    summary: '从设置页返回聊天编辑区',
    required: [],
    optional: []
  },
  {
    command: COMMANDS.DIALOG_STATUS,
    summary: '检查限制模式、权限、确认等弹窗状态',
    required: [],
    optional: []
  },
  {
    command: COMMANDS.APPROVE_DIALOG,
    summary: '批准、拒绝或自动处理当前弹窗',
    required: [],
    optional: ['action', 'answer', 'option', 'value', 'taskId', 'interactionRequestId', 'expectedCommand', 'acknowledgeRisk', 'reason', 'confirmationId', 'requireConfirmation', 'forceConfirm']
  },
  {
    command: COMMANDS.DISMISS_DIALOG,
    summary: '关闭当前弹窗',
    required: [],
    optional: ['taskId', 'interactionRequestId', 'expectedCommand', 'reason', 'confirmationId', 'requireConfirmation', 'forceConfirm']
  },
  {
    command: COMMANDS.BATCH_SUBMIT,
    summary: '提交批量任务',
    required: ['tasks'],
    optional: ['strategy', 'maxConcurrency', 'onComplete', 'idempotencyKey']
  },
  {
    command: COMMANDS.BATCH_STATUS,
    summary: '查询批量任务状态',
    required: ['batchId'],
    optional: []
  },
  {
    command: COMMANDS.BATCH_CANCEL,
    summary: '取消批量任务',
    required: ['batchId'],
    optional: []
  },
  {
    command: COMMANDS.LONG_QUEUE_PROOF_START,
    summary: '启动 GLM-5.2 长队列无人值守证明；默认 dry-run，真实提交需 execute=true 且 allowQuotaSpend=true，detach=true 可后台等待',
    required: [],
    optional: ['marker', 'model', 'projectPath', 'execute', 'allowQuotaSpend', 'detach', 'forceNew', 'resumeTaskId', 'timeoutMs', 'pollMs', 'outputDir', 'cleanupIntervalMs', 'cleanupStabilizeChecks', 'cleanupStabilizeDelayMs', 'cleanupMaxAttempts']
  },
  {
    command: COMMANDS.LONG_QUEUE_PROOF_STATUS,
    summary: '读取最新或指定 marker 的 GLM-5.2 长队列证明状态，不发送任何 TraeCN prompt',
    required: [],
    optional: ['marker', 'outputDir']
  },
  {
    command: COMMANDS.LONG_QUEUE_PROOF_CANCEL,
    summary: '取消指定或最新 GLM-5.2 长队列证明的本地 watcher/任务追踪，不重新发送 prompt',
    required: [],
    optional: ['marker', 'taskId', 'outputDir']
  },
  {
    command: COMMANDS.REVIEW_CODE,
    summary: '将代码、diff 或审查说明委派给 TraeCN 执行结构化代码审查',
    required: ['instruction'],
    optional: ['files', 'focus', 'code', 'diff', 'queue', 'projectPath', 'sessionId', 'includeProcessText', 'waitForQueue', 'fallbackModels', 'autoModelFallback', 'modelProbeIntervalMs']
  },
  {
    command: COMMANDS.VIBE_WORKFLOW,
    summary: '启动多步 vibe coding 工作流；默认自动继续，显式 autoContinue=false 时保留人工任务审查停点',
    required: ['task'],
    optional: ['steps', 'followupTasks', 'reviewRequired', 'autoContinue', 'completionChecks', 'projectPath', 'sessionId', 'chatId', 'soloChat', 'soloChatIndex', 'soloChatTitleIncludes', 'soloChatTextIncludes', 'newChat', 'includeProcessText', 'fallbackModels', 'autoModelFallback', 'modelProbeIntervalMs', 'notifyUrl', 'forceBackground', 'maxQueueWaitMs', 'queueMaxWaitMs']
  },
  {
    command: COMMANDS.EDITOR,
    summary: '驱动 TraeCN 编辑器：接受/拒绝 AI 改动、保存、格式化、注释、撤销/重做、跳转、读/写活跃编辑器内容。action 必传。',
    required: ['action'],
    optional: ['text', 'value', 'line', 'column']
  },
  {
    command: COMMANDS.FILE,
    summary: '文件与工作区操作：open/close/save/revert/listOpen/listTree + 直接磁盘 readDisk/writeDisk/deleteDisk/mkdirDisk/renameDisk。',
    required: [],
    optional: ['action', 'filePath', 'content', 'oldPath', 'newPath', 'rootPath', 'maxDepth', 'ignore']
  },
  {
    command: COMMANDS.TERMINAL,
    summary: '驱动集成终端：open/new/kill/clear/snapshot/tail/send/sendLine/sendKey (Ctrl+C/D/L/Z 等)。',
    required: [],
    optional: ['action', 'text', 'key', 'code', 'wvk', 'modifiers', 'lines', 'title']
  },
  {
    command: COMMANDS.GIT,
    summary: 'Git / SCM 操作：stageAll/unstageAll/commit/push/pull/sync/fetch/branch/checkout/stash/commitWithMessage/readStatus/execGit (CLI fallback)。',
    required: [],
    optional: ['action', 'message', 'args', 'cwd', 'filePath']
  },
  {
    command: COMMANDS.SEARCH,
    summary: 'Search / Find in Files：open/findInFiles/find (带 query/include/exclude/timeoutMs)/readResults/collapseAll。',
    required: [],
    optional: ['action', 'query', 'include', 'exclude', 'maxResults', 'timeoutMs']
  },
  {
    command: COMMANDS.DIAGNOSTICS,
    summary: '诊断：openProblems/nextProblem/prevProblem/readAll/readModelMarkers/count/hover。',
    required: [],
    optional: ['action', 'max', 'line', 'column']
  },
  {
    command: COMMANDS.SNAPSHOT,
    summary: '快照：dom/text/layout/pageHash/screenshot/screenshotElement，供回放与调试。',
    required: [],
    optional: ['action', 'selector', 'targetPath', 'max', 'minSize']
  },
  {
    command: COMMANDS.EXTENSION,
    summary: '扩展：openExtensions/install/uninstall/enable/disable/searchMarketplace/readVisible/listViaCLI/installViaCLI/uninstallViaCLI。',
    required: [],
    optional: ['action', 'query', 'extensionId', 'version', 'maxResults', 'timeoutMs']
  },
  {
    command: COMMANDS.COMMAND,
    summary: '走 VS Code Command Palette：open/close/run(commandId)/runSequence(commandIds)。',
    required: ['action'],
    optional: ['commandId', 'commandIds']
  }
]);

function listCommands() {
  return COMMAND_DEFINITIONS.map(definition => structuredClone(definition));
}

module.exports = {
  COMMANDS,
  COMMAND_DEFINITIONS,
  listCommands,
};
