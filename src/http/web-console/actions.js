(function attachTraecnConsoleActions(root, factory) {
  'use strict';

  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TraecnConsoleActions = api;
})(typeof globalThis === 'object' ? globalThis : this, function createTraecnConsoleActions() {
  'use strict';

  function installConsoleActions(ConsoleApp, deps) {
    const {
      ApiError,
      SessionChangedError,
      createIdempotencyKey,
      safeErrorMessage,
      State,
    } = deps;

    class ConsoleActions {
      async handleWorkspaceSubmit(event) {
        event.preventDefault();
        const projectPath = this.refs['workspace-input'].value.trim();
        this.setInlineError('workspace-error', '');
        try {
          await this.request('/api/open-project', { method: 'POST', body: { projectPath } });
          const workspace = await this.request('/api/workspace');
          this.contextRevision += 1;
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
          this.contextRevision += 1;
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
          this.contextRevision += 1;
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
            this.contextRevision += 1;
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
          this.contextRevision += 1;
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
        if (action === 'review' || action === 'interaction') {
          const live = this.state.tasks[task.taskId];
          const identity = action === 'review' ? task.interactionRequestId : task.interaction?.interactionRequestId;
          if (!identity || !live || live.stale || State.isPersistencePending(live) ||
              live.status !== (action === 'review' ? 'awaiting_review' : 'approval_required') ||
              identity !== (action === 'review' ? live.interactionRequestId : live.interaction?.interactionRequestId)) {
            this.notice(`interaction-${task.taskId}`, 'warning', '交互已变化', '原交互已过期或缺少精确 ID，已刷新任务。');
            await this.fetchTask(task.taskId);
            return;
          }
          body = { ...body, interactionRequestId: identity };
        }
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
          ...extra,
          interactionRequestId: task.interaction.interactionRequestId,
          action,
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
    const descriptors = Object.getOwnPropertyDescriptors(ConsoleActions.prototype);
    delete descriptors.constructor;
    Object.defineProperties(ConsoleApp.prototype, descriptors);
  }

  return { installConsoleActions };
});
