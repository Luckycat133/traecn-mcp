'use strict';

/** Native evidence for recovering a request that the gateway did not send.
 * The prompt digest is internal durable evidence, not the optional display
 * label supplied to adopt-current. Unbound legacy surfaces are deliberately
 * limited to the attachment on which they were actually observed. */
const crypto = require('node:crypto');
const { uiError } = require('./ui-turn-ownership');

const legacyLeases = new WeakMap();
const exact = value => typeof value === 'string' ? value.trim() : '';
const promptDigest = value => crypto.createHash('sha256').update(exact(value)).digest('hex');
const contextConflict = () => uiError('ADOPTION_CONTEXT_CHANGED',
  'The original adopted Trae conversation or request could not be confirmed. Inspect it before retrying.');

function isAdoptedTask(task) {
  return Boolean(task && Object.hasOwn(task, 'adoption'));
}
function validAdoptionBinding(task) {
  const binding = task?.adoption;
  if (binding?.version !== 1) return false;
  const id = exact(task.soloChat?.sessionId);
  switch (binding.scope) {
    case 'native-turn': return Boolean(id && typeof binding.promptDigest==='string' && /^[a-f0-9]{64}$/.test(binding.promptDigest));
    case 'native-session': return Boolean(id);
    case 'legacy-solo': return !id && typeof binding.legacyKey === 'string' && Boolean(binding.legacyKey);
    case 'legacy-composer': return !id;
    default: return false;
  }
}
function weakAdoption(task) {
  return isAdoptedTask(task) && ['legacy-solo', 'legacy-composer'].includes(task.adoption?.scope);
}
function legacyKey(active) {
  if (!active || active.active === false) return '';
  // Legacy rows expose presentation state rather than a durable native ID.
  // Ignore known status/clock suffixes, but require the same selected index
  // and exact display label on the original live attachment.
  const label = exact(active.title || active.text).replace(/\s+/g, ' ')
    .replace(/(?:\s+(?:进行中|思考中|生成中|排队中|任务完成|已完成)|\s+\d{1,2}:\d{2})+$/g, '').trim();
  if (!label || !Number.isInteger(active.index) || active.index < 0) return '';
  return JSON.stringify([active.index, label]);
}
function rememberLegacyAttachment(task, owner) {
  if (!weakAdoption(task)) return;
  legacyLeases.set(task, { driver: owner.driver, client: owner.client,
    identity: owner.client?.connectionIdentity, driverClient: owner.driver?.client,
    driverIdentity: owner.driver?.client?.connectionIdentity });
}
function sameLegacyAttachment(task, owner) {
  const lease = legacyLeases.get(task);
  return Boolean(lease && lease.driver === owner.driver && lease.client === owner.client &&
    lease.identity === owner.client?.connectionIdentity && lease.driverClient === owner.driver?.client &&
    lease.driverIdentity === owner.driver?.client?.connectionIdentity);
}

async function readNativeTurn(owner, sessionId) {
  if (typeof owner.view.getAdoptableTurn !== 'function') throw contextConflict();
  const turn = await owner.call('getAdoptableTurn', sessionId);
  const text = exact(turn?.promptText);
  if (turn?.sessionId !== sessionId || !text || text.length > 100000 ||
      typeof turn.completed !== 'boolean' || typeof turn.interrupted !== 'boolean') throw contextConflict();
  return { promptText: text, promptDigest: promptDigest(text), completed: turn.completed, interrupted: turn.interrupted };
}

async function observeAdoptionContext(ctx, owner, check = owner.check) {
  check();
  const agent = !ctx.mockBridge && ctx.traeTarget?.workspaceKind === 'agent';
  if (typeof owner.view.getActiveSoloChat !== 'function') {
    if (agent) throw contextConflict();
    // Older Workbench adapters may expose only a current composer. Keep the
    // compatibility path local to this live attachment, not a native ID.
    const mode = typeof owner.view.detectMode === 'function' ? (await owner.call('detectMode'))?.mode : null;
    check();
    if (mode && mode !== 'ide') throw contextConflict();
    return { scope: 'legacy-composer', active: null };
  }
  const snapshot = await owner.call('getActiveSoloChat');
  check();
  if (snapshot?.mode === 'solo') {
    const active = snapshot.active;
    if (!active || active.active === false || snapshot.reason) throw contextConflict();
    const sessionId = exact(active.sessionId);
    if (sessionId) {
      const turn = agent ? await readNativeTurn(owner, sessionId) : null;
      check();
      return { scope: turn ? 'native-turn' : 'native-session', sessionId, active, ...(turn || {}) };
    }
    const key = legacyKey(active);
    if (agent || !key) throw contextConflict();
    return { scope: 'legacy-solo', active, legacyKey: key };
  }
  if (agent || !snapshot || snapshot.reason === 'active_solo_chat_ambiguous') throw contextConflict();
  const mode = typeof owner.view.detectMode === 'function' ? (await owner.call('detectMode'))?.mode : snapshot.mode;
  check();
  if (mode !== 'ide') throw contextConflict();
  return { scope: 'legacy-composer', active: null };
}

function sameAdoptionContext(left, right) {
  return left?.scope === right?.scope && left?.sessionId === right?.sessionId &&
    left?.legacyKey === right?.legacyKey && left?.promptDigest === right?.promptDigest;
}
function nativeQueueBinding(observation) {
  return observation?.sessionId ? {expectedSessionId:observation.sessionId,...(observation.promptText?{expectedPrompt:observation.promptText}:{})} : {};
}
function makeAdoptionBinding(observation) {
  return { version: 1, scope: observation.scope,
    ...(observation.promptDigest ? { promptDigest: observation.promptDigest } : {}),
    ...(observation.legacyKey ? { legacyKey: observation.legacyKey } : {}) };
}

async function verifyAdoptionBinding(ctx, task, owner) {
  if (!isAdoptedTask(task)) return null;
  owner.check();
  if (!validAdoptionBinding(task) || (weakAdoption(task) && !sameLegacyAttachment(task, owner))) throw contextConflict();
  const observed = await observeAdoptionContext(ctx, owner);
  if (!sameAdoptionContext({ ...task.adoption, sessionId: exact(task.soloChat?.sessionId) || undefined }, observed)) throw contextConflict();
  owner.check();
  return observed;
}

/** The original adopted turn must retain the opportunity to collect before
 * ordinary queued/compatibility submission overwrites that same composer.
 * Stable independent native targets/new chats retain their existing admission
 * path. An unbound legacy composer cannot be recovered after switching away.
 */
function pendingAdoptionConflict(ctx, { target = null, newConversation = true } = {}) {
  for (const task of ctx.taskQueue?.values() || []) {
    if (!isAdoptedTask(task)) continue;
    const awaitingNative = ['executing', 'approval_required'].includes(task.status) ||
      task.acceptancePersistencePending || task.cancelPersistencePending ||
      ['executing', 'approval_required'].includes(task.statePersistencePending?.previousStatus);
    if (!awaitingNative) continue;
    if (!validAdoptionBinding(task) || weakAdoption(task) || task.interactionResolutionPending || task.reviewGateDecisionPending ||
        task.status === 'approval_required' || (target ? !target.sessionId || target.sessionId === task.soloChat?.sessionId : !newConversation)) return task;
  }
  return null;
}
function submissionConflict(task) {
  return { error: 'The existing adopted Trae request still owns this native composer. Collect or cancel it before submitting new work here.',
    code: 'ADOPTED_TASK_ACTIVE', taskId: task.taskId };
}

module.exports = { isAdoptedTask, validAdoptionBinding, weakAdoption, sameLegacyAttachment, rememberLegacyAttachment,
  observeAdoptionContext, sameAdoptionContext, makeAdoptionBinding, verifyAdoptionBinding, promptDigest, contextConflict, pendingAdoptionConflict, submissionConflict, nativeQueueBinding };
