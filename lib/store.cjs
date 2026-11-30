'use strict';

// 运行期台账存储：登记资料只读，台账（委托/草稿/确认/递交/事件）写入本地 JSON。
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { createState, loadRegistry } = require('./domain.cjs');
const { readSource } = require('../inventory.cjs');

function loadRecords(recordsDirectory) {
  return {
    representatives: readSource(join(recordsDirectory, 'representatives.json')),
    periods: readSource(join(recordsDirectory, 'periods.json')),
    receipts: readSource(join(recordsDirectory, 'receipts.json')),
  };
}

function newState(recordsDirectory) {
  return createState(loadRegistry(loadRecords(recordsDirectory)));
}

function loadState(recordsDirectory, ledgerPath) {
  const state = newState(recordsDirectory);
  try {
    const saved = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    if (saved.version !== 1 || !saved.ledger) throw new Error('台账版本或结构无法识别');
    // 种子数据始终以登记资料为准重新派生，台账只恢复运行期内容
    const savedLedger = saved.ledger;
    state.ledger.seq = savedLedger.seq ?? 0;
    state.ledger.windowScripts = savedLedger.windowScripts ?? {};
    state.ledger.delegations = savedLedger.delegations ?? [];
    // 种子草稿只作为未填报时的底本；一旦有运行期草稿，以运行期版本为准
    const runtimeDrafts = savedLedger.drafts ?? [];
    state.ledger.drafts = state.ledger.drafts
      .filter((seed) => !runtimeDrafts.some((d) => d.company === seed.company && d.period === seed.period))
      .concat(runtimeDrafts);
    state.ledger.confirmations = [
      ...state.ledger.confirmations,
      ...(savedLedger.confirmations ?? []).filter((c) => !c.seed),
    ];
    state.ledger.submissions = [
      ...state.ledger.submissions,
      ...(savedLedger.submissions ?? []).filter((s) => !s.seed),
    ];
    state.ledger.events = savedLedger.events ?? [];
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return state;
}

function saveState(state, ledgerPath) {
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const payload = {
    version: 1,
    savedAtMinute: null,
    ledger: {
      seq: state.ledger.seq,
      windowScripts: state.ledger.windowScripts,
      delegations: state.ledger.delegations,
      drafts: state.ledger.drafts.filter((d) => d.updatedAt !== null),
      confirmations: state.ledger.confirmations.filter((c) => !c.seed),
      submissions: state.ledger.submissions.filter((s) => !s.seed),
      events: state.ledger.events,
    },
  };
  writeFileSync(ledgerPath, `${JSON.stringify(payload, null, 2)}\n`);
}

module.exports = { loadRecords, newState, loadState, saveState };
