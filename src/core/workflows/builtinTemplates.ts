import type { WorkflowTemplate } from '@shared/types'

const BUILTIN_TEMPLATES_RAW: WorkflowTemplate[] = [
  {
    id: 'agy-impl-codex-review',
    name: 'AGY 实现 → Codex 只读独立 Review',
    description:
      '先由 Antigravity (AGY) 在审批模式下完成方案设计与代码实现，再由 Codex 在硬只读沙箱下执行独立审查并输出分级问题清单。',
    version: 1,
    builtin: true,
    filePath: null,
    maxTotalTokens: 400000,
    maxStepsExecuted: 12,
    steps: [
      {
        id: 'implement',
        name: 'AGY 实现与自测',
        engine: 'agy',
        executor: 'adapter',
        mode: 'approve-edits',
        parallelGroup: null,
        outputFileName: 'step-01-implement.md',
        continueOnError: false,
        promptTemplate: [
          '你正在项目「{{projectName}}」中执行跨 Agent 编排的第 1 步（实现阶段）。',
          '',
          '## 任务需求',
          '{{task}}',
          '',
          '## 交付要求',
          '1. 在不触碰无关模块的前提下完成核心实现与必要单测。',
          '2. 运行相关类型检查与定向测试并记录真实结果。',
          '3. 在最终回复中输出结构化交接摘要（改动文件清单、关键设计决策、验证命令与结果、潜在风险点），供下一步独立只读审查。'
        ].join('\n')
      },
      {
        id: 'review',
        name: 'Codex 只读独立 Review',
        engine: 'codex',
        executor: 'codex-exec',
        mode: 'read-only',
        parallelGroup: null,
        outputFileName: 'step-02-review.md',
        continueOnError: false,
        promptTemplate: [
          '你正在项目「{{projectName}}」中执行跨 Agent 编排的第 2 步（独立只读代码审查）。',
          '严禁修改任何工作区文件，仅基于真实源码、Diff 与交接摘要进行核查。',
          '',
          '## 原始任务需求',
          '{{task}}',
          '',
          '## 上游实现交接摘要（Step 1）',
          '{{step:implement}}',
          '',
          '## 审查维度与输出格式',
          '1. 按严重程度（P0 阻塞 / P1 高危 / P2 建议）列出经源码核实的问题，每条附文件路径、根因与最小修复建议。',
          '2. 重点核查边界条件、并发/状态机安全、路径与权限隔离、测试覆盖充分性。',
          '3. 给出明确的审阅结论（通过 / 需修复后复核）。'
        ].join('\n')
      }
    ]
  },
  {
    id: 'dual-engine-architecture-compare',
    name: '双引擎架构方案对比',
    description:
      '在只读模式下并行让 AGY 与 Codex 各自独立调研代码库并给出架构设计方案，最后汇总对比异同、风险与推荐落地路线。',
    version: 1,
    builtin: true,
    filePath: null,
    maxTotalTokens: 400000,
    maxStepsExecuted: 12,
    steps: [
      {
        id: 'agy-proposal',
        name: 'AGY 独立架构方案',
        engine: 'agy',
        executor: 'adapter',
        mode: 'read-only',
        parallelGroup: 'proposals',
        outputFileName: 'step-01-agy-proposal.md',
        continueOnError: false,
        promptTemplate: [
          '你正在项目「{{projectName}}」中以严格只读模式提出独立架构方案（并行对比阶段）。',
          '',
          '## 架构议题',
          '{{task}}',
          '',
          '## 输出要求',
          '1. 结合现有代码结构提出推荐架构、模块边界与关键接口定义。',
          '2. 列出核心权衡、潜在风险、迁移成本与验证策略。',
          '3. 严禁修改任何文件。'
        ].join('\n')
      },
      {
        id: 'codex-proposal',
        name: 'Codex 独立架构方案',
        engine: 'codex',
        executor: 'codex-exec',
        mode: 'read-only',
        parallelGroup: 'proposals',
        outputFileName: 'step-02-codex-proposal.md',
        continueOnError: false,
        promptTemplate: [
          '你正在项目「{{projectName}}」中以严格只读模式提出独立架构方案（并行对比阶段）。',
          '',
          '## 架构议题',
          '{{task}}',
          '',
          '## 输出要求',
          '1. 独立审视代码库现状，提出你的架构设计、核心数据结构与边界约束。',
          '2. 重点指出容易忽视的隐藏风险、性能/安全坑点与替代方案取舍。',
          '3. 严禁修改任何文件。'
        ].join('\n')
      },
      {
        id: 'synthesis',
        name: '方案综合对比与推荐结论',
        engine: 'agy',
        executor: 'adapter',
        mode: 'read-only',
        parallelGroup: null,
        outputFileName: 'step-03-synthesis.md',
        continueOnError: false,
        promptTemplate: [
          '你正在项目「{{projectName}}」中汇总双引擎的独立架构方案（只读综合阶段）。',
          '',
          '## 原始议题',
          '{{task}}',
          '',
          '## AGY 独立方案',
          '{{step:agy-proposal}}',
          '',
          '## Codex 独立方案',
          '{{step:codex-proposal}}',
          '',
          '## 输出要求',
          '1. 用对比表格提炼两套方案在复杂度、扩展性、风险与改造成本上的核心差异。',
          '2. 指出双方共识与关键分歧点。',
          '3. 给出单一首选融合方案与分步实施建议。'
        ].join('\n')
      }
    ]
  }
]

export function getBuiltinWorkflowTemplates(): WorkflowTemplate[] {
  return BUILTIN_TEMPLATES_RAW.map((tpl) => ({
    ...tpl,
    steps: tpl.steps.map((s) => ({ ...s }))
  }))
}
