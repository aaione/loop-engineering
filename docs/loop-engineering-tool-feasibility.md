# Loop Engineering 工具：可行性分析与设计蓝图

## 一、总判断

**裁决：有条件能做（窄路成立）——置信度 4/5。**

不是"能做一个通用 loop 工具"（那是已被 Cobus + Claude `/loop` + Codex Automations + Inngest/Temporal 瓜分的红海，且会被厂商持续收编），而是"能做一个锚定**治理与验证层**的极薄护栏 CLI"。六维分析全部 confidence=4 且高度趋同指向同一结论：调度/脚手架/隔离/记忆约定层**已被覆盖，零护城河**；唯一未被占领的真空白是"让 loop 的 done 从 claim 变成 proof"这一横切治理层。

**三条决定性理由：**

1. **可靠性瓶颈是物理层而非工具层。** "第二个乐观主义者"（checker 与 maker 同源则独立性是幻觉）、客观验证信号缺失、token 成本失控——这三项决定了 loop 是"加速器还是解药"。现有竞品在这一层**全部偷懒**（同模型 self-grade / 人工 Triage 收件箱 / 查表估算成本无账单校准）。工具层再多的胶水无法绕过物理瓶颈，但可以**强制挡死**已知失败模式。
2. **实现成本极低。** 六原语在 Claude Code 2.1.162 / Codex 0.140 / Gemini 0.41 三大运行时已高度趋同原生支持（worktree / hooks / skills / agents / MCP），实测确认 Codex 已有 `~/.codex/automations/` + `verifier.toml`(`model='gpt-5.5'`) + `critic.toml`(read-only)。真正需自研的只有三件薄胶水：跨运行时契约读写层、三 guards 强制注入、跨模型族异构验证路由。
3. **YAGNI 边界清晰。** 80% 场景下"原生 /loop + PROMPT.md + 环境变量限额 + cron"已达 90% 价值，独立工具净增摩擦；独立工具的净增量仅对**已被可靠性/成本/审计问题实际咬过**的 10–20% 团队成立。这是一个"窄增量、必须诚实标注"的产品，不是平台。

**若结论是不做通用工具，替代方案**：对个人开发者直接用 `while :; do cat PROMPT.md | claude; done`（Ralph Loop，免费）+ Claude 内置 `/loop` + 环境变量预算上限；对团队用 Inngest/Temporal 做 durable execution 外挂 cron + claude `-p`。

---

## 二、工具形态建议

| 维度 | 建议 | 理由 |
|---|---|---|
| **类型** | 单一可执行 CLI（`loopc`），不做 daemon/扩展/SaaS | daemon 是 cron+`claude -p` 的 YAGNI 重灾区；VSCode 扩展套在 CLI 上纯增摩擦；SaaS 被凭证明文/prompt injection/企业合规三重卡死 |
| **技术栈** | 首选 Rust 单二进制，次选 npm 包 | Rust 单二进制零依赖、跨平台分发干净；npm 生态契合 Claude Code/Codex 用户 |
| **开源/商业** | 核心循环 Apache-2.0 开源；商业化仅限 M3+ 企业 governed runtime | 闭源 CLI 在开源 CLI 生态里无人采用；Ralph Loop 本质是免费 bash，开源是唯一可信姿态 |
| **目标用户** | 个人资深开发者 / 3–20 人小团队，已有强测试覆盖、跑过手工 loop、被失控咬过 | 明确不面向初级（无能力写可证伪 DONE）与企业（governed runtime 是远期） |
| **定位** | Claude/Codex 循环**外层**的护栏 + 体检 CLI，不重造循环 | 不与 `/loop`/Automations 竞争调度，只补"安全停下来"这一层 |

---

## 三、技术可行性总览

**实现 90% 靠组合现有 CLI 原生能力，重大自研需求≈0；核心技术风险不在"能否实现"而在"实现后 loop 是否可靠"，而可靠性瓶颈是物理层问题（自研再多胶水也无法绕过）。**

| 维度 | 自研量 | 评估 |
|---|---|---|
| 自动化触发 | 极低 | 三大 CLI 全原生（hooks / GitHub Actions / cron / 内置 `/loop`） |
| 工作树隔离 | 零 | `git worktree` 跨平台 5/5，`-w/--worktree` 三端原生 |
| Skills 知识库 | 极低 | 标准化最高的一块，`SKILL.md` + frontmatter 趋同 |
| MCP 插件 | 中低 | 协议层可移植，但权限模型/传输/命名空间各异需薄适配 |
| 子 Agent maker-checker | 低 | Codex 已有 10 个 agent 含 verifier/critic；Claude 有 `--agents` JSON 注入 |
| 记忆落盘 | 中 | 落盘零成本，但"agent 能否可靠读取结构化状态"是未解难题（真空区） |
| **真异构验证** | **中（唯一真空）** | 跨模型族路由 + 结果归一化，是可靠性命门 |

**三件真正需自研的薄胶水**：(1) 跨运行时统一契约文件读写适配层；(2) 三 guards（iteration cap + no-progress + dollar budget）强制注入；(3) 跨模型族验证器路由 + 归一化。

---

## 四、核心架构蓝图

### 六层架构（信任边界硬划分）

**决定成败的不是"跑起来"的架构，而是"安全停下来"的架构。** 信任三角：L1 确定性 verifier 信号 + 异构 read-only checker + 独立熔断进程，缺一即退化为"第二个乐观主义者"放大器。

| 层 | 职责 | 确定性/模型 |
|---|---|---|
| **L1 Trigger** | time/event/condition/manual 四种触发源，输出不可变 LoopRun 启动包，幂等不可复用 run 状态 | **纯确定性代码** |
| **L2 State-Memory** | 唯一记忆源，原子写（write-temp + fsync + rename），区分 work_state / world_state | **纯确定性代码**（模型不碰 state.json） |
| **L3 Maker-Checker** | maker 产 diff，checker 异构 read-only 复核，每 run 一个 worktree | **模型决策** |
| **L4 Verifier** | L1 确定性 > L2 异构 judge > L3 maker 自报（默认拒绝），三层串联，pin 测试 commit | 确定性为主，L2 为模型 |
| **L5 Cost Circuit Breaker** | 独立进程，三层守卫，halted 禁止自动 resume | **纯确定性代码** |
| **L6 Observability** | 每 iteration 留痕 + 人审 gate + 按 blast radius 分层 | 确定性采集 |

**信任边界铁律**：调度/熔断/状态序列化/停止判定**绝不能交给模型**（模型会撒谎、自我合理化、context rot 漂移）；选下一步动作/生成 diff/复核 diff 才是模型决策。`state.json` 的读写收归确定性 state machine 层，maker/checker/verifier 只能读状态、产 diff/判定，**从架构上根除"模型重写自己进度"导致的记忆漂移**。

### 控制流

```
Trigger → 分配 worktree → 初始化 state.json
  → LOOP {
      L5 三层守卫检查（iteration / no-progress / budget）→ 触发则 halt
      → Maker 读 state 产 diff
      → Checker 异构 read-only 复核 diff
      → Verifier L1→L2→L3 串联
      → VerifierAggregator.decide → {canStop, suspicious, halt?}
      → canStop 且非 suspicious → human_gate（高 blast radius 强制）
      → 否则 原子写回 state.json → 回 LOOP
    }
halted → 保留 worktree 供审计，禁止自动 resume
```

### 关键数据结构

**loop-contract.yaml（设计时不可变，pin commit）**
```yaml
goal:
  natural_language: "..."        # 仅给 maker 提示，停止不靠它
constraints:
  blast_radius: low|medium|high
  forbidden_paths: [tests/**, CONVENTIONS.md]   # 防 reward hacking
maker:    { model: claude-opus }
checker:  { model: gpt-5.5, read_only: true, independent_context: true, different_family: true }
verifiers:
  L1: { cmd: "pytest && ruff check .", test_frozen_at: <git-sha> }
  L2: { model: gemini-2.x, acceptance_criteria: "..." }
stop_conditions:
  done_when: "L1.all_pass AND L2.all_pass"
  halt_on: [budget_exceeded, iteration_cap, no_progress, l1_l2_disagree]
budget:
  usd: 5.00
  iteration_cap: 50
  no_progress_window: 3
  global_daily_ceiling_usd: 50
human_gate: true   # high blast_radius 强制
```

**state.json（每轮读，模型不写）**
```json
{
  "version": 1, "run_id": "...", "contract_ref": "<pin commit_sha>",
  "status": "running|halted|done|failed|awaiting_human",
  "halt_reason": null, "worktree": "...",
  "iteration": {"current": 7, "cap": 50},
  "budget": {"spent_usd": 1.23, "cap_usd": 5.00, "spent_tokens": 2340000, "last_billing_sync_at": "..."},
  "work_state": {"progress_hash": "...", "no_progress_streak": 0, "completed": [], "todo": [], "repeated_errors": []},
  "world_state": {"invariants": [], "decisions": [], "glossary": {}},
  "verifier_history": [], "audit_trail": []
}
```

**Verifier 接口**
```typescript
interface Verifier {
  level: 'L1_deterministic' | 'L2_llm_judge';
  evaluate(ctx: VerifierContext): Promise<Verdict>;
}
// Verdict = {pass:true,evidence}
//        | {pass:false,reason,category}
//        | {inconclusive:true,reason:'env_broken'}   // 区分环境故障 vs 代码未修复，前者 halt 不重试
// VerifierContext 不传 maker 自报（防污染）
// VerifierAggregator.decide() → {canStop, suspicious, halt?}
// L1 fail 但 L2 pass → suspicious → 可 halt_on l1_l2_disagree
```

### 死循环止损表

| 失败模式 | 检测信号 | 止损动作 |
|---|---|---|
| 模糊目标致无限循环 | iteration_cap | halt |
| 坏环境无限重试（Noor 案例） | inconclusive 连续 / no_progress_streak | halt(no_progress)，禁止自动 resume |
| 烧 token 无进展 | progress_hash 不变 + spent_usd 增长 | 双触发熔断 |
| 一夜耗尽 | global_daily_ceiling 账户级 | kill 所有 active run |
| 越改越糟 | l1_l2_disagree 连续 | 强制人审 |
| 反馈振荡（控制论缺口） | status 在 done/undone 间翻转 M 轮 | 强制停止人介入 |

---

## 五、跨运行时抽象策略

**诚实裁决："一次定义、处处运行"真实程度约 30%。** 能统一的是最低公共子集；其余 70%（hook 事件、调度原语、worktree 语义、子 agent 异构性、记忆文件、计费限流）必须在每个 adapter 内实质降级或妥协。任何宣称"写一次处处跑"的抽象层都是营销陷阱——它必然把 Claude Code 的丰富 hook 降级到 Cursor 的零 hook 公共集，让最强运行时向最弱运行时看齐。

**正确设计目标：portability（同一份 loop 契约 + 各自 adapter），而非 uniformity（完全相同行为）。**

### CapabilityDescriptor（取代"抹平"）
每个 runtime adapter 声明能力，loop 定义声明 required capabilities，运行时不满足则**拒绝运行而非静默降级**（降级是最大陷阱）：
```yaml
capabilities:
  headlessMode: full|partial|none
  hooks: [PreToolUse, PostToolUse, Stop, SubagentStop, SessionStart]   # Cursor/Aider/裸API=[] 
  nativeScheduler: cron|goal|event|none
  sandbox: os_level|permission|none        # Codex=OS级最强，Cursor=none
  worktree: builtin|git|none
  subagent: native|simulated|none          # Aider=none→用两次外层进程调用模拟
  memoryFile: CLAUDE.md|AGENTS.md|GEMINI.md|.cursor/rules|conventions.md
  billingSignal: token|request|subscription|self_managed
```

### 最低公共子集（可移植 30%）
- headless 一次性执行（`claude -p` / `codex exec` / `gemini -p` / `aider --yes-always`）
- 落盘状态契约（强制机器可解析：JSON/TOML/YAML，自由文本仅作人类注释）
- 确定性验证器（测试/lint/编译/退出码——这是最坚实、跨运行时 5/5 的子集）
- 退出码

### 必须妥协之处（70% 不可统一）
1. **hook 事件**——分裂最大维度。Claude Stop hook 可阻断停止（Ralph 依赖此），其余运行时语义不同或不存在。标为 platform-specific extension，仅 Claude adapter 完整实现，其余 no-op + 文档警告。
2. **调度**——Claude/Codex 是一等公民，Gemini/Cursor/Aider 必须外挂 cron/CI。SchedulerBridge 翻译：`/loop` / Automations / 外部 cron wrapper。
3. **沙箱**——单调下降梯度（Codex OS 级 > Claude 权限白名单 > Aider/Cursor 无）。adapter 只能"声明需要的隔离强度"让运行时尽力满足。
4. **子 agent**——二元能力。Aider 无子 agent → simulated checker（隔离 worktree + 不同 prompt + 不同 model family 的第二次外层进程调用），强制 `checkerModel != makerModel` 否则降级为 none 并标 CORRELATED_FAILURE_RISK。
5. **记忆文件**——CLAUDE.md vs AGENTS.md 双轨。MemoryProjector：单一真相源=AGENTS.md（已成 de facto 标准）单向投影到各运行时文件名，**禁止反向同步**（否则状态分裂）。
6. **计费**——无运行时提供标准 dollar cap API。Dollar Budget Guard 必须由编排器自己实现，按运行时单独校准。
7. **Cursor 硬排除**——无成熟无头模式，实质无法纳入同一 loop 抽象（GUI 自动化脆弱、慢、不能在 CI 跑），仅在"交互式增强"场景纳入。

---

## 六、差异化护城河

**诚实结论：调度/脚手架/隔离/最小循环已被瓜分，无护城河。唯一未被占领的空白是治理与验证层。**

| 竞品 | 占领的层 | 本工具差异 |
|---|---|---|
| Cobus loop-init/audit/cost | 脚手架 + readiness 存在性清单 + 查表成本估算 | readiness 只是"有 CLAUDE.md"≠"能驱动可靠 loop"；cost 只估算不执行 |
| Ralph Loop（Huntley） | 最小可行循环（一行 bash + Stop hook + DONE token） | 公共知识，封装无护城河 |
| Claude Code `/loop` `/goal` | 调度 + 同生态小模型判定 | 用同模型 self-grade，正是"第二个乐观主义者" |
| Codex Automations + Triage | GitHub 事件驱动 + 人工收件箱 | Triage 是人工队列非独立 verifier |
| aider | 自动迭代 | 只用测试，无异构 checker |
| SWE-agent | benchmark 导向 | 非 loop 治理 |
| Inngest/Temporal | 通用 durable workflow（长时编排/状态持久化/retry） | **正交非竞争**——它们不内置 agent/verifier/maker-checker 语义，用户必须自己塞 agent 逻辑；它们完全不解决 loop 可靠性/独立验证/LLM 成本治理 |

**真正未被占领的空白（按说服力排序）：**

1. **【最强】Verifier Registry + "谁验证验证器"治理**——中立、跨厂商、可审计的验证器目录：(a) 确定性验证器（tests/types/lint/compiler/property/fuzz），(b) 异构 LLM-as-judge（强制不同模型族，记录模型族冲突率作信号），(c) 博弈检测器（diff 是否禁用测试/缩小断言/改 CONVENTIONS.md）。关键：verifier 必须运行在 maker 进程**不可触达的凭证隔离边界外**——"能编辑的 checker 只是第二个 maker"。直接击中被全行业回避的"第二个乐观主义者"。
2. **【真实但有收编风险】Cost Circuit Breaker 执行层**——跨厂商实时账单聚合 + dollar budget 硬熔断（超阈值真 kill 进程/挂起 worktree），而非 Cobus 的查表估算。风险：Temporal/Anthropic 可横向扩展收编。
3. **【中等机会】Loop Trace（OTel for agent loops）**——每次迭代 emit span {iteration, tokens_in/out, cost_usd, verifier_result, state_diff_hash, model_family}，导出 OpenTelemetry 兼容格式与 Langfuse/Grafana 集成。差异化是 loop 语义（maker/checker 分离 span、状态漂移检测）非通用 trace。

**若无说服力空白则明说**：调度、脚手架、最小循环、readiness 存在性清单、通用 durable 执行——这五项已被占领，**明列"不该做清单"**（见第九节）。

---

## 七、致命难点与防御机制

| 难点 | 是否可解 | 防御机制 | 残余风险 |
|---|---|---|---|
| **第二个乐观主义者**（checker 同源则独立性是幻觉） | 部分 | 分层 defense-in-depth：L1 确定性验证器（符号判定，maker 无法说服编译器）+ L2 跨厂商异构 checker（OR-of-no，任一否决即不停止）+ L3 对抗性 checker prompt（默认"maker 在欺骗你"）+ 测试基线冻结 git ref + checker read-only 强制不同模型族 | **部分无解**：只要依赖 LLM 判定就有残余博弈面（同代模型训练数据高度重叠，统计相关不可工程消除），只能用确定性验证器解大头 |
| **客观验证信号缺失**（设计/文档/架构类无 exit code） | 有解但有限 | 验证信号**准入闸门**：注册时强制声明 verifiable，signal_type=none 则工具**主动拒绝自动循环**，降级为 candidate_gen + human_gate；信号注入（vale/alex lint + 死链检查 + 示例可编译）+ 等价性转换（snapshot/golden master） | **根本无解**：对纯主观任务（美学/设计取舍）无法创造客观 exit code，必须人在环路 |
| **记忆漂移**（5 形态：陈旧/概念漂移/写放大/自由文本歧义/context rot） | 可大幅缓解 | 结构化 schema（STATE.md 用 TOML/YAML frontmatter，非自由文本）+ 显式失效（每条记忆带 TTL，超 N 轮降级为 hint）+ 无状态重采样（Ralph 式每轮重读）+ git ref 校验（不可达标 suspect）+ 有界滚动窗口防膨胀 | **非零残余**：schema 解决读取可靠性，但"陈旧记忆是否 semantically valid"最终需语义判断 |
| **token 成本熔断**（24h frontier-model 烧光一周预算） | **5 个里最可解** | 三 guards（iteration_cap + no_progress_streak + budget_usd）任一缺一即"未结账发票"；独立进程读真实 billing API；global_daily_ceiling 账户级 kill；熔断人工通知而非静默继续 | guard 缺一即失控；billing API 延迟/不可用时需默认 deny 策略 |
| **认知投降**（loop 越顺人越不读 diff） | **无解（人性面）** | 强制读 diff + 人工合并权 + on-call 可追责 + 理解债监测 + CI 不可被说服的墙 | 工程可减缓但无法消除"舒适即危险"的人性（Osmani: "the loop changes the work, it does not delete you from it"） |

**横切风险：反馈振荡（控制论缺口）。** 现有 loop 文献/工具完全没有稳定性分析（Zargham 指出应做 existence/uniqueness/stability 分析但无人做）。反馈信号延迟时 loop 可能反复在两状态间跳动而非收敛。这是上线后才暴露的系统性风险——稳定性护栏（振荡检测 M 轮状态翻转 + 过冲检测单轮 diff 阈值 + 饱和死锁检测）是本工具可填的理论缺口。

---

## 八、MVP 范围与渐进路线

### 最小闭环（具体命令 + 文件）

**四命令 CLI（`loopc`），不新增自有调度器，`run` 是对 `claude -p "$(cat PROMPT.md)"` 的极薄 wrapper：**
- `loopc init` → 产物骨架
- `loopc run` → Ralph Loop + 三 guards + 真账单熔断 + 状态校验
- `loopc audit` → exit code 2 可做 CI gate
- `loopc cost` → 读 usage line 累计（不依赖账单 API）

**init 产物：**
```
PROMPT.md                # 含可证伪 DONE 占位
STATE.md                 # TOML/YAML 结构化，每轮 schema 校验
.loop/guards.toml        # iteration_cap=50, dollar_budget=5.00, no_progress_window=3
.loop/verifier.sh        # 确定性 gate，exit 码即 reward signal
.loop/config.toml        # maker_model, checker_model, provider
```

### 三里程碑

**M1（4 周）：护栏 + 体检 CLI，钉死三大未覆盖痛点**
- `loopc init/run/audit/cost` 四命令跑通
- 真账单熔断（读 claude/codex usage line 累计，非估算）
- STATE.md TOML schema 校验防漂移
- audit 三项必检：三 guards 齐 / DONE 含确定性动词 / verifier-maker 同源检测
- **可证伪成功标准**：(1) dogfooding 跑 10 个真实 loop，无一个因成本失控；(2) audit 对已知坏 loop（缺 guard / 模糊 DONE / 同源 verifier）准确标红；(3) 真账单 vs 厂商账单误差 <10%。

**M2（4 周）：异构 verifier（价值假设的生死实验）**
- Verifier Registry 确定性验证器子集（tests/lint/compiler，零 LLM 成本）+ 异构 LLM-as-judge
- 博弈检测器（禁用测试/缩小断言/改 CONVENTIONS）
- **可证伪成功标准（kill criteria）**：对抗样本上"跨厂商 checker 的 reward-hacking 检出 recall vs 同 family"差异**≥10% 且稳定**。若 <10% 不稳定 → **停止 M2 异构方向，收缩为纯审计 CLI（loopc audit only），放弃 run**。这是唯一能证伪整个项目价值假设的实验。

**M3（远期，谨慎）：governed runtime + Loop Trace**
- 跨厂商账单聚合 + Loop Trace（OTel span）
- **可证伪成功标准**：5+ 团队付费意愿验证；明确判定"是否沦为重造 Inngest/Temporal 轮子"。

---

## 九、YAGNI 清单（MVP 绝对不该做）

1. **跨 CLI 统一抽象层**（厂商收编 + 让最强运行时向最弱看齐）
2. **通用 loop 脚手架**（Cobus + 厂商瓜分）
3. **Ralph 式最小循环封装**（无护城河，一行 bash 已公开）
4. **readiness 存在性清单**（Cobus 已占）
5. **通用 durable 执行引擎**（Inngest/Temporal 已成熟，M3 前不碰）
6. **自有调度器 / daemon**（cron + `claude -p` 已足够）
7. **VSCode 扩展 / SaaS**（增摩擦，被合规三重卡死）
8. **裸 LLM API 路径作为一等公民**（worktree + maker-checker 全靠自研，成本判定为高，仅支持三大 CLI + Aider）
9. **Cursor 纳入 loop 抽象**（无成熟无头模式，硬排除）
10. **自动循环无客观信号的任务**（工具默认拒绝，降级为 candidate + 人审）

---

## 十、风险登记与"不该启动"触发条件

| 风险 | 影响 | 触发"不该做/该停"的信号 |
|---|---|---|
| 厂商收编 | 中 | Claude/Codex 6–12 月内内置真账单熔断 + schema 校验 + 异构 verifier → loopc 核心差异化被吃掉 |
| 异构 checker 价值假设证伪 | **致命** | M2 对抗样本上差异 <10% 且不稳定 → 收缩为纯审计 CLI 或停项目 |
| 验证器市场盘子太小 | 高 | 用户访谈验证：被"同模型 self-grade 咬过"且现有 tests+linter 不足的团队 <目标量 |
| hype 周期降温（70% hype） | 中 | 6–12 月后 loop engineering 祛魅，预算撤离该品类 |
| Inngest/Temporal 横向扩展 | 中 | 它们发布 LLM-loop 特化 adapter + 成本治理 → Cost Circuit Breaker 模块窗口关闭 |
| 自研 governed runtime 重造轮子 | 中 | M3 评估判定与 Inngest/Temporal 功能重叠 >70% → 砍 M3 |
| 定位漂移为"又一个 loop 框架" | 中 | 团队开始做调度器/SaaS/平台 → 回到 vendor theater，用 YAGNI 清单硬约束 |

**"不该启动"的唯一可信前置判断**：目标用户在过去 30 天**是否真实遭遇过 loop 失控**？必须先于写代码回答——建议先手工跑 2 周 `/loop` 收集痛点。若痛点是"没有 loop 工具"而非"loop 跑失控"，则不该启动（直接用 Ralph Loop + 内置 `/loop`）。

---

## 十一、结论与下一步行动

**裁决重申**：有条件能做——作为 Claude/Codex 循环**外层的极薄护栏与体检 CLI**，锚定治理与验证层（让 done 从 claim 变 proof），不重造循环。置信度 4/5。

**执行者 next steps（按顺序）：**

1. **【先于写代码】用户痛点验证（1 周）**：访谈 5–10 个跑过手工 loop 的资深开发者，确认痛点是"loop 失控"（成本/状态漂移/同源 verifier）而非"没有 loop 工具"。若无"被咬过"信号，停项目。
2. **技术 spike（M1 第 1–2 周）**：(a) 验证 `claude -p` / `codex exec` 输出的 usage line 是否稳定可解析、是否覆盖缓存 token 折算（决定 cost guard 是真账单还是退化为 Cobus 同水平估算）；(b) dogfooding 跑 STATE.md TOML schema 在三大 CLI 上下一轮 maker 的可靠读取率。
3. **写 `loopc init/audit`（M1 第 3–4 周）**：先做审计 + 体检（风险最低、价值最具体），再做 `run`。
4. **设 M2 kill criteria 实验设计**：在写异构 verifier 前，先准备对抗样本 benchmark（reward-hacking 语料），明确"差异 ≥10% 才继续"。
5. **监控厂商 changelog**：每周扫 Anthropic/OpenAI 产品博客，6–12 月内若厂商内置治理层，调整或收缩。
6. **开源姿态**：Apache-2.0，对标 Huntley 模型；不做 SaaS/daemon/扩展；YAGNI 清单贴在 README 顶部作硬约束。

**一句话**：这个工具的成功条件不是"能否跑起来"（一定能，且成本低），而是"能否安全停下来"——而安全停下来靠的是确定性验证器 + 异构 checker + 独立熔断这三层**物理层信任三角**，工具层只负责强制注入与挡死。
