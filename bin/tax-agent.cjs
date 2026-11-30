#!/usr/bin/env node
'use strict';

// 本地模拟窗口的命令行入口：在项目内办授权、填报、确认与递交，并模拟签收失败、确认延迟和接续。
const { parseArgs } = require('node:util');
const { join } = require('node:path');
const domain = require('../lib/domain.cjs');
const { loadState, saveState } = require('../lib/store.cjs');

const DEFAULTS = {
  records: join(__dirname, '..', 'records'),
  state: join(__dirname, '..', '.state', 'ledger.json'),
};

const TIME_COMMANDS = new Set([
  'delegate', 'end', 'prepare', 'confirm', 'file', 'retry', 'query', 'tick', 'status',
]);

function parse(argv) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      records: { type: 'string' }, state: { type: 'string' },
      at: { type: 'string' }, person: { type: 'string' },
      staff: { type: 'string' }, agent: { type: 'string' }, installation: { type: 'string' },
      company: { type: 'string' }, period: { type: 'string' },
      permissions: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' },
      delegation: { type: 'string' }, reason: { type: 'string' },
      fields: { type: 'string' }, 'delay-until': { type: 'string' },
      submission: { type: 'string' },
      'fail-acks': { type: 'string' }, 'defer-minutes': { type: 'string' },
      outcome: { type: 'string' }, 'correction-fields': { type: 'string' },
    },
  });
  return { command, values };
}

function minute(value, name) {
  if (value === undefined || value === '') throw new domain.DomainError('bad_time', `缺少参数 --${name}`);
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new domain.DomainError('bad_time', `--${name} 必须是非负整数分钟`);
  return n;
}

function actor(values) {
  for (const key of ['agent', 'installation', 'company', 'period']) {
    if (!values[key]) throw new domain.DomainError('bad_args', `缺少参数 --${key}`);
  }
  return {
    agentId: values.agent, installation: values.installation,
    company: values.company, period: values.period,
  };
}

function parseFields(values) {
  if (!values.fields) return undefined;
  try {
    const parsed = JSON.parse(values.fields);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    throw new domain.DomainError('bad_args', '--fields 必须是 JSON 对象，例如 \'{"address":"z1"}\'');
  }
}

function main(rawArgv) {
  const { command, values } = parse(rawArgv);
  if (!command) throw new domain.DomainError('bad_args', '缺少子命令，可用：posts delegate end prepare confirm file retry query tick status script events scenario');

  const recordsDir = values.records ?? DEFAULTS.records;
  const ledgerPath = values.state ?? DEFAULTS.state;
  const at = TIME_COMMANDS.has(command) ? minute(values.at, 'at') : null;
  // scenario 自带独立内存态，不落台账
  const state = command === 'scenario' ? null : loadState(recordsDir, ledgerPath);
  let output;

  switch (command) {
    case 'posts': {
      if (!values.person) throw new domain.DomainError('bad_args', '缺少参数 --person');
      output = domain.staffPosts(state.registry, values.person);
      break;
    }
    case 'delegate': {
      if (!values.staff || !values.agent || !values.installation || !values.company || !values.period) {
        throw new domain.DomainError('bad_args', 'delegate 需要 --staff --agent --installation --company --period');
      }
      if (!values.permissions) throw new domain.DomainError('bad_args', '缺少参数 --permissions（逗号分隔）');
      const start = minute(values.start ?? values.at, 'start');
      const endRaw = values.end ?? '';
      output = domain.issueDelegation(state, {
        staffId: values.staff, agentId: values.agent, installation: values.installation,
        company: values.company, period: values.period,
        permissions: values.permissions.split(',').map((s) => s.trim()).filter(Boolean),
        startMinute: start,
        endMinute: endRaw === '' ? null : minute(endRaw, 'end'),
        at: at ?? start,
      });
      break;
    }
    case 'end': {
      if (!values.delegation) throw new domain.DomainError('bad_args', '缺少参数 --delegation');
      output = domain.endDelegation(state, { delegationId: values.delegation, at, reason: values.reason ?? 'ended' });
      break;
    }
    case 'prepare': {
      output = domain.prepareRevision(state, { ...actor(values), at, fields: parseFields(values) });
      break;
    }
    case 'confirm': {
      output = domain.confirmFields(state, {
        ...actor(values), at,
        fields: parseFields(values) ?? {},
        delayUntil: values['delay-until'] !== undefined ? minute(values['delay-until'], 'delay-until') : undefined,
      });
      break;
    }
    case 'file': {
      output = domain.fileFiling(state, { ...actor(values), at });
      break;
    }
    case 'retry': {
      if (!values.submission) throw new domain.DomainError('bad_args', '缺少参数 --submission');
      output = domain.retryAcknowledgement(state, { ...actor(values), at, submissionId: values.submission });
      break;
    }
    case 'query': {
      output = domain.queryReceipt(state, { ...actor(values), at, submissionId: values.submission });
      break;
    }
    case 'tick': {
      output = domain.advanceWindow(state, at);
      break;
    }
    case 'status': {
      if (!values.company || !values.period) throw new domain.DomainError('bad_args', 'status 需要 --company --period --at');
      output = domain.supervisorStatus(state, values.company, values.period, at);
      break;
    }
    case 'script': {
      if (!values.company || !values.period) throw new domain.DomainError('bad_args', 'script 需要 --company --period');
      output = domain.setWindowScript(state, {
        company: values.company, period: values.period,
        failAcks: values['fail-acks'] !== undefined ? minute(values['fail-acks'], 'fail-acks') : 0,
        deferMinutes: values['defer-minutes'] !== undefined ? minute(values['defer-minutes'], 'defer-minutes') : 0,
        outcome: values.outcome ?? 'accepted',
        correctionFields: values['correction-fields'] ? values['correction-fields'].split(',').map((s) => s.trim()) : [],
      });
      break;
    }
    case 'events': {
      output = state.ledger.events;
      break;
    }
    case 'scenario': {
      const { runScenario } = require('../lib/scenario.cjs');
      output = runScenario(recordsDir);
      break;
    }
    default:
      throw new domain.DomainError('bad_args', `未知子命令：${command}`);
  }

  if (state) saveState(state, ledgerPath);
  console.log(JSON.stringify(output, null, 2));
}

try {
  main(process.argv.slice(2));
} catch (error) {
  if (error instanceof domain.DomainError) {
    console.error(`[${error.code}] ${error.message}`);
    process.exit(2);
  }
  throw error;
}
