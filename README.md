# omp-ccusage

为 [omp](https://github.com/can1357/oh-my-pi) 打造的 **ccusage 风格 Token / 缓存命中率 / 费用统计** 插件，带圆角边框报表和输入框上方的常驻用量卡片，并支持联动上游模型（upstream model）捕获记录。

零第三方运行时依赖，所有颜色跟随当前 omp 主题（`theme` 令牌），窄终端自动收列/换布局。

## 效果预览

### 输入框上方的常驻用量卡片（`aboveEditor`）

透明背景，无边框底色块；右上角嵌最新上游模型徽标（一致为绿色，不一致为黄色提示）。

```text
╭─ Token 用量 ────────────────────────────────────────────────────────────── 上游 k3.2-flash ─╮
│  会话             ↑ 1.08M      ↓ 213.7k         缓存 96.9%      $22.06                        │
│  今日             ↑ 2.29M      ↓ 309.8k         缓存 96.2%      $22.62                        │
╰─────────────────────────────────────────────────────────────────────────────────────────────╯
```

### `/ccusage` 完整报表

```text
╭─ Token 用量 ────────────────────────────────────────────────────────────── 总览 · 近 30 天 ─╮
│  范围              请求              输入             输出           缓存             费用  │
│  今日               589             2.29M           309.8k          96.2%           $22.62  │
│  昨日               353            903.4k           121.5k          97.5%           $23.11  │
│  近 7 天           1886             9.55M           908.9k          94.6%          $110.43  │
│  近 30 天          4085            69.40M            2.09M          83.5%          $725.39  │
├─ 近 14 天趋势 ─────────────────────────────────────────────────────── 峰值 12-14 · $435.69 ─┤
│  日期            请求          输入        输出       缓存         费用  费用趋势           │
│  2026-12-26       589         2.29M      309.8k      96.2%       $22.62  █░░░░░░░░░░░░░░░░  │
│  2026-12-14       896        39.66M      593.4k      72.1%      $435.69  █████████████████  │
├─ 近 30 天 Top 模型 ─────────────────────────────────────────── 按费用排序 · 总费用 $725.39 ─┤
│  模型                  请求        输入       输出      缓存        费用  占比              │
│  gpt-6.3-astra         2461      61.13M     940.0k     76.3%     $681.64  █████████░   94%  │
│  k3.1-pro               883       3.55M     473.3k     95.4%      $26.49  █░░░░░░░░░    4%  │
╰─ /ccusage today · daily N · model · upstream ────────────────────────────────────────────────╯
```

## 安装

### 方式一：通过 omp 插件管理器安装（推荐）

直接从 GitHub 安装最新版：

```bash
omp plugin install github:YYMichaelChen/omp-ccusage
```

安装指定 Release 版本（如 `v0.1.0`）：

```bash
omp plugin install github:YYMichaelChen/omp-ccusage#v0.1.0
```

安装后在 omp 会话中执行 `/reload`（或重新打开会话）即可生效。
以后升级执行 `omp plugin upgrade omp-ccusage`。

### 方式二：手动放到用户扩展目录

把仓库里的 `index.ts` 复制到：

```text
~/.omp/agent/extensions/ccusage-meter/index.ts
```

Windows 对应路径：`%USERPROFILE%\.omp\agent\extensions\ccusage-meter\index.ts`。
在会话中执行 `/reload` 生效。

> 二选一即可：如果已经通过方式一安装为插件，就不要再往 `~/.omp/agent/extensions/` 复制一份，避免重复注册命令。

### 本地源码开发 / 联动本地仓库

仓库源码默认放在 `E:\Github\omp-ccusage`（或其他本地目录）。如果你在本机用源码目录作为 live 扩展来源，可以直接把源码复制/同步到 `~/.omp/agent/extensions/ccusage-meter/`，或者使用本地链接安装：

```bash
omp plugin link <本地仓库路径>
```

## 命令用法

| 命令 | 说明 |
| --- | --- |
| `/ccusage` | 默认总览卡片：今日/昨日/近 7 天/近 30 天 + 近 14 天费用趋势 + Top 10 模型 + 上游模型汇总 |
| `/ccusage today` | 今日报表：按模型、按 5 小时时段分布 |
| `/ccusage daily N` | 最近 N 天明细（默认 30 天，最大 365 天） |
| `/ccusage model` | 近 30 天模型费用与缓存命中率明细 |
| `/ccusage upstream [N]` | 上游模型捕获专页：一致率、映射分布、最近 N 条记录（默认 15，最大 200）；缩写 `/ccusage up` |
| `/ccusage widget above` | 在输入框上方显示常驻用量卡片（默认） |
| `/ccusage widget below` | 把常驻用量卡片移到输入框下方 |
| `/ccusage widget off` | 隐藏常驻用量卡片 |

卡片全部在本地执行，**不消耗 LLM 调用、不消耗 Token**。

## 统计口径

- **输入**：非缓存输入 tokens（`usage.input`）。
- **缓存命中率**：`cacheRead / (input + cacheRead + cacheWrite)`。命中率 `>= 90%` 显示绿色，`< 70%` 显示黄色提示。
- **费用**：API 等效费用（读取会话中记录的 `usage.cost`），非订阅账单实扣金额。
- **数据来源**：会话行只统计当前分支；今日及历史报表合并所有项目的会话日志（默认 `~/.omp/agent/sessions/<项目>/*.jsonl`）与当前分支尚未写入的记录。按 `responseId` 或同一会话文件内的条目 ID 去重，不按时间或 Token 数推测重复。
- **缺少费用**：仍计入请求和 Token。费用全部未知时显示 `—`，部分未知时以 `≥` 标注已知小计。费用排序、占比和峰值仅按已知金额计算。

## 上游模型（upstream）联动说明

上游模型捕获（`upstream-model` 区块、`/ccusage upstream` 和卡片右上角的「上游」徽标）读取会话 `.jsonl` 中 `customType: "upstream-model"` 的记录，并按 `responseId` 关联对应请求的 Token 与费用。

- 记录来自独立的 `upstream-model` 扩展写入（它会拦截 `openai-codex`、`kimi-code`、`yapi-*` 等 provider 的流响应，从 SSE 帧中提取上游实际返回的 `model` 字段）。
- **没有安装该扩展也可以正常使用本插件**：找不到捕获记录时，上游区块和右上角徽标会自动隐藏，不影响 Token、缓存和费用报表。

## License

MIT © YYMichaelChen
