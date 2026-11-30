'use strict';

// 端到端剧本：在内存态里演示并自检全部规则，不写台账。
// 时间均为相对分钟；登记事实来自 records/（合成代号）。
const assert = require('node:assert/strict');
const domain = require('./domain.cjs');
const { newState } = require('./store.cjs');

function expectError(code, fn) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof domain.DomainError, `期望领域错误，实际：${error}`);
    assert.equal(error.code, code, `期望错误码 ${code}，实际 ${error.code}：${error.message}`);
    return error;
  }
  throw new assert.AssertionError({ message: `期望抛出 ${code}，但没有抛错` });
}

function runScenario(recordsDirectory) {
  const transcript = [];
  const log = (minute, title, detail) => transcript.push({ minute, title, detail: detail ?? null });
  const state = newState(recordsDirectory);
  const D = domain;

  // ---------- 0. 身份核对与任职岗位 ----------
  const posts = D.staffPosts(state.registry, 'p6');
  log(1, 'p6 在集团内的兼任岗位（授权前必须选定企业+权限）', posts);
  assert.deepEqual(posts.map((p) => p.staffId).sort(), ['staff-x', 'staff-y']);
  expectError('installation_mismatch', () => D.verifyAgent(state.registry, 'a7', 'i-wrong'));
  log(1, '助手身份可核对到实际服务与安装实例：a7/i1/firm-x、a8/i2/firm-x', state.registry.agents);

  // ---------- 1. 授权：企业与权限必须落在具体任职资格上 ----------
  const dlgOld = D.issueDelegation(state, {
    staffId: 'staff-x', agentId: 'a7', installation: 'i1',
    company: 'firm-x', period: 'p4', permissions: ['prepare', 'confirm', 'file'],
    startMinute: 2, endMinute: 52, at: 2,
  });
  log(2, 'staff-x(p6) 授权旧助手 a7 在 firm-x/p4 代办（prepare+confirm+file，至第52分钟）', dlgOld);
  // staff-y 只有 prepare：不能凭它索取 confirm/file（agent 校验顺序里权限先于跨企业判定）
  expectError('permission_not_held', () => D.issueDelegation(state, {
    staffId: 'staff-y', agentId: 'a8', installation: 'i2',
    company: 'firm-y', period: 'p4', permissions: ['file'], startMinute: 2, endMinute: 10, at: 2,
  }));
  // 助手绑定在 firm-x，不能拿 firm-y 的授权（即便请求的权限该资格本来就持有）
  expectError('company_mismatch', () => D.issueDelegation(state, {
    staffId: 'staff-y', agentId: 'a7', installation: 'i1',
    company: 'firm-y', period: 'p4', permissions: ['prepare'], startMinute: 2, endMinute: 10, at: 2,
  }));
  // 授权不能超出资格有效期（until=53，到期分钟不计入）
  expectError('mandate_inactive', () => D.issueDelegation(state, {
    staffId: 'staff-x', agentId: 'a7', installation: 'i1',
    company: 'firm-x', period: 'p4', permissions: ['prepare'], startMinute: 2, endMinute: 53, at: 2,
  }));
  log(2, '越权申请全部被拒：索取未持有权限、跨企业绑定、超出资格有效期', { rejected: 3 });

  // 新助手只给查询+填报（file 留给后续新授权演示）
  const dlgNewPrepare = D.issueDelegation(state, {
    staffId: 'staff-x', agentId: 'a8', installation: 'i2',
    company: 'firm-x', period: 'p4', permissions: ['prepare'],
    startMinute: 2, endMinute: 52, at: 2,
  });
  log(2, '另给新助手 a8 仅 prepare 授权，用于演示“查询/填报授权不等于递交授权”', dlgNewPrepare);

  // ---------- 2. 填报：只能动自己获准的企业/申报期 ----------
  const prepared = D.prepareRevision(state, {
    agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p4', at: 3,
  });
  log(3, 'a7 按当前修订 rb 填报 firm-x/p4 草稿（同申报期可反复重提）', prepared.draft);
  // a8 只有 prepare，没有 file
  expectError('permission_denied', () => D.fileFiling(state, {
    agentId: 'a8', installation: 'i2', company: 'firm-x', period: 'p4', at: 3,
  }));
  // 未授权企业一律拒绝
  expectError('no_delegation', () => D.prepareRevision(state, {
    agentId: 'a7', installation: 'i1', company: 'firm-y', period: 'p4', at: 3,
  }));

  // ---------- 3. 确认延迟：需要本人确认，助手不能提前递交 ----------
  const delayed = D.confirmFields(state, {
    agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p4', at: 4,
    fields: { address: 'z1', basis: 'b2' }, delayUntil: 9,
  });
  log(4, 'p6 通过 a7 发起确认，但模拟窗口延迟到第9分钟才生效', delayed);
  let status = D.supervisorStatus(state, 'firm-x', 'p4', 5);
  log(5, '主管视图：确认延迟中', { code: status.code, label: status.label, fields: status.fields });
  assert.equal(status.code, 'needs_confirmation');
  expectError('needs_confirmation', () => D.fileFiling(state, {
    agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p4', at: 5,
  }));
  const effects9 = D.advanceWindow(state, 9);
  log(9, '窗口时钟推进：延迟确认生效', effects9);
  assert.deepEqual(effects9.confirmations, [delayed.id]);
  status = D.supervisorStatus(state, 'firm-x', 'p4', 9);
  assert.equal(status.code, 'ready_to_file');

  // ---------- 4. 签收失败：只重试原笔，不产生第二笔 ----------
  D.setWindowScript(state, { company: 'firm-x', period: 'p4', failAcks: 1, deferMinutes: 3, outcome: 'accepted' });
  const sub = D.fileFiling(state, { agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p4', at: 10 });
  log(10, 'a7 整份递交，窗口首次签收失败', D.submissionView(sub));
  assert.equal(sub.status, D.STATUS.ACK_FAILED);
  status = D.supervisorStatus(state, 'firm-x', 'p4', 11);
  assert.equal(status.code, 'awaiting_window');
  log(11, '主管视图：已有一笔申报待窗口答复（签收失败，须重试原笔）', { label: status.label, submission: status.submission.id });
  // 在途期间禁止再递交
  expectError('in_flight', () => D.fileFiling(state, {
    agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p4', at: 11,
  }));
  const retried = D.retryAcknowledgement(state, {
    agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p4', submissionId: sub.id, at: 12,
  });
  assert.equal(retried.id, sub.id);
  assert.equal(retried.status, D.STATUS.PENDING_REPLY);
  log(12, '接续成功：仍是原笔 sub，状态转待答复', D.submissionView(retried));

  // ---------- 5. 已发出未得结果：查原笔，不允许换助手重交 ----------
  const queried = D.queryReceipt(state, {
    agentId: 'a8', installation: 'i2', company: 'firm-x', period: 'p4', at: 13,
  });
  assert.equal(queried.id, sub.id);
  log(13, 'a8 凭 prepare 授权查询回执，拿到的是原笔状态（查询授权不含递交权）', D.submissionView(queried));
  // 即便给 a8 file 授权，在途笔也挡住新递交（先结束其 prepare 授权，避免同事项多份有效授权）
  D.endDelegation(state, { delegationId: dlgNewPrepare.id, at: 13, reason: 'replaced' });
  const dlgNewFile = D.issueDelegation(state, {
    staffId: 'staff-x', agentId: 'a8', installation: 'i2',
    company: 'firm-x', period: 'p4', permissions: ['file'],
    startMinute: 13, endMinute: 52, at: 13,
  });
  expectError('in_flight', () => D.fileFiling(state, {
    agentId: 'a8', installation: 'i2', company: 'firm-x', period: 'p4', at: 13,
  }));
  log(13, 'a8 即使取得 file 授权，也因在途笔被挡，不能重复递交', dlgNewFile);

  const effects15 = D.advanceWindow(state, 15);
  assert.deepEqual(effects15.replies, [{ submissionId: sub.id, status: 'accepted' }]);
  log(15, '窗口答复：受理', D.submissionView(D.latestSubmission(state, 'firm-x', 'p4')));

  // ---------- 6. 补录后已签内容过期：标明需重签，只接受整份完成确认的申报 ----------
  // 手工模拟一份“补录”：在登记修订之外新增运行期草稿值（basis 由 b2 变为 b3）
  D.prepareRevision(state, {
    agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p4', at: 20,
    fields: { address: 'z1', basis: 'b3' },
  });
  const resign = D.fieldsNeedingResign(state, 'firm-x', 'p4');
  log(20, 'basis 被补录为 b3，系统标明需要重新签的内容', resign);
  assert.deepEqual(resign, [{ field: 'basis', reason: 'stale', signedValue: 'b2', currentValue: 'b3' }]);
  expectError('needs_confirmation', () => D.fileFiling(state, {
    agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p4', at: 20,
  }));
  D.confirmFields(state, {
    agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p4', at: 21,
    fields: { basis: 'b3' },
  });
  assert.deepEqual(D.fieldsNeedingResign(state, 'firm-x', 'p4'), []);
  log(21, 'p6 仅就 basis=b3 重新签，address 的旧签仍然有效，整份恢复可递交', null);

  // ---------- 7. 撤权/换助手/结束代办：旧助手不能再用旧草稿完成新递交 ----------
  D.endDelegation(state, { delegationId: dlgOld.id, at: 30, reason: 'revoked' });
  log(30, '结束 a7 的授权（撤权）', { delegationId: dlgOld.id });
  expectError('delegation_ended', () => D.prepareRevision(state, {
    agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p4', at: 31,
  }));
  expectError('delegation_ended', () => D.fileFiling(state, {
    agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p4', at: 31,
  }));
  log(31, 'a7 持旧授权的任何新动作都被拒绝（填报/递交同理）', { rejected: 2 });
  // 授权期届满：a8 的 file 授权 endMinute=52，第53分钟状态为过期（另一份此前已手动结束）
  assert.equal(D.delegationStatus(state, dlgNewFile, 52).code, 'active');
  assert.equal(D.delegationStatus(state, dlgNewFile, 53).code, 'expired');
  // 资格自然到期（until=53，到期分钟不计入）：即便授权期名义上覆盖该分钟也同步失效
  // 资格自然到期（until=53，到期分钟不计入）：登记一个授权期名义上覆盖第53分钟的委托，
  // 状态仍应判为 lapsed（实际系统中授权登记本身会被拦截，这里直接构造以验证状态规则）
  state.ledger.delegations.push({
    id: 'dlg-lapse-probe', staffId: 'staff-x', person: 'p6',
    agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p4',
    permissions: ['prepare'], startMinute: 40, endMinute: 60,
    status: 'active', endedAt: null, endReason: null,
  });
  assert.equal(D.delegationStatus(state, state.ledger.delegations.at(-1), 52).code, 'active');
  assert.equal(D.delegationStatus(state, state.ledger.delegations.at(-1), 53).code, 'lapsed');
  log(53, 'staff-x 资格到期（第53分钟不计入有效时段），覆盖该时点的授权同步失效；授权期自身也会过期', { staff: 'staff-x', until: 53 });

  // ---------- 8. 继任资格 next-x 后，新助手在新授权下接续 ----------
  const dlgNext = D.issueDelegation(state, {
    staffId: 'next-x', agentId: 'a8', installation: 'i2',
    company: 'firm-x', period: 'p4', permissions: ['prepare', 'confirm', 'file'],
    startMinute: 54, endMinute: 74, at: 54,
  });
  // p3 只给查询用授权（查询授权不授予 p4 的任何权限）
  D.issueDelegation(state, {
    staffId: 'next-x', agentId: 'a8', installation: 'i2',
    company: 'firm-x', period: 'p3', permissions: ['prepare'],
    startMinute: 54, endMinute: 74, at: 54,
  });
  D.prepareRevision(state, {
    agentId: 'a8', installation: 'i2', company: 'firm-x', period: 'p4', at: 55,
    fields: { address: 'z1', basis: 'b3' },
  });
  // 登记资料中的旧人工签（address=z1/basis=b1）对新内容已过期，整份重新确认
  D.confirmFields(state, {
    agentId: 'a8', installation: 'i2', company: 'firm-x', period: 'p4', at: 56,
    fields: { address: 'z1', basis: 'b3' },
  });
  assert.deepEqual(D.fieldsNeedingResign(state, 'firm-x', 'p4'), []);
  D.setWindowScript(state, { company: 'firm-x', period: 'p4', failAcks: 0, deferMinutes: 2, outcome: 'accepted' });
  const sub2 = D.fileFiling(state, { agentId: 'a8', installation: 'i2', company: 'firm-x', period: 'p4', at: 57 });
  log(57, '继任授权下 a8 完成新一笔递交（上一笔已受理，不构成在途冲突）', D.submissionView(sub2));
  assert.equal(sub2.agentId, 'a8');
  D.advanceWindow(state, 59);
  assert.equal(D.latestSubmission(state, 'firm-x', 'p4').status, 'accepted');

  // ---------- 9. 历史在途笔 sent-p3：始终查原笔 ----------
  const p3 = D.queryReceipt(state, {
    agentId: 'a8', installation: 'i2', company: 'firm-x', period: 'p3', at: 58,
  });
  assert.equal(p3.id, 'sent-p3');
  assert.equal(p3.status, 'acked_pending');
  log(58, '登记资料中的 sent-p3 已签收待答复，助手只能查询原笔', D.submissionView(p3));
  // a8 没有 p3 授权时查询应被拒
  expectError('no_delegation', () => D.queryReceipt(state, {
    agentId: 'a7', installation: 'i1', company: 'firm-x', period: 'p3', at: 58,
  }));

  // ---------- 10. 窗口退回补正：主管视图为“本公司资料待补” ----------
  // 构造一笔补正结局（沿用 dlgNext 授权，不再另发授权以免同事项出现多份有效授权）
  D.setWindowScript(state, {
    company: 'firm-x', period: 'p4', failAcks: 0, deferMinutes: 1, outcome: 'correction',
    correctionFields: ['basis'],
  });
  const sub3 = D.fileFiling(state, { agentId: 'a8', installation: 'i2', company: 'firm-x', period: 'p4', at: 61 });
  D.advanceWindow(state, 62);
  assert.equal(sub3.status, 'correction_required');
  status = D.supervisorStatus(state, 'firm-x', 'p4', 62);
  assert.equal(status.code, 'needs_supplement');
  log(62, '窗口退回补正，主管视图归入“本公司资料待补”', { label: status.label, correctionFields: status.correctionFields });

  // ---------- 11. 资料待补（缺字段）视图 ----------
  D.prepareRevision(state, {
    agentId: 'a8', installation: 'i2', company: 'firm-x', period: 'p4', at: 63,
    fields: { address: 'z1' },
  });
  const gaps = D.draftGaps(state, 'firm-x', 'p4');
  assert.deepEqual(gaps, [{ field: 'basis', reason: 'missing' }]);
  status = D.supervisorStatus(state, 'firm-x', 'p4', 63);
  assert.equal(status.code, 'needs_supplement');
  log(63, '补录缺 basis，主管视图为“本公司资料待补”；草稿缺口单列', {
    label: status.label,
    gaps,
    correctionFields: status.correctionFields,
  });

  const actorCheck = D.supervisorStatus(state, 'firm-x', 'p4', 63).actors;
  assert.ok(actorCheck.some((a) => a.agent.id === 'a8' && a.status === 'active'));
  assert.ok(actorCheck.some((a) => a.agent.id === 'a7' && a.status === 'ended'));

  return {
    transcript,
    eventCount: state.ledger.events.length,
    finalStatus: D.supervisorStatus(state, 'firm-x', 'p4', 63),
    submissions: state.ledger.submissions.map(D.submissionView),
  };
}

module.exports = { runScenario, expectError };
