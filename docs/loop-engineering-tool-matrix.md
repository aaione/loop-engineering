# Loop Engineering：原语 × 运行时矩阵 与 MVP 组件清单

说明 1（表1）：行=六原语，列=六大目标运行时。单元格图例：**✓**=原生支持；**△**=半支持需包装/降级；**✗**=真空需自研/硬排除。本表基于本机实测（Claude Code 2.1.162 / Codex CLI 0.140.0 / Gemini CLI 0.41.1）+ 报告交叉验证。结论：最低公共子集仅"无头执行 + 落盘契约 + 确定性验证器 + 退出码"，其余 70% 需 adapter 内实质降级。

| 原语 \ 运行时 | Claude Code | Codex | Gemini CLI | Cursor | Aider | 裸 API |
|---|---|---|---|---|---|---|
| **(1) 自动化触发 /loop /goal /hooks /cron /Actions** | ✓ 内置 `/loop` `/goal` + hooks + CronCreate + GitHub Actions | ✓ `~/.codex/automations/` + `exec` 非交互 + cloud tasks + Triage | △ 无原生 loop 调度，外挂 cron/GitHub Actions | ✗ GUI 优先，无成熟无头（硬排除出 loop 抽象） | △ 无原生调度，外挂 cron + `--yes-always` | ✗ 全靠自建调度 |
| **(2) 工作树隔离 git worktree** | ✓ `-w/--worktree` + subagent isolation:worktree（无 OS 级沙箱，靠权限白名单） | ✓ 内建 ephemeral worktree + OS 级沙箱（seatbelt/Landlock+seccomp，**最强**） | ✓ `-w` 底层 git worktree | ✗ 无沙箱无 worktree 概念（直接工作目录跑） | ✗ 无沙箱无 worktree | ✗ 完全自建 |
| **(3) Skills 知识库 SKILL.md** | ✓ `~/.claude/skills/`（本机 30+ 实例，标准化最高） | ✓ `$/skills` | ✓ `gemini skills install/link` | △ `.cursor/rules`（≈skills，原生程度待定） | △ conventions.md/.aider.conf.yml（非 SKILL.md 对等） | ✗ 无原生，全自建 |
| **(4) MCP 插件连接器** | ✓ `claude mcp` 原生 | ✓ `codex mcp` 原生 | ✓ `gemini mcp` 原生 | △ 支持 MCP 但 client 实现差异待验证 | △ 部分支持 | △ 协议标准化但传输/认证/schema 兼容需逐个验证 |
| **(5) 子 Agent maker-checker 分离** | ✓ `.claude/agents/` + `--agents` JSON 运行时注入 + `--effort`/模型可配 + SubagentStop hook | ✓ `~/.codex/agents/`（本机 verifier.toml `model='gpt-5.5'` + critic.toml read-only，**最完整**） | △ 有 sub-agent 但配置弱 | △ 有 agent 模式但不可声明式拆分 maker-checker | ✗ 单 actor 无子 agent（致命短板→simulated checker 两次进程调用） | △ 全自建编排 |
| **(6) 记忆/状态落盘** | △ CLAUDE.md auto-discovery（自由文本读取可靠性低） | △ AGENTS.md（27KB）+ .codex-global-state.json（已成 de facto 跨工具标准） | △ GEMINI.md（部分读 AGENTS.md） | △ .cursor/rules/.cursorrules（继承语义差异） | △ conventions.md | ✗ 无原生"记忆原语"，全靠自建 schema 与读写校验 |
| **— 信任三角补强：真异构验证器** | △ 原生可配不同 model_provider 但跨模型族路由需自研 | △ verifier.toml `model_provider='custom'` 允许，跨族路由需自研 | △ 需自研 provider 切换 + 结果归一化 | ✗ 无 | ✗ simulated + 全自研 | ✗ 全自研（**唯一真空，可靠性命门**） |
| **— 无头/非交互模式（loop 硬前提）** | ✓ `--print`（成熟） | ✓ `codex exec`（成熟，CI 友好，含 `--output-schema`） | △ 支持但稳定性弱 | ✗ GUI 优先无成熟无头（**硬排除项**） | ✓ `--yes-always`（成熟） | ✓ 天然无头 |
| **— hook 事件机制** | ✓ 六类（PreToolUse/PostToolUse/Stop/SubagentStop/SessionStart/UserPromptSubmit，可阻断） | △ hooks 支持但语义不同、事件点少 | △ `gemini hooks migrate` 从 Claude 迁移（事件少） | ✗ GUI 无可编排事件钩子 | ✗ 无 hook | ✗ 全自建 |

说明 2（表2）：组件 | 是否纳入 MVP | 理由。MVP 锁定三大未覆盖痛点（真账单熔断 / STATE.md schema 防漂移 / 第二个乐观主义者静态检测），其余全 YAGNI 或延后。

| MVP 组件 | 是否纳入 MVP | 理由 |
|---|---|---|
| `loopc init`（脚手架：PROMPT.md/STATE.md/.loop/*） | **必做** | 零自研，对标 Cobus loop-init，约定文件是 loop 的契约载体 |
| `loopc audit`（三 guards 齐 / DONE 确定性动词 / verifier-maker 同源检测，exit 2 做 CI gate） | **必做** | 风险最低、价值最具体；直接钉死"第二个乐观主义者"静态检测，厂商无动机做（抹平差异反利销售） |
| STATE.md TOML/YAML schema 校验（每轮坏数据拒绝传给 maker） | **必做** | 防记忆漂移自爆——报告点名的崩溃高发点；自由文本状态读取不可靠 |
| 三 guards 强制注入（iteration_cap + no_progress + dollar_budget） | **必做** | "缺一即未结账发票"；任一 guard 缺失则 audit 标红 exit 2 |
| `loopc run`（Ralph Loop wrapper + 三 guards + 状态校验） | **必做**（极薄 wrapper，非重造循环） | 本质=`while :; do cat PROMPT.md \| claude; done` + guards + 真账单 + schema 校验 |
| 真账单熔断（读 usage line 累计，非估算） | **必做**（M1 第 1–2 周先 spike 验证 usage line 可解析性） | 对 Cobus loop-cost（查表×cadence 无账单校准）的实质改进；若 spike 失败则退化为估算，差异化落空 |
| 确定性验证器子集（tests/lint/compiler 退出码，pin 测试 commit） | **必做** | L1 唯一"不可被博弈"停止信号，零 LLM 成本，跨运行时最坚实子集 |
| 异构 LLM-as-judge（跨模型族 checker） | **延后 M2**（带 kill criteria） | 价值假设生死实验：对抗样本上 recall 差异 ≥10% 才继续，否则收缩为纯 audit CLI |
| 博弈检测器（禁用测试/缩小断言/改 CONVENTIONS） | **延后 M2** | 难做好（需语义级 diff 分析），误报噪音风险高，工程成本中等 |
| Loop Trace（OTel span：iteration/token/cost/verifier_result/state_diff_hash） | **延后 M3** | 真实但中等机会；现有 Langfuse/Langsmith 可横向扩展收编 |
| 跨厂商账单聚合（Anthropic/OpenAI/Google billing API） | **延后 M3** | ToS 合规 + 凭证托管成本高；MVP 用 usage line 累计足够 |
| RuntimeAdapter 跨运行时抽象层（CapabilityDescriptor） | **延后 M2**（仅三大 CLI + Aider） | "写一次处处跑"真实程度仅 30%，先单运行时 dogfood 再抽象；裸 API/Cursor 不做一等公民 |
| SchedulerBridge 调度翻译层 | **延后 M2** | MVP 用 cron + `claude -p`，不重造调度 |
| MemoryProjector（AGENTS.md → 各运行时文件单向投影） | **延后 M2** | 跨运行时扩展时才需要 |
| governed runtime（durable execution + retry + 凭证治理） | **不做（M3 谨慎评估）** | 对标 Inngest/Temporal，工程量巨大且它们已是成熟开源标准答案，极可能沦为重造轮子 |
| 自有 loop 调度器 / daemon | **不做** | cron + `claude -p` 已足够，daemon 是 YAGNI 重灾区 |
| VSCode 扩展 / SaaS | **不做** | 增摩擦；SaaS 被凭证明文/prompt injection/企业合规三重卡死 |
| 裸 LLM API 路径作为一等公民 | **不做** | worktree + maker-checker 全靠自研，成本判定为高 |
| Cursor 纳入 loop 抽象 | **不做**（硬排除） | 无成熟无头模式，GUI 自动化脆弱、慢、不能在 CI 跑 |
| 自动循环无客观信号的任务（设计/文档/架构） | **不做**（工具默认拒绝） | 失败模式 2 无解；降级为 candidate_gen + 人审 |
