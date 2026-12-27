# 智能课程日程与学习规划系统（SmartSchedule）

面向大学生学业时间管理的 **全平台智能课表与学习规划系统**（支持 **Web 在线版 / iOS & Android PWA / Android 原生 APK / Windows / macOS / Linux 桌面客户端**）。

系统将**课表固定占用**、**任务与 DDL 弹性负载**、**课程宏观学习规划**统一到同一张周视图日历中，由**纯确定性规则求解器**保证硬约束零违反，由**大模型语义层**负责自然语言理解与任务拆解，最终由用户确认后生效。

- **在线体验（Web & PWA）**：[https://smart-schedule-3dh.pages.dev](https://smart-schedule-3dh.pages.dev)
- **全平台安装包下载**：[GitHub Releases](https://github.com/suzumiaoya/retry-helper/releases)

---

## 全平台客户端与安装方式

| 平台 | 分发形式 / 安装包 | 原生能力与安装说明 |
|---|---|---|
| **Web 在线版** | 浏览器直开 / 离线 zip (`SmartSchedule-web-*.zip`) | 打开 [在线地址](https://smart-schedule-3dh.pages.dev) 即用，纯本机 `localStorage` 存储 |
| **iOS / iPadOS（PWA）** | Safari「添加到主屏幕」离线独立 App | 受苹果开发者签名限制，推荐使用 Safari 打开在线地址后点击「分享 → 添加到主屏幕」，支持离线外壳缓存、独立全屏窗口与安全区适配 |
| **Android 手机端** | 已签名原生安装包 (`SmartSchedule-android-arm64-*.apk`) | 从 [GitHub Releases](https://github.com/suzumiaoya/retry-helper/releases) 下载直接安装；具备本地文件原子存储与 Rust 无 CORS 大模型代理 |
| **Windows 桌面端** | x64 NSIS 安装程序 (`.exe`) / `.msi` | 默认当前用户安装、中文向导、自动检测 WebView2 运行时 |
| **macOS 桌面端** | Apple Silicon (`aarch64` `.dmg`) / Intel (`x86_64` `.dmg`) | 支持 macOS 10.15 及以上版本 |
| **Linux 桌面端** | x64 `.deb` / `.AppImage` / `.rpm` | 适配 Ubuntu / Debian / Fedora 等主流发行版 |

> 桌面端与 Android 客户端共享同一套 Tauri v2 + Rust 原生壳，在「设置 → 备份与演示」可查看运行环境、本地数据目录，支持一键打开本地数据目录与原子保存本地备份快照；在「设置 → AI 与隐私」自动启用 **Rust 原生代理 · 免 CORS**。

---

## 核心功能

- **三通道课表接入（不碰教务登录）**
  - **WakeUp CSV 模板（主通道）**：支持连续周、单双周、多段中文顿号周次；异常行保留原文进入待确认清单。
  - **WakeUp ICS 日历（次通道）**：支持 `RRULE` 重复规则、时区换算与 ±10 分钟节次吸附。
  - **手动维护（兜底）**：支持课程增删改及调课 / 停课 / 补课 / 考试 / 个人占位事件管理。
- **纯确定性规则排程引擎（硬约束 0 违反）**
  - 独立硬约束校验器（写入前全量校验、写入后复检）：不重叠、不占课/不可用时段、不晚于截止、符合单块上下限与每日可用上限、块间休息、时段偏好、不排在过去时间。
  - 贪心 + 多维软目标评分求解器；无法排入时输出**不可行报告**（冲突原因 + 处置建议），每个排程块附规则生成的理由说明。
- **局部重排、拖拽微调与可撤销快照**
  - 新增约束或调停课事件后，仅重排受冲突影响的块，展示前后对比 Diff，支持最多 10 份完整业务快照一键撤销。
  - 周视图支持直接拖拽调整时间/时长、锁定/解锁与打卡记录实际耗时。
- **宏观课程学习规划与缺口预警**
  - 课程级四量模型（目标投入 / 已投入 / 熟悉度 / 剩余需求），按考试日期递增生成复习块并支持考前 7 天冲刺加权。
  - 实时计算考前可用空档与覆盖缺口，提供三种一键处置（提高每日上限 / 降低目标投入 / 提前开始）。
- **AI 语义层与离线演示回放**
  - 严格遵守：**大模型不决定时间**、**一份日历一个真相**、**AI 提议用户批准**。
  - 支持一句话建任务、AI 任务拆解、自然语言调整及变更确认；内置**演示回放模式**与一键动态演示数据。
- **Liquid Glass 液态玻璃视觉与移动端适配**
  - 桌面端与移动端自适应布局（移动端单日时间轴 + 底部玻璃 Tab Bar + `safe-area-inset-bottom` 适配），支持一键切换**液态玻璃 / 清晰高对比**与**浅色 / 深色**主题。

---

## 技术栈与项目架构

- **前端层**：React 18 + TypeScript 5.7（严格模式）+ Vite 6 + Tailwind CSS v4 + Zustand 5
- **原生壳（桌面 & Android）**：Tauri v2 + Rust 2021 + `reqwest` (`rustls-tls`) + `tokio`
- **离线 Web / PWA**：Web App Manifest (`public/manifest.webmanifest`) + Service Worker (`public/sw.js`)
- **测试体系**：Vitest 3（含 100 组随机排程零违反压测、解析器、状态机与桌面服务单测）+ Rust `cargo test`

```text
├── public/                 # PWA manifest、离线 Service Worker 与应用图标
├── src/
│   ├── core/               # 纯函数领域层（零 DOM/网络依赖：解析器、排程引擎、学习规划、演示数据）
│   ├── services/           # 平台适配层（storage.ts / llm.ts / desktop.ts）
│   ├── store/              # Zustand 单一状态树 + 自动持久化 + 10 份快照撤销
│   ├── ui/                 # React + Tailwind Liquid Glass 交互层（桌面端 & 移动端响应式）
│   └── styles/             # Liquid Glass 令牌与高对比模式样式
├── src-tauri/              # Tauri v2 跨平台原生壳（Rust 原子写入、NTFS 重试兜底、无 CORS 代理、原生命令）
├── tests/                  # Vitest 自动化测试套件
└── .github/workflows/      # CI 持续集成、Pages 部署、全平台 Release 自动打包流水线
```

---

## 本地开发与测试

环境要求：**Node.js 22+**（本地开发 Web 版与运行前端单测无需安装 Rust）。

```bash
# 安装依赖
npm install

# 启动本地开发服务器（默认 http://localhost:5173）
npm run dev

# TypeScript 严格类型检查
npm run typecheck

# 运行 Vitest 自动化测试套件
npm test

# 构建生产版本（输出到 dist/）
npm run build

# 本地预览生产构建
npm run preview
```

若本机已安装 Rust 工具链与对应平台依赖，可本地调试或打包 Tauri 客户端：

```bash
# Rust 单元测试（需先执行 npm run build 生成 dist/）
cargo test --manifest-path src-tauri/Cargo.toml

# 桌面端开发与构建
npx @tauri-apps/cli@^2 dev
npx @tauri-apps/cli@^2 build

# Android 端初始化与构建（需配置 JDK 17 + Android SDK/NDK + aarch64-linux-android）
npx @tauri-apps/cli@^2 android init --ci
npx @tauri-apps/cli@^2 android build --apk --target aarch64
```

---

## Git 分支与 CI/CD 发布规范

- **分支与提交规范**：
  - 遵循 **Conventional Commits**（如 `feat(tauri): ...`、`feat(desktop): ...`、`feat(pwa): ...`、`ci(release): ...`、`docs(readme): ...`）。
  - 功能开发在独立 `feat/*` 分支完成验证后，通过 `git merge --no-ff` 合入 `main` 分支，保留清晰的提交拓扑。
- **自动化工作流**：

| 工作流 | 文件 | 触发条件 | 流水线职责 |
|---|---|---|---|
| **CI 持续集成** | `.github/workflows/ci.yml` | Push / PR 到 `main`、手动触发 | `frontend`（Node 22 `typecheck` + `test` + `build`）+ `rust-check`（Ubuntu 22.04 安装 Tauri v2 依赖并运行 `cargo test`） |
| **全平台 Release** | `.github/workflows/release.yml` | 推送 `v*` 标签、手动触发 | 完整验证 → 创建 Draft Release → 并行构建上传 **Web 离线 zip**、**Windows x64 / macOS Apple Silicon & Intel / Linux x64 桌面安装包** 与 **Android arm64 签名 APK** → 自动转为正式 Release |
| **Pages 部署** | `.github/workflows/deploy-pages.yml` | 手动触发 | 构建并部署静态 Web / PWA 到 GitHub Pages |

发布新版本：

```bash
git tag v1.0.0
git push origin v1.0.0
```

---

## 隐私与合规说明

- **纯本地存储**：所有课表、任务、排程与学习档案仅保存在用户设备本地（浏览器 `localStorage` 或客户端本地应用数据目录），支持完整 JSON 导入/导出与二次确认一键清空。
- **最小化外发**：调用大模型前可在「设置 → AI 与隐私」查看完整外发字段预览，默认不发送学号、学生姓名与教师姓名；API Key 仅存本机并支持一键清除。
- **合规边界**：不提供教务系统自动抓取或登录功能，课表由用户自主导出文件后导入。
