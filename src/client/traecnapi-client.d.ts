/** Public CommonJS HTTP client and local task-observation contracts. */

export interface ClientOptions {
  host?: string;
  port?: number;
  token?: string;
  timeout?: number;
  /** Cancels local HTTP operations, not durable gateway tasks. */
  signal?: AbortSignal;
}

export interface RequestOptions {
  signal?: AbortSignal;
  idempotencyKey?: string;
}

export interface GatewayResponse<T = any> {
  status: number;
  data: T;
}

export interface TaskSubmissionOptions extends RequestOptions {
  projectPath?: string;
  sessionId?: string;
  chatId?: string;
  includeProcessText?: boolean;
  waitForQueue?: boolean;
  allowAutoStart?: boolean;
  background?: boolean;
  forceBackground?: boolean;
  reviewRequired?: boolean;
  autoContinue?: boolean;
  followupTasks?: Array<string | Record<string, any>>;
  completionChecks?: Record<string, any>;
  autoApproveDialog?: boolean | string;
  notifyUrl?: string;
  fallbackModels?: string[];
  autoModelFallback?: boolean;
  modelProbeIntervalMs?: number;
  desiredMode?: 'solo' | 'ide';
  soloChat?: Record<string, any>;
  soloChatIndex?: number;
  soloChatTitleIncludes?: string;
  soloChatTextIncludes?: string;
  newChat?: boolean;
  maxQueueWaitMs?: number;
  queueMaxWaitMs?: number;
  returnResponse?: boolean;
}

export interface TaskObservationEvent {
  type: 'task_status' | 'dialog_status' | 'dialog_approval';
  at: string;
  taskId: string;
  status: string;
  httpStatus?: number | null;
  attempt: number;
  elapsedMs: number;
  action?: string;
  data: any;
}

export interface ClientTaskWaitOptions {
  pollMs?: number;
  pollIntervalMs?: number;
  /** Whole local observation deadline, including in-flight HTTP and observers. Zero is unlimited. */
  timeoutMs?: number;
  waitTimeoutMs?: number;
  maxAttempts?: number;
  signal?: AbortSignal;
  autoApproveDialog?: boolean | string;
  approveDialogAction?: string;
  onSnapshot?: (event: TaskObservationEvent) => void | Promise<void>;
}

export interface TaskWaitInfo {
  /** A confirmed terminal state or an input/review stop point, not necessarily completed work. */
  terminal: boolean;
  timedOut: boolean;
  attemptLimitReached?: boolean;
  /** A locally aborted interaction request may already have reached the gateway. */
  interactionOutcomeUnknown?: boolean;
  attempts: number;
  elapsedMs: number;
  pollMs: number;
  timeoutMs: number;
}

export interface ClientTaskWaitResult {
  taskId: string;
  status: string;
  wait: TaskWaitInfo;
  result?: any;
  error?: string;
  lastSnapshot?: any;
  [key: string]: any;
}

export declare const DEFAULT_HOST: string;
export declare const DEFAULT_PORT: number;
export declare const DEFAULT_TIMEOUT: number;
export declare const DEFAULT_TASK_POLL_MS: number;
export declare const TERMINAL_TASK_STATUSES: readonly string[];
export declare function isTerminalTaskStatus(status: string): boolean;

export declare class TraeCNApiClient {
  host: string;
  port: number;
  token: string;
  timeout: number;
  signal?: AbortSignal;
  constructor(options?: ClientOptions);
  getStatus(allowAutoStart?: boolean): Promise<GatewayResponse>;
  getCapabilities(): Promise<GatewayResponse>;
  listTaskEvents(clientId: string, options?: RequestOptions & Record<string, any>): Promise<GatewayResponse>;
  ackTaskEvent(clientId: string, eventId: string | null, options?: RequestOptions & Record<string, any>): Promise<GatewayResponse>;
  createConfirmationPlan(command: string, params?: object, options?: object): Promise<GatewayResponse>;
  preflight(options?: object): Promise<GatewayResponse>;
  restartTraeDebug(options?: object): Promise<GatewayResponse>;
  getReadiness(): Promise<GatewayResponse>;
  newChat(allowAutoStart?: boolean): Promise<GatewayResponse>;
  listSoloChats(): Promise<GatewayResponse>;
  switchSoloChat(options?: object): Promise<GatewayResponse>;
  cleanupForeignSoloQueue(options?: object): Promise<GatewayResponse>;
  submitSoloChatTask(task: string, options?: TaskSubmissionOptions): Promise<GatewayResponse>;
  submitTask(input?: object, options?: RequestOptions): Promise<GatewayResponse>;
  listConversations(): Promise<GatewayResponse>;
  listModels(): Promise<GatewayResponse>;
  manageConversation(input?: object): Promise<GatewayResponse>;
  resolveTaskInteraction(taskId: string, input?: object, options?: RequestOptions): Promise<GatewayResponse>;
  resolveInteraction(input?: object): Promise<GatewayResponse>;
  createSession(input?: { projectPath?: string }, options?: RequestOptions): Promise<GatewayResponse>;
  delegate(task: string, options: TaskSubmissionOptions & { returnResponse: true }): Promise<GatewayResponse>;
  delegate(task: string, options?: TaskSubmissionOptions): Promise<any>;
  delegateAsync(task: string, options?: TaskSubmissionOptions): Promise<GatewayResponse>;
  getTaskStatus(taskId: string, options?: RequestOptions & { detailLevel?: 'result' | 'trace' }): Promise<GatewayResponse>;
  waitForTask(taskId: string, options?: ClientTaskWaitOptions): Promise<ClientTaskWaitResult>;
  adoptCurrentTask(options?: object): Promise<GatewayResponse>;
  cancelTask(taskId: string, options?: RequestOptions): Promise<GatewayResponse>;
  resolveTaskReview(taskId: string, decision: string, notes?: string, options?: RequestOptions & { interactionRequestId?: string }): Promise<GatewayResponse>;
  stopGeneration(options?: object): Promise<GatewayResponse>;
  getReviewGateStatus(): Promise<GatewayResponse>;
  resolveReviewGate(action?: string): Promise<GatewayResponse>;
  switchMode(mode: string, allowAutoStart?: boolean, options?: RequestOptions): Promise<GatewayResponse>;
  switchModel(model: string, options?: object): Promise<GatewayResponse>;
  checkQueueStatus(): Promise<GatewayResponse>;
  openProject(projectPath: string, options?: object): Promise<GatewayResponse>;
  settingsListSections(options?: object): Promise<GatewayResponse>;
  settingsRead(section?: string | null, options?: object): Promise<GatewayResponse>;
  settingsListOptions(section: string | null, label: string, options?: object): Promise<GatewayResponse>;
  settingsReadAll(): Promise<GatewayResponse>;
  settingsWrite(section: string | null, data: object, options?: object): Promise<GatewayResponse>;
  settingsAction(action: string, params?: object): Promise<GatewayResponse>;
  settingsSwitchTab(section: string): Promise<GatewayResponse>;
  settingsBackToChat(): Promise<GatewayResponse>;
  submitBatch(tasks: any[], options?: object): Promise<GatewayResponse>;
  getBatchStatus(batchId: string): Promise<GatewayResponse>;
  cancelBatch(batchId: string): Promise<GatewayResponse>;
  updateSelf(force?: boolean): Promise<GatewayResponse>;
  approveDialog(action?: string, options?: object): Promise<GatewayResponse>;
  dismissDialog(options?: object): Promise<GatewayResponse>;
  dialogStatus(): Promise<GatewayResponse>;
  healthCheck(): Promise<boolean>;
}
