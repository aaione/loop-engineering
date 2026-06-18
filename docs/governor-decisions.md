# Governor 决策包（可直接采用）

### A. 终审裁决

- **裁决**：**条件 GO**。启动 M1，定位为"两个可证伪实验的脚手架"，**首周只 ship `govern init` + `govern audit`，不碰 `govern run`**。
- **置信度**：**3/5**（红队从 4/5 下修）。
- **触发 no-go 的条件（任一即收缩/停止）**：
  1. M0 闸门：过去 30 天未真实遭遇 loop 失控，或访谈 5-10 个目标用户痛点是"没有 loop 工具"而非"loop 跑失控" → 立即 NO-GO。
  2. M1 GATE-B：拿不到厂商官方账单做 costUSD <10% 校准（本机 claude -p 走 custom provider/GLM-5.1 中转，预判大概率预判为收缩）→ 砍 `govern run`，仅留 `govern audit`。
  3. M2 kill criteria：跨厂商 checker reward-hacking 检出 recall vs 同 family 差异 <10% 或不稳定（<3 批）→ NO-GO 核心价值假设，收缩为约 50 行 TS 的 CI gate，放弃 run + 异构 L2 judge。红队估计此步证伪概率 ≥40%。
  4. 首周闸门：audit 在 10 个真实开源仓库检出 <3 个真治理问题 → 停 run 开发。
  5. M3：与 Inngest/Temporal 功能重叠 >70%，或厂商 6-12 月内置真账单熔断+schema 校验+异构 verifier → 停项目。
  6. 6 个月硬里程碑：audit 命中率 + 外部 CI 接入数不达阈值 → 转"纯审计标准/咨询"。

### B. 技术栈最终推荐

- **单一推荐**：**TypeScript + pnpm workspace monorepo（`@governor/*` 多包）**。
- **一句话理由**：governor 的消费方（Claude Code/Codex hooks、用户自定义 verifier）几乎全在 JS/TS 生态，"可拆包让 verifier/contract 逻辑被 hook 直接 import 复用"这一条几乎一票否决 Rust，而调度循环是 IO+进程编排、性能非杠杆。
- **另一选项(Rust)的致命问题**：Rust crate 在 JS hook 消费点无法 import，只能二进制 spawn，**组合性归零**——上轮 Rust 建议忽略了这一点。Rust 的供应链/单二进制/编译期类型优势真实，但用 npm provenance + osv-scanner + 最小依赖即可对冲，不抵 TS 的组合性。

### C. 项目结构蓝图（TS+pnpm monorepo）

```
governor/
├── pnpm-workspace.yaml              # 列 packages/*
├── tsconfig.base.json               # strict:true, noUncheckedIndexedAccess:true, exactOptionalPropertyTypes:true
├── package.json                     # changesets + renovate
├── packages/
│   ├── @governor-contract/          # 解析 loop-contract.yaml + 静态校验（必填 guards/verifier/blast_radius、capability 与 required 互斥）
│   │   依赖：zod, @iarna/toml | @ltd/j-toml
│   │   消费方：hook 可直接 import 校验 maker 落盘产物
│   ├── @governor-state/             # StateStore 原子写(write-temp+fsync+rename) + STATE.toml schema + progress_hash；区分 work_state/world_state
│   │   依赖：@governor-contract（workspace:*）
│   │   不变量：所有写操作收口在此包，模块边界外不暴露构造器，模型只读
│   ├── @governor-guards/            # 三道纯确定性熔断 Iteration/NoProgress/Budget（读真账单 usage line 累计非估算）+ global_daily_ceiling
│   │   依赖：@governor-state
│   │   零模型、纯函数
│   ├── @governor-verifier/          # L1 CmdVerifier(test/lint/compiler 退出码) + L2 JudgeVerifier(异构 hook) + Aggregator(can_stop=L1.pass AND L2.pass; L1.fail∧L2.pass=>suspicious)
│   │   信任梯度：type L1Pass=ExitCode&{_l1:true}; type L2Pass=Verdict&{_l2:true}; 构造函数不 export
│   │   依赖：@governor-contract
│   ├── @governor-adapter/           # interface RuntimeAdapter + CapabilityDescriptor（claude/codex/gemini/aider 子包按需发布）
│   │   六原语 headless 执行+落盘契约+退出码
│   │   依赖：@governor-contract
│   ├── @governor-adapter-claude/    # claude -p --output-format json + Stop hook + usage 解析
│   ├── @governor-adapter-codex/     # codex exec --json --profile critic + 复用 ~/.codex/agents/verifier.toml
│   ├── @governor-adapter-gemini/    # experimental
│   ├── govern/                      # CLI 二进制，bin 名 govern
│   │   职责：编排 init/audit/run；强制注入三 guards；调用 verifier/adapter；停止判定
│   │   依赖：@governor-contract, state, guards, verifier, adapter-*
│   │   打包：tsup bundle ESM+CJS（CLI 不 drag 运行时依赖）
│   └── @governor-testkit/           # 契约 fixture、verifier 退出码模拟器、progress_hash 黄金值
│       依赖：@governor-contract, state
└── tsconfig 各包用 Project References(composite:true) 互相 reference
```

**依赖关系**：`contract` ← `state` ← `guards`；`contract` ← `verifier`；`contract` ← `adapter` ← `adapter-{claude,codex,gemini}`；`govern`(CLI) 依赖全部。

**发 npm 策略**：包间用 `workspace:*`，发布时 changesets 转 `^x.y.z`；对外包开 **npm provenance(SLSA build)**；CI 跑 `npm audit` + `osv-scanner`；renovate 自动 PR；依赖白名单（仅 zod/toml/yaml/commander/js-yaml 等不可减项）。

### D. 首周交付清单

**govern init 最小可跑验收标准**：
1. 在空目录生成 `.governor/loop-contract.yaml` + `.governor/STATE.toml.example` + 三 guards 段（iteration_cap / no_progress_window / dollar_budget）。
2. loop-contract.yaml 含：`schema_version=1`、`runtime.adapter`（默认 claude）、`verifiers[]`（每项 `kind=cmd|judge`、`command`、`pin_commit`、`blast_radius`）。
3. 对已存在 `.governor/` 拒绝覆盖（**exit 2**）。
4. `--print-only` 模式输出 stdout 不落盘（CI 模板预览）。
5. 验收：在 3 个不同语言仓库（python/rust/node）各跑 init，产出可直接 `git add` 的契约文件。

**govern audit 静态检查项**：
- [A1] loop-contract.yaml schema 合法
- [A2] runtime.adapter 属于支持集合
- [A3] 三 guards 至少 iteration_cap+no_progress_window 必填（dollar_budget 若 runtime 支持 usage line 则必填）
- [A4] 每个 verifier.kind=cmd 必须有可执行 command（exit 127/126=无效，非0但可执行=warn，不检 pass）
- [A5] verifier 若 pin_commit 则 `git cat-file -e <sha>` 成功（防 pin 丢失）
- [A6] blast_radius=high 的 verifier 若含改 tests/CI/迁移路径必须配 human_gate=true 否则报错
- [A7] dollar_budget 若声明 usage_parser 则干跑解析器对 runtime sample 日志能解析出非负数（防空转）
- [A8] STATE.toml schema 校验（progress_hash 字段存在且为 sha256 64hex）

**exit code 语义（非标准 1 保留给 panic，区分治理失败与程序崩溃）**：
- `0` = 全绿可运行
- `2` = 配置错误（契约语法/缺 adapter，需人工修不可降级）
- `3` = 缺失必备 guard（可补，给出 `govern add-guard` 建议命令）
- `4` = verifier 配置无效（command 不可执行/pin 丢失/usage_parser 空转）
- `1` = panic（程序自身崩溃）

**CI gate 接入步骤（GitHub Action）**：
```yaml
- run: npx govern audit --strict
  if: failure()
  # 上传 .governor/audit-report.json 作为 artifact
  # audit-report.json 每项：{check_id, status(pass/fail/warn), evidence(文件:行或命令输出), fix_hint(建议命令)}
  # CI gate：only exit 0 放行：govern audit --strict && [ $? -eq 0 ]
```

### E. dogfood 方案

**用 governor 治理 governor 自身的开发 loop**（governor 仓库自身的 loop-contract 跑自己）——done-as-proof 的最强证明，"治理 AI 循环的工具，其自身开发循环也由它治理"，同时是 QA + 营销素材。

**自指悖论的缓解**：dogfood 阶段 governor 的 verifier **只用最不可博弈的 L1（退出码），禁用 L2 judge**，避免"用不可靠工具验证不可靠工具"。具体：governor 仓库的 loop-contract 设 `l2.enabled=false`，DONE = `pnpm test && pnpm lint exit 0`，blast_radius 路径规则覆盖 `packages/*/src/**`。

**首周 dogfood 必做**：用 governor 自身开发 loop 校准 progress_hash 粒度——hash 输入建议为 `work_state 的 test_status + lint_status + diff 行数区间`，**不含时间戳/无关白空格**。连续 N 轮 hash 不变且 spent_usd 增长即触发 no_progress。

### F. 成功/放弃信号（具体数据阈值）

**继续信号（任一组合达成即继续）**：
- 首周 audit 在 10 个真实开源仓库（已有/即将接入 AI coding loop 的中型项目）检出 **≥5 个真治理问题**（缺失必备 guard / budget 无真账单回退 / verifier 可被模型自报绕过 / 无 progress 检测 / 改测试无 blast_radius 分层）。
- M1 GATE-B：costUSD 真账单 vs 厂商账单误差 **<10%**（且能拿到厂商官方账单）。
- M2：跨厂商 checker reward-hacking 检出 recall vs 同 family 差异 **≥10% 且稳定（≥3 批对抗样本）**。
- 6 个月：≥2 个知名仓库 CI 接入 audit；audit-report.json 的 stop_proof schema 被至少 1 个第三方工具兼容。

**放弃信号（任一即收缩/停止）**：
- 首周 audit 命中 **<3 个真治理问题** → 停 run 开发，留 audit 评估。
- M1 GATE-B 拿不到厂商官方账单 → 砍 run，仅留 audit。
- M2 差异 <10% 或不稳定 → 收缩为纯 audit（约 50 行 TS CI gate），放弃 run + L2。
- 访谈 5-10 个目标用户，盘子评估（被同模型 self-grade 咬过 + 现有 tests/linter 不足 + 愿意为治理层付费的团队）**<目标量** → NO-GO。
- 6-12 月厂商内置真账单熔断+schema 校验+异构 verifier → 核心被收编，停项目。
- hype 周期祛魅预算撤离该品类（deep-analysis 定论 substance 30%/hype 70%）。

### G. 需用户拍板的关键决策点（含推荐默认值）

1. **目标用户计费路径是官方直连还是中转/聚合**（决定 costUSD 真账单校准可达性）。
   - **推荐默认**：M0 访谈阶段采样；若 >50% 走中转，则**默认接受"真账单熔断降级为自洽估算"**，governor 价值重心移到 progress_hash + 跨厂商中立，不做 dollar_budget 差异化宣传。

2. **首周是否限定单 run（不做多 run 并发账户级 budget）**。
   - **推荐默认**：**MVP 限定单 run**，多 run 并发 + global_daily_ceiling 移到 M2。账户级 ledger 跨进程是最终一致非强一致，MVP 接受 known-limitation，daemon 化列 P1 延后。

3. **L2 异构 judge 是否在 MVP**。
   - **推荐默认**：**MVP 延后 L2**，L2 judge 先用"另一个 adapter 的退出码"近似。codex 生态已自带 verifier.toml/critic.toml，复验确认 governor 自研异构 L2 的差异化极薄，重心压在跨厂商中立证据链。M2 跑 kill criteria 后再决定是否投产。

4. **blast_radius(diff) 的 low/med/high 判定规则**。
   - **推荐默认**：MVP 用**路径规则**（确定性、可审计）——改 `tests/`/CI 配置/迁移/`CONVENTIONS.md` 即 High，改业务代码按行数区间。产品判断"改 CONVENTIONS.md 一行 vs 改业务代码 100 行哪个更该 High"留 backlog。

5. **CLI 分发是否补 brew/cargo-binstall 单二进制通道**（收编"厌恶 node"用户）。
   - **推荐默认**：**MVP 纯 npm+npx 一条路**，按采用反馈再补。tsup bundle + npx 零安装对冲"又是 node CLI"疲劳。

6. **halted 的 awaiting_human timeout 默认值**。
   - **推荐默认**：**默认 ∞（纯等人）** + contract 可选配 timeout。太短无人值守 run 频繁转 halt，太长占 worktree。

7. **done-as-proof 的 stop_proof schema 是否在首周就开源固定**（抢标准定义权）。
   - **推荐默认**：**首周即固定 schema v1 并开源 audit-report.json 的 stop_proof 段**（含 `can_stop/l1{l2{verifier_id,exit_code,cmd,ran_at}/l2{judge_model,verdict,reasoning_hash}/suspicious_count/progress_unchanged_rounds/dollar_spent/evidence_bundle_path}`）。这是窗口转先发的唯一可靠路径，后入者被迫兼容。

8. **反馈振荡检测（Zargham 指出的控制论缺口）是否做**。
   - **推荐默认**：**MVP 不做**。若异构验证证伪，振荡检测单独撑差异化的概率低（又一个"表土而非矿"），列为 backlog，仅在 M2 证伪后作为保留选项评估。

9. **progress_hash 精确输入**（产出物 vs 含 diff 内容，决定 no_progress 召回率 vs 误熔断率）。
   - **推荐默认**：**hash(规范化 todo 序列 + 上一轮 diff_hash + repeated_errors 去重集合)**，双信号触发（hash 不变 AND spent_usd 增长）。首周 dogfood 实测校准粒度后 pin 测试黄金值，**算法固定为不可变**（否则可博弈）。

10. **trust anchor（被 pin 的测试 commit）的 bootstrapping 信任**（谁 pin、用何种签名保证未被 maker 篡改）。
    - **推荐默认**：**推给 git/CI 基础设施**——governor 不自行解决信任根，pin commit 由人通过 `govern init` 显式指定并写入 contract（contract_ref 锁定），audit 阶段校验 sha 可达性。强制更新测试需走 `govern re-pin` 显式命令 + blast_radius=High human_gate。
