/**
 * Lightweight starter capsule prompts for the unified AI Copilot UI.
 * Kept separate from replayLibrary.ts so the full offline replay engine can be lazy-loaded.
 */

export interface CopilotStarterCapsule {
  label: string;
  prompt: string;
}

export const COPILOT_STARTER_CAPSULES: readonly CopilotStarterCapsule[] = [
  {
    label: '校对作息与开学日期',
    prompt:
      '帮我把第一周调到9月初，第一节 8:20 开始，晚上最后一节到 21:30 左右',
  },
  {
    label: '粘贴群通知批量调课',
    prompt:
      '【班群通知】本周四下午计组停课，周五 14:00-16:00 软件工程期中考试；新增任务：软工需求文档初稿，下周四 23:59 前交，预计 3 小时；把每日学习上限调到 5 小时',
  },
  {
    label: '细化课程复习大纲',
    prompt:
      '帮我把数据结构复习计划的备注细化：第1块复习线性表与栈队列，第2块攻克二叉树遍历与BST，第3块刷图论最短路径与拓扑排序',
  },
  {
    label: '加任务并调本周上限',
    prompt:
      '新增任务：计组实验二报告，下周五 23:59 前写完，预计 4 小时；另外周三晚上不行，每日学习上限调到 5 小时',
  },
] as const;
