import { v4 as uuidv4 } from "uuid";
import type { Task, TaskEvidenceSummary, TaskInvestValidation, TaskStoryReadiness } from "../models/task";
import {
  getNextHappyPathColumnId,
  type KanbanColumn,
  type KanbanContractRules,
  type KanbanDeliveryRules,
} from "../models/kanban";
import { AgentEventType, type EventBus } from "../events/event-bus";
import { isClaudeCodeSdkConfigured } from "../acp/claude-code-sdk-adapter";
import { dispatchSessionPrompt } from "@/core/acp/session-prompt";
import { getA2AOutboundClient } from "../a2a";
import { resolveA2AAuthConfig } from "../a2a/a2a-auth-config";
import { formatArtifactSummary, resolveKanbanTransitionArtifacts } from "./transition-artifacts";
import type { TaskLaneSession } from "../models/task";
import { resolveCurrentLaneAutomationState } from "./lane-automation-state";
import { getLatestLaneSessionForColumn, getPreviousLaneRun } from "./task-lane-history";
import type { KanbanAutomationStep, KanbanTransport } from "../models/kanban";
import type { FlowDiagnosisReport } from "./flow-ledger-types";
import { formatFlowGuidanceForPrompt } from "./flow-ledger";
import { buildKanbanTaskAdaptiveHarnessOptions } from "./task-adaptive";
import { buildSavedHistoryMemoryPromptSection } from "./context-preload";

export interface TaskPromptSummaryContext {
  evidenceSummary?: TaskEvidenceSummary;
  storyReadiness?: TaskStoryReadiness;
  investValidation?: TaskInvestValidation;
}

function formatHandoffRequestType(
  value: "environment_preparation" | "runtime_context" | "clarification" | "rerun_command",
  locale = "en",
): string {
  if (locale === "zh-CN") {
    switch (value) {
      case "environment_preparation": return "环境准备";
      case "runtime_context": return "运行时上下文";
      case "clarification": return "问题澄清";
      case "rerun_command": return "重新执行命令";
      default: return value;
    }
  }
  switch (value) {
    case "environment_preparation":
      return "Environment preparation";
    case "runtime_context":
      return "Runtime context";
    case "clarification":
      return "Clarification";
    case "rerun_command":
      return "Rerun command";
    default:
      return value;
  }
}

function formatLaneSessionDescriptor(session: TaskLaneSession): string {
  const stepLabel = typeof session.stepIndex === "number"
    ? `Step ${session.stepIndex + 1}`
    : undefined;
  return [
    session.columnName ?? session.columnId ?? "unknown lane",
    session.stepName ?? stepLabel,
    session.provider ?? "unknown provider",
    session.role ?? "unknown role",
  ].filter(Boolean).join(" · ");
}

function formatDeliveryRules(rules: KanbanDeliveryRules | undefined): string {
  if (!rules) {
    return "none";
  }

  const labels: string[] = [];
  if (rules.requireCommittedChanges) labels.push("committed changes");
  if (rules.requireCleanWorktree) labels.push("clean worktree");
  if (rules.requirePullRequestReady) labels.push("PR-ready branch");
  return labels.length > 0 ? labels.join(", ") : "none";
}

function formatContractRules(rules: KanbanContractRules | undefined): string {
  if (!rules?.requireCanonicalStory) {
    return "none";
  }

  return "one valid canonical ```yaml``` story contract";
}

export function getInternalApiOrigin(): string {
  const configuredOrigin = process.env.ROUTA_INTERNAL_API_ORIGIN
    ?? process.env.ROUTA_BASE_URL
    ?? process.env.NEXT_PUBLIC_APP_URL
    ?? (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : undefined);

  if (configuredOrigin) {
    return configuredOrigin.replace(/\/$/, "");
  }

  const port = process.env.PORT ?? "3000";
  return `http://127.0.0.1:${port}`;
}

export function buildTaskPrompt(
  task: Task,
  boardColumns: KanbanColumn[] = [],
  options?: { currentSessionId?: string; summaryContext?: TaskPromptSummaryContext; flowReport?: FlowDiagnosisReport; locale?: string },
): string {
  const locale = options?.locale ?? "en";
  const isChinese = locale === "zh-CN";
  const labels = task.labels.length > 0
    ? (isChinese ? `标签: ${task.labels.join(", ")}` : `Labels: ${task.labels.join(", ")}`)
    : (isChinese ? "标签：无" : "Labels: none");
  const currentColumnId = task.columnId ?? "backlog";
  const isBacklogPlanning = currentColumnId === "backlog";
  const transitionArtifacts = resolveKanbanTransitionArtifacts(boardColumns, currentColumnId);
  const orderedColumns = boardColumns.slice().sort((left, right) => left.position - right.position);
  const currentColumnIndex = orderedColumns.findIndex((column) => column.id === currentColumnId);
  const previousColumn = currentColumnIndex > 0 ? orderedColumns[currentColumnIndex - 1] : undefined;
  const previousLaneSession = previousColumn
    ? [...(task.laneSessions ?? [])].reverse().find((entry) => entry.columnId === previousColumn.id)
    : undefined;
  const currentLaneSession = options?.currentSessionId
    ? (task.laneSessions ?? []).find((entry) => entry.sessionId === options.currentSessionId)
    : undefined;
  const previousLaneRun = !isBacklogPlanning
    ? getPreviousLaneRun(task, options?.currentSessionId) ?? getLatestLaneSessionForColumn(task, currentColumnId)
    : undefined;
  const pendingLaneHandoffs = (task.laneHandoffs ?? []).filter((handoff) => {
    if (handoff.respondedAt) {
      return false;
    }

    if (options?.currentSessionId && handoff.toSessionId === options.currentSessionId) {
      return true;
    }

    const targetColumnId = currentLaneSession?.columnId ?? currentColumnId;
    return Boolean(targetColumnId) && handoff.toColumnId === targetColumnId;
  });
  const laneAutomationState = resolveCurrentLaneAutomationState(task, boardColumns, options);
  const canAdvanceToNextColumn = !isBacklogPlanning && !laneAutomationState.hasRemainingSteps;
  const summaryContext = options?.summaryContext;

  // Determine the next column for move_card guidance
  const fallbackNextColumnId = getNextHappyPathColumnId(currentColumnId);
  const nextColumnId = transitionArtifacts.nextColumn?.id ?? fallbackNextColumnId;
  const boardId = task.boardId;

  const nextStepName = laneAutomationState.nextStep?.specialistName ?? laneAutomationState.nextStep?.specialistId ?? laneAutomationState.nextStep?.role;
  const availableTools = isBacklogPlanning
    ? isChinese ? [
        `- **update_task**：更新结构化任务字段（scope、acceptanceCriteria、verificationCommands、testCases）。当卡片移动因故事就绪度被阻时，使用 taskId: "${task.id}"。`,
        `- **update_card**：更新卡片标题、描述、优先级或标签。使用 cardId: "${task.id}"。`,
        "- **search_cards**：在创建更多任务前，搜索看板中的重复或相关工作。",
        "- **create_card**：如果当前卡片需要精炼为单个用户故事，则恰好创建一张后续 Backlog 卡片。",
        "- **decompose_tasks**：当前卡片包含多个独立故事时，创建多张 Backlog 卡片。",
        "- **create_note**：为规划或精炼上下文创建备注。",
        "- **load_feature_tree_context**：当需要确认功能归属或缩小相关文件范围时，加载功能树摘要、API 和源文件。",
        `- **confirm_feature_tree_story_context**：确认最强功能树匹配并获取规范化 contextSearchSpec 和 feature_tree YAML 块。精炼此卡片时，传入 taskId: "${task.id}" 以持久化确认提示。`,
        "- **list_artifacts**：检查该卡片所需制品是否已存在。",
        "- **provide_artifact**：将测试结果、代码 diff 或其他证据作为结构化看板制品保存。",
        "- **capture_screenshot**：在需要视觉证明时捕获并存储截图制品。",
        "- **update_card 不是制品工具**：仅用于卡片元数据，不能替代证据上传。",
        "- **update_card 不是故事就绪度工具**：描述或评论文本不满足 scope、acceptanceCriteria、verificationCommands 或 testCases 的移动门控。请使用 `update_task`。",
        `- **move_card**：完成工作后将卡片移到下一列。使用 cardId: "${task.id}"，targetColumnId: "${nextColumnId ?? "todo"}"。`,
      ] : [
        `- **update_task**: Update structured task fields such as scope, acceptanceCriteria, verificationCommands, and testCases. Use taskId: "${task.id}" when the next move is blocked on story readiness.`,
        `- **update_card**: Update this card's title, description, priority, or labels. Use cardId: "${task.id}"`,
        "- **search_cards**: Search the board for duplicates or related work before creating more tasks",
        "- **create_card**: Create exactly one follow-up backlog card if the current card must be refined into a single user story",
        "- **decompose_tasks**: Create multiple backlog cards when the current card clearly contains multiple independent stories",
        "- **create_note**: Create notes for planning or refinement context",
        "- **load_feature_tree_context**: Load feature tree summaries, APIs, and source files when you need to confirm feature ownership or narrow related files",
        `- **confirm_feature_tree_story_context**: Confirm the strongest feature-tree match and get a normalized contextSearchSpec plus a prompt-ready \`feature_tree\` YAML block. When refining this card, pass taskId: "${task.id}" so confirmed hints persist to the task.`,
        "- **list_artifacts**: Check whether the required artifacts already exist for this card",
        "- **provide_artifact**: Save test results, code diffs, or other evidence as structured Kanban artifacts",
        "- **capture_screenshot**: Capture and store a screenshot artifact when visual proof is required",
        "- **update_card is not an artifact tool**: Use it for card metadata only, never as a substitute for evidence upload",
        "- **update_card is not a story-readiness tool**: Description or comment text does not satisfy move gates for scope, acceptance criteria, verification commands, or test cases. Use `update_task` for those fields.",
        `- **move_card**: Move this card to the next column when your work is complete. Use cardId: "${task.id}", targetColumnId: "${nextColumnId ?? "todo"}"`,
      ]
    : isChinese ? [
        `- **update_task**：更新结构化任务字段。当移动被阻时，使用 taskId: "${task.id}"。`,
        `- **update_card**：更新卡片标题、描述、优先级或标签。使用 cardId: "${task.id}"。`,
        "- **create_note**：为文档或进度追踪创建备注。",
        "- **load_feature_tree_context**：加载功能树摘要、API 和源文件。",
        "- **list_artifacts**：检查该卡片所需制品是否已存在。",
        "- **provide_artifact**：保存测试结果、代码 diff 或其他结构化制品。",
        "- **capture_screenshot**：捕获截图制品。",
        "- **update_card 不是制品工具**：仅用于卡片元数据。",
        "- **update_card 不是故事就绪度工具**：请使用 `update_task`。",
        "- **request_previous_lane_handoff**：请求上一泳道准备环境、重新运行命令或澄清配置。",
        "- **submit_lane_handoff**：完成请求的支持工作后，提交泳道交接。",
        ...(canAdvanceToNextColumn
          ? [`- **move_card**：完成工作后将卡片移到下一列。使用 cardId: "${task.id}"，targetColumnId: "${nextColumnId ?? "done"}"。`]
          : []),
      ] : [
        `- **update_task**: Update structured task fields such as scope, acceptanceCriteria, verificationCommands, and testCases. Use taskId: "${task.id}" when the next move is blocked on story readiness.`,
        `- **update_card**: Update this card's title, description, priority, or labels. Use cardId: "${task.id}"`,
        "- **create_note**: Create notes for documentation or progress tracking",
        "- **load_feature_tree_context**: Load feature tree summaries, APIs, and source files when you need to confirm feature ownership or narrow related files",
        "- **list_artifacts**: Check whether the required artifacts already exist for this card",
        "- **provide_artifact**: Save test results, code diffs, or other evidence as structured Kanban artifacts",
        "- **capture_screenshot**: Capture and store a screenshot artifact when visual proof is required",
        "- **update_card is not an artifact tool**: Use it for card metadata only, never as a substitute for evidence upload",
        "- **update_card is not a story-readiness tool**: Description or comment text does not satisfy move gates for scope, acceptance criteria, verification commands, or test cases. Use `update_task` for those fields.",
        "- **request_previous_lane_handoff**: Ask the immediately previous lane to prepare environment, rerun a command, or clarify setup for this card",
        "- **submit_lane_handoff**: Finish a lane handoff request after you complete the requested support work",
        ...(canAdvanceToNextColumn
          ? [`- **move_card**: Move this card to the next column when your work is complete. Use cardId: "${task.id}", targetColumnId: "${nextColumnId ?? "done"}"`]
          : []),
      ];
  const moveInstruction = isChinese
    ? !canAdvanceToNextColumn
      ? `暂勿调用 \`move_card\` 离开 ${currentColumnId}。完成本步骤后结束回合；工作流将自动在同一列启动 ${nextStepName ?? "下一步"}。`
      : nextColumnId
      ? `本列工作完成后，调用 \`move_card\`，cardId: "${task.id}"，targetColumnId: "${nextColumnId}"，将卡片推进。下一列的专家将自动接手。`
      : "此卡片已在最终列。请更新卡片并填写完成摘要。"
    : !canAdvanceToNextColumn
    ? `Do not call \`move_card\` to leave ${currentColumnId} yet. Finish this step, then end your turn; the workflow will start ${nextStepName ?? "the next lane step"} automatically in the same column.`
    : nextColumnId
    ? `When your work for this column is complete, call \`move_card\` with cardId: "${task.id}" and targetColumnId: "${nextColumnId}" to advance the card. The next column's specialist will pick it up automatically.`
    : "This card is in the final column. Update the card with your completion summary.";

  const instructions = isBacklogPlanning
    ? isChinese ? [
        "1. 将 Backlog 视为规划和精炼阶段，而非实施阶段。",
        "2. 根据需要澄清或将工作分解为可进入 Backlog 的用户故事。",
        "3. 如果提供了历史记忆或功能树上下文，请优先用于缩小故事范围。",
        `4. 优先确认功能树：在使用 Grep/Glob 前，先调用 \`load_feature_tree_context\` 或 \`confirm_feature_tree_story_context\`（taskId: "${task.id}"）。`,
        "5. 功能树证据仍然薄弱时，可使用 Read、Grep、Glob 等只读工具进行有限的代码库检查；Backlog 规划阶段禁止使用 Bash、Write 或 Edit。",
        "6. 禁止使用 GitHub CLI 命令（如 gh issue create）。",
        "7. 本列禁止开始实施工作。",
        "8. 仅在功能树确认或代码库检查确认功能/文件后，才填写 contextSearchSpec；否则留空继续搜索。",
        "9. 功能树上下文确认后，在规范 YAML 中加入可选的 `feature_tree` 块，使用已确认的功能 ID/名称和最强的源文件/路由/API。",
        "10. 汇报已创建或精炼的 Backlog 故事。",
        `11. ${moveInstruction}`,
        "12. 如果下一次流转受制品门控，请在调用 `move_card` 前创建所需制品。",
      ] : [
        "1. Treat backlog as planning and refinement, not implementation",
        "2. Clarify or decompose the work into backlog-ready stories when needed",
        "3. If Relevant History Memory or Relevant Feature Tree Context is provided, use it first to narrow the story scope.",
        `4. Prefer feature-tree confirmation first: call \`load_feature_tree_context\`, or \`confirm_feature_tree_story_context\` with taskId: "${task.id}", before broader Grep/Glob when feature-tree evidence exists.`,
        "5. You may use read-only native tools such as Read, Grep, and Glob for limited repo inspection only after feature-tree evidence is still weak or ambiguous; do not use Bash, Write, or Edit in backlog planning.",
        "6. Do not use GitHub CLI commands such as gh issue create",
        "7. Do not start implementation work in this column",
        "8. Only write contextSearchSpec after feature-tree confirmation or repo inspection confirms the feature/files; otherwise leave it empty and keep searching.",
        "9. When feature-tree context is confirmed, include an optional `feature_tree` block in the canonical YAML using the confirmed feature ID/name and strongest source files/routes/APIs.",
        "10. Report what backlog story or stories were created or refined",
        `11. ${moveInstruction}`,
        "12. If the next transition is artifact-gated, create the required artifacts before calling `move_card`.",
      ]
    : isChinese ? [
        "1. 完成本列阶段分配的工作。",
        canAdvanceToNextColumn
          ? "2. 优先使用任务范围内的工具（`list_artifacts`、`update_task`、`update_card`、`create_note`、`move_card`），再使用更宽泛的看板查询。"
          : "2. 优先使用任务范围内的工具（`list_artifacts`、`update_task`、`update_card`、`create_note`），再使用更宽泛的看板查询。",
        "3. 将变更聚焦于本任务。",
        `4. ${moveInstruction}`,
        canAdvanceToNextColumn
          ? "5. 如果下一次流转需要制品，在移动卡片前用 `list_artifacts` 确认，并用 `provide_artifact` 或 `capture_screenshot` 填补空缺。"
          : "5. 如果最终流转需要制品，现在收集或引用所需证据，但在本泳道剩余步骤完成前不要移动卡片。",
        currentColumnId === "review"
          ? "6. 如果验证依赖开发环境配置，请使用 `request_previous_lane_handoff` 而非猜测环境。"
          : "6. 如果其他泳道请求本会话的支持，完成请求的运行时帮助后调用 `submit_lane_handoff`。",
        boardId
          ? `7. 仅在真正需要全看板状态时调用 \`get_board\`，且必须传入 boardId: "${boardId}"。禁止空参数调用。`
          : "7. 仅在任务上下文已提供具体 boardId 时调用 `get_board`。禁止使用空参数或占位符调用。",
        "8. 禁止调用 `report_to_parent`；此看板自动化会话由工作流直接管理。",
      ] : [
        "1. Complete the work assigned to this column stage",
        canAdvanceToNextColumn
          ? "2. Start with direct task-scoped tools such as `list_artifacts`, `update_task`, `update_card`, `create_note`, and `move_card` before reaching for broader board queries."
          : "2. Start with direct task-scoped tools such as `list_artifacts`, `update_task`, `update_card`, and `create_note` before reaching for broader board queries.",
        "3. Keep changes focused on this task",
        `4. ${moveInstruction}`,
        canAdvanceToNextColumn
          ? "5. If the next transition requires artifacts, verify them with `list_artifacts` and create missing evidence with `provide_artifact` or `capture_screenshot` before moving the card."
          : "5. If the eventual next transition requires artifacts, collect or reference the needed evidence now, but do not move the card until this lane's remaining steps are finished.",
        currentColumnId === "review"
          ? "6. If verification depends on runtime setup from dev, use `request_previous_lane_handoff` instead of guessing the environment."
          : "6. If another lane requests support from this session, complete the requested runtime help and then call `submit_lane_handoff`.",
        boardId
          ? `7. Only call \`get_board\` if you truly need whole-board state, and if you do, pass boardId: "${boardId}". Do not call \`get_board\` with empty arguments.`
          : "7. Only call `get_board` if the task context already provides a concrete boardId. Do not call `get_board` with empty arguments or placeholder values.",
        "8. Do not call `report_to_parent`; this Kanban automation session is managed directly by the workflow",
      ];

  const artifactGateSection = isChinese ? [
    "## 制品门控",
    "",
    `**当前泳道门控：** ${transitionArtifacts.currentColumn?.name ?? currentColumnId} 进入需要 ${formatArtifactSummary(transitionArtifacts.currentRequiredArtifacts)}。`,
    transitionArtifacts.nextColumn
      ? `**下一流转门控：** 将此卡片移至 ${transitionArtifacts.nextColumn.name ?? nextColumnId ?? "下一列"} 需要 ${formatArtifactSummary(transitionArtifacts.nextRequiredArtifacts)}。`
      : "**下一流转门控：** 无。此卡片已在终止阶段。",
    !canAdvanceToNextColumn
      ? `本泳道仍有 ${nextStepName ?? "另一个自动化步骤"} 待执行，暂勿调用 \`move_card\`。`
      : transitionArtifacts.nextRequiredArtifacts.length > 0
      ? `调用 \`move_card\` 前，请确保 ${formatArtifactSummary(transitionArtifacts.nextRequiredArtifacts)} 已作为制品存在于任务 ${task.id} 中。`
      : "即使没有制品门控，也应在卡片更新中留下简洁的证据。",
    "使用 `list_artifacts` 确认已有制品，再用 `provide_artifact` 或 `capture_screenshot` 填补空缺。",
    "禁止将 `update_card` 文本视为制品证据。制品门控仅由存储的制品满足。",
    "",
  ] : [
    "## Artifact Gates",
    "",
    `**Current lane gate:** ${transitionArtifacts.currentColumn?.name ?? currentColumnId} requires ${formatArtifactSummary(transitionArtifacts.currentRequiredArtifacts)} to enter.`,
    transitionArtifacts.nextColumn
      ? `**Next transition gate:** Moving this card to ${transitionArtifacts.nextColumn.name ?? nextColumnId ?? "the next column"} requires ${formatArtifactSummary(transitionArtifacts.nextRequiredArtifacts)}.`
      : "**Next transition gate:** None. This card is already in the terminal stage.",
    !canAdvanceToNextColumn
      ? `This lane still has ${nextStepName ?? "another automation step"} pending, so do not call \`move_card\` yet.`
      : transitionArtifacts.nextRequiredArtifacts.length > 0
      ? `Before you call \`move_card\`, make sure ${formatArtifactSummary(transitionArtifacts.nextRequiredArtifacts)} exist as artifacts on task ${task.id}.`
      : "If no artifact gate is listed, you still should leave concise evidence in the card update.",
    "Use `list_artifacts` to confirm what already exists, then use `provide_artifact` or `capture_screenshot` to fill gaps.",
    "Do not treat `update_card` text as artifact evidence. Artifact gates are satisfied only by stored artifacts.",
    "",
  ];

  const deliveryGateSection = transitionArtifacts.nextColumn?.automation?.deliveryRules
    ? isChinese ? [
        "## 交付门控",
        "",
        `将此卡片移至 ${transitionArtifacts.nextColumn.name ?? nextColumnId ?? "下一列"} 还需要：${formatDeliveryRules(transitionArtifacts.nextColumn.automation.deliveryRules)}。`,
        "在满足这些交付条件之前，请勿调用 `move_card`。如果移动被拒绝，请在 `update_card` 中清晰记录阻塞原因，解决后再重试。",
        "",
      ] : [
        "## Delivery Gates",
        "",
        `Moving this card to ${transitionArtifacts.nextColumn.name ?? nextColumnId ?? "the next column"} also requires: ${formatDeliveryRules(transitionArtifacts.nextColumn.automation.deliveryRules)}.`,
        "Do not call `move_card` until those delivery conditions are satisfied. If the move is rejected, record the blocker clearly in `update_card` and resolve it before retrying.",
        "",
      ]
    : [];

  const contractGateSection = transitionArtifacts.nextColumn?.automation?.contractRules?.requireCanonicalStory
    ? isChinese ? [
        "## 契约门控",
        "",
        `将此卡片移至 ${transitionArtifacts.nextColumn.name ?? nextColumnId ?? "下一列"} 需要在描述中包含 ${formatContractRules(transitionArtifacts.nextColumn.automation.contractRules)}。`,
        "在规范 YAML 正确解析并满足必要 schema 之前，请勿调用 `move_card`。",
        "Todo 及下游泳道不会静默修复格式错误的规范 YAML。请在 Backlog 中重新生成后再重试。",
        "",
      ] : [
        "## Contract Gates",
        "",
        `Moving this card to ${transitionArtifacts.nextColumn.name ?? nextColumnId ?? "the next column"} requires ${formatContractRules(transitionArtifacts.nextColumn.automation.contractRules)} in the description.`,
        "Do not call `move_card` until the canonical YAML parses cleanly and satisfies the required schema.",
        "Todo and downstream lanes will not silently repair malformed canonical YAML. Regenerate it in Backlog before retrying.",
        "",
      ]
    : [];

  const laneRunHistorySection = !isBacklogPlanning && previousLaneRun
    ? [
        isChinese ? "## 当前泳道历史" : "## Current Lane History",
        "",
        isChinese
          ? `**本泳道上一次运行：** ${formatLaneSessionDescriptor(previousLaneRun)}`
          : `**Previous run in this lane:** ${formatLaneSessionDescriptor(previousLaneRun)}`,
        previousLaneRun.completedAt
          ? isChinese
            ? `完成于 ${new Date(previousLaneRun.completedAt).toLocaleString()}。在重复相同工作前，请先查阅其输出。`
            : `Completed ${new Date(previousLaneRun.completedAt).toLocaleString()}. Review its output before repeating the same work.`
          : isChinese
            ? "此泳道已有一次运行记录。继续之前，请先查阅其任务更新和制品。"
            : "A previous run already exists for this lane. Review its task updates and artifacts before continuing.",
        "",
      ]
    : [];

  const laneHandoffSection = !isBacklogPlanning && (previousLaneSession || pendingLaneHandoffs.length > 0)
    ? [
        isChinese ? "## 泳道交接上下文" : "## Lane Handoff Context",
        "",
        previousLaneSession
          ? isChinese
            ? `**上一泳道会话：** ${formatLaneSessionDescriptor(previousLaneSession)}`
            : `**Previous lane session:** ${formatLaneSessionDescriptor(previousLaneSession)}`
          : isChinese ? "**上一泳道会话：** 无记录" : "**Previous lane session:** none recorded",
        previousLaneSession
          ? isChinese
            ? "如需环境准备、运行时上下文或重运指定命令，请使用 `request_previous_lane_handoff`。"
            : "Use `request_previous_lane_handoff` if you need environment preparation, runtime context, or a focused rerun from the previous lane."
          : isChinese ? "没有可用的上一泳道会话。" : "No previous lane session is available for handoff.",
        ...(pendingLaneHandoffs.length > 0
          ? pendingLaneHandoffs.flatMap((handoff, index) => ([
              "",
              isChinese
                ? `待处理交接 ${index + 1}：${formatHandoffRequestType(handoff.requestType, locale)}`
                : `Pending handoff ${index + 1}: ${formatHandoffRequestType(handoff.requestType)}`,
              handoff.request,
              ...(handoff.worktreeId ? [`Task worktreeId: ${handoff.worktreeId}`] : []),
              ...(handoff.cwd ? [`Task cwd: ${handoff.cwd}`] : []),
              isChinese
                ? `请使用 \`submit_lane_handoff\`，handoffId: "${handoff.id}" 响应。`
                : `Respond with \`submit_lane_handoff\` using handoffId: "${handoff.id}".`,
            ]))
          : []),
        "",
      ]
    : [];

  const devVerificationSection = currentColumnId === "dev"
    ? isChinese ? [
        "## 开发验证安全",
        "",
        "针对当前任务的 worktree 和本次会话启动的预览进程验证前端变更。",
        "除非本会话针对当前 worktree 启动了确切的服务，否则不要假设 `http://localhost:3000` 是正确的预览目标。",
        "禁止使用广泛的进程杀死命令（如 `pkill -f 'next dev'`）来停止共享开发服务器。",
        "如果启动了临时预览服务器，仅停止本次会话启动的确切进程（首选记录其 PID）。禁止使用 `ps | grep | xargs kill`、`killall` 或广泛 `pkill`。",
        "UI 依赖环境变量时，以这些变量启动验证，在 `update_card` 中说明，并附上该配置运行的证据。",
        "如果安全运行时验证受阻，请使用 `request_previous_lane_handoff` 进行环境准备或运行时上下文请求，而非循环重启。",
        "",
      ] : [
        "## Dev Verification Safety",
        "",
        "Verify frontend changes against the current task worktree and the preview process started for this session.",
        "Do not assume `http://localhost:3000` is the right preview target unless this session started that exact server for the current worktree.",
        "Do not use broad process-kill commands such as `pkill -f \"next dev\"` or otherwise stop shared developer servers.",
        "If you start a temporary preview server, stop only the exact process started for this session, preferably via its recorded PID. Do not use `ps | grep | xargs kill`, `killall`, or broad `pkill` patterns for cleanup.",
        "If the UI depends on env vars or setup, start verification with those exact env vars, mention them in `update_card`, and attach evidence from that configured run.",
        "If safe runtime verification is blocked, use `request_previous_lane_handoff` for environment preparation or runtime context instead of looping on restarts.",
        "",
      ]
    : [];

  const storyReadinessSection = summaryContext?.storyReadiness
    ? [
        "## Story Readiness",
        "",
        `Ready for next move: ${summaryContext.storyReadiness.ready ? "yes" : "no"}`,
        summaryContext.storyReadiness.requiredTaskFields.length > 0
          ? `Required fields: ${summaryContext.storyReadiness.requiredTaskFields.join(", ")}`
          : "Required fields: none configured",
        summaryContext.storyReadiness.missing.length > 0
          ? `Missing fields: ${summaryContext.storyReadiness.missing.join(", ")}`
          : "Missing fields: none",
        summaryContext.storyReadiness.missing.length > 0
          ? "If fields are missing, call `update_task` to fill the structured task fields before you retry `move_card`. Do not rely on `update_card` description/comment text to satisfy this gate."
          : "Structured story fields already satisfy the current move gate.",
        `Checks: scope=${summaryContext.storyReadiness.checks.scope ? "present" : "missing"}, `
          + `acceptanceCriteria=${summaryContext.storyReadiness.checks.acceptanceCriteria ? "present" : "missing"}, `
          + `verificationCommands=${summaryContext.storyReadiness.checks.verificationCommands ? "present" : "missing"}, `
          + `testCases=${summaryContext.storyReadiness.checks.testCases ? "present" : "missing"}, `
          + `verificationPlan=${summaryContext.storyReadiness.checks.verificationPlan ? "present" : "missing"}, `
          + `dependenciesDeclared=${summaryContext.storyReadiness.checks.dependenciesDeclared ? "present" : "missing"}`,
        "",
      ]
    : [];

  const investSection = summaryContext?.investValidation
    ? [
        "## INVEST Snapshot",
        "",
        `Source: ${summaryContext.investValidation.source}`,
        `Overall: ${summaryContext.investValidation.overallStatus.toUpperCase()}`,
        `Independent: ${summaryContext.investValidation.checks.independent.status.toUpperCase()} — ${summaryContext.investValidation.checks.independent.reason}`,
        `Negotiable: ${summaryContext.investValidation.checks.negotiable.status.toUpperCase()} — ${summaryContext.investValidation.checks.negotiable.reason}`,
        `Valuable: ${summaryContext.investValidation.checks.valuable.status.toUpperCase()} — ${summaryContext.investValidation.checks.valuable.reason}`,
        `Estimable: ${summaryContext.investValidation.checks.estimable.status.toUpperCase()} — ${summaryContext.investValidation.checks.estimable.reason}`,
        `Small: ${summaryContext.investValidation.checks.small.status.toUpperCase()} — ${summaryContext.investValidation.checks.small.reason}`,
        `Testable: ${summaryContext.investValidation.checks.testable.status.toUpperCase()} — ${summaryContext.investValidation.checks.testable.reason}`,
        ...(summaryContext.investValidation.issues.length > 0
          ? [`Issues: ${summaryContext.investValidation.issues.join(" | ")}`]
          : []),
        "",
      ]
    : [];

  const evidenceBundleSection = summaryContext?.evidenceSummary
    ? [
        "## Evidence Bundle",
        "",
        `Artifacts total: ${summaryContext.evidenceSummary.artifact.total}`,
        `Artifacts by type: ${Object.entries(summaryContext.evidenceSummary.artifact.byType)
          .map(([type, count]) => `${type}=${count}`)
          .join(", ") || "none"}`,
        `Required artifacts satisfied: ${summaryContext.evidenceSummary.artifact.requiredSatisfied ? "yes" : "no"}`,
        `Missing required artifacts: ${summaryContext.evidenceSummary.artifact.missingRequired.join(", ") || "none"}`,
        `Verification verdict: ${summaryContext.evidenceSummary.verification.verdict ?? "none"}`,
        `Verification report present: ${summaryContext.evidenceSummary.verification.hasReport ? "yes" : "no"}`,
        `Completion summary present: ${summaryContext.evidenceSummary.completion.hasSummary ? "yes" : "no"}`,
        `Runs: total=${summaryContext.evidenceSummary.runs.total}, latestStatus=${summaryContext.evidenceSummary.runs.latestStatus}`,
        "",
      ]
    : [];

  const savedHistoryMemoryPrompt = buildSavedHistoryMemoryPromptSection(task);
  const savedHistoryMemorySection = savedHistoryMemoryPrompt
    ? [savedHistoryMemoryPrompt]
    : [];

  return [
    isChinese ? `您被分配到看板任务：${task.title}` : `You are assigned to Kanban task: ${task.title}`,
    "",
    isChinese ? "## 背景" : "## Context",
    "",
    isChinese
      ? "**重要**：您正在看板中工作。请使用 MCP 工具（update_card、move_card 等）管理此卡片。"
      : "**IMPORTANT**: You are working in Kanban context. Use MCP tools (update_card, move_card, etc.) to manage this card.",
    isChinese ? "备忘规划期间禁止创建或同步 GitHub Issue。" : "Do NOT create or sync GitHub issues during backlog planning.",
    isChinese ? "禁止使用 `gh issue create` 或其他 GitHub CLI 命令——这些仅适用于 GitHub Issue 上下文。" : "Do NOT use `gh issue create` or other GitHub CLI commands — those are for GitHub issue context only.",
    "",
    isChinese ? "## 任务详情" : "## Task Details",
    "",
    `**Card ID:** ${task.id}`,
    boardId ? `**Board ID:** ${boardId}` : (isChinese ? "**看板 ID：** 不可用" : "**Board ID:** unavailable"),
    `**Current Column ID:** ${currentColumnId}`,
    nextColumnId ? `**Next Column ID:** ${nextColumnId}` : (isChinese ? "**下一列 ID：** 无" : "**Next Column ID:** none"),
    `**Priority:** ${task.priority ?? "medium"}`,
    labels,
    task.githubUrl ? `**GitHub Issue:** ${task.githubUrl}` : (isChinese ? "**GitHub Issue：** 仅本地" : "**GitHub Issue:** local-only"),
    "",
    isChinese ? "## 目标" : "## Objective",
    "",
    task.objective,
    "",
    ...storyReadinessSection,
    ...investSection,
    ...artifactGateSection,
    ...contractGateSection,
    ...deliveryGateSection,
    ...evidenceBundleSection,
    ...savedHistoryMemorySection,
    ...laneRunHistorySection,
    ...laneHandoffSection,
    ...devVerificationSection,
    ...(options?.flowReport ? [formatFlowGuidanceForPrompt(options.flowReport)] : []),
    isChinese ? "## 可用 MCP 工具" : "## Available MCP Tools",
    "",
    isChinese ? "您可使用以下 MCP 工具进行任务管理：" : "You have access to the following MCP tools for task management:",
    "",
    ...availableTools,
    "",
    isChinese ? "## 指令" : "## Instructions",
    "",
    ...instructions,
  ].join("\n");
}

export function resolveKanbanAutomationProvider(provider?: string): string {
  if (provider === "claude" && isClaudeCodeSdkConfigured()) {
    return "claude-code-sdk";
  }

  return provider ?? "opencode";
}

export interface AutomationRunHandle {
  transport: KanbanTransport;
  localSessionId?: string;
  externalTaskId?: string;
  contextId?: string;
  displayTarget?: string;
}

function emitAutomationEvent(params: {
  eventBus?: EventBus;
  type: AgentEventType;
  workspaceId: string;
  sessionId: string;
  transport: KanbanTransport;
  success: boolean;
  externalTaskId?: string;
  contextId?: string;
  error?: string;
}): void {
  if (!params.eventBus) {
    return;
  }

  params.eventBus.emit({
    type: params.type,
    agentId: params.sessionId,
    workspaceId: params.workspaceId,
    data: {
      sessionId: params.sessionId,
      success: params.success,
      transport: params.transport,
      externalTaskId: params.externalTaskId,
      contextId: params.contextId,
      error: params.error,
    },
    timestamp: new Date(),
  });
}

function getStepTransport(step?: KanbanAutomationStep): KanbanTransport {
  if (step?.transport === "a2a") {
    return "acp";
  }
  return step?.transport ?? "acp";
}

function getA2AFailureMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isAcpPromptTimeoutError(error: unknown): boolean {
  const message = getA2AFailureMessage(error);
  return message.includes("Timeout waiting for session/prompt");
}

async function triggerAcpTaskAgent(params: {
  origin: string;
  workspaceId: string;
  cwd: string;
  branch?: string;
  task: Task;
  specialistLocale?: string;
  boardColumns: KanbanColumn[];
  summaryContext?: TaskPromptSummaryContext;
  flowReport?: FlowDiagnosisReport;
  eventBus?: EventBus;
}): Promise<AutomationRunHandle | { error: string }> {
  const provider = resolveKanbanAutomationProvider(params.task.assignedProvider);
  const role = params.task.assignedRole ?? "CRAFTER";
  const sessionLabel = params.task.assignedSpecialistName
    ?? params.task.assignedSpecialistId
    ?? role;

  const newSessionResponse = await fetch(`${params.origin}/api/acp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: uuidv4(),
      method: "session/new",
      params: {
        cwd: params.cwd,
        branch: params.branch,
        provider,
        role,
        toolMode: "full",
        workspaceId: params.workspaceId,
        specialistId: params.task.assignedSpecialistId,
        specialistLocale: params.specialistLocale,
        name: `${params.task.title} · ${sessionLabel}`,
        taskAdaptiveHarness: buildKanbanTaskAdaptiveHarnessOptions(params.task.title, {
          locale: params.specialistLocale,
          role,
          task: params.task,
        }),
      },
    }),
  });

  const newSessionBody = await newSessionResponse.json() as { result?: { sessionId?: string }; error?: { message?: string } };
  const sessionId = newSessionBody.result?.sessionId;
  if (!newSessionResponse.ok || !sessionId) {
    return { error: newSessionBody.error?.message ?? "Failed to create ACP session." };
  }

  void (async () => {
    await dispatchSessionPrompt({
      sessionId,
      workspaceId: params.workspaceId,
      provider,
      cwd: params.cwd,
      prompt: [{
        type: "text",
        text: buildTaskPrompt(params.task, params.boardColumns, {
          currentSessionId: sessionId,
          summaryContext: params.summaryContext,
          flowReport: params.flowReport,
          locale: params.specialistLocale,
        }),
      }],
    });
  })().catch((error) => {
    if (isAcpPromptTimeoutError(error)) {
      console.warn(
        "[kanban] ACP task session prompt is still running after HTTP timeout; waiting for lifecycle events:",
        error,
      );
      return;
    }
    console.error("[kanban] Failed to auto-prompt ACP task session:", error);
    emitAutomationEvent({
      eventBus: params.eventBus,
      type: AgentEventType.AGENT_FAILED,
      workspaceId: params.workspaceId,
      sessionId,
      transport: "acp",
      success: false,
      error: getA2AFailureMessage(error),
    });
  });

  return {
    transport: "acp",
    localSessionId: sessionId,
    displayTarget: provider,
  };
}

async function triggerA2ATaskAgent(params: {
  workspaceId: string;
  task: Task;
  boardColumns: KanbanColumn[];
  step?: KanbanAutomationStep;
  summaryContext?: TaskPromptSummaryContext;
  flowReport?: FlowDiagnosisReport;
  eventBus?: EventBus;
}): Promise<AutomationRunHandle | { error: string }> {
  const agentCardUrl = params.step?.agentCardUrl?.trim();
  if (!agentCardUrl) {
    return { error: "A2A automation requires agentCardUrl." };
  }

  const localSessionId = `a2a-${uuidv4()}`;
  let authHeaders: Record<string, string> | undefined;
  try {
    authHeaders = resolveA2AAuthConfig(params.step?.authConfigId)?.headers;
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  const client = getA2AOutboundClient(
    authHeaders ? { requestHeaders: authHeaders } : undefined,
  );
  const metadata: Record<string, unknown> = {
    workspaceId: params.workspaceId,
    cardId: params.task.id,
    boardId: params.task.boardId,
    columnId: params.task.columnId,
    specialistId: params.step?.specialistId ?? params.task.assignedSpecialistId,
    specialistName: params.step?.specialistName ?? params.task.assignedSpecialistName,
    role: params.step?.role ?? params.task.assignedRole,
    localSessionId,
  };

  if (params.step?.skillId) {
    metadata.skillId = params.step.skillId;
  }
  if (params.step?.authConfigId) {
    metadata.authConfigId = params.step.authConfigId;
  }

  const taskHandle = await client.sendMessage(
    agentCardUrl,
    buildTaskPrompt(params.task, params.boardColumns, {
      currentSessionId: localSessionId,
      summaryContext: params.summaryContext,
      flowReport: params.flowReport,
      locale: params.step?.specialistLocale,
    }),
    metadata,
  );

  void (async () => {
    try {
      const completedTask = await client.waitForCompletion(agentCardUrl, taskHandle.id);
      const state = completedTask.status.state;
      const isSuccess = state === "completed";
      emitAutomationEvent({
        eventBus: params.eventBus,
        type: isSuccess ? AgentEventType.AGENT_COMPLETED : AgentEventType.AGENT_FAILED,
        workspaceId: params.workspaceId,
        sessionId: localSessionId,
        transport: "a2a",
        success: isSuccess,
        externalTaskId: completedTask.id,
        contextId: completedTask.contextId,
        error: isSuccess ? undefined : `A2A task ended in state: ${state}`,
      });
    } catch (error) {
      console.error("[kanban] Failed to monitor A2A task session:", error);
      emitAutomationEvent({
        eventBus: params.eventBus,
        type: AgentEventType.AGENT_FAILED,
        workspaceId: params.workspaceId,
        sessionId: localSessionId,
        transport: "a2a",
        success: false,
        externalTaskId: taskHandle.id,
        contextId: taskHandle.contextId,
        error: getA2AFailureMessage(error),
      });
    }
  })();

  return {
    transport: "a2a",
    localSessionId,
    externalTaskId: taskHandle.id,
    contextId: taskHandle.contextId,
    displayTarget: agentCardUrl,
  };
}

export async function triggerAssignedTaskAgent(params: {
  origin: string;
  workspaceId: string;
  cwd: string;
  branch?: string;
  task: Task;
  step?: KanbanAutomationStep;
  specialistLocale?: string;
  boardColumns?: KanbanColumn[];
  summaryContext?: TaskPromptSummaryContext;
  flowReport?: FlowDiagnosisReport;
  eventBus?: EventBus;
}): Promise<{ sessionId?: string; error?: string; transport?: KanbanTransport; externalTaskId?: string; contextId?: string; displayTarget?: string }> {
  const {
    origin,
    workspaceId,
    cwd,
    branch,
    task,
    step,
    specialistLocale,
    boardColumns = [],
    summaryContext,
    flowReport,
    eventBus,
  } = params;
  const transport = getStepTransport(step);
  const runHandle = transport === "a2a"
    ? await triggerA2ATaskAgent({
        workspaceId,
        task,
        boardColumns,
        step,
        summaryContext,
        flowReport,
        eventBus,
      })
    : await triggerAcpTaskAgent({
        origin,
        workspaceId,
        cwd,
        branch,
        task,
        specialistLocale,
        boardColumns,
        summaryContext,
        flowReport,
        eventBus,
      });

  if ("error" in runHandle) {
    return { error: runHandle.error, transport };
  }

  return {
    sessionId: runHandle.localSessionId,
    transport: runHandle.transport,
    externalTaskId: runHandle.externalTaskId,
    contextId: runHandle.contextId,
    displayTarget: runHandle.displayTarget,
  };
}
