# Governor：命名与架构设计

> 本文聚焦"工具名 + 架构"。MVP 范围、渐进路线、原语×运行时矩阵见同目录 `loop-engineering-tool-feasibility.md` 与 `loop-engineering-tool-matrix.md`，此处不重复。

---

## 一、命名决策

### 1.1 推荐主名

| 项 | 取值 |
|---|---|
| **项目名** | **Governor** |
| **CLI 二进制** | `govern`（动词，命令式自然：`govern run`） |
| **Crate / 包名** | `governor` |
| **核心隐喻** | 瓦特离心调速器（Watt centrifugal governor）——工业革命第一个反馈控制器，蒸汽机飞车时自动切断进气。**动力系统必须有 governor，否则飞车自毁。** |

**为什么是 governor：**

1. **语义最准**。自主 agent loop = 蒸汽机（动力源），maker 提供"推力"。governor 不提供动力，只在系统即将失控时限速、限流、限向、并在"达标"前不放行。这正是工具的专属领地。
2. **与 Addy Osmani 的 `harness`（马具）形成清晰对立且互补**：harness 给能力（赋能），governor 限失控（约束）。两者都需要，但 governor 是本工具的差异化据点。**必须避开 `harness`——会被 Harness Engineering 概念吞没。**
3. **覆盖全部三大职能**，无一偏废：调速=iteration cap、限流=dollar budget、限向=no-progress、不放行=verifier。单一隐喻（fuse 只能讲熔断、reins 只能讲方向）都偏窄。
4. **不与生态冲突**。`govern`/`governor` 在 npm、crates.io、CLI 命名空间基本空闲，不撞 `loop`/`claude`/`codex`/`aider`/`fuse`(FUSE 文件系统)。

### 1.2 命令面（动词命名）

```
govern init     生成 loop-contract.yaml + STATE.toml + .govern/   (零自研，对标 loop-init)
govern audit    静态体检 → exit 2 做 CI gate                       (最早可交付、价值最具体)
govern run      执行循环（Ralph wrapper + guards + state校验 + verifier串联）
govern halt     手动熔断（kill active runs；halted 禁止自动 resume）
```

### 1.3 备选（若偏好更短/punchy）

| 名 | 隐喻 | 取舍 |
|---|---|---|
| `fuse` | 保险丝，过载即断 | 最短最 punchy，但语义偏"成本熔断"单一面；且撞 Linux FUSE / Rust fuse crate |
| `reins` | 缰绳，控方向+勒停 | 意象生动，"take the reins"=接管控制；偏约束、弱验证 |
| `tether` | 系绳，拴住自主物 | 约束意象好；偏物理拴、弱验证 |

### 1.4 明确排除

- **`harness`**：与 Osmani《Agent Harness Engineering》概念直接冲突，必避。
- **`loopc` / `loopguard` / `loopctl`**：generic、含 loop 反而模糊定位（本工具不重造 loop）。
- **`daemon`/`watch`/`guard` 类**：太通用，搜索/记忆成本高。

### 1.5 定位语（README 第一行，三选一）

- *"A governor for autonomous coding loops."*
- *"Speed limiter, circuit breaker, and done-as-proof for agent loops."*
- *"Your agent loop's brakes, odometer, and inspector — it never provides the power."*

---

## 二、架构范式（一句话）

> **Deterministic shell around a model core —— 确定性外壳包裹模型内核。**

governor 是外壳：调度、状态、熔断、验证编排、停止判定全部是纯代码，**模型不碰**。maker/checker/LLM-judge 是内核：生成 diff、复核 diff 才交给模型。

### 可推广的核心洞察

> **Loop 的可靠性，正比于你把多少"会撒谎的决策"从模型手里夺走。**

模型会自我合理化、会 context rot、会过早宣布完成。governor 的全部设计，就是把每一个不可靠的决策点（何时停、花多少钱、进度几何、是否真的通过）从模型手里**收归确定性代码**。这是对"第二个乐观主义者"和"认知投降"的架构级回答——不是靠提示词约束模型，而是靠信任边界让模型根本没有撒谎的机会。

---

## 三、五条设计原则

### P1 信任梯度（Trust Gradient）
验证信号按"不可被博弈程度"严格排序，停止判定只采信高层：

```
退出码/编译/lint (L1 确定性, 不可博弈)
  > 异构模型 judge (L2, 可博弈但需跨模型族串通)
    > maker 自报 (L3, 最易自欺, 永远不足以停止)
```
`can_stop = L1.pass ∧ L2.pass`；`L1.fail ∧ L2.pass ⇒ suspicious`；`L3` 单独永远不放行。

### P2 状态即真理（State is the Single Source of Truth）
- `state.toml` 是唯一记忆源，**原子写**（write-temp + fsync + rename），模型只读不写。
- 模型只能"读状态 → 产 diff/判定"，不能"写进度" → **从架构上根除记忆漂移**。
- 区分 `work_state`（本 run 易变：todo/progress_hash/repeated_errors）vs `world_state`（跨 run 稳定：invariants/decisions/glossary）。

### P3 三道熔断（Three Guards）—— governor 之名所出
| Guard | 防什么 | 信号 |
|---|---|---|
| **iteration cap** | 无限循环 | current ≥ cap |
| **no-progress window** | 原地打转 | `progress_hash` 连续 N 轮不变 |
| **dollar budget** | 烧钱 | 真账单累计 ≥ cap；另有 **global daily ceiling**（账户级，一夜封顶 kill 所有 run） |

任一触发 → `halt`；`halted` **禁止自动 resume**，必须人介入（防"重启即重蹈覆辙"）。

### P4 Blast Radius 分层人审
改动按爆炸半径 `low/medium/high` 分级。`high`（改测试/CI/迁移/CONVENTIONS）强制 `human_gate`。这是 reward hacking 的最后一道非模型防线。

### P5 可移植而非统一（Portability, not Uniformity）
- 每个运行时 adapter 声明 `CapabilityDescriptor`，loop-contract 声明 `required`；**不满足则拒绝运行，而非静默降级**（降级是最大陷阱，会让 Claude 向 Cursor 的零 hook 看齐）。
- 最低公共子集（可移植 ~30%）：无头执行 + 落盘契约 + 确定性验证器 + 退出码。其余 70% 在各 adapter 内实质妥协。
- 目标是"同一份 contract + 各自 adapter"，不是"完全相同行为"。

---

## 四、模块结构（Rust crate）

```
governor/
├── cli/        init / audit / run / halt 子命令 + clap
├── contract/   loop-contract.yaml 解析 + 静态校验（audit 的核心引擎）
├── state/      StateStore：原子读写 + schema + progress_hash 计算
├── guards/     IterationGuard / NoProgressGuard / BudgetGuard（纯确定性）
├── verifier/   L1 CmdVerifier + L2 JudgeVerifier + Aggregator（decide）
├── adapter/    trait RuntimeAdapter + claude/codex/gemini/aider 实现
└── main.rs
```

**信任边界映射到模块**：`cli/contract/state/guards/verifier::aggregator` = 确定性外壳（模型禁入）；`verifier::judge` 的 L2 调用 + adapter 的 maker/checker 调用 = 模型内核（受外壳调度）。

---

## 五、关键接口（精简）

```rust
// 运行时适配——最低公共子集是 headless + worktree + 退出码
trait RuntimeAdapter {
    fn capabilities(&self) -> CapabilityDescriptor;
    fn headless(&self, prompt: &str, worktree: &Path) -> RunResult;   // 公共子集
    fn spawn_checker(&self, model: ModelRef, diff: &Diff) -> Option<Verdict>; // 可选，异构
}

// 验证器——信任梯度落到类型上
trait Verifier {
    fn level(&self) -> Level;              // L1Deterministic | L2LlmJudge
    fn evaluate(&self, ctx: VerifierCtx) -> Verdict;  // 不传入 maker 自报，防污染
}
enum Verdict { Pass(Evidence), Fail{reason, category}, Inconclusive{reason} }
//  Inconclusive 专用于"环境坏了"(env_broken)——与"代码没改对"区分，前者 halt 不重试

// 聚合——停止判定是确定性代码，模型不参与
struct Aggregator;
impl Aggregator {
    fn decide(verdicts: &[Verdict]) -> Decision;  // { can_stop, suspicious, halt }
}
```

---

## 六、控制流

```
Trigger → 分配 worktree → 初始化 state.toml（contract pin 到 commit）
  LOOP {
    ① Guards 检查（三熔断）            → 触发即 halt（确定性）
    ② Maker   读 state → 产 diff       [模型]
    ③ Checker 异构 read-only 复核 diff  [模型, 不同模型族]
    ④ Verifier L1 → L2 串联（信任梯度）
    ⑤ Aggregator.decide               → {can_stop, suspicious, halt}（确定性）
    ⑥ can_stop ∧ ¬suspicious → human_gate（high blast radius 强制）
    ⑦ 原子写回 state.toml              （确定性，模型不写）
  }
halted → 保留 worktree 供审计，禁止自动 resume
```

---

## 七、与可行性报告的关系

本文锁定**名 + 架构**。下列已在其他文档定案，此处仅引用：

- MVP 必做/延后/不做清单 → `loop-engineering-tool-matrix.md` 表2
- 三里程碑与成功标准、YAGNI 清单、风险登记 → `loop-engineering-tool-feasibility.md` 第八~十节
- 六原语 × 六运行时实测矩阵 → `loop-engineering-tool-matrix.md` 表1

**下一步**：若采纳 `govern` 与本架构，即可起 `loopc init/audit/run`（即 `govern init/audit/run`）最小骨架——`audit` 子命令风险最低、价值最具体、可独立先交付做 CI gate。
