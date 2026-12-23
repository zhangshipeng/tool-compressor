# tool-compressor

Kimi Code CLI 插件：在工具结果进入模型上下文之前做**纯本地规则压缩**，并把完整原文落盘备份，显著减少长会话中工具结果占用的上下文。

## 效果

实测新会话中（非模拟，直接检查会话 `wire.jsonl` 中进入模型的 `tool.result`）：

- **Bash**：36,969 字符 → 3,213 字符（减少 91.3%），备份文件与原始输出逐字节一致。
- **Read**（400 行）：44,583 字符 → 3,327 字符（减少 92.5%），保留正确文件行号。

## 原理与数据来源

Kimi Code 的 `PostToolUse` Hook 支持通过 `hookSpecificOutput.updatedToolOutput` 同步替换进入模型的工具结果，但 stdin 中的 `tool_output` 只包含**前 2000 字符**。本插件在不丢内容的前提下找回完整原文：

- **Bash**：匹配会话目录下 `agents/*/tasks/bash-*/output.log`（前台命令也实时写盘），用 `tool_output` 前 1800 字符做精确前缀匹配 + 修改时间窗口定位，并通过原子锁文件避免并发相同输出互相抢文件。
- **Read**：按 `tool_input` 的 `path` / `line_offset`（支持负数尾读）/ `n_lines` / `column_offset` 直接读取磁盘源文件对应行，生成带正确文件行号的压缩视图。
- **超大溢出结果（>50,000 字符）**：CLI 默认落盘只保留“头 4096 + 尾 1024”盲截断预览，插件读取 `output_path` 全文后改为带报错关键行的智能预览。

## 压缩规则

- 去除 ANSI 颜色/控制序列；进度条 `\r` 覆盖行只保留最终状态。
- 连续相同行（≥3 次）合并为一条并标注重复次数。
- 单行超长内容截断（默认 400 字符）。
- 超出目标预算时按「头部 + 中间错误/警告/异常关键词行（含相邻上下文）+ 尾部」保留，省略处标明原文件行号区间。
- 每次替换都把完整原文写入备份文件（权限 `0600`），结果末尾附备份路径，提示模型用 Grep / 按行号 Read 查阅原文。

## 保守放行（不压缩）

- 小输出（`tool_output` 预览不足 1900 字符）或完整原文小于 `MIN_CHARS`（默认 4000）。
- 压缩后体积减少不到 20%（或省下的字符不足 1000）。
- 拿不到完整原文的 Bash 输出（**绝不用 2000 字符片段冒充全文替换**）。
- 图片/二进制/媒体扩展名的 Read 结果，以及多模态内容。
- 脚本异常、超时、非法 JSON：静默退出 0（fail-open），保留原始结果。

## 安装

```bash
# 方式一：通过 Kimi Code 从 GitHub 安装
/plugins install https://github.com/zhangshipeng/tool-compressor
/plugins reload
```

```bash
# 方式二：本地源码安装（复制到托管目录并注册 installed.json）
./install.sh
# 然后在会话里执行 /plugins reload 或开启新会话
```

> 注意：本地安装后 Kimi Code 运行的是 `plugins/managed/tool-compressor` 下的副本，修改源码后需重新执行 `./install.sh` 并 `/plugins reload`。

## 配置（环境变量）

插件 manifest 的 `hooks` 不支持自定义 `env`，如需调整参数请改写到用户级 `~/.kimi-code/config.toml` 的 `[[hooks]]`：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `KIMI_TOOL_COMPRESSOR_MIN_CHARS` | `4000` | 完整原文超过该长度才考虑压缩 |
| `KIMI_TOOL_COMPRESSOR_TARGET_CHARS` | `6000` | 压缩目标字符预算（溢出文件上限为 4500） |
| `KIMI_TOOL_COMPRESSOR_MAX_LINE_CHARS` | `400` | 单行最大保留字符数 |
| `KIMI_TOOL_COMPRESSOR_BACKUP_DIR` | `~/.kimi-code/tool-compressor/backups` | 原文备份目录 |

对应 `config.toml` 写法：

```toml
[[hooks]]
event = "PostToolUse"
matcher = "Bash|Read|Grep"
command = "node ~/.kimi-code/plugins/managed/tool-compressor/hooks/compress.mjs"
timeout = 10
```

## 限制

- 只作用于插件生效后**新产生**的工具结果；历史已积累的上下文请使用 `/compact`（压缩上下文）。
- 平台不支持改写失败工具结果（`PostToolUseFailure` 为观察事件）。
- 压缩只保留关键词命中的中间行，普通中间行会省略；模型需要细节时应读取备份文件，插件附带精简 `systemPrompt` 引导这一点。
- `PostToolUse` 由主进程同步等待，纯 Node 规则压缩单条耗时约 40ms，无外部 LLM 调用成本。

## 测试

```bash
node --test test/run-tests.mjs
```
