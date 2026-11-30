'use strict';

// 税务代办领域引擎：所有规则集中在此，不做任何文件 I/O，时间一律由调用方显式传入（相对分钟）。
// 登记资料（records/）是只读事实；运行期台账（委托、草稿、确认、递交、事件）由调用方持久化。

class DomainError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
  }
}

// 资格权限 -> 可执行动作
const PERMISSIONS = Object.freeze(['prepare', 'confirm', 'file']);

// 表单必填字段（按表单类型；未登记类型默认取当前修订的全部字段）
const REQUIRED_FIELDS = Object.freeze({
  original: ['address', 'basis'],
});

// 递交状态
const STATUS = Object.freeze({
  ACK_FAILED: 'ack_failed', // 已发出但窗口签收失败，原笔可重试
  PENDING_REPLY: 'pending_reply', // 窗口已签收，待答复
  ACKED_PENDING: 'acked_pending', // 登记资料中的历史在途笔
  ACCEPTED: 'accepted',
  REJECTED: 'rejected',
  CORRECTION: 'correction_required', // 窗口答复要求补正（终态，可补正后另立一笔）
});

// 仍在途、等待窗口或等待重试的状态：同企业同申报期存在这些状态时禁止新递交
const IN_FLIGHT = new Set([STATUS.ACK_FAILED, STATUS.PENDING_REPLY, STATUS.ACKED_PENDING]);
// 窗口已给出结论的终态
const TERMINAL = new Set([STATUS.ACCEPTED, STATUS.REJECTED, STATUS.CORRECTION]);

// ---------- 登记资料装载 ----------

function loadRegistry(records) {
  // records: { representatives: [], periods: [], receipts: [] }
  const mandates = records.representatives
    .filter((r) => r.person !== undefined)
    .map((r) => ({ ...r }));
  const agents = records.representatives
    .filter((r) => r.agent !== undefined)
    .map((r) => ({ ...r }));

  const definitions = records.periods.filter((r) => r.form !== undefined).map((r) => ({ ...r }));
  const revisions = records.periods.filter((r) => r.revision !== undefined).map((r) => ({ ...r }));
  const reviews = records.periods.filter((r) => r.covers !== undefined).map((r) => ({ ...r }));

  const gateway = records.receipts.find((r) => r.window !== undefined)
    ? { ...records.receipts.find((r) => r.window !== undefined) }
    : null;
  const seedSubmissions = records.receipts
    .filter((r) => r.window === undefined)
    .map((r) => ({
      id: r.id,
      company: r.company,
      period: r.period,
      revision: r.revision,
      agentId: r.agent,
      staffId: null,
      person: null,
      window: gateway ? gateway.window : 'mock-tax',
      filedAt: r.sent_at,
      attempts: 1,
      status: r.acknowledged_at !== undefined ? STATUS.ACKED_PENDING : STATUS.ACK_FAILED,
      ackAt: r.acknowledged_at ?? null,
      replyAt: null,
      replyDueAt: null,
      correctionFields: null,
      seed: true,
      trace: [
        { at: r.sent_at, event: 'sent' },
        ...(r.acknowledged_at !== undefined ? [{ at: r.acknowledged_at, event: 'acknowledged' }] : []),
      ],
    }));

  return { mandates, agents, definitions, revisions, reviews, gateway, seedSubmissions };
}

function createState(registry) {
  return {
    registry,
    ledger: {
      seq: 0,
      windowScripts: {},
      delegations: [],
      drafts: registry.revisions.slice(0, 1).map((rev) => ({
        // 种子草稿锚定首版修订，与登记资料中的人工确认（rev-a 口径）对齐；
        // 后续重提会把草稿推进到当前修订
        id: `draft:${rev.company}:${rev.period}`,
        company: rev.company,
        period: rev.period,
        revisionId: rev.id,
        fields: { ...rev.fields },
        updatedAt: null,
        updatedBy: null,
      })),
      confirmations: registry.reviews.map((review) => ({
        id: `review:${review.id}`,
        company: review.company,
        period: review.period,
        person: review.by,
        delegationId: null,
        fields: { ...review.covers },
        status: 'confirmed',
        requestedAt: null,
        confirmedAt: null,
        dueAt: null,
        seed: true,
      })),
      submissions: registry.seedSubmissions.map((s) => ({ ...s, trace: s.trace.map((t) => ({ ...t })) })),
      events: [],
    },
  };
}

function nextId(ledger, prefix) {
  ledger.seq += 1;
  return `${prefix}-${ledger.seq}`;
}

function recordEvent(ledger, at, type, actor, detail) {
  ledger.events.push({ id: nextId(ledger, 'evt'), at, type, actor, detail: { ...detail } });
}

// ---------- 身份与资格核对 ----------

// 任职资格有效区间：from_minute <= at < until（到期分钟不计入）
function mandateActive(mandate, at) {
  const from = mandate.from_minute ?? 0;
  const until = mandate.until ?? Number.POSITIVE_INFINITY;
  return at >= from && at < until;
}

function findMandate(registry, staffId) {
  const mandate = registry.mandates.find((m) => m.id === staffId);
  if (!mandate) throw new DomainError('unknown_mandate', `登记资料中没有任职资格 ${staffId}`);
  return mandate;
}

// 助手身份必须能核对到窗口登记中的实际服务（agent 编号 + 安装实例 + 绑定企业）
function verifyAgent(registry, agentId, installation) {
  const agent = registry.agents.find((a) => a.agent === agentId);
  if (!agent) throw new DomainError('unknown_agent', `登记资料中没有助手服务 ${agentId}`);
  if (agent.installation !== installation) {
    throw new DomainError('installation_mismatch', `助手 ${agentId} 的安装实例应为 ${agent.installation}，与提交的 ${installation} 不符`);
  }
  return agent;
}

// 同一自然人在集团内的全部任职，授权时据此明确“哪家企业的哪项权限”
function staffPosts(registry, person) {
  return registry.mandates
    .filter((m) => m.person === person)
    .map((m) => ({
      staffId: m.id,
      person: m.person,
      company: m.company,
      permissions: [...m.permissions],
      fromMinute: m.from_minute ?? 0,
      until: m.until ?? null,
    }));
}

// ---------- 授权（委托） ----------

function issueDelegation(state, input) {
  const { registry, ledger } = state;
  const { staffId, agentId, installation, company, period, permissions, startMinute, endMinute, at } = input;

  const mandate = findMandate(registry, staffId);
  const agent = verifyAgent(registry, agentId, installation);

  if (!Array.isArray(permissions) || permissions.length === 0) {
    throw new DomainError('bad_permissions', '授权至少要包含一项权限');
  }
  const held = new Set(mandate.permissions);
  const unsupported = permissions.filter((p) => !PERMISSIONS.includes(p));
  if (unsupported.length) throw new DomainError('bad_permissions', `未知权限：${unsupported.join(', ')}`);
  const notHeld = permissions.filter((p) => !held.has(p));
  if (notHeld.length) {
    throw new DomainError('permission_not_held', `任职资格 ${staffId} 不含权限：${notHeld.join(', ')}（该资格仅有 ${mandate.permissions.join(', ')}）`);
  }
  if (mandate.company !== company) {
    throw new DomainError('company_mismatch', `任职资格 ${staffId} 属于 ${mandate.company}，不能用于 ${company} 的授权`);
  }
  if (agent.company !== company) {
    throw new DomainError('company_mismatch', `助手 ${agentId} 登记在 ${agent.company}，不能接受 ${company} 的授权`);
  }
  if (!Number.isInteger(startMinute) || startMinute < 0) {
    throw new DomainError('bad_time', '起始分钟无效');
  }
  if (endMinute !== null && (!Number.isInteger(endMinute) || endMinute < startMinute)) {
    throw new DomainError('bad_time', '结束分钟无效或早于起始分钟');
  }
  if (!mandateActive(mandate, startMinute)) {
    throw new DomainError('mandate_inactive', `授权起始 ${startMinute} 不在资格 ${staffId} 的有效时段内`);
  }
  if (mandate.until !== undefined && endMinute !== null && endMinute >= mandate.until) {
    throw new DomainError('mandate_inactive', `授权结束分钟 ${endMinute} 不得晚于资格到期分钟（到期分钟 ${mandate.until} 不计入有效时段）`);
  }
  if (at !== undefined && at < startMinute) {
    throw new DomainError('bad_time', '登记时间早于授权起始分钟');
  }
  const knownPeriods = new Set(registry.definitions.map((d) => `${d.company}:${d.period}`));
  if (registry.gateway) for (const p of registry.gateway.periods) knownPeriods.add(`${company}:${p}`);
  if (knownPeriods.size && !knownPeriods.has(`${company}:${period}`)) {
    throw new DomainError('unknown_period', `登记资料中没有 ${company} 的申报期 ${period}`);
  }

  const delegation = {
    id: nextId(ledger, 'dlg'),
    staffId,
    person: mandate.person,
    agentId,
    installation,
    company,
    period,
    permissions: [...new Set(permissions)],
    startMinute,
    endMinute,
    status: 'active',
    endedAt: null,
    endReason: null,
  };
  ledger.delegations.push(delegation);
  recordEvent(ledger, at ?? startMinute, 'delegation_issued', { agentId, staffId }, {
    delegationId: delegation.id, company, period, permissions: delegation.permissions,
  });
  return delegation;
}

function delegationStatus(state, delegation, at) {
  if (delegation.status === 'ended') return { code: 'ended', reason: delegation.endReason };
  if (at < delegation.startMinute) return { code: 'not_started' };
  if (delegation.endMinute !== null && at > delegation.endMinute) return { code: 'expired' };
  const mandate = findMandate(state.registry, delegation.staffId);
  if (!mandateActive(mandate, at)) return { code: 'lapsed' };
  return { code: 'active' };
}

// 动作授权：助手身份 + 有效委托 + 企业/申报期匹配 + 具体权限
function authorize(state, input) {
  const { registry, ledger } = state;
  const { agentId, installation, company, period, permission, at } = input;
  verifyAgent(registry, agentId, installation);

  const matches = ledger.delegations.filter((d) =>
    d.agentId === agentId && d.company === company && d.period === period);
  const active = matches.filter((d) => delegationStatus(state, d, at).code === 'active');

  if (active.length === 0) {
    const codes = matches.map((d) => delegationStatus(state, d, at).code);
    if (codes.includes('ended')) {
      throw new DomainError('delegation_ended', '该助手的授权已结束（撤权/换助手/代办终止），不能再处理该事项');
    }
    if (codes.includes('lapsed')) {
      throw new DomainError('mandate_inactive', '发起人任职资格已不在有效时段，对应授权同步失效');
    }
    if (codes.includes('expired')) {
      throw new DomainError('delegation_expired', '该助手的授权已超过授权期');
    }
    throw new DomainError('no_delegation', `助手 ${agentId} 在 ${company}/${period} 没有有效授权`);
  }
  if (active.length > 1) {
    throw new DomainError('ambiguous_delegation', `助手 ${agentId} 在 ${company}/${period} 存在多份有效授权，请先结束多余授权`);
  }
  const delegation = active[0];
  const mandate = findMandate(registry, delegation.staffId);
  if (!mandateActive(mandate, at)) {
    throw new DomainError('mandate_inactive', `发起人任职资格 ${mandate.id} 已不在有效时段`);
  }
  if (permission !== null && !delegation.permissions.includes(permission)) {
    throw new DomainError('permission_denied', `授权 ${delegation.id} 不含 ${permission} 权限（当前权限：${delegation.permissions.join(', ')}）`);
  }
  return { delegation, mandate };
}

function endDelegation(state, input) {
  const { ledger } = state;
  const { delegationId, at, reason } = input;
  const delegation = ledger.delegations.find((d) => d.id === delegationId);
  if (!delegation) throw new DomainError('unknown_delegation', `没有授权 ${delegationId}`);
  if (delegation.status === 'ended') throw new DomainError('already_ended', `授权 ${delegationId} 已结束`);
  delegation.status = 'ended';
  delegation.endedAt = at;
  delegation.endReason = reason ?? 'ended';
  recordEvent(ledger, at, 'delegation_ended', { agentId: delegation.agentId, staffId: delegation.staffId }, {
    delegationId, reason: delegation.endReason,
  });
  return delegation;
}

// ---------- 草稿与修订 ----------

function currentRevision(registry, company, period) {
  const list = registry.revisions.filter((r) => r.company === company && r.period === period);
  if (list.length === 0) return null;
  return list[list.length - 1];
}

function requiredFieldNames(registry, company, period) {
  const definition = registry.definitions.find((d) => d.company === company && d.period === period);
  if (definition && REQUIRED_FIELDS[definition.form]) return REQUIRED_FIELDS[definition.form];
  const rev = currentRevision(registry, company, period);
  return rev ? Object.keys(rev.fields) : [];
}

function getDraft(state, company, period) {
  return state.ledger.drafts.find((d) => d.company === company && d.period === period) ?? null;
}

// 按当前修订重提草稿（同一申报期可反复重提）
function prepareRevision(state, input) {
  const { registry, ledger } = state;
  const { agentId, installation, company, period, at, fields } = input;
  const { delegation } = authorize(state, { agentId, installation, company, period, permission: 'prepare', at });

  const rev = currentRevision(registry, company, period);
  if (!rev) throw new DomainError('unknown_revision', `${company}/${period} 没有可填报的修订稿`);

  let draft = getDraft(state, company, period);
  if (!draft) {
    draft = { id: `draft:${company}:${period}`, company, period, revisionId: rev.id, fields: {}, updatedAt: null, updatedBy: null };
    ledger.drafts.push(draft);
  }
  const nextFields = fields !== undefined ? { ...fields } : { ...rev.fields };
  const unknown = Object.keys(nextFields).filter((k) => !(k in rev.fields));
  if (unknown.length) throw new DomainError('unknown_field', `修订 ${rev.id} 不含字段：${unknown.join(', ')}`);
  draft.revisionId = rev.id;
  draft.fields = nextFields;
  draft.updatedAt = at;
  draft.updatedBy = { agentId, staffId: delegation.staffId, delegationId: delegation.id };
  recordEvent(ledger, at, 'draft_prepared', { agentId, staffId: delegation.staffId }, {
    delegationId: delegation.id, revisionId: rev.id, fields: { ...nextFields },
  });
  return { draft, revision: rev };
}

// 资料待补：必填字段缺失
function draftGaps(state, company, period) {
  const draft = getDraft(state, company, period);
  const required = requiredFieldNames(state.registry, company, period);
  if (!draft) return required.map((field) => ({ field, reason: 'missing' }));
  return required
    .filter((field) => draft.fields[field] === undefined || draft.fields[field] === null || draft.fields[field] === '')
    .map((field) => ({ field, reason: 'missing' }));
}

// ---------- 人工确认 ----------

// 哪些字段需要重新确认：stale=已签内容被补录覆盖；pending=确认延迟尚未生效；missing=从未签
function currentContent(state, company, period) {
  // 以当前草稿为准（补录直接改草稿）；尚无草稿时回退到登记修订
  const draft = getDraft(state, company, period);
  if (draft) return { source: 'draft', id: draft.revisionId, fields: draft.fields };
  const rev = currentRevision(state.registry, company, period);
  return rev ? { source: 'revision', id: rev.id, fields: rev.fields } : null;
}

function fieldsNeedingResign(state, company, period) {
  const content = currentContent(state, company, period);
  if (!content) return [];
  const latest = new Map();
  for (const cfm of state.ledger.confirmations.filter((c) => c.company === company && c.period === period)) {
    for (const [field, value] of Object.entries(cfm.fields)) {
      const prior = latest.get(field);
      const order = cfm.requestedAt ?? cfm.confirmedAt ?? -1;
      if (!prior || order >= prior.order) latest.set(field, { cfm, value, order });
    }
  }
  const result = [];
  for (const [field, value] of Object.entries(content.fields)) {
    const entry = latest.get(field);
    if (!entry) {
      result.push({ field, reason: 'missing' });
    } else if (entry.cfm.status === 'pending') {
      result.push({ field, reason: 'pending', dueAt: entry.cfm.dueAt });
    } else if (entry.value !== value) {
      result.push({ field, reason: 'stale', signedValue: entry.value, currentValue: value });
    }
  }
  return result;
}

function confirmFields(state, input) {
  const { registry, ledger } = state;
  const { agentId, installation, company, period, fields, at, delayUntil } = input;
  const { delegation } = authorize(state, { agentId, installation, company, period, permission: 'confirm', at });
  const content = currentContent(state, company, period);
  if (!content) throw new DomainError('unknown_revision', `${company}/${period} 没有可确认的内容`);

  const entries = Object.entries(fields ?? {});
  if (entries.length === 0) throw new DomainError('bad_confirmation', '确认内容不能为空');
  for (const [field, value] of entries) {
    if (!(field in content.fields)) throw new DomainError('unknown_field', `当前填报内容不含字段：${field}`);
    if (content.fields[field] !== value) {
      throw new DomainError('value_mismatch', `字段 ${field} 当前填报值为 ${content.fields[field]}，不能按 ${value} 签收确认`);
    }
  }
  if (delayUntil !== undefined && (!Number.isInteger(delayUntil) || delayUntil <= at)) {
    throw new DomainError('bad_time', '确认延迟的生效分钟必须晚于当前分钟');
  }
  if (delayUntil !== undefined && registry.gateway && !registry.gateway.may_defer_reply) {
    throw new DomainError('window_no_defer', '该窗口不支持延迟答复');
  }

  const confirmation = {
    id: nextId(ledger, 'cfm'),
    company,
    period,
    person: delegation.person,
    delegationId: delegation.id,
    fields: Object.fromEntries(entries),
    status: delayUntil === undefined ? 'confirmed' : 'pending',
    requestedAt: at,
    confirmedAt: delayUntil === undefined ? at : null,
    dueAt: delayUntil ?? null,
  };
  ledger.confirmations.push(confirmation);
  recordEvent(ledger, at, 'confirmation_requested', { agentId, staffId: delegation.staffId }, {
    delegationId: delegation.id,
    fields: confirmation.fields,
    delayed: delayUntil !== undefined,
    dueAt: delayUntil ?? null,
  });
  return confirmation;
}

// ---------- 递交与回执 ----------

function latestSubmission(state, company, period) {
  const list = state.ledger.submissions.filter((s) => s.company === company && s.period === period);
  return list.length ? list[list.length - 1] : null;
}

function scriptKey(company, period) {
  return `${company}:${period}`;
}

function getScript(state, company, period) {
  return state.ledger.windowScripts[scriptKey(company, period)]
    ?? { failAcks: 0, deferMinutes: 5, outcome: 'accepted', correctionFields: [] };
}

function assertWindowAccepts(registry, company, period) {
  const gateway = registry.gateway;
  if (!gateway) throw new DomainError('no_window', '登记资料中没有模拟窗口');
  if (!gateway.periods.includes(period)) {
    throw new DomainError('window_period_rejected', `窗口 ${gateway.window} 不受理申报期 ${period}`);
  }
  return gateway;
}

// 整份申报递交：只接受“必填齐全 + 全部字段已按当前修订完成新鲜确认”的整份稿件
function fileFiling(state, input) {
  const { registry, ledger } = state;
  const { agentId, installation, company, period, at } = input;
  const { delegation } = authorize(state, { agentId, installation, company, period, permission: 'file', at });
  assertWindowAccepts(registry, company, period);

  const blocking = latestSubmission(state, company, period);
  if (blocking && IN_FLIGHT.has(blocking.status)) {
    throw new DomainError('in_flight', `申报期 ${period} 已有一笔在途递交 ${blocking.id}（${blocking.status}），请先查询原笔结果，不能重复递交`);
  }

  const gaps = draftGaps(state, company, period);
  if (gaps.length) {
    throw new DomainError('needs_supplement', `资料待补，缺字段：${gaps.map((g) => g.field).join(', ')}`);
  }
  const resign = fieldsNeedingResign(state, company, period);
  if (resign.length) {
    const detail = resign.map((r) => (r.reason === 'stale'
      ? `${r.field}（已签 ${r.signedValue} 被补录为 ${r.currentValue}，需重新签）`
      : r.reason === 'pending' ? `${r.field}（确认延迟，第 ${r.dueAt} 分钟才生效）` : `${r.field}（尚未签）`));
    throw new DomainError('needs_confirmation', `存在需要本人重新确认的内容：${detail.join('；')}`);
  }

  const rev = currentRevision(registry, company, period);
  const draft = getDraft(state, company, period);
  const script = getScript(state, company, period);
  if (script.deferMinutes > 0 && registry.gateway && !registry.gateway.may_defer_reply) {
    throw new DomainError('window_no_defer', '该窗口不支持延迟答复');
  }

  const submission = {
    id: nextId(ledger, 'sub'),
    company,
    period,
    revision: rev.id,
    agentId,
    staffId: delegation.staffId,
    person: delegation.person,
    window: registry.gateway.window,
    filedAt: at,
    attempts: 1,
    status: script.failAcks >= 1 ? STATUS.ACK_FAILED : STATUS.PENDING_REPLY,
    ackAt: script.failAcks >= 1 ? null : at,
    replyAt: null,
    replyDueAt: script.failAcks >= 1 ? null : at + script.deferMinutes,
    correctionFields: null,
    seed: false,
    script: { ...script },
    trace: [{ at, event: script.failAcks >= 1 ? 'sent_ack_failed' : 'sent_acknowledged' }],
  };
  ledger.submissions.push(submission);
  recordEvent(ledger, at, 'filing_sent', { agentId, staffId: delegation.staffId }, {
    delegationId: delegation.id, submissionId: submission.id, revision: rev.id, status: submission.status,
    draftRevision: draft.revisionId,
  });
  return submission;
}

// 签收失败后的接续：只能重试原笔，不会生成第二笔
function retryAcknowledgement(state, input) {
  const { ledger } = state;
  const { agentId, installation, company, period, submissionId, at } = input;
  const { delegation } = authorize(state, { agentId, installation, company, period, permission: 'file', at });
  const submission = ledger.submissions.find((s) => s.id === submissionId);
  if (!submission || submission.company !== company || submission.period !== period) {
    throw new DomainError('unknown_submission', `没有属于 ${company}/${period} 的递交 ${submissionId}`);
  }
  if (submission.status !== STATUS.ACK_FAILED) {
    throw new DomainError('not_retryable', `递交 ${submissionId} 状态为 ${submission.status}，不属于签收失败待重试`);
  }
  submission.attempts += 1;
  const script = submission.script ?? getScript(state, company, period);
  if (submission.attempts > script.failAcks) {
    submission.status = STATUS.PENDING_REPLY;
    submission.ackAt = at;
    submission.replyDueAt = at + script.deferMinutes;
    submission.trace.push({ at, event: 'acknowledged_on_retry' });
    recordEvent(ledger, at, 'ack_retry_succeeded', { agentId, staffId: delegation.staffId }, {
      delegationId: delegation.id, submissionId: submission.id, attempts: submission.attempts,
    });
  } else {
    submission.trace.push({ at, event: 'ack_retry_failed' });
    recordEvent(ledger, at, 'ack_retry_failed', { agentId, staffId: delegation.staffId }, {
      delegationId: delegation.id, submissionId: submission.id, attempts: submission.attempts,
    });
  }
  return submission;
}

// 回执查询：查询授权本身不授予填报/递交权限；在途笔始终返回原笔状态
function queryReceipt(state, input) {
  const { agentId, installation, company, period, at, submissionId } = input;
  authorize(state, { agentId, installation, company, period, permission: null, at });
  const submission = submissionId
    ? state.ledger.submissions.find((s) => s.id === submissionId)
    : latestSubmission(state, company, period);
  if (!submission || submission.company !== company || submission.period !== period) {
    throw new DomainError('unknown_submission', `${company}/${period} 查不到递交记录`);
  }
  return submission;
}

// 窗口时钟推进：到期的延迟确认生效、到期的窗口答复落账
function advanceWindow(state, at) {
  const { ledger } = state;
  const effects = { confirmations: [], replies: [] };

  for (const cfm of ledger.confirmations) {
    if (cfm.status === 'pending' && cfm.dueAt !== null && cfm.dueAt <= at) {
      cfm.status = 'confirmed';
      cfm.confirmedAt = at;
      cfm.trace = cfm.trace ?? [];
      cfm.trace.push({ at, event: 'delayed_confirmation_effective' });
      effects.confirmations.push(cfm.id);
      recordEvent(ledger, at, 'confirmation_effective', { agentId: 'window', staffId: null }, {
        confirmationId: cfm.id, person: cfm.person, fields: { ...cfm.fields },
      });
    }
  }

  for (const sub of ledger.submissions) {
    if (sub.status === STATUS.PENDING_REPLY && sub.replyDueAt !== null && sub.replyDueAt <= at) {
      const script = sub.script ?? { outcome: 'accepted', correctionFields: [] };
      if (script.outcome === 'accepted') sub.status = STATUS.ACCEPTED;
      else if (script.outcome === 'rejected') sub.status = STATUS.REJECTED;
      else sub.status = STATUS.CORRECTION;
      sub.replyAt = at;
      sub.correctionFields = script.outcome === 'correction' ? [...(script.correctionFields ?? [])] : null;
      sub.trace.push({ at, event: `window_reply_${sub.status}` });
      effects.replies.push({ submissionId: sub.id, status: sub.status });
      recordEvent(ledger, at, 'window_reply', { agentId: 'window', staffId: null }, {
        submissionId: sub.id, status: sub.status, correctionFields: sub.correctionFields,
      });
    }
  }
  return effects;
}

// ---------- 主管视图：一眼区分三类事项 ----------

function supervisorStatus(state, company, period, at) {
  const delegationViews = state.ledger.delegations
    .filter((d) => d.company === company && d.period === period)
    .map((d) => {
      const status = delegationStatus(state, d, at);
      return {
        delegationId: d.id,
        status: status.code,
        person: d.person,
        staffId: d.staffId,
        agent: { id: d.agentId, installation: d.installation },
        company: d.company,
        period: d.period,
        permissions: [...d.permissions],
        startMinute: d.startMinute,
        endMinute: d.endMinute,
      };
    });

  const submission = latestSubmission(state, company, period);
  const base = { company, period, at, actors: delegationViews };

  if (submission) {
    if (submission.status === STATUS.ACK_FAILED) {
      return { ...base, code: 'awaiting_window', label: '已有一笔申报待窗口答复（签收失败，须重试原笔）', submission: submissionView(submission) };
    }
    if (IN_FLIGHT.has(submission.status)) {
      return { ...base, code: 'awaiting_window', label: '已有一笔申报待窗口答复', submission: submissionView(submission) };
    }
    if (submission.status === STATUS.CORRECTION) {
      return {
        ...base,
        code: 'needs_supplement',
        label: '本公司资料待补（窗口退回补正）',
        submission: submissionView(submission),
        correctionFields: submission.correctionFields ?? [],
      };
    }
    if (submission.status === STATUS.ACCEPTED || submission.status === STATUS.REJECTED) {
      return { ...base, code: submission.status, label: submission.status === STATUS.ACCEPTED ? '申报已被窗口受理' : '申报已被窗口拒绝', submission: submissionView(submission) };
    }
  }

  const gaps = draftGaps(state, company, period);
  if (gaps.length) {
    return { ...base, code: 'needs_supplement', label: '本公司资料待补', gaps };
  }
  const resign = fieldsNeedingResign(state, company, period);
  if (resign.length) {
    return { ...base, code: 'needs_confirmation', label: '需要本人确认', fields: resign };
  }
  return { ...base, code: 'ready_to_file', label: '整份申报已完成确认，可以递交' };
}

function submissionView(submission) {
  return {
    id: submission.id,
    status: submission.status,
    window: submission.window,
    revision: submission.revision,
    agentId: submission.agentId,
    staffId: submission.staffId,
    person: submission.person,
    filedAt: submission.filedAt,
    attempts: submission.attempts,
    ackAt: submission.ackAt,
    replyDueAt: submission.replyDueAt,
    replyAt: submission.replyAt,
    correctionFields: submission.correctionFields,
    seed: submission.seed ?? false,
    trace: submission.trace.map((t) => ({ ...t })),
  };
}

function setWindowScript(state, input) {
  const { company, period, failAcks, deferMinutes, outcome, correctionFields } = input;
  if (!['accepted', 'rejected', 'correction'].includes(outcome)) {
    throw new DomainError('bad_script', `未知窗口结局：${outcome}`);
  }
  const script = {
    failAcks: failAcks ?? 0,
    deferMinutes: deferMinutes ?? 0,
    outcome,
    correctionFields: correctionFields ?? [],
  };
  state.ledger.windowScripts[scriptKey(company, period)] = script;
  return script;
}

module.exports = {
  DomainError,
  PERMISSIONS,
  STATUS,
  IN_FLIGHT,
  TERMINAL,
  loadRegistry,
  createState,
  mandateActive,
  verifyAgent,
  staffPosts,
  issueDelegation,
  delegationStatus,
  authorize,
  endDelegation,
  currentRevision,
  requiredFieldNames,
  getDraft,
  prepareRevision,
  draftGaps,
  fieldsNeedingResign,
  confirmFields,
  latestSubmission,
  fileFiling,
  retryAcknowledgement,
  queryReceipt,
  advanceWindow,
  supervisorStatus,
  submissionView,
  setWindowScript,
};
