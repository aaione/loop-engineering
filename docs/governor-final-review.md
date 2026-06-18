# Governor 终审：架构思想、设计与核心流程深化

> 交叉整合 6 维度红队/架构/流程/技术栈/护城河分析。所有关键实测点已在目标机器复验（claude 2.x / codex 0.x / gemini 0.x 均已安装；`~/.codex/agents/verifier.toml` model=`gpt-5.5` model_provider=`custom`、`critic.toml` read-only 真实存在；`automations/codex/automation.toml` 确认为 `kind=cron` + RRULE 调度器无验证/无熔断；`claude --max-budget-usd` 原生存在）。

---

## 一、可行性红队终审与 go/no-go 决策树

### 1.1 红队复查结论：置信度从 4/5 修正为 **3/5（条件 GO，定位降级）**

红队把 governor 的定位从"产品"**强制降级为"两个可证伪实验的脚手架"**。三条决定性理由的存活情况：

| 上轮理由 | 红队终审 | 证据 |
|---|---|---|
| 理由2 实现成本低 | **完全成立且加固** | 实测 `claude -p --output-format=json` 输出 `total_cost_usd` + `modelUsage.costUSD` + 完整 usage 字段；Codex `~/.codex/agents/verifier.toml`/`critic.toml` 实际存在（修正红队维度6"为空"的误判）。 |
| 理由1 物理瓶颈 | **方向对、被自证伪一半** | 治理层无法绕过物理瓶颈，只能强制挡死已知失败模式。同代 frontier 模型训练数据重叠导致跨模型族统计相关**部分不可工程消除**（异构验证 recall 不应高估）。 |
| 理由3 YAGNI 边界清晰 | **致命软肋** | 上轮自承"原生 /loop + PROMPT.md + env + cron 已达 90% 价值"。在唯一能交付价值的场景（客观信号任务），claim→proof **100% 等于测试/lint/编译退出码 = CI 原生能力子集**。空地下面没有矿，只有表土。 |

### 1.2 复验修正的两处基线错误

- **修正 A（对红队维度6的反向修正）**：上轮基线记录的 `~/.codex/agents/verifier.toml(model=gpt-5.5)` **确实存在且非空**，本机它是 oh-my-codex 插件产物，developer_instructions 明确要求"Turn claims into PASS/FAIL/PARTIAL verdict by checking code/diffs/commands/tests…Missing evidence is a gap, not a pass"；`critic.toml` 是 read-only plan review。**这意味着"异构 L2 verifier"已被 codex 生态原生覆盖**——红队维度1的"差异化护城河#2薄弱"判断**进一步加固**。
- **修正 B（确认红队维度6）**：`automations/codex/automation.toml` 确认为 `version=1 / kind=cron / rrule=RRULE:FREQ=WEEKLY...`，本质是 RRULE 定时跑 prompt 的调度器，**无退出码驱动验证、无 budget 熔断、无 progress_hash**。codex 原生治理能力停在 sandbox + cron。

### 1.3 可证伪决策树（按可观测条件翻转，非主观信心）

```
M0 启动前闸门（写代码前必须先过）：
  IF 过去30天未真实遭遇 loop 失控（成本失控/状态漂移/同源 verifier 误判）
     AND 访谈 5-10 个目标用户（资深 dev / 3-20 人团队）的痛点是"没有 loop 工具"而非"loop 跑失控"
     → NO-GO：直接用 Ralph bash + 原生 /loop + CLAUDE_MAX_OUTPUT_TOKENS 预算 env
  OTHERWISE → GO M1，定位为"可证伪实验"

M1 第 1-2 周（两个可观测 gate，未过即收缩）：
  GATE-A = claude -p / codex exec 的 stdout usage line 是否稳定含 input/output/cache_read/cache_creation 四字段
           → 实测已 YES（usage line 完全可解析）
  GATE-B = costUSD 是真账单还是中转层自报：
           本机 claude -p 走 custom provider（modelUsage 键名 'GLM-5.1'），costUSD 是中转层自报值，非 Anthropic 官方账单
           IF 拿不到厂商官方账单做 <10% 校准 → 真账单熔断降级为自洽估算，砍 govern run，仅留 govern audit
           IF 能拿到且 <10% → 保留 govern run 进 M2

M2 kill criteria（预先备对抗样本 benchmark，未跑实验前不写异构 judge）：
  跨厂商 checker 检出 reward-hacking 的 recall vs 同 family，差异 ≥10% 且稳定（≥3 批对抗样本）
    → 差异≥10%稳定：GO 核心价值假设成立
    → 差异<10%或不稳定：NO-GO，收缩为 govern audit（约 50 行 TS 的 CI gate），放弃 govern run + 异构 L2 judge
  红队估计此步证伪概率 ≥40%（同代模型训练数据重叠）

M3 强制评估：
  IF 与 Inngest/Temporal 功能重叠 >70% → 砍 M3 governed runtime
  IF 厂商 6-12 月内置真账单熔断 + schema 校验 + 异构 verifier → 核心被收编，停项目
```

### 1.4 最终 go/no-go

**条件 GO**：启动 M1，但**首周只 ship `govern init` + `govern audit`（零模型、零运行时依赖），不碰 `govern run`**。用 audit 在 10 个真实开源仓库的命中率作为唯一继续/放弃闸门。**任一 M1/M2 gate 翻车立即收缩为纯 govern audit**。

---

## 二、架构思想：第一性原理与理论根基

### 2.1 deterministic shell 不是新发明，是六个经典理论的组合

governor 的范式可被严格奠基在六个经典理论上，每个精确对应一个机制：

| 经典理论 | governor 对应机制 | 落地 |
|---|---|---|
| 控制论（负反馈/稳定性） | 三道熔断 Iteration/NoProgress/Budget | 传感器=progress_hash+真账单累计+迭代计数；setpoint=loop-contract.yaml caps；执行器=halt()。瓦特调速器隐喻的本体即此。 |
| 形式方法（trust boundary/assertability） | 信任梯度 P1 | "可断言"=能被独立验证而不依赖主张者自报；maker 自报=不可断言（主张者与验证者同一）；exit code/编译/lint=可断言（正交）。 |
| 数据库事务 ACID | StateStore | A+I+D 由 write-temp+fsync+rename 实现；work_state/world_state 隔离。 |
| Durable execution（Temporal replay） | FSM + state.toml + evidence_trace | event sourcing；replay(相同输入)应得相同状态。**这就是"done 从 claim 变 proof"的形式化：proof = 可重放的确定性 trace。** |
| Actor model | maker/checker 不同 actor | 通过 frozen artifact（而非共享可变 context）通信，消除 context bleed / correlated failure；worktree=独立 mailbox。 |
| Capability-based security | RuntimeAdapter CapabilityDescriptor | 把模型能力从 ambient authority 变为 explicit capability（contract 不授则不能干）。 |

### 2.2 真正的理论贡献：信任梯度的类型化编码

把"信任梯度"从文档约定**提升为类型系统层面不可绕过的约束**——让 maker 自报在编译期就无法被当作 Verdict 使用。两条路：

**Rust（newtype + PhantomData branding）：**
```rust
pub struct MakerClaim<T>(T, PhantomData<fn() -> MakerTag>);
pub struct Verdict<T>(T, PhantomData<fn() -> VerifierTag>);
impl Verdict<Evidence> { /* constructor 是 pub(crate)，外部无法构造 */ }
pub fn can_stop(v: &Verdict<Evidence>) -> bool { v.l1 && v.l2 }  // can_stop(MakerClaim) 编译失败
```

**TypeScript（branded types，本终审最终采用此路）：**
```ts
declare const __maker: unique symbol;
declare const __verdict: unique symbol;
type MakerClaim<T> = T & { readonly [__maker]: never };
type Verdict<T>   = T & { readonly [__verdict]: never };
export function can_stop(v: Verdict<Evidence>): boolean { return v.l1 && v.l2; }
```

**两条路的诚实边界**：TS brand 可被 `as any` 绕过（运行期无保证），是编译期第一道防线，运行期终极兜底靠 L1 退出码。Rust 在此点更硬，但被"模型不执行外壳"稀释（见第五章技术栈裁决）。

### 2.3 十项核心不变量（可写成 property test 并可证伪）

1. `can_stop(MakerClaim)` 编译失败（类型层）/ 模块边界拒绝（TS）。
2. 任何 status 写入唯一经 `StateStore::apply_transition()`，违反即 fail-fast 转 Failed。
3. `halted → running` 自动转移不存在（必经 human_ack 闸门）。
4. `done` 是幂等终态，要再做需新 run_id。
5. `actual_caps ⊆ required_caps` 不满足则 audit 拒绝运行（P5：拒绝而非静默降级）。
6. FSM 转移内严禁读系统时钟（时间必须显式注入），否则 replay 不可复现。
7. maker 的 prompt 只读 governor 序列化后的只读快照，物理上拿不到未校验 STATE。
8. progress_hash 由 governor 对 {规范化 todo + diff_hash + repeated_errors} 自算，丢弃 maker 自报。
9. 预算累计不信任子进程自报总额，逐 token 按 model→USD 单价表折算（含 cache_read ~0.1x、cache_write ~1.25x）。
10. `state.contract_ref == 启动时 pin 的 commit_sha`，不符即 halt（防运行中偷改契约）。

---

## 三、架构设计深化

### 3.1 状态机形式化（11 条合法转移 + 4 条禁止转移）

```
Status ∈ {Init, Running, Halted(GuardKilled), VerifyL1, VerifyL2,
          Suspicious, Done, Failed, AwaitingHuman}

合法转移：
  init→Running                                     唯一入口
  Running→Running (IterDone)                       自环，一轮原子写回
  Running→Done (AggregatorCanStop ∧ ¬suspicious ∧ human_ok)
  Running→Halted (GuardsTripped | L1L2Disagree | Oscillation)
  Running→Failed (FailFast: governor panic / schema 损坏 / contract_ref 不一致)
  Running→AwaitingHuman (high blast_radius | L1L2Disagree)
  AwaitingHuman→Running (HumanAck(Resume) + reset guards)
  AwaitingHuman→Done   (HumanAck(Approve))
  AwaitingHuman→Halted (HumanAck(Reject) | HumanTimeout)
  Halted→AwaitingHuman (人主动 review，可选)
  VerifyL1/VerifyL2 是 Running 内的子阶段（非独立终态）

禁止转移及理由：
  halted→running  绕过 human_ack 则熔断形同虚设，自动重启即重蹈覆辙
  done→*          done 是幂等终态，run 不可复活，新 run 用新 run_id
  failed→running  工具/契约损坏不可自动恢复
  任何自动 halted→running  同上，human_ack 是必经闸门
```

类型层强制：`fn transition(old: Status, e: Event) -> Result<Status, IllegalTransition>` 纯函数、穷尽 match，未列组合即 `Err`。所有写状态唯一过 `StateStore::apply_transition()`。**"非法转移在代码里不可能发生"**是可证伪承诺。

### 3.2 并发模型：per-run 隔离 + 共享 ledger 原子追加 + 各 run 自检全局账本

基线内部存在张力：P3 要求"独立熔断进程"，MVP 又"禁做 daemon"。终审的诚实妥协：

- **per-run 隔离三件套**：per-run git worktree（独立 HEAD，maker 写 diff 只在自己 worktree）；per-run STATE.toml（run 独占，无竞态）；merge 回主分支是独立阶段（`govern merge <run_id>` 或人手动），不在 loop 内自动合并。
- **账户级 budget**：放弃强一致 kill（做不到且禁做 daemon），用**最终一致 + advisory KILL marker 近似**。ledger 文件 `~/.governor/ledger/<YYYY-MM-DD>.ledger`，每行 `{run_id, ts, usd_delta, tokens_delta}` 用 `O_APPEND` 原子追加（POSIX 保证 `<PIPE_BUF` write 原子，无锁无丢失）；guard tick 时 re-read 求和（O(n)，对一夜 N×M 规模够）；超 `global_daily_ceiling` 则 halt 自己 + 写 advisory KILL marker 文件提示其他 run。**最坏多花一个 iteration 的钱，对"防一夜烧光"足够**。daemon 化列为 P1 路线图延后项，文档诚实标注。

### 3.3 错误模型：fail / halt / inconclusive 三分（关键创新）

四分类（不是二分类）：
- **transient**（网络抖动/速率限制）→ 指数退避重试同一轮，**重试计入 budget、不重置 no_progress**。
- **env_broken / inconclusive**（编译器没装/测试 DB 连不上/git 锁/worktree 创建失败）→ **立即 halt 不重试**，人修环境后 resume。
- **code_not_fixed**（L1 退出码非0但环境正常）→ continue 下一轮，normal path。
- **safety_halt**（三熔断/L1L2 disagree）→ halt 写 reason 禁自动 resume。

**inconclusive 必须不重试的根本理由**（专门防 Noor 案例：坏掉的测试环境无限重试烧光预算）：根因不在 diff 而在环境，maker 会反复产"静态看正确但跑不动"的 diff，checker 也判 pass，最终靠 no_progress 慢熔断——中间已烧钱且制造噪声审计。env_broken 模式表（`FileNotFoundError`/`ImportError`/`ModuleNotFoundError`/`PermissionError`/`ConnectionError`/`command not found`/`No module named`/`Out of memory`/`No space left`/`SIGKILL`/`disk full`）是**确定性代码维护，不交给模型分类**。L1 命令前先跑 env-probe（编译器/DB 可达空跑），probe fail→env_broken。

### 3.4 数据流与防污染 5 点

- **(a)** `VerifierCtx` 只含 `{worktree_path, contract_ref, frozen_test_sha}`，**绝不含 maker 的 claim/summary**，类型层杜绝。
- **(b)** `progress_hash` 由 governor 对 `{completed, diff_since_last, test_results}` 自己重算，丢弃 maker 自报进度。
- **(c)** `forbidden_paths` 在 diff 进入 verifier 前静态拦截（diff 触碰 `tests/**` / `CONVENTIONS.md` 直接 suspicious/reject）——reward hacking 第一道确定性防线，在 P4 人审之前。
- **(d)** state 写唯一入口 `apply_transition` 过状态机。
- **(e)** budget 真账单读 usage line，不用 maker/checker 自报 token。

### 3.5 Aggregator（纯函数，可 fuzz）

```
decide(L1, L2, guards):
  (Pass,  Pass)        → guards.halt ? Halt(guards.reason) : CanStop
  (Fail,  Pass)        → Suspicious   # L1L2Disagree
  (Pass,  Fail)        → Continue
  (Fail,  Fail)        → Continue
  (Inconclusive, _)    → Halt(Inconclusive)   # 立即不重试
  (_, Inconclusive)    → Halt(Inconclusive)
```

---

## 四、核心流程深化

### 4.1 govern run 时序（每轮确定性强制顺序，不可换序）

```
[0] pre-flight: contract+capability 检查
[1] 分配/复用 worktree
[2] init/replay STATE.toml
[3] LOOP {
      guards(L5) → maker(L3)[模型] → checker(L2异构)[模型]
      → verifier L1 → verifier L2 → aggregator(L1确定性决策)
      → blast_radius 分流 → can_stop? → human_gate? → 原子写回 STATE(L5)
    }
[4] done/halt
```

**不可换序的硬边界**：guards 必须在 maker 之前（否则首轮已超预算仍烧一轮）；写回 STATE 必须在 aggregator 之后（防 maker 看到自己刚写的进度）。4 个 checkpoint 落盘点（CP0 pre-flight 后 / CP1 每轮 maker 前后 / CP2 aggregator 决策后立即 / CP3 done/halt），每点 fsync+rename 原子写。

### 4.2 运行时集成（实测复验的精确命令）

**Claude Code 对接**：
- maker：`claude -p "$(cat PROMPT.md)" --output-format json`（worktree 由 governor 用 git 自管，**不交给 claude --worktree**，避免失去工作树生命周期控制）。
- Stop hook 阻断：`.claude/settings.json` 注入 `hooks.Stop`，command 调只读子命令 `govern stop-hook --run-id $RUN_ID`，该命令读 STATE 判 can_stop，输出 `{"decision":"block|allow"}`——**把"停止与否"从 claude 模型手里夺走交给确定性代码**。
- maker/checker agent：`.claude/agents/` 下注入 `govern-maker`、`govern-checker`（checker 标不同族 model），通过 `--append-system-prompt` 注入 contract 片段。
- usage line：从 `claude -p` 的 json stdout 的 `result.usage` 解析（input/output/cache_read/cache_creation），**不从账单 API poll**（延迟+限额）。

**Codex 对接（实测确认）**：
- maker：`codex exec --cd <worktree> --json "$(render_prompt)"`（exec 是非交互一次性，对应 claude -p）。
- checker：**复用 `~/.codex/agents/verifier.toml`（model=gpt-5.5）+ critic.toml（read-only），不重造**——governor 通过 `codex exec --profile critic` 或直接读这两个 toml。**复验确认这两个文件本机存在且非空**，是 oh-my-codex 产物，verifier instructions 明确"Turn claims into PASS/FAIL/PARTIAL verdict"。
- worktree：governor 外层 `git worktree add` 后 `--cd` 进去，**禁用 codex 内建 worktree**（否则状态归属混乱）。
- subscription 模式（Codex Plus/Pro 无 usage line）：billing_signal=Subscription → 退化 EstimateSubscription，改由 IterationGuard + NoProgressGuard 兜底（订阅边际成本≈0）。

### 4.3 真账单熔断落地（核心未决项 + 降级链）

**唯一可靠读取点**：maker/checker 子进程的 stdout 解析（governor 进程内 parse），**不是 API poll 也不是账单 API**（后两者延迟/限额/跨厂商口径不一）。

**防漏算**：governor 不信任子进程自报总额，对每个 input/output/cache_read/cache_creation token 按 model→USD 单价表**逐项折算后累加**（cache_read ~0.1x、cache_write ~1.25x，不折算系统性漏算）。

**降级链（按 billingSignal 能力）**：
```
if billingSignal == token(Claude/Codex API)        → stdout usage line 真账单
elif billingSignal == subscription(Codex Plus/Pro) → wrapper 计时+保守估算，basis=estimate_subscription，
                                                     禁止与真账单 run 混计 daily_ceiling，iteration_cap 收紧补偿
elif billingSignal == none                          → CapabilityDescriptor 不满足，audit 阶段拒绝运行（P5）
```

**⚠️ M1 必测硬生死线**：本机 claude -p 走 custom provider（modelUsage 键名 'GLM-5.1'），costUSD 是**中转层自报值而非 Anthropic 官方账单**。M1 成功标准"真账单 vs 厂商账单误差<10%"在"厂商账单"侧拿不到原始数据，只能校准"中转层 costUSD 自洽性"。**这把差异化护城河从"执行层"降级为"自洽估算"——物理瓶颈不是"能不能读 cost"而是"这个 cost 是不是真账单"，后者部分无解**。需在用户访谈阶段采样目标用户的 claude/codex 计费路径（官方直连 vs 中转/聚合）。

### 4.4 STATE 防漂移 + halted 恢复协议

**STATE 防漂移**：每轮读取前（CP1 maker 前）强制 schema 校验，`contract_ref` 必须等于启动时 pin 的 commit_sha（防 maker 改 contract 让进度看起来合法），不通过→halt。**坏数据拒绝传 maker 是硬规则**：maker 的 prompt 只读 governor 序列化后的只读快照，模型物理上拿不到未校验数据。

**progress_hash 计算（防原地打转关键）**：对"规范化 todo 序列 + 上一轮 diff_hash + repeated_errors 去重集合"做 SHA-256（**不对整个 STATE hash**，因 spent_usd 每轮必变会永远 not equal）。连续 no_progress_window（默认3）轮 hash 不变 **且 spent_usd 仍增长** → NoProgressGuard 触发 halt（双信号：既没进展又在花钱，runaway 最确定信号）。

**halted 恢复协议（`govern resume --run-id <id>`，非自动）**：
```
[1] 重读 contract（人可能改了 budget/todo）
[2] 重 pin 测试 commit——若 halt 涉及 maker 改过 tests/，resume 前必须 git checkout <pin> -- tests/（防放行被篡改验证器）
[3] 重 schema 校验 STATE
[4] 按 halt_reason 决定起点：
       budget_exceeded → 提 cap 或确认退款
       iteration_cap    → 提 cap 或改 maker prompt/model
       no_progress      → 改 prompt/todo/model
       l1_l2_disagree   → 换 checker 模型族
       env_broken       → 重跑空 L1 验证环境已修
[5] no_progress_streak 清零，progress_hash 基线保留（不重置整段历史，否则失忆）
禁止：自动续费 / 自动跳 human_gate / scheduled trigger 触发 resume / 自动 git reset 测试
```

### 4.5 主循环伪代码（govern run 核心骨架）

```
fn run(contract_path, run_id) -> ExitCode {
  // [0] PRE-FLIGHT（确定性，模型禁入）
  let contract = Contract::load(contract_path)?.validate_static()?;
  let adapter  = select_adapter(&contract.runtime);
  ensure_capabilities(adapter, &contract.required) or return exit DENY;  // P5 拒绝运行
  let test_pin = pin_test_commit(&contract);
  let budget   = Budget::from_contract(&contract.budget);

  // [1] WORKTREE
  let worktree = Worktree::acquire(&contract.repo)?;  // env_broken → halt

  // [2] STATE INIT/REPLAY
  let mut state = STATE::load_or_init(run_id, &contract, test_pin, worktree.path())?;
  state.assert_schema_ok()?.assert_contract_ref_unchanged()?;
  checkpoint(CP0, &state);

  // [3] MAIN LOOP
  loop {
     // 3a. L5 GUARDS（每轮 maker 前必查）
     if IterationGuard.trip(&state)            { return halt(ITERATION_CAP); }
     if BudgetGuard.trip(&state, &budget, adapter.billing_signal()) { return halt(BUDGET); }
     let ph = progress_hash(&state.work_state);
     if NoProgressGuard.trip(ph, &state)        { return halt(NO_PROGRESS); }

     // 3b. CP1-pre
     state.iteration += 1; checkpoint(CP1_PRE, &state);

     // 3c. MAKER [模型内核]
     let snap = state.render_readonly_for_model();
     let maker_out = retry_transient(|| adapter.headless(render_prompt(&contract, &snap), worktree.path()));
     state.budget.accumulate(parse_usage_line(&maker_out.stdout, adapter));  // ★ 逐 token 折算
     if maker_out.is_env_broken() { return halt(ENV_BROKEN); }
     let diff_hash = sha256(&worktree.collect_diff());
     checkpoint(CP1_POST, &state.with(diff_hash));

     // 3d. CHECKER [模型内核, 强制异构]
     if contract.checker.enabled {
        ensure checker.model_family != maker.model_family or mark CORRELATED_FAILURE_RISK;
        let v2 = adapter.spawn_checker(contract.checker.model, &diff);  // read-only
        state.budget.accumulate(v2.usage);
     }

     // 3e. VERIFIER L1（确定性）
     worktree.reset_tests_to(test_pin);  // ★ 防篡改
     let v1 = CmdVerifier::evaluate(&contract.l1, &worktree);  // tests/lint/compiler 退出码
     if let Inconclusive{env_broken} = v1 { return halt(ENV_BROKEN); }

     // 3f. VERIFIER L2（异构 judge，延后项）
     let v2 = if contract.l2.enabled { JudgeVerifier::evaluate(diff, &snap) } else { None };

     // 3g. AGGREGATOR（确定性，模型不参与）
     let decision = Aggregator::decide(&[v1, v2, v2_check]);

     // 3h. BLAST RADIUS / HUMAN GATE
     if decision.can_stop && !decision.suspicious {
        let br = blast_radius(&diff);  // low|med|high，路径规则
        if br == High { state.status = AWAITING_HUMAN; checkpoint(CP3); human_gate(&state)?; }
        checkpoint(CP3, &state.with_status(DONE)); return exit DONE;
     }
     if decision.suspicious && contract.halt_on.contains(L1_L2_DISAGREE) { return halt(L1_L2_DISAGREE); }

     // 3i. UPDATE STATE（确定性写回，模型不写）
     state.work_state.progress_hash = ph;
     state.work_state.no_progress_streak = next_streak(ph, &state);
     update_todo_completed(&mut state, &diff);  // governor 从 diff 推断，非 maker 自报
     checkpoint(CP2, &state);  // ★ aggregator 后立即原子写
  }
}
```

---

## 五、技术栈决策

### 5.1 TS+pnpm monorepo vs Rust 逐维度对比

| 维度 | TS+pnpm | Rust | 胜者 |
|---|---|---|---|
| 分发 | `npx govern` 零安装首跑；目标用户(node 生态)人人已装 node | cargo-binstall/brew/GitHub release 矩阵 | **TS** |
| 生态契合 | Claude/Codex hook 形态本身是 `npx prettier`/`node scripts/x.js`；STATE/contract 可被 hook 一行 import 复用 | JS hook 世界只能 spawn 二进制，组合性归零 | **TS 决定性** |
| 性能 | loop=读STATE→判guard→spawn LLM/编译/测试→写STATE，瓶颈是子进程不是调度器 | 零成本抽象在此 profile 零变现 | 平 |
| 信任梯度编码 | branding 运行时擦除，可被 as any 绕过 | newtype+PhantomData 编译期拒绝 | Rust 略优但被稀释 |
| **可拆包复用** | `@governor/contract`/`verifier`/`testkit` 可被任意 TS 项目 import | crate 在 JS 消费点无法 import，只能二进制 spawn | **TS 一票否决级** |
| 迭代速度 | 秒级 rebuild | cargo rebuild/链接慢 | **TS** |
| 供应链 | npm typosquat/protestware 风险高（可对冲） | 单二进制零依赖 | Rust |
| CI/发布 | npm publish+changesets+provenance | mac/linux/win × arm64/x64 + cross + musl 矩阵 | **TS** |

### 5.2 最终推荐：**TypeScript + pnpm workspace monorepo**

**一句话理由**：governor 的消费方（Claude Code/Codex hooks、用户自定义 verifier）几乎全在 JS/TS 生态——**"可拆包让 verifier/contract 逻辑被 hook 直接 import 复用"这一条几乎一票否决 Rust**；调度循环是 IO+进程编排，性能非杠杆；外壳 TS 代码模型不执行，branding+discriminated union 在工程层足以封死信任梯度。

**推翻上轮 Rust 建议的依据**：上轮 Rust 建议忽略了"消费方都是 JS，Rust crate 在 JS hook 消费点无法 import"这一致命问题。MVP 阶段尚未动工，现在切代价最低，越晚切越贵。

**另一选项的致命问题**：Rust 的供应链/单二进制优势真实，但用 npm provenance(SLSA) + osv-scanner + 最小依赖（仅 zod/toml/yaml/commander）+ 锁文件即可对冲，不抵 TS 的组合性优势。Rust 编译期类型优势被"模型不执行外壳"稀释——运行期终极兜底本来就必须靠 L1 退出码，Rust 的类型硬度在此场景边际价值有限。

### 5.3 信任梯度 TS 落地模式（把"会撒谎的决策从模型手里夺走"的编译期+模块边界双重锁定）

每个不可靠决策点的状态用 branded type；brand 构造函数（如 `markL1Pass(code: ExitCode): L1Pass`）只在对应 verifier 模块内部 export 一个；`can_stop(l1: L1Pass, l2: L2Pass)` 签名强制收参；外部包括 CLI 入口都无法凭空造 L1Pass。诚实表述：**类型把违规从"运行期随机故障"降级为"编译期错误(除恶意绕过)"**，运行期靠 L1 兜底。

---

## 六、护城河终审与时间窗口

### 6.1 厂商收编实测（窗口已收窄）

复验确认：**三道熔断里已有两道被 Anthropic 原生覆盖**：
- `claude --max-turns` ≈ iteration_cap（对标 P3）
- `claude --max-budget-usd` ≈ 单次会话 dollar_budget（对标 P3 单会话版）
- Codex 仅有 sandbox（无 budget/turns 熔断），automations 是 cron 调度器无验证

**若 governor 只做这两道熔断 = 零护城河**。

### 6.2 未被占领的真空白（护城河内核，厂商结构性做不了）

| 真空白 | 为什么厂商做不了 |
|---|---|
| **done-as-proof**：can_stop = L1(退出码) AND L2(异构 judge) | 厂商只提供 budget 熔断，永远不提供"任务是否真通过"的客观判定——该判定必须**跨厂商中立**且绑定可审计证据链。 |
| **no_progress_window + progress_hash**：连续 N 轮工作产物哈希不变即熔断 | 厂商完全没有，是防 context rot / 自我合理化停摆的唯一确定机制。 |
| **global_daily_ceiling + halted 禁止 auto-resume**：账户级跨会话治理 | 厂商不会做账户级治理（抹平差异反利销售）。 |

**注意**：复验发现 codex 生态（oh-my-codex）已自带 `verifier.toml`(PASS/FAIL/PARTIAL) + `critic.toml`(read-only) ——**异构 L2 verifier 在 codex 侧已被第三方插件覆盖**，governor 的"异构 L2"差异化进一步收窄，重心必须压在**跨厂商中立 + 可审计证据链 + progress_hash**这三件厂商/插件结构性做不了的事上。

### 6.3 窗口期与先发优势转化

- **窗口估计 9-15 个月**：依据 Anthropic 从 --max-turns 到 --max-budget-usd 的迭代节奏（约 6-9 月一个治理原语）。done-as-proof + progress_hash 涉及跨厂商语义中立，各家做会变成"各家的 proof 互不承认"，反而**加固中立层必要性**。
- **转化策略 = 不与厂商比"做得更多"，而是抢"审计标准定义权"**：先发者定义 done-as-proof 的 schema（audit-report.json 的 stop_proof 段），后入者被迫兼容。杠杆 = dogfood + 开源格式 + 至少 2 个知名仓库 CI 接入。
- **三道熔断的攻守定位**：iteration_cap（守势，对标 --max-turns，价值=跨厂商统一语义+全局）；dollar_budget（守势，对标 --max-budget-usd，价值=真账单累计+跨厂商聚合+账户级 daily_ceiling）；**no_progress_window + progress_hash（攻势，厂商完全没有，README/demo 必须主打这条）**。

### 6.4 内禀自毁悖论（不可修，必须诚实标注）

governor 全部价值建立在"人会读 diff + 人审 high blast radius"，但认知投降无解：**governor 越好用 → loop 越顺 → 人越不读 diff → governor 自身最后一道防线(人审)越形同虚设**。这是产品逻辑的内禀自毁，不是可修 bug。只能靠"强制读 diff"减缓，需写进 README 的 limitation。

---

## 七、结论：go/no-go + 若 go 的启动路径

### 7.1 终审裁决

**条件 GO（置信度 3/5）**。可启动，但定位为**两个可证伪实验的脚手架**，首周只 ship `govern init` + `govern audit`。M1 GATE-B（costUSD 真账单校准）与 M2 异构验证 recall 是两条硬生死线，任一翻车立即收缩为纯 govern audit。

### 7.2 若 GO 的启动路径

```
Week 1（首周，零模型零运行时依赖）：
  - govern init：生成 .governor/loop-contract.yaml + STATE.toml.example + 三 guards 段
  - govern audit：静态检查 [A1]-[A8]，exit code 0/2/3/4/1
  - 闸门：audit 在 10 个真实开源仓库检出 ≥5 个真治理问题 → 继续；<3 个 → 停 run 开发
  - dogfood：用 governor 治理 governor 自身开发 loop（仅用最不可博弈的 L1，禁用 L2 judge）

Week 2-3（M1 spike，两个可观测 gate）：
  - GATE-A：claude -p / codex exec usage line 四字段稳定性（已预判 YES）
  - GATE-B：costUSD 真账单 vs 中转层自报，能否 <10% 校准
  - 过 → ship govern run v0.1；不过 → 收缩为纯 audit

Week 4-6（M2，kill criteria 实验）：
  - 预先构建 reward-hacking 对抗样本 benchmark
  - 跨厂商 checker recall vs 同 family，差异 ≥10% 且稳定（≥3 批）
  - 过 → 投产异构 L2 judge；不过 → 放弃 L2 + run，留 audit

6 个月硬里程碑：
  - audit 命中率 + 外部 CI 接入数达不到阈值 → 转向"纯审计标准/咨询"，不做 run
  - 厂商 6-12 月内置真账单熔断 + schema 校验 + 异构 verifier → 停项目
```

### 7.3 替代方案（若完全 NO-GO，覆盖 governor M1 约 90%，成本 = 一个下午 bash）

- 循环：`while :; do cat PROMPT.md | claude --output-format json | jq .total_cost_usd; done`（Ralph 含成本累计）
- 停止：Claude 原生 /loop + /goal，DONE 写成 `pytest && ruff exit 0`
- 预算：`CLAUDE_MAX_OUTPUT_TOKENS` + 10 行 cron 脚本读累计 costUSD 超阈值 kill
- 异构验证：手动配 codex `verifier.toml`(model_provider=custom)（本机已有，零自研）
- 审计：30 行 shell 的 pre-commit hook 做三 guards 齐 / DONE 含确定性动词 / verifier-maker 同源检测
