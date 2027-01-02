'use strict';

const { DomDriver, getConfig } = require('./dom-driver');
const { SETTINGS_SECTIONS } = require('./settings-driver');

class MockSettingsDriver {
  constructor() {
    this.currentSection = '通用';
    this.values = new Map();
  }

  async switchTab(section = null) {
    this.currentSection = section || this.currentSection;
    return { tab: 'settings', section: section || null };
  }

  async getContent() {
    return this._content(this.currentSection || '通用');
  }

  _content(section) {
    const key = JSON.stringify([section, 'Mock setting']);
    return {
      section,
      sections: SETTINGS_SECTIONS,
      items: [
        {
          label: 'Mock setting',
          desc: `Mock value for ${section}`,
          currentValue: this.values.has(key) ? this.values.get(key) : 'enabled',
          hasToggle: true,
          hasDropdown: false,
          hasTextInput: false,
          controlType: 'toggle',
          toggleChecked: this.values.get(key) !== false,
          visible: true
        }
      ],
      raw: { count: 1, type: 'mock' }
    };
  }

  async listSections() {
    return SETTINGS_SECTIONS.slice();
  }

  async listOptions() {
    return ['enabled', 'disabled'];
  }

  async readAll() {
    return Object.fromEntries(SETTINGS_SECTIONS.map(section => {
      const { items } = this._content(section);
      return [section, { sections: [], items }];
    }));
  }

  async set(label, value) {
    this.values.set(JSON.stringify([this.currentSection, label]), value);
    return { success: true, label, value, mode: 'mock' };
  }

  async setToggle(label, enabled) {
    return this.set(label, enabled);
  }

  async setDropdown(label, value) {
    return this.set(label, value);
  }

  async typeText(label, text) {
    return this.set(label, text);
  }

  async backToChat() {
    return 'mock: back to chat';
  }
}

class MockDriver extends DomDriver {
  constructor(options = {}) {
    super(null, getConfig());
    this.mockResponses = options.responses || [];
    this.responseIndex = 0;
    this.sentMessages = [];
    this.mode = options.mode || 'solo';
    this.ready = true;
    this.model = options.model || 'mock-model';
    this._settingsDriver = new MockSettingsDriver();
  }

  async findComposer() {
    return { nodeId: 1, matchedSelector: '.mock-composer' };
  }

  async findSendButton() {
    return { nodeId: 2, matchedSelector: '.mock-send-button' };
  }

  async findResponseRegion() {
    return { nodeId: 3, matchedSelector: '.mock-response' };
  }

  async findNewChatButton() {
    return { nodeId: 4, matchedSelector: '.mock-new-chat' };
  }

  async findModeTabs() {
    return [
      { nodeId: 5, selector: '.mock-mode-tab', text: 'SOLO' },
      { nodeId: 6, selector: '.mock-mode-tab', text: 'IDE' }
    ];
  }

  async listModels() {
    return {
      current: this.model,
      models: Array.from(new Set([this.model, 'mock-model']))
    };
  }

  async getCurrentModel() {
    return this.model;
  }

  async typeMessage(text) {
    this.sentMessages.push(text);
  }

  async sendMessage(text) {
    this.sentMessages.push(text);
  }

  async collectResponse() {
    if (this.mockResponses.length === 0) {
      return {
        text:
          'Mock response from TraeCN. This simulated task is complete and ready for result review. ' +
          'No TraeCN model was called; use the live bridge to verify real desktop work.',
        stable: true,
        elapsedMs: 100
      };
    }

    const response = this.mockResponses[this.responseIndex % this.mockResponses.length];
    this.responseIndex++;
    return {
      text: response,
      stable: true,
      elapsedMs: 100
    };
  }

  async delegate(task, options = {}) {
    options.check?.();
    this.sentMessages.push(task);
    await options.onSubmitted?.();
    if (options.shouldStop?.()) return {text:'',stable:false,interrupted:true};
    return this.collectResponse();
  }

  async newChat() {
    return true;
  }

  async detectMode() {
    return {
      mode: this.mode,
      confidence: 1,
      indicators: ['mock-driver']
    };
  }

  async listSoloChats() {
    return {
      mode: this.mode === 'solo' ? 'solo' : 'not_solo',
      chats: [],
      count: 0
    };
  }

  async switchMode(mode) {
    const previousMode = this.mode;
    const normalizedMode = String(mode).toLowerCase();
    const alreadyInMode = previousMode === normalizedMode;
    this.mode = normalizedMode;
    return {
      success: true,
      previousMode,
      currentMode: this.mode,
      alreadyInMode
    };
  }

  async switchModel(model) {
    this.model = model;
    return {
      success: true,
      model,
      previousModel: null,
      mode: 'mock'
    };
  }

  async checkForApprovalDialog() {
    return {
      needsApproval: false,
      dialogType: null,
      question: null,
      buttons: [],
      canAutoApprove: false
    };
  }

  async approveDialog(action) {
    return {
      success: false,
      action,
      error: 'No dialog found to approve'
    };
  }

  // The mock bridge has an explicitly simulated unrestricted workspace and
  // no native review pane. Do not inherit real CDP probes on a null client
  // and disguise their transport errors as a negative observation.
  async checkRestrictedMode() {
    return {restricted:false,trusted:false,panelOpen:false,trustButtonFound:false,manageButtonFound:false};
  }

  async checkTaskReviewGate() {
    return {awaitingReview:false,observationConfirmed:true,taskCompleted:false,reviewCount:null,
      keepAll:null,revertAll:null,newChatDisabled:false,visibleButtons:[]};
  }

  get settings() {
    return this._settingsDriver;
  }

  async checkReadiness() {
    return {
      ready: this.ready,
      composer: { matchedSelector: '.mock-composer' },
      sendButton: { matchedSelector: '.mock-send-button' },
      responseRegion: { matchedSelector: '.mock-response' }
    };
  }

  async checkQueueStatus() {
    return { queued: false };
  }
}

module.exports = { MockDriver };
