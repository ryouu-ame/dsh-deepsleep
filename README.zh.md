# dsh-deepsleep

[English](README.md) | [中文](README.zh.md)

一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件包（bundle）：让长对话“睡一觉”——Agent 先把学到的东西写进紧凑的知识/事件记忆，会话被折叠成摘要，下一轮从摘要继续，而不是拖着完整历史。

插件还会估计会话的“疲劳程度”，把状态显示在会话头部：你可以自己判断什么时候该睡，也可以交给插件自动决定。

> 状态：实验性（0.9.x）。疲劳阈值仍在用真实会话调参，见[已知限制](#已知限制)。

## 它添加了什么

- 插件设置里的 **live 开关**：为当前 profile 启用自动睡眠决策。
- 会话头部的**每会话 `deepsleep` 开关**。
- **`sleep` 按钮**：立即让当前会话睡眠。
- 会话头部的**五项指标**：`fatigue`、`alert`、`stayUp`、`sanity`、`drowsy`。
- **睡眠提示**：会话看起来困了时弹窗询问“现在睡 / 稍后”（稍后 30 分钟内不再问）。
- 睡眠进行中**冻结输入框**。
- **归档联动**：在工作区里归档的会话不再参与睡眠，取消归档后自动恢复参与。

全部逻辑由 Host 插件驱动，插件本身不调用模型。

## 一次睡眠的流程

1. 冻结输入框，等待 Agent 空闲且没有正在进行的 compaction。
2. 以插件身份插入一条用户消息，要求 Agent 把记忆写到 `.deepsleep/<sessionId>/`：
   - `kk/`——知识集：按主题拆分的 `.txt` 文件 + `kk.json` 索引；
   - `nk/`——事件集：每个事件一个 JSON 文件。
3. Agent 最后输出 `[deepsleep memory]` 摘要。插件把这段摘要作为用户消息追加，并带上替换范围，于是长历史在界面上折叠成摘要。
4. 再插入一条插件消息，让 Agent 从摘要和知识文件恢复；随后解除冻结，疲劳计数清零。

失败会记录并重试；插件不会真正删除原始历史事件。

## 指标

| 指标 | 含义 |
| --- | --- |
| `fatigue` | 由净 compaction 比例累积。越高说明这段会话已经被折叠过多次。 |
| `alert` | 每轮 token 增量的漏积分器，空闲时衰减。越高说明 Agent 还在快速获取上下文。 |
| `stayUp` | 本地时间早于 07:00 时增加，让睡眠更容易发生。 |
| `sanity` | 由 fatigue 和 alert 合成的分数。低于边界后开始考虑睡眠；上下文接近满时会强制睡眠。 |
| `drowsy` | `(fatigue + stayUp) / (alert + 1)`。越过边界时弹出睡眠提示。 |

界面上的进度条是归一化后的显示值，原始值保存在插件状态里。

`fatigue` 还会统计 DSH 自己没上报的折叠。当代理改写了请求（有些线路会在转发前压缩提示词）时，插件会把请求时记录的路由与响应里 provider 上报的提示词长度作对比：跌幅至少 1024 tokens、至少占预期压力的 3%，且当时没有原生 compaction 在跑，才记作一次折叠；更小的落差直接忽略，避免分词器和缓存计数抖动把计数器抬上去。

## 归档会话

插件跟随工作区自己的会话归档状态，归档一段对话后不需要再去动每会话开关。

- 归档时 id 从 `activeSessions` 移入 `archivedSessions`，取消归档时移回，因此会话回来时开关已经是打开状态。
- 归档会话不参与睡眠定时器、睡眠提示、睡眠队列和头部指标。
- 它们的 KRD 状态（疲劳等）会保留，恢复后接着之前的状态继续，而不是从零开始。
- 配置写入是串行的，快速「归档 → 取消归档」不会拿第一次变更前的旧数组去套第二次变更。
- 归档与恢复由 `workspace/session-archived`、`workspace/session-unarchiving` 事件驱动；事件漏掉时（例如插件当时被禁用），会在周期性 prune 时与工作区注册表对账，双向修正两个数组。

归档不是回滚：已经睡过的会话仍然是摘要状态，取消归档也不会撤销那次折叠。

## 安装

需要支持 bundle Web 插件（`dsh.client`）和 `conversation.session.header.actions` 插槽的 DSH 版本。

### 从本地目录安装（当前可用）

```bash
git clone https://github.com/<ryouu-ame>/dsh-deepsleep.git
```

1. 打开 DSH → **Plugins** → **Add plugin**。
2. 选择克隆下来的目录（包含 `package.json` 的那一层）。
3. 启用 `dsh-deepsleep` 这一行。
4. 新建会话，头部控件就会出现。

仓库根目录就是包根目录，不要指向子目录。

### 从 npm 安装

尚未发布。以后发布后，同样在 **Add plugin** 里填包名即可。

## 使用

- 打开插件设置里的 **live** 开关，允许自动睡眠；关闭时只能手动点按钮。
- 用会话头部的 `deepsleep` 开关决定单个会话是否参与。
- 点 `sleep` 立即执行一次睡眠流程；完成前会话保持冻结。
- 展开指标框可以看五项原始数值。

## 配置

| 键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `live` | boolean | `false` | 启用自动睡眠定时器。关闭时只允许手动睡眠。 |
| `activeSessions` | string[] | `[]` | 打开了每会话 `deepsleep` 开关的会话 id，由头部开关维护。 |
| `archivedSessions` | string[] | `[]` | 在工作区归档的会话 id，由归档事件维护，不要手动修改。 |

## 数据位置

- **记忆**：`<会话工作目录>/.deepsleep/<sessionId>/kk/` 和 `.../nk/`。
- **插件状态**：`$DSH_HOME/plugin-data/dsh-deepsleep/krd/state.json`。
- **调试日志**：`index.js` 旁边的 `.debug.log`（目前无条件写入）。

遗忘是概率性的：超过 30 天的事件文件可能被删除；`kk.json` 索引超过约 256 个键后会按概率裁剪。索引项被裁掉时对应的 `.txt` 知识文件会保留，之后同名条目仍可读取并续写旧内容。

## 隐私

插件不发起网络请求，也没有遥测；提示词和记忆文件都留在本机。但“睡眠”确实会把可见会话改写成摘要——想逐字保留的会话请留意这一点。归档这类会话会阻止后续睡眠（见[归档会话](#归档会话)），但不会还原已经被折叠掉的历史。

## 已知限制

- 仅支持 Web 客户端（`dsh.client.platform: "web"`）。
- 睡眠要等 Agent 空闲且 compaction 结束；忙碌的会话不会被强行打断。
- 一次睡眠需要额外一轮 Agent 写记忆，再加一轮短恢复。
- 遗忘和疲劳规则都是启发式，边界写死在代码里（`index.js` 里的 `SANITY_BOUNDARY`、`DROWSY_BOUNDARY` 仍标着 TODO）。
- 归档联动依赖工作区注册表及其归档事件；如果所用的 DSH 版本两者都没有，插件会退回旧行为，不再区分归档会话。
- `.debug.log` 会在安装目录里持续增长，需要手动清理。

## 卸载

1. 在 **Plugins** 里禁用 `dsh-deepsleep`，然后移除 bundle。
2. 删除不再需要的 `.deepsleep/` 目录。
3. 删除 `$DSH_HOME/plugin-data/dsh-deepsleep/` 和包目录里的 `.debug.log`。

## 开发

没有构建步骤：`index.js` 和 `client.js` 按原样加载。

```
index.js            Host 插件：睡眠流程、状态、指标、遗忘
client.js           Web 插件：头部控件、指标、弹窗
src/utils.js        状态读写与指标公式
cordis.patch.yml    插入插件行
.data/logic.json    睡眠与恢复用的提示词
icon.svg            插件图标
locale/             Plugin Manager 的显示元数据
```

改完后重新安装 bundle（或重启 DSH），在新会话里验证。

## 许可证

[MIT](LICENSE)
