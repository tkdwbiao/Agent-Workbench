# 快速开始

## 环境要求

Agent Workbench 需要 **Node.js 20+**，会话检测、编辑和恢复另需 **Python 3.9+**。会话引擎只使用 Python 标准库，服务没有 npm 运行时依赖。独立桌面版也需要本机 Python。

## 从源码启动

在仓库根目录运行：

```bash
node bin/agent-workbench.mjs web
```

无桌面环境可运行：

```bash
node bin/agent-workbench.mjs web --no-open
```

默认监听 `http://127.0.0.1:7788`。首次启动不会自动接管工具或修改会话。

需要安装命令时，在仓库根目录执行：

```bash
npm install -g .
agent-workbench web
```

新名称尚未发布到 npm，本地源码与旧公开版功能可能不同。产品名为 Agent Workbench，新包名和命令为 `agent-workbench`；`agent-purge` 继续作为兼容入口。数据仍在 `~/.agent-purge/`，环境变量仍用 `AGENT_PURGE_*`。仓库地址、桌面发行物文件名和 `/purge` 不变。

## 人设与规则

1. 在「人设库」新建或导入 Markdown 人设。
2. 到「控制台」选择人设、模式与目标工具，只开启需要的通道。
3. 在「规则文件」为指定项目或全局配置追加托管块，预览后写入。

具体通道和生效时机见[人设与模式](personas-and-modes.md)、[应用范围](scope.md)。

## 会话管理

1. 在「设置 → 会话设置」配置关键词、默认替换文本、推理清理和可选 AI 接口。
2. 进入「会话管理」，展开日期组进行检测；需要旧记录时先加载更早会话。
3. 选择命中或任意助手回复编辑，也可逐条选择要清空的用户文本。
4. 确认推理清理选项，核对预览和 Diff，再备份执行。

**推理清理默认开启，作用整个会话，而非只选中的回复。** 备份仍保留清理前的原文。完整流程见[会话管理](sessions.md)。

## 开发与重启

```bash
npm ci --ignore-scripts
npm test
python3 -m unittest discover -s test -p 'session_engine_test.py'
npm run web -- --no-open
```

修改后端代码或环境变量后重启服务。配置来源、备份范围和网络行为见仓库 README 与[会话指南](sessions.md)。
