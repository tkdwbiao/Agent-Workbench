---
layout: home

hero:
  name: Agent Workbench
  text: 人设、规则与会话，一个工作台
  tagline: 本地 Coding Agent 平台 · 人设配置 · 会话检测、编辑、清理与备份还原
  image:
    src: /images/logo.svg
    alt: Agent Workbench
  actions:
    - theme: brand
      text: 从源码开始
      link: /guide/getting-started
    - theme: alt
      text: 会话管理
      link: /guide/sessions
    - theme: alt
      text: GitHub
      link: https://github.com/tkdwbiao/Agent-Workbench

features:
  - title: 人设与规则
    details: 保留 agent-purge 的人设库、分工具模式、常驻 / shim / slash 通道与项目规则管理。
  - title: 会话定向编辑
    details: 支持 Codex、Claude Code、OpenCode 主会话，关键词检测与手动选择并用，编辑回复或清空指定用户输入。
  - title: 按需加载
    details: 默认先读取今天和昨天的元信息，日期与对话轮次折叠，展开才检测或加载正文。
  - title: 预览、备份、恢复
    details: 修改前核对 Diff 与版本，备份后执行，恢复前也保存当前状态。原文仍会保留在本地备份。
  - title: 可选 AI 改写
    details: 接口和关键词统一在设置页管理。检测不调用模型，AI 改写先生成可核对的草稿。
  - title: 兼容旧配置
    details: 新命令 agent-workbench，旧命令 agent-purge 继续有效；数据仍在 ~/.agent-purge，无需搬迁。
---

## 启动当前源码

```bash
node bin/agent-workbench.mjs web
```

需要 Node.js 20+；会话功能另需 Python 3.9+，无额外 pip 或 npm 运行时依赖。新 npm 名称尚未发布，请使用当前源码，而非把旧公开包当作集成版。

产品改名不改变 GitHub 远端、文档站地址或旧发行物文件名。旧指南中的 `agent-purge` 命令继续兼容。

## 两条工作流

- **后续协作方式**：在人设库编辑 Markdown，到控制台按工具选择模式与通道；项目规则通过规则文件页管理。见[人设与模式](/guide/personas-and-modes)。
- **已有会话记录**：在会话管理中检测、选择、编辑、预览，再备份执行；不需要先开启人设接管。见[会话管理](/guide/sessions)。

推理清理默认作用整个会话，与回复选区独立；只想改文本时取消该选项。修改已有记录不会撤回模型服务已经收到的内容。
