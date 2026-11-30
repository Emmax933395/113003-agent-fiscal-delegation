# 报税助手的代办身份、授权与递交模拟

本地资料供登记核对使用。姓名、机构、稿件、材料与凭据引用均为合成代号。每份 JSON 为对象数组，`id` 在对应文件内唯一。时间用相对分钟表示。资格到期分钟不计入有效时段，记录时间和实际发生时间按各自字段读取。

## 资料与模块

- `records/representatives.json` 存放企业代表的任职范围（`staff-*`，含 `permissions` 与有效时段）与助手实例登记（`agent-*`，含服务编号、安装实例、绑定企业）。
- `records/periods.json` 存放申报期、草稿修订和已确认字段范围。
- `records/receipts.json` 存放模拟窗口登记（可延迟答复、受理哪些申报期）和一笔已签收待答复的历史递交。
- `lib/domain.cjs` 领域引擎：授权、填报、确认、递交、回执、主管视图的全部规则，纯函数、不做文件 I/O。
- `lib/store.cjs` 运行期台账：登记资料只读派生种子数据，委托/草稿/确认/递交/事件写入本地 JSON。
- `lib/scenario.cjs` 端到端剧本：在内存态演示并自检全部规则。
- `bin/tax-agent.cjs` 命令行入口。

使用 Node.js 22.23.4，无需安装第三方依赖。

```sh
npm test          # 27 个测试：登记索引 + 全部领域规则
npm run scenario  # 端到端剧本（24 步，含断言）
npm run inventory # 原有登记资料索引
```

## 规则如何落到代码

| 需求 | 规则与位置 |
| --- | --- |
| 助手身份可核对到实际服务和发起人 | `verifyAgent` 校验服务编号+安装实例+绑定企业；委托记录 `staffId/person/agentId/installation`，每个动作写事件日志 |
| 兼任多职时明确企业与权限 | `staffPosts` 列出自然人全部岗位；`issueDelegation` 必须指定具体任职资格、企业和权限，且权限须被该资格持有（`permission_not_held`），企业须同时匹配资格与助手（`company_mismatch`） |
| 查询授权不能用于提交/修改其他企业申报 | 动作经 `authorize` 校验“有效委托 + 企业/申报期 + 具体权限”；查询 `permission=null` 仅要求有效委托，不含 `prepare/file`；跨企业一律 `no_delegation/company_mismatch` |
| 同申报期草稿可重提 | `prepareRevision` 按当前修订反复覆盖草稿，记录修订号与操作委托 |
| 财务签过的内容被补录要标明重签 | `fieldsNeedingResign` 输出 `stale`（已签值被覆盖，附新旧值）、`pending`（确认延迟未生效）、`missing`（未签） |
| 只可提交已完成确认的整份申报 | `fileFiling` 依次拦截：在途笔 → 缺必填字段（`needs_supplement`）→ 有字段需重签（`needs_confirmation`），全部通过才整份递交 |
| 撤权/换助手/结束代办后旧助手不能再递交 | `endDelegation` 结束委托；动作侧返回 `delegation_ended`；资格到期使委托变 `lapsed`、授权期届满变 `expired`，旧草稿不会被旧助手拿去完成新递交 |
| 已发出未得结果只能查原笔 | 同企业同申报期存在 `ack_failed/pending_reply/acked_pending` 时禁止新递交（`in_flight`）；`queryReceipt` 始终返回原笔；签收失败 `retryAcknowledgement` 只重试原笔、编号不变、不产生第二笔 |
| 本地模拟签收失败、确认延迟和接续 | 窗口剧本 `setWindowScript`（`failAcks/deferMinutes/outcome`）；`confirmFields --delay-until` 产生待生效确认；`advanceWindow(tick)` 让到期确认生效、到期答复落账（受理/拒绝/补正） |
| 主管辨别三类事项 | `supervisorStatus` 输出 `needs_supplement`（本公司资料待补，含窗口补正）、`needs_confirmation`（需要本人确认）、`awaiting_window`（已有一笔申报待窗口答复），并附可核对的代理人/助手身份 |

## CLI 用法

运行期台账默认写 `.state/ledger.json`（已在 `.gitignore`），可用 `--state` 改到临时目录；`--records` 可换登记资料目录。所有动作必须带 `--at <分钟>`。

```sh
# 查看自然人在集团内的岗位（授权前选定企业+权限）
node bin/tax-agent.cjs posts --person p6

# 办授权：staff-x 资格（firm-x）授权 a7/i1 在 p4 期内持有三项权限
node bin/tax-agent.cjs delegate --staff staff-x --agent a7 --installation i1 \
  --company firm-x --period p4 --permissions prepare,confirm,file \
  --start 2 --end 50 --at 2

# 填报（可反复重提；--fields 省略则取当前修订）
node bin/tax-agent.cjs prepare --agent a7 --installation i1 \
  --company firm-x --period p4 --at 3 --fields '{"address":"z1","basis":"b2"}'

# 本人确认；--delay-until 模拟确认延迟（到点 tick 才生效）
node bin/tax-agent.cjs confirm --agent a7 --installation i1 \
  --company firm-x --period p4 --at 4 --fields '{"address":"z1","basis":"b2"}' --delay-until 9

# 配置模拟窗口：首次签收失败、答复延迟 3 分钟、结局受理
node bin/tax-agent.cjs script --company firm-x --period p4 \
  --fail-acks 1 --defer-minutes 3 --outcome accepted

# 整份递交 / 重试原笔 / 查回执 / 推进窗口时钟
node bin/tax-agent.cjs file    --agent a7 --installation i1 --company firm-x --period p4 --at 10
node bin/tax-agent.cjs retry   --agent a7 --installation i1 --company firm-x --period p4 --at 12 --submission sub-6
node bin/tax-agent.cjs query   --agent a7 --installation i1 --company firm-x --period p4 --at 15
node bin/tax-agent.cjs tick --at 15

# 主管视图与事件审计
node bin/tax-agent.cjs status --company firm-x --period p4 --at 11
node bin/tax-agent.cjs events

# 结束代办（撤权/换助手）
node bin/tax-agent.cjs end --delegation dlg-1 --at 20 --reason revoked
```

窗口结局 `--outcome` 可取 `accepted`、`rejected`、`correction`；补正用 `--correction-fields basis,address` 指明待补字段。错误统一以 `[错误码] 中文说明` 输出并以退出码 2 结束，错误码即领域规则编号（如 `in_flight`、`needs_confirmation`、`delegation_ended`、`permission_denied`）。
