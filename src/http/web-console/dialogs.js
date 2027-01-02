(function attachTraecnConsoleDialogs(root, factory) {
  'use strict';

  const stateApi =
    root?.TraecnConsoleState ||
    (typeof module === 'object' && module.exports ? require('./state') : null);
  const transportApi =
    root?.TraecnConsoleTransport ||
    (typeof module === 'object' && module.exports ? require('./transport') : null);
  const api = factory(stateApi, transportApi);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TraecnConsoleDialogs = api;
})(
  typeof globalThis === 'object' ? globalThis : this,
  function createTraecnConsoleDialogs(State, Transport) {
    'use strict';

    const { SessionChangedError, formattedTime, formattedDuration, safeErrorMessage, taskStatusLabel } = Transport;

    const DIALOG_METHODS = {
      openDialog(dialog, trigger) {
        this.lastFocus = trigger || this.document.activeElement;
        if (!dialog.open) dialog.showModal();
        const target = dialog.querySelector('input:not([disabled]), button:not([disabled])');
        if (target) this.root.setTimeout(() => target.focus(), 0);
      },

      openTaskDetail(task, trigger) {
        this.lastFocus = trigger || this.document.activeElement;
        // Reopening even the same task creates a different owner for pending reads.
        const view = { replaySection: null, replayRequest: 0 };
        this.taskDetailView = view;
        this.renderTaskDetail(task, view);
        if (!this.refs['task-detail-dialog'].open) this.refs['task-detail-dialog'].showModal();
        this.refreshTaskDetail(task, view);
      },

      isCurrentTaskDetail(view) {
        return this.taskDetailView === view && this.refs['task-detail-dialog'].open;
      },

      renderTaskDetail(task, view) {
        this.refs['task-detail-state'].textContent = taskStatusLabel(task);
        this.refs['task-detail-title'].textContent = `任务 ${task.taskId}`;
        const body = this.refs['task-detail-body'];
        body.replaceChildren();
        const grid = this.element('div', 'detail-grid');
        const fields = [
          ['状态', taskStatusLabel(task)],
          ['任务 ID', task.taskId],
          ['创建时间', formattedTime(task.createdAtMs ?? task.createdAt)],
          ['完成时间', formattedTime(task.completedAt)],
          ['耗时', formattedDuration(task.elapsed ?? task.result?.elapsedMs)],
          ['Workspace', task.context?.workspace || '未知'],
          ['Model', task.context?.model || '未知'],
          ['Mode', task.context?.mode || '未知'],
          ['Conversation', task.context?.conversation || '未知'],
        ];
        for (const [label, value] of fields) {
          const field = this.element('div', 'detail-field');
          field.append(this.element('span', '', label), this.element('strong', '', value));
          grid.append(field);
        }
        body.append(grid);
        const promptSection = this.element('section', 'detail-section');
        promptSection.append(
          this.element('h3', '', '任务'),
          this.element('div', 'result-block', task.message || '未记录')
        );
        body.append(promptSection);
        if (task.result?.text || task.error) {
          const resultSection = this.element('section', 'detail-section');
          resultSection.append(
            this.element('h3', '', task.error ? '错误' : '结果'),
            this.element('div', 'result-block', task.error || task.result.text)
          );
          body.append(resultSection);
        }
        if (view.replaySection) body.append(view.replaySection);
        const actions = this.refs['task-detail-actions'];
        actions.replaceChildren();
        if (this.state.history.items.some((item) => item.taskId === task.taskId)) {
          const replay = this.button('查看回放', 'button button-quiet', () =>
            this.loadReplay(task, view)
          );
          actions.append(replay);
        }
        actions.append(
          this.button('关闭', 'button button-quiet', () => this.refs['task-detail-dialog'].close())
        );
      },

      async refreshTaskDetail(task, view) {
        try {
          const payload = await this.request(`/api/task/${encodeURIComponent(task.taskId)}`);
          if (!this.isCurrentTaskDetail(view)) return;
          if (payload?.taskId !== task.taskId) throw new Error('Invalid history detail identity');
          const exact = State.normalizeTask(
            {
              ...payload,
              task: task.message || payload?.task || payload?.message,
              context: State.normalizeContext(payload,task.context),
            },
            task, {authoritative:true}
          );
          if (exact) this.renderTaskDetail(exact, view);
        } catch (error) {
          if (error instanceof SessionChangedError || !this.isCurrentTaskDetail(view)) return;
          this.dispatch({
            type: 'DIAGNOSTIC',
            code: 'task_detail_refresh_failed',
            detail: { taskId: task.taskId, status: error?.status || 0 },
          });
        }
      },

      async loadReplay(task, view) {
        if (!this.isCurrentTaskDetail(view)) return;
        const request = ++view.replayRequest;
        const current = () => this.isCurrentTaskDetail(view) && request === view.replayRequest;
        try {
          const replay = await this.request(`/api/tasks/${encodeURIComponent(task.taskId)}/replay`);
          if (!current()) return;
          if (replay?.taskId !== task.taskId) throw new Error('Invalid history replay identity');
          const section = view.replaySection || this.element('section', 'detail-section');
          section.replaceChildren(
            this.element('h3', '', '持久化回放'),
            this.element('div', 'result-block', JSON.stringify(replay, null, 2))
          );
          if (!view.replaySection) {
            view.replaySection = section;
            this.refs['task-detail-body'].append(section);
          }
        } catch (error) {
          if (error instanceof SessionChangedError || !current()) return;
          this.notice(`replay-${task.taskId}`, 'warning', '回放不可用', safeErrorMessage(error));
        }
      },

      openAdvanced(trigger) {
        this.lastFocus = trigger || this.document.activeElement;
        this.drawerOpen = true;
        this.refs['advanced-drawer'].setAttribute('aria-hidden', 'false');
        const close = this.refs['advanced-drawer'].querySelector('.icon-button');
        if (close) this.root.setTimeout(() => close.focus(), 0);
      },

      closeAdvanced() {
        if (!this.drawerOpen) return;
        this.drawerOpen = false;
        this.refs['advanced-drawer'].setAttribute('aria-hidden', 'true');
        if (this.lastFocus?.isConnected) this.lastFocus.focus();
        this.lastFocus = null;
      },

      handleGlobalKeydown(event) {
        if (event.key === 'Escape' && this.drawerOpen) {
          event.preventDefault();
          this.closeAdvanced();
          return;
        }
        if (event.key === 'Escape') {
          const openDialog = this.findOpenDialog();
          if (openDialog) {
            event.preventDefault();
            openDialog.close();
            return;
          }
        }
        if (event.key !== 'Tab' || !this.drawerOpen) return;
        const focusable = Array.from(
          this.refs['advanced-drawer'].querySelectorAll(
            'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])'
          )
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && this.document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && this.document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      },

      async downloadProtectedJson(event, pathValue, filename) {
        event.preventDefault();
        try {
          const payload = await this.request(pathValue);
          const blob = new this.root.Blob([JSON.stringify(payload, null, 2)], {
            type: 'application/json',
          });
          const url = this.root.URL.createObjectURL(blob);
          const anchor = this.element('a');
          anchor.href = url;
          anchor.download = filename;
          anchor.click();
          this.root.URL.revokeObjectURL(url);
        } catch (error) {
          if (error instanceof SessionChangedError) return;
          this.notice(
            'openapi-download-failed',
            'warning',
            'OpenAPI 下载失败',
            safeErrorMessage(error)
          );
        }
      },
    };

    return {
      DIALOG_METHODS,
    };
  }
);
