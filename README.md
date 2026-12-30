# 智能课程日程与学习规划系统（SmartSchedule）

<p align="center">
  <a href="https://github.com/suzumiaoya/retry-helper/releases">
    <img src="https://img.shields.io/badge/release-v1.2.0-007AFF?style=flat-square" alt="Release v1.2.0" />
  </a>
  <img src="https://img.shields.io/badge/React-18.3-61DAFB?style=flat-square&logo=react&logoColor=111111" alt="React 18" />
  <img src="https://img.shields.io/badge/TypeScript-5.7_Strict-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript 5.7" />
  <img src="https://img.shields.io/badge/Tauri-v2_%2B_Rust-FFC131?style=flat-square&logo=tauri&logoColor=111111" alt="Tauri v2" />
  <img src="https://img.shields.io/badge/Vitest-112%2F112_passed-6E9F18?style=flat-square&logo=vitest&logoColor=white" alt="Vitest 112 Tests" />
  <img src="https://img.shields.io/badge/Platform-Web%20%7C%20PWA%20%7C%20Android%20%7C%20Win%20%7C%20macOS%20%7C%20Linux-5856D6?style=flat-square" alt="Cross-Platform" />
</p>

面向大学生学业时间管理的 **全平台智能课表与学习规划系统**（支持 **Web 在线版 / iOS & iPadOS PWA / Android 原生签名 APK / Windows / macOS / Linux 桌面客户端**）。

系统将 **课表固定占用**、**任务与 DDL 弹性负载**、**课程宏观学习规划** 统一到同一张日历真相源中：由 **纯确定性规则求解器** 保证硬约束零违反，由 **统一多模态 AI Copilot** 负责自然语言、班群通知与截图理解，最终经 **用户分组勾选原子确认** 后生效并支持一键撤销。

- **在线体验（Web & PWA）**：[https://smart-schedule-3dh.pages.dev](https://smart-schedule-3dh.pages.dev)
- **全平台安装包下载**：[GitHub Releases](https://github.com/suzumiaoya/retry-helper/releases)

---

## ✨ v1.2 核心亮点

| 升级维度 | v1.2 关键特性 |
|---|---|
| **桌面端 Ed25519 自动更新 + Android 新版检测（v1.2.0 新增）** | 桌面客户端（Windows / macOS / Linux）集成 Tauri v2 `tauri-plugin-updater` + `tauri-plugin-process`，启动后延迟 3.5 秒静默检查 GitHub Releases `latest.json` 并经 **Ed25519 签名校验** 后一键下载安装重启；Android 端通过 Rust 原生接口检查最新版并跳转下载固定签名 APK 覆盖升级；弹窗内支持「跳过此版本」与「关闭启动时自动检查更新」，设置页随时可手动检查。 |
| **新一代 AI Copilot v2：动态品牌图标 + 实时思维链流 + 轻量历史（v1.2.0 新增）** | 内置 4 级模型品牌识别（`replay` → 模型名优先穿透 OpenRouter/硅基流动/One-API 等聚合中转 → 官方/本地地址兜底 → 多节点聚合中转图标），按当前配置自动渲染 DeepSeek / Gemini / OpenAI / Claude / Qwen / 智谱 / Kimi / Ollama 等官方矢量图标；Web 直连启用真实 SSE 流式思考展示（支持 `reasoning_content` / `reasoning` 折叠抽屉、实时耗时、**「停止生成」** 并回填草稿）与确定性解析步骤追踪；新增本地最多 25 条轻量指令历史（绝不存原图）、追问草稿防丢失暂存与确认弹窗默认勾选「应用后自动将新增任务排入空档」。 |
| **全端交互精修与 8 项体验缺陷修复（v1.2.0 新增）** | 移动端 AI 入口收入顶栏右侧玻璃岛（彻底告别右下角 FAB 遮挡，全 4 个标签页均可直达）；移动端 Toast 移至底部 4-Tab 栏正上方防遮挡切换器；平板侧栏抽屉修正为左侧滑出；桌面周视图考试固定块启用珊瑚红高亮与重叠并排防遮盖；课程块与排程任务块拉开层级反差；学习页未配置课程改为平静 `未开启规划`（0% 灰轨且不污染 KPI 总剩余需求）；已完成任务移除误导性红色超期与优先级胶囊。 |
| **零依赖 Excel（`.xlsx` / `.xls`）课表导入（v1.1.1）** | 内置纯 TypeScript 本地解析器（支持标准 OOXML `.xlsx`、教务系统 HTML 表格 `.xls` 与 SpreadsheetML XML `.xls`）：2D 占用矩阵精准还原跨节合并（含 4 节连堂实验）、自动合并同格分散周次、自动过滤 `停课` 记录并忽略学号/姓名等个人隐私行，同时支持识别附带的多校区作息时间表一键同步。 |
| **前端分包与核心引擎性能优化（v1.1.1）** | 非首屏视图/弹窗、更新模块与 AI 引擎按需懒加载 + `vendor` 长期缓存拆分、Inter 本地字体子集精简（彻底移除外部字体 CDN）、`localStorage` 180ms 防抖批处理与页面退出同步落盘、日历拖拽阈值延迟与按日定向校验（500 次随机拖拽校验提速 **14.4×**）。 |
| **桌面 `284px` 可折叠双栏工作台 & 手机端今日焦点 Agenda** | 桌面左侧 `284px` 可折叠双栏工作台内置「待排任务 / 日历与课程」双模切换及本周负载概览；移动端默认进入「今日焦点卡片流 Agenda」（英雄焦点卡 + 课程/事件/排程块混排打卡 + 空档快捷安排）与 1–20 周 5×4 网格选择器，全站支持 `toast.withUndo` 行内一键撤销。 |

---

## 🏗️ 系统架构

系统严格区分 **交互展示层**、**AI 语义与回放层**、**纯函数确定性核心层**、**单一状态树** 与 **跨平台原生运行时层**，确保 `src/core/` 零 DOM / 零网络副作用，所有排程时间决策与约束验证均完全确定且可复现。

```mermaid
flowchart TD
    subgraph UI["UI 交互层 (React 18 + Tailwind v4 + WebGL2 Liquid Glass)"]
        U1["桌面双栏工作台 (284px 可折叠侧栏 + 7天周视图)"]
        U2["移动端视图 (4控件顶栏 + 1-20周选择 + 今日焦点 Agenda)"]
        U3["学习规划页 (学期 KPI 总览 + 紧凑手风琴 + 缺口处置)"]
        U4["视觉渲染 (WebGL2 光学透镜 / 高对比投影模式)"]
    end

    subgraph AI["统一多模态 AI Copilot 与回放层"]
        A1["AiAdjustmentBar (Cmd+K 一框多意图 + 图片压缩 + 多轮追问)"]
        A2["llm.ts (OpenAI 兼容接口 + 外发白名单 + Schema 校验)"]
        A3["replayLibrary.ts (离线回放引擎 · 零网络请求)"]
        A4["PendingPlanModal (5大分栏可勾选预览 + 原子确认)"]
    end

    subgraph CORE["纯函数确定性核心层 (src/core · 零 DOM / 零网络)"]
        C1["compoundValidator.ts (11类 Action 硬边界校验 + 5阶段依赖排序)"]
        C2["scheduler/ (硬约束校验器 + 多维软目标求解器 + 局部重排 Diff)"]
        C3["study/ & parsers/ (四量学习估算 / WakeUp CSV & ICS 解析)"]
    end

    subgraph STATE["状态树与回滚层 (Zustand 5)"]
        S1["useAppStore (单一真相源 + 自动持久化)"]
        S2["10 份完整业务快照队列 + Toast 行内一键撤销"]
    end

    subgraph PLATFORM["跨平台原生与离线运行时层"]
        P1["Tauri v2 Rust 壳 (llm_proxy_request 免 CORS + 原子写入/NTFS 重试 + 本地备份)"]
        P2["Web & PWA 运行时 (localStorage + Manifest + Service Worker 离线缓存)"]
    end

    U1 --> A1
    U2 --> A1
    U3 --> C3
    A1 --> A2
    A1 --> A3
    A2 --> C1
    A3 --> C1
    C1 --> A4
    A4 --> S1
    C2 --> S1
    C3 --> S1
    S1 <--> S2
    S1 --> U1
    S1 --> U2
    S1 --> U3
    A2 -.->|"桌面 & Android 代理"| P1
    S1 --> P1
    S1 --> P2
```

---

## 🛡️ AI 边界与安全设计

SmartSchedule 将大模型定位为 **「受控语义前端」** 而非黑盒排程器，从架构层面落实以下安全设计：

### 三大铁律

1. **大模型不决定时间**：LLM 只输出结构化语义动作与任务拆解建议，严禁直接生成排程块的起止时间戳；所有时间落位均交由 `src/core/scheduler/` 确定性规则求解器计算，并在写入前/写入后执行全量硬约束校验。
2. **一份日历一个真相**：固定课表、调停补考事件、弹性任务块与课程复习块统一归口到单一状态树与日历视图；AI 网络异常、格式错误或用户取消确认时，严格保证 **零状态修改（Zero Store Mutation）**。
3. **AI 提议、用户勾选、原子确认**：所有 AI 返回的复合方案必须先通过 `compoundValidator.ts` 确定性硬边界校验，再在 `PendingPlanModal` 中按 5 大类别展示变更前后 Diff；用户可逐项勾选或取消任意条目，点击确认后按严格依赖顺序 **单次原子写入** 并留存撤销快照。

### 11 类结构化 Action 与 5 阶段执行顺序

单条输入可自由组合多类意图，确认后由 `sortActionsByExecutionOrder` 按严格依赖顺序原子落库：

| 执行阶段 | 确认弹窗分组 | Action 类型 | 确定性校验与能力说明 |
|---|---|---|---|
| **Stage 1** | 学期与作息 | `update_term_start` / `update_periods` | 校验公历 `YYYY-MM-DD`（非周一自动对齐至所在周周一）；校验 1–20 节次正整数严格递增且无时间重叠/倒挂 |
| **Stage 2** | 排程约束 | `update_constraints` / `add_unavailable` | 硬边界校验（单日上限 `60–960m`、单块 `15–360m`、休息 `0–120m`、缓冲 `0–0.5`、窗口 `end > start`）；新增周期或单日不可用时段 |
| **Stage 3** | 课表与考试变动 | `cancel_course_slot` / `add_fixed_event` / `remove_fixed_event` / `add_course_restriction` | 停课释空（支持弹窗内切换仅本周/全学期）、新增或移除调课/补课/考试/固定占位、添加课程时段回避限制 |
| **Stage 4** | 任务与拆解 | `create_task` / `update_task` | 新建任务（支持携带子块拆解且强制校验子块耗时总和与原任务一致）、修改任务截止/优先级/耗时/时段偏好 |
| **Stage 5** | 学习内容细化 | `annotate_study_notes` | 为课程复习块批量补充章节大纲与重点备注，不破坏既有时间排程 |

### 多轮追问、离线回放与最小化外发

- **多轮追问防幻觉**：遇到关键信息缺失（如仅说「9 月初开学、第一节 8:20」而未说明具体日期与课间时长），强制返回 `status: "need_clarification"` 与 1–3 条中文追问，保留已明确草稿，等待用户一句补充后生成完整 `ready` 方案。
- **离线回放模式（零网络请求）**：内置 `replayLibrary.ts` 离线语义回放引擎与 4 枚开箱即用参考话术胶囊（校对作息、班群通知批量调课、细化复习大纲、加任务并调上限）。开启后完全不发起任何外网请求，适合离线体验与现场演示。
- **最小化外发字段透明预览**：在 **「设置 → AI 与隐私」** 中展示与实际请求体（`buildLlmRequestPayload`）严格同步的字段清单：仅发送本次指令、当前日期周次、课程/任务/节次/约束上下文及主动上传的压缩截图；**默认不发送教师姓名**，**永不采集、永不发送学号、学生姓名与身份证号**；API Key 仅保存在本机并支持一键清除。

---

## 📦 全平台下载与安装入口

| 平台 | 分发形式 / 安装包 | 安装说明与原生能力 |
|---|---|---|
| **Web 在线版 / 离线包** | [在线直开](https://smart-schedule-3dh.pages.dev) · `SmartSchedule-web-v1.2.0.zip` | 浏览器打开即用，纯本机 `localStorage` 存储；离线 zip 解压后可通过任意静态服务器托管 |
| **iOS / iPadOS（PWA）** | Safari「分享 → 添加到主屏幕」 | 受苹果开发者签名账号限制，推荐通过 Safari 安装为独立全屏 PWA；内置 Service Worker 离线外壳缓存与 `safe-area-inset` 安全区适配 |
| **Android 手机端** | `SmartSchedule-android-arm64-v1.2.0.apk` | 从 [GitHub Releases](https://github.com/suzumiaoya/retry-helper/releases) 下载安装。采用 **持久化固定 Release Keystore 签名（证书指纹 `SHA-256: 03b480f3...96b76c75`）**，跨版本升级可直接覆盖安装且本地数据不丢失；内置 Rust 原生新版检测、`WindowInsetsCompat` 边到边安全区适配、本地原子文件存储与免 CORS 大模型代理 |
| **Windows 桌面端** | x64 NSIS (`.exe`) / `.msi` | 默认当前用户安装、中文安装向导、自动检测 WebView2 运行时；内置 **Tauri v2 Ed25519 签名自动更新** 与 Rust 原子写入（含 Windows NTFS 文件锁重试兜底） |
| **macOS 桌面端** | Apple Silicon (`aarch64` `.dmg`) & Intel (`x86_64` `.dmg`) | 支持 macOS 10.15 及以上版本；支持 Ed25519 签名应用内自动更新、原生打开本地数据目录与无 CORS 大模型代理 |
| **Linux 桌面端** | x64 `.deb` / `.AppImage` / `.rpm` | 适配 Ubuntu / Debian / Fedora 等主流发行版；AppImage 支持应用内签名自动更新 |

> 桌面端与 Android 客户端共享同一套 **Tauri v2 + Rust** 原生壳：在 **「设置 → 备份与演示」** 可查看运行环境与本地数据路径，支持手动 **检查更新**、管理启动静默检查开关、一键打开本地目录及原子保存备份快照；在 **「设置 → AI 与隐私」** 自动启用 **Rust 原生代理 · 免 CORS**。

---

## 🧭 核心功能全景

- **四通道课表接入（零教务爬虫）**
  - **WakeUp ICS 日历（推荐）**：支持 `RRULE` 重复规则解析、本地时区换算与 `±10 分钟` 节次智能吸附。
  - **Excel（`.xlsx` / `.xls`）本地解析**：纯 TypeScript 零依赖支持 OOXML `.xlsx`、教务系统 HTML 表格 `.xls` 与 SpreadsheetML `.xls`，自动还原跨节合并单元格、合并同格分散周次、过滤 `停课` 记录、忽略个人学号信息，并支持同步附带作息时间表。
  - **WakeUp CSV 模板**：支持连续周、单双周、中文顿号多段周次；异常行保留原文进入待确认清单，绝不静默丢课。
  - **手动维护（兜底）**：支持课程增删改合并，以及调课 / 停课 / 补课 / 考试 / 个人占位固定事件管理。
- **纯确定性规则求解器（硬约束 0 违反）**
  - 独立硬约束校验器覆盖 15 类违规码（不重叠、不占课/固定事件/不可用时段、不晚于截止、符合单块上下限与每日可用上限、块间休息、时段偏好、不排入过去时间等），写入前全量校验、写入后二次复检。
  - 贪心 + 多维软目标评分引擎（截止紧迫、跨日分散、碎片控制、考前冲刺加权）；排不下时输出 **不可行报告**（冲突原因 + 处置建议），每个排程块附带规则生成的全中文理由标签。
  - 经 **100 组随机压力测试** 验证：硬约束 **0 违反**，平均单次求解耗时 **< 5ms**（实测约 `2.8ms`）。
- **局部重排、拖拽锁定与可撤销快照**
  - 发生停课、新增考试或约束变更时，仅对受冲突影响的块执行最小扰动局部重排，弹窗展示搬移前后 Diff；支持一键整周重排。
  - 周视图支持直接拖拽调整时间与拉伸时长、一键锁定/解锁（已锁定块受保护不被覆盖）及打卡记录实际投入耗时；内置最多 **10 份完整业务快照** 撤销栈。
- **宏观课程学习规划与缺口处置**
  - 课程级四量模型：`剩余需求 = max(0, 目标投入 × (1 − 熟悉度折抵) − 已投入)`（生疏 20% / 一般 50% / 熟练 80%），按考试日期递增生成复习块并支持考前 7 天冲刺加权。
  - 实时估算考前可用空档与覆盖缺口，提供三种带一键撤销的快捷处置：**每日可用上限 `+1h`**、**目标投入 `-4h`**、**考前启动窗口提前 `2 周`**。
- **Liquid Glass WebGL2 + 高对比投影模式**
  - 自研 GPU 加速 **WebGL2 光学液态玻璃引擎**（最多 8 个光学透镜实时折射与 RGB 色散、双边缘胡克弹簧液态导航滑块、自定义壁纸模糊与压暗），支持 **浅色 / 深色** 主题切换。
  - 一键切换 **清晰高对比模式**（关闭透明折射、强化文字与边框对比度），专为教室投影仪防反光与低配设备流畅运行优化。

---

## 💻 技术栈与项目结构

- **前端层**：React 18.3 + TypeScript 5.7（严格模式）+ Vite 6 + Tailwind CSS v4 + Zustand 5 + Lucide React
- **原生壳（Desktop & Android）**：Tauri v2 + Rust 2021 + `tauri-plugin-updater` + `tauri-plugin-process` + `reqwest` (`rustls-tls`) + `tokio`
- **离线 Web / PWA**：Web App Manifest (`public/manifest.webmanifest`) + Service Worker (`public/sw.js`)
- **测试体系**：Vitest 3（10 个测试套件，**112/112** 自动化单测，含 100 组随机排程零违反压测、Excel 解析、AI 品牌识别、应用更新与统一 AI Copilot 复合校验单测）+ Rust `cargo test`

```text
├── public/                               # PWA manifest、离线 Service Worker 与应用图标
├── src/
│   ├── core/                             # 纯函数领域核心（零 DOM / 零网络）
│   │   ├── ai/                           # 11 类 Action 确定性校验 (compoundValidator.ts) + 4 级品牌识别 (brandResolver.ts)
│   │   ├── demo/                         # 动态演示数据与离线回放库 (replayLibrary.ts)
│   │   ├── parsers/                      # Excel (.xlsx/.xls)、WakeUp CSV & ICS 零依赖解析器
│   │   ├── scheduler/                    # 硬约束校验器、多维软目标求解器、局部重排与理由生成
│   │   └── study/                        # 课程四量学习估算与复习块生成器
│   ├── services/                         # 平台适配层（storage.ts / llm.ts / desktop.ts / updater.ts）
│   ├── store/useAppStore.ts              # Zustand 单一状态树 + 自动持久化 + 10 份快照回滚
│   ├── ui/
│   │   ├── ai/                           # 统一 AI Copilot v2 (AiAdjustmentBar / ProviderBrandIcon / PendingPlanModal)
│   │   ├── calendar/                     # 桌面双栏侧栏 (CalendarSidebar / SidebarTaskQueue)、周视图与手机今日 Agenda
│   │   ├── components/                   # Liquid Glass 元件库、Toast 一键撤销、UpdatePromptModal 与 WebGL2 光学渲染引擎
│   │   ├── layout/AppShell.tsx           # 桌面三岛顶栏 / 手机 4 控件顶栏（含顶栏 AI 入口）与 1-20 周选择器
│   │   ├── study/StudyCardsView.tsx      # 学期 KPI 总览、三层桌面卡片与手机端紧凑手风琴
│   │   └── tasks/ | import/ | settings/  # 任务池抽屉、四通道导入向导与隐私/外观/更新/备份设置
│   └── styles/liquid-glass.css           # Liquid Glass 光学令牌与高对比模式样式
├── src-tauri/                            # Tauri v2 原生壳（Ed25519 自动更新、Rust 原子写入、NTFS 重试、免 CORS 代理）
├── tests/                                # Vitest 10 套件 112 项自动化测试
└── .github/workflows/                    # CI 持续集成、9-Job 全平台 Release（含 latest.json 生成）与 Pages 部署流水线
```

---

## 🛠️ 本地开发、测试与 Git / CI/CD 规范

### 本地开发与测试

环境要求：**Node.js 22+**（本地开发 Web 版与运行前端自动化测试无需安装 Rust）。

```bash
# 安装依赖
npm install

# 启动本地开发服务器（默认 http://localhost:5173）
npm run dev

# TypeScript 严格类型检查
npm run typecheck

# 运行 Vitest 自动化测试套件（10 suites · 112/112 tests）
npm test

# 构建生产静态包（输出到 dist/）
npm run build

# 本地预览生产构建
npm run preview
```

若本机已配置 Rust 工具链与对应平台依赖，可运行 Rust 单测与 Tauri 原生客户端构建：

```bash
# Rust 原生单元测试（需先执行 npm run build 生成 dist/）
cargo test --manifest-path src-tauri/Cargo.toml

# 桌面端开发与打包
npx @tauri-apps/cli@^2 dev
npx @tauri-apps/cli@^2 build

# Android arm64 初始化与构建（需配置 JDK 17 + Android SDK/NDK + aarch64-linux-android）
npx @tauri-apps/cli@^2 android init --ci
npx @tauri-apps/cli@^2 android build --apk --target aarch64
```

### Git 分支与提交规范

- **Conventional Commits**：提交信息统一遵循语义前缀，例如 `feat(updater): ...`、`feat(ai): ...`、`fix(ui): ...`、`ci(release): ...`、`docs(readme): ...`。
- **特性分支合并策略**：新功能与架构重构在独立 `feat/*` 分支完成类型检查与全量单测后，通过 `git merge --no-ff` 合入 `main` 分支，保留清晰的里程碑拓扑。

### CI 与 9-Job 全平台 Release 工作流

| 工作流 | 配置文件 | 触发条件 | 流水线职责 |
|---|---|---|---|
| **CI 持续集成（2 Jobs）** | `.github/workflows/ci.yml` | Push / PR 到 `main`、手动触发 | `frontend`（Node 22 `npm ci` + `typecheck` + `test` 112/112 + `build`）+ `rust-check`（Ubuntu 22.04 安装 Tauri v2 依赖并执行 `cargo test`） |
| **全平台 Release（9 Jobs）** | `.github/workflows/release.yml` | 推送 `v*` 标签、手动触发（支持 `android_only`） | `test`（全量校验）→ `create-release`（创建 Draft Release）→ 6 路并行构建上传：**`build-web`**（Web 离线 zip）+ **`build-tauri` ×4**（Windows x64 / macOS Apple Silicon `aarch64` / macOS Intel `x86_64` / Linux x64，Ed25519 生成 `.sig` 更新签名并运行 `cargo test`）+ **`build-android`**（注入边到边 `WindowInsetsCompat`、生成应用图标、构建 `arm64` APK 并使用持久化 Keystore `zipalign` + `apksigner` 签名校验）→ **`publish-release`**（汇总四端 `.sig` 自动生成并上传 `latest.json` 后转为正式 Release） |
| **Pages 静态部署** | `.github/workflows/deploy-pages.yml` | 手动触发 | 构建并发布静态 Web / PWA 到 GitHub Pages |

发布新版本标签示例：

```bash
git tag -a v1.2.0 -m "Release v1.2.0"
git push origin v1.2.0
```

---

## 🔒 隐私、合规与品牌致谢

- **纯本地存储与损坏兜底**：全部课表、任务、排程、学习档案与偏好设置均仅保存在用户本机（浏览器 `localStorage` 或客户端本地应用数据目录），支持完整 JSON 导入/导出与二次确认一键清空；若检测到本地 JSON 损坏，系统以空状态安全启动并保留原始损坏文件供下载排查。
- **最小化外发与本地密钥**：调用大模型前可随时审查完整外发字段预览，默认不发送教师姓名，永不采集学号与个人身份信息；API Key 仅存本机且支持一键抹除。
- **零教务抓取合规边界**：系统不内置任何教务系统账号模拟登录或爬虫抓取功能，课表均由用户自主导出标准 Excel / CSV / ICS 文件或手动录入。
- **第三方品牌图标致谢**：AI 模型厂商标识矢量图源自 MIT 开源项目 [`@lobehub/icons`](https://github.com/lobehub/lobe-icons)；各模型名称与品牌商标版权均归对应厂商所有，仅用于标识用户自行配置的兼容接口。
