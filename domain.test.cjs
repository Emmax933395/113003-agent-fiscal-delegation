'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const D = require('./lib/domain.cjs');
const { newState, loadState, saveState } = require('./lib/store.cjs');
const { runScenario, expectError } = require('./lib/scenario.cjs');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const RECORDS = join(__dirname, 'records');

function freshState() {
  return newState(RECORDS);
}

function delegate(state, overrides = {}) {
  return D.issueDelegation(state, {
    staffId: 'staff-x', agentId: 'a7', installation: 'i1',
    company: 'firm-x', period: 'p4',
    permissions: ['prepare', 'confirm', 'file'],
    startMinute: 2, endMinute: 50, at: 2, ...overrides,
  });
}

const ACTOR = { agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p4' };

// ---------- 登记装载与身份核对 ----------

test('登记资料派生出资格、助手、修订、确认与历史在途递交', () => {
  const state = freshState();
  assert.equal(state.registry.mandates.length, 3);
  assert.equal(state.registry.agents.length, 2);
  assert.equal(state.registry.revisions.length, 2);
  // 历史回执 sent-p3 派生成 acked_pending 在途笔
  const p3 = D.latestSubmission(state, 'firm-x', 'p3');
  assert.equal(p3.id, 'sent-p3');
  assert.equal(p3.status, D.STATUS.ACKED_PENDING);
  assert.equal(p3.seed, true);
});

test('助手身份必须核对到服务编号与安装实例', () => {
  const state = freshState();
  expectError('unknown_agent', () => D.verifyAgent(state.registry, 'a999', 'i1'));
  expectError('installation_mismatch', () => D.verifyAgent(state.registry, 'a7', 'i2'));
  const agent = D.verifyAgent(state.registry, 'a8', 'i2');
  assert.equal(agent.company, 'firm-x');
});

test('任职资格到期分钟不计入有效时段（from <= at < until）', () => {
  const state = freshState();
  const m = state.registry.mandates.find((x) => x.id === 'staff-x');
  assert.equal(D.mandateActive(m, 0), true);
  assert.equal(D.mandateActive(m, 52), true);
  assert.equal(D.mandateActive(m, 53), false);
  const next = state.registry.mandates.find((x) => x.id === 'next-x');
  assert.equal(D.mandateActive(next, 52), false);
  assert.equal(D.mandateActive(next, 53), true);
});

test('staffPosts 列出同一自然人在集团内的全部岗位', () => {
  const state = freshState();
  const posts = D.staffPosts(state.registry, 'p6');
  assert.deepEqual(posts.map((p) => p.staffId).sort(), ['staff-x', 'staff-y']);
  assert.deepEqual(posts.find((p) => p.staffId === 'staff-y').permissions, ['prepare']);
});

// ---------- 授权规则 ----------

test('授权只能授予任职资格实际持有的权限', () => {
  const state = freshState();
  expectError('permission_not_held', () => delegate(state, { staffId: 'staff-y', company: 'firm-y', permissions: ['file'] }));
  expectError('bad_permissions', () => delegate(state, { permissions: ['delete-everything'] }));
  expectError('bad_permissions', () => delegate(state, { permissions: [] }));
});

test('助手与资格的企业必须与授权企业一致，不能跨企业代办', () => {
  const state = freshState();
  expectError('company_mismatch', () => delegate(state, { staffId: 'staff-y', company: 'firm-y', permissions: ['prepare'] }));
  expectError('company_mismatch', () => delegate(state, { company: 'firm-y' }));
});

test('授权期不能超出资格有效期，起始分钟须落在资格有效时段内', () => {
  const state = freshState();
  expectError('mandate_inactive', () => delegate(state, { endMinute: 53 }));
  expectError('mandate_inactive', () => delegate(state, { startMinute: 53, endMinute: 60, at: 53 }));
  expectError('bad_time', () => delegate(state, { startMinute: 10, endMinute: 5 }));
});

test('未知申报期与未知资格会被拒绝', () => {
  const state = freshState();
  expectError('unknown_period', () => delegate(state, { period: 'p9' }));
  expectError('unknown_mandate', () => delegate(state, { staffId: 'nope' }));
});

test('授权动作需要有效委托且具备对应权限；查询不需要业务权限但仍需有效授权', () => {
  const state = freshState();
  delegate(state, { permissions: ['prepare'] });
  expectError('permission_denied', () => D.fileFiling(state, { ...ACTOR, at: 5 }));
  expectError('permission_denied', () => D.confirmFields(state, { ...ACTOR, at: 5, fields: { x: 1 } }));
  // 查询：任意有效委托即可（p4 尚无递交时会报查不到记录，而不是权限错误）
  expectError('unknown_submission', () => D.queryReceipt(state, { ...ACTOR, at: 5 }));
  // 无授权的助手/企业一律拒绝
  expectError('no_delegation', () => D.authorize(state, {
    agentId: 'a8', installation: 'i2', company: 'firm-x', period: 'p4', permission: null, at: 5,
  }));
  expectError('no_delegation', () => D.authorize(state, {
    agentId: 'a7', installation: 'i1', company: 'firm-y', period: 'p4', permission: null, at: 5,
  }));
  // 对在途的 p3，有授权即可查询原笔
  delegate(state, { period: 'p3', permissions: ['prepare'], endMinute: 40 });
  const receipt = D.queryReceipt(state, {
    agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p3', at: 10,
  });
  assert.equal(receipt.id, 'sent-p3');
});

test('同事项存在多份有效授权时报歧义，要求先结束多余授权', () => {
  const state = freshState();
  delegate(state, { startMinute: 2, endMinute: 20 });
  delegate(state, { startMinute: 2, endMinute: 30 });
  expectError('ambiguous_delegation', () => D.authorize(state, { ...ACTOR, permission: 'prepare', at: 10 }));
});

// ---------- 填报与确认 ----------

test('草稿可在同一申报期反复重提，并记录修订与操作人', () => {
  const state = freshState();
  delegate(state);
  const first = D.prepareRevision(state, { ...ACTOR, at: 3 });
  assert.equal(first.draft.revisionId, 'rev-b');
  assert.deepEqual(first.draft.fields, { address: 'z1', basis: 'b2' });
  const again = D.prepareRevision(state, { ...ACTOR, at: 4, fields: { address: 'z9', basis: 'b2' } });
  assert.deepEqual(again.draft.fields, { address: 'z9', basis: 'b2' });
  expectError('unknown_field', () => D.prepareRevision(state, { ...ACTOR, at: 4, fields: { bogus: 1 } }));
});

test('登记种子草稿与人工确认被正确装载', () => {
  const state = freshState();
  const draft = D.getDraft(state, 'firm-x', 'p4');
  // 种子草稿锚定首版 rev-a，与 human-review 的确认口径一致
  assert.equal(draft.revisionId, 'rev-a');
  // human-review 完整签过 rev-a 内容，种子态无需重签
  assert.deepEqual(D.fieldsNeedingResign(state, 'firm-x', 'p4'), []);
  // 取得授权后把草稿重提到当前修订 rev-b，basis 由 b1 变 b2，旧签立即过期
  delegate(state);
  D.prepareRevision(state, { ...ACTOR, at: 3 });
  assert.equal(D.getDraft(state, 'firm-x', 'p4').revisionId, 'rev-b');
  assert.deepEqual(D.fieldsNeedingResign(state, 'firm-x', 'p4'), [
    { field: 'basis', reason: 'stale', signedValue: 'b1', currentValue: 'b2' },
  ]);
});

test('确认只能按当前填报值签收，补录后标明 stale 并要求重签', () => {
  const state = freshState();
  delegate(state);
  D.prepareRevision(state, { ...ACTOR, at: 3, fields: { address: 'z1', basis: 'b2' } });
  expectError('value_mismatch', () => D.confirmFields(state, { ...ACTOR, at: 4, fields: { basis: 'b1' } }));
  D.confirmFields(state, { ...ACTOR, at: 4, fields: { address: 'z1', basis: 'b2' } });
  assert.deepEqual(D.fieldsNeedingResign(state, 'firm-x', 'p4'), []);
  // 补录 basis
  D.prepareRevision(state, { ...ACTOR, at: 6, fields: { address: 'z1', basis: 'b3' } });
  assert.deepEqual(D.fieldsNeedingResign(state, 'firm-x', 'p4'), [
    { field: 'basis', reason: 'stale', signedValue: 'b2', currentValue: 'b3' },
  ]);
  // 只重签变化字段即可恢复整份新鲜
  D.confirmFields(state, { ...ACTOR, at: 7, fields: { basis: 'b3' } });
  assert.deepEqual(D.fieldsNeedingResign(state, 'firm-x', 'p4'), []);
});

test('确认延迟期间状态为 needs_confirmation，窗口推进后生效', () => {
  const state = freshState();
  delegate(state);
  D.prepareRevision(state, { ...ACTOR, at: 3, fields: { address: 'z1', basis: 'b2' } });
  const cfm = D.confirmFields(state, { ...ACTOR, at: 4, fields: { address: 'z1', basis: 'b2' }, delayUntil: 9 });
  assert.equal(cfm.status, 'pending');
  const resign = D.fieldsNeedingResign(state, 'firm-x', 'p4');
  assert.deepEqual(resign.map((r) => r.reason).sort(), ['pending', 'pending']);
  assert.equal(D.supervisorStatus(state, 'firm-x', 'p4', 5).code, 'needs_confirmation');
  const effects = D.advanceWindow(state, 9);
  assert.deepEqual(effects.confirmations, [cfm.id]);
  assert.equal(D.supervisorStatus(state, 'firm-x', 'p4', 9).code, 'ready_to_file');
});

// ---------- 递交与回执 ----------

test('只接受必填齐全且全部字段新鲜确认的整份申报', () => {
  const state = freshState();
  delegate(state);
  D.prepareRevision(state, { ...ACTOR, at: 3, fields: { address: 'z1' } });
  expectError('needs_supplement', () => D.fileFiling(state, { ...ACTOR, at: 4 }));
  D.prepareRevision(state, { ...ACTOR, at: 5, fields: { address: 'z1', basis: 'b2' } });
  expectError('needs_confirmation', () => D.fileFiling(state, { ...ACTOR, at: 5 }));
  D.confirmFields(state, { ...ACTOR, at: 6, fields: { address: 'z1', basis: 'b2' } });
  const sub = D.fileFiling(state, { ...ACTOR, at: 7 });
  assert.equal(sub.status, D.STATUS.PENDING_REPLY);
  assert.equal(sub.person, 'p6');
});

test('签收失败只重试原笔，不会生成第二笔，且在途期间禁止新递交', () => {
  const state = freshState();
  delegate(state);
  D.prepareRevision(state, { ...ACTOR, at: 3, fields: { address: 'z1', basis: 'b2' } });
  D.confirmFields(state, { ...ACTOR, at: 4, fields: { address: 'z1', basis: 'b2' } });
  D.setWindowScript(state, { company: 'firm-x', period: 'p4', failAcks: 2, deferMinutes: 1, outcome: 'accepted' });
  const sub = D.fileFiling(state, { ...ACTOR, at: 5 });
  assert.equal(sub.status, D.STATUS.ACK_FAILED);
  expectError('in_flight', () => D.fileFiling(state, { ...ACTOR, at: 5 }));
  // 第一次重试仍失败，编号不变
  const r1 = D.retryAcknowledgement(state, { ...ACTOR, at: 6, submissionId: sub.id });
  assert.equal(r1.id, sub.id);
  assert.equal(r1.status, D.STATUS.ACK_FAILED);
  assert.equal(r1.attempts, 2);
  // 第二次重试签收成功
  const r2 = D.retryAcknowledgement(state, { ...ACTOR, at: 7, submissionId: sub.id });
  assert.equal(r2.status, D.STATUS.PENDING_REPLY);
  assert.equal(state.ledger.submissions.filter((s) => s.company === 'firm-x' && s.period === 'p4').length, 1);
  // 非 ack_failed 状态不能重试
  expectError('not_retryable', () => D.retryAcknowledgement(state, { ...ACTOR, at: 8, submissionId: sub.id }));
});

test('窗口答复支持受理、拒绝与补正；补正归入 needs_supplement', () => {
  const state = freshState();
  delegate(state);
  D.prepareRevision(state, { ...ACTOR, at: 3, fields: { address: 'z1', basis: 'b2' } });
  D.confirmFields(state, { ...ACTOR, at: 4, fields: { address: 'z1', basis: 'b2' } });
  D.setWindowScript(state, { company: 'firm-x', period: 'p4', outcome: 'rejected', deferMinutes: 2 });
  const sub = D.fileFiling(state, { ...ACTOR, at: 5 });
  D.advanceWindow(state, 6);
  assert.equal(sub.status, D.STATUS.PENDING_REPLY);
  D.advanceWindow(state, 7);
  assert.equal(sub.status, D.STATUS.REJECTED);
  assert.equal(D.supervisorStatus(state, 'firm-x', 'p4', 7).code, 'rejected');

  // 补正结局
  D.setWindowScript(state, { company: 'firm-x', period: 'p4', outcome: 'correction', correctionFields: ['basis'], deferMinutes: 1 });
  const sub2 = D.fileFiling(state, { ...ACTOR, at: 8 });
  D.advanceWindow(state, 9);
  assert.equal(sub2.status, D.STATUS.CORRECTION);
  const view = D.supervisorStatus(state, 'firm-x', 'p4', 9);
  assert.equal(view.code, 'needs_supplement');
  assert.deepEqual(view.correctionFields, ['basis']);
});

test('已发出未得结果的事项只能查询原笔，不能按没收到重新递交', () => {
  const state = freshState();
  // 历史在途笔 sent-p3 挡住 p3 的新递交
  delegate(state, { period: 'p3', permissions: ['file'] });
  expectError('in_flight', () => D.fileFiling(state, {
    agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p3', at: 10,
  }));
  const receipt = D.queryReceipt(state, {
    agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p3', at: 10,
  });
  assert.equal(receipt.id, 'sent-p3');
});

// ---------- 撤权、换助手、结束代办 ----------

test('授权结束后旧助手不能再填报或递交，历史草稿不会被它拿去完成新递交', () => {
  const state = freshState();
  const dlg = delegate(state);
  D.prepareRevision(state, { ...ACTOR, at: 3, fields: { address: 'z1', basis: 'b2' } });
  D.endDelegation(state, { delegationId: dlg.id, at: 4, reason: 'agent_swapped' });
  expectError('delegation_ended', () => D.prepareRevision(state, { ...ACTOR, at: 5 }));
  expectError('delegation_ended', () => D.fileFiling(state, { ...ACTOR, at: 5 }));
  assert.equal(D.delegationStatus(state, dlg, 5).code, 'ended');
  expectError('already_ended', () => D.endDelegation(state, { delegationId: dlg.id, at: 6 }));
});

test('换助手后新助手凭新授权接续，旧助手仍被拒绝', () => {
  const state = freshState();
  const old = delegate(state);
  D.prepareRevision(state, { ...ACTOR, at: 3, fields: { address: 'z1', basis: 'b2' } });
  D.endDelegation(state, { delegationId: old.id, at: 4, reason: 'revoked' });
  // 新助手 a8 的授权
  D.issueDelegation(state, {
    staffId: 'staff-x', agentId: 'a8', installation: 'i2',
    company: 'firm-x', period: 'p4', permissions: ['prepare', 'confirm', 'file'],
    startMinute: 5, endMinute: 50, at: 5,
  });
  const newActor = { agentId: 'a8', installation: 'i2', company: 'firm-x', period: 'p4' };
  D.prepareRevision(state, { ...newActor, at: 6, fields: { address: 'z1', basis: 'b2' } });
  D.confirmFields(state, { ...newActor, at: 7, fields: { address: 'z1', basis: 'b2' } });
  const sub = D.fileFiling(state, { ...newActor, at: 8 });
  assert.equal(sub.agentId, 'a8');
  // 旧助手依旧无法动作
  expectError('delegation_ended', () => D.fileFiling(state, { ...ACTOR, at: 8 }));
});

test('资格到期导致授权状态变为 lapsed', () => {
  const state = freshState();
  // 授权期名义上覆盖第53分钟，但 staff-x 资格在53分钟到期，状态判 lapsed
  state.ledger.delegations.push({
    id: 'dlg-probe', staffId: 'staff-x', person: 'p6',
    agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p4',
    permissions: ['prepare'], startMinute: 40, endMinute: 60,
    status: 'active', endedAt: null, endReason: null,
  });
  const dlg = state.ledger.delegations.at(-1);
  assert.equal(D.delegationStatus(state, dlg, 52).code, 'active');
  assert.equal(D.delegationStatus(state, dlg, 53).code, 'lapsed');
});

// ---------- 主管视图与持久化 ----------

test('主管视图三类事项可辨别：待补、待确认、待窗口答复', () => {
  const state = freshState();
  delegate(state);
  // 待补
  D.prepareRevision(state, { ...ACTOR, at: 3, fields: { address: 'z1' } });
  let view = D.supervisorStatus(state, 'firm-x', 'p4', 3);
  assert.equal(view.code, 'needs_supplement');
  // 待确认
  D.prepareRevision(state, { ...ACTOR, at: 4, fields: { address: 'z1', basis: 'b2' } });
  view = D.supervisorStatus(state, 'firm-x', 'p4', 4);
  assert.equal(view.code, 'needs_confirmation');
  // 待窗口
  D.confirmFields(state, { ...ACTOR, at: 5, fields: { address: 'z1', basis: 'b2' } });
  D.setWindowScript(state, { company: 'firm-x', period: 'p4', failAcks: 1, deferMinutes: 3, outcome: 'accepted' });
  D.fileFiling(state, { ...ACTOR, at: 6 });
  view = D.supervisorStatus(state, 'firm-x', 'p4', 6);
  assert.equal(view.code, 'awaiting_window');
  assert.equal(view.submission.status, D.STATUS.ACK_FAILED);
  // 视图带可核对的发起人/服务身份（字段名按主管视图结构）
  assert.ok(view.actors.some((a) => a.person === 'p6' && a.agent.id === 'a7' && a.agent.installation === 'i1'));
});

test('运行期台账保存后可重新装载，种子数据仍以登记资料为准', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  try {
    const ledgerPath = join(dir, 'ledger.json');
    const state = freshState();
    const dlg = delegate(state);
    D.prepareRevision(state, { ...ACTOR, at: 3, fields: { address: 'z1', basis: 'b2' } });
    D.confirmFields(state, { ...ACTOR, at: 4, fields: { address: 'z1', basis: 'b2' } });
    D.fileFiling(state, { ...ACTOR, at: 5 });
    saveState(state, ledgerPath);

    const reloaded = loadState(RECORDS, ledgerPath);
    assert.equal(reloaded.ledger.delegations[0].id, dlg.id);
    assert.equal(reloaded.ledger.submissions.length, 2); // 种子 sent-p3 + 新递交
    assert.ok(reloaded.ledger.submissions.some((s) => s.id === 'sent-p3' && s.seed));
    assert.equal(D.getDraft(reloaded, 'firm-x', 'p4').fields.basis, 'b2');
    // 事件日志完整
    assert.ok(reloaded.ledger.events.some((e) => e.type === 'filing_sent'));
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('端到端剧本全部断言通过', () => {
  const result = runScenario(RECORDS);
  assert.ok(result.transcript.length >= 20);
  assert.ok(result.eventCount > 0);
  // 四笔递交：p3 历史笔 + p4 受理/受理/补正
  assert.equal(result.submissions.length, 4);
  const statuses = result.submissions.map((s) => s.status);
  assert.ok(statuses.includes('accepted'));
  assert.ok(statuses.includes('correction_required'));
  assert.ok(statuses.includes('acked_pending'));
});
