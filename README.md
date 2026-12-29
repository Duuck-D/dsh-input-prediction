**中文** · [English](./README.en.md)

# 输入预测 · DSH 0.4 Web

写到一半时，**Tab** 把灰字补进草稿，**Esc** 隐藏提示。助手答完后，空输入框上方还会出现最多 3 条后续消息。**点击推荐会立即发送**，请先读完再点。

预测会在你发送消息前把草稿和当前会话的部分正文交给所选模型，可能消耗额度或产生费用。灰字补全和回复后推荐默认都开启，可以在插件页分别关闭。

切换模型时，插件会取消旧预测。即使快速切回原模型，也会忽略迟到的中间状态，避免多发一次推荐请求。

## 安装与更新

支持 DSH Web 0.4 系列，最低版本为 `0.4.0-rc.1`，兼容 `0.4.0-rc.2`。插件沿用 DSH 的 Node.js 和 pnpm，无需构建。

**安装或更新到 v0.2.2**　在运行 DSH Web 的机器上执行以下命令。已安装本仓库旧版时，请沿用原来的 Web profile，保留开关和推荐条数。

```sh
dsh --version
dsh plugin --profile web add github:Duuck-D/dsh-input-prediction#v0.2.2
```

**安装开发版**　要体验最新改动，请使用主分支。

```sh
dsh plugin --profile web add github:Duuck-D/dsh-input-prediction#main
```

如果使用自定义 Web profile，请替换命令中的 `web`。按 DSH 提示重新加载对应实例，刷新页面，打开侧栏 **插件 → 已安装 → 输入预测 → 设置**。也可以搜索包名 `dsh-input-prediction`。

**从上游版升级**　如果已安装 npm 上的上游版 `0.2.0`，在原 Web profile 中选择上面一条 GitHub 安装命令运行，即可切换到本仓库的 `0.2.2`，保留开关和推荐条数。两者的包名都是 `dsh-input-prediction`，只写包名会安装 npm 上的上游版。

**从 GitHub 更新**　重复执行相同的 `#main` 命令可能仍会使用旧提交。请从[提交记录](https://github.com/Duuck-D/dsh-input-prediction/commits/main)复制目标提交的 40 位完整 SHA，把开发版命令中 `#` 后的 `main` 换成这串字符，再执行安装命令。重新加载后可在插件详情页核对版本号。

已有本仓库源码时，也可在源码目录执行以下命令。请保留生成的安装包，方便日后重装。

```sh
npm pack --ignore-scripts
dsh plugin --profile web add ./dsh-input-prediction-0.2.2.tgz
```

卸载时运行 `dsh plugin --profile web remove dsh-input-prediction`，偏好文件会保留。需要重装时，在同一 profile 中再次执行 GitHub 或本地包的安装命令。

## 两种提示怎么用

**灰字补全**　在非空草稿末尾停顿约 320 毫秒。出现灰字后，按 Tab 只插入看得见的文字，仍可编辑或撤销。移动光标、切换会话或改写草稿后，过期提示会消失。输入法组词、选择命令或文件时，Tab 留给原有操作。

![输入「帮我给这个表格」后，按 Tab 补上灰字「增加批量导入功能」](assets/ghost-completion.png)

**回复后推荐**　回答结束且草稿为空时，点候选直接发送，点 × 收起本批。可在设置里选择最多显示 1、2 或 3 条。点击后插件会再次检查会话、草稿和附件，避免误发刚输入的文字。

![回答结束后出现「给个示例文件」「再测一下空文件」「列出改动的文件」三条推荐](assets/reply-chips.png)

**设置**　在插件详情页分别切换两项功能，保存后当前页面立即生效。下图和上面的输入框都来自 DSH 0.4 Web，示例使用本地模拟模型。

![输入预测设置页，灰字补全和回复后推荐均已开启，推荐条数设为 3](assets/settings.png)

### 和 Codex 订阅一起用

使用 [dsh-codex-subscription](https://github.com/WSL043/dsh-codex-subscription) 时，在 **设置 → Codex 订阅 → 模型** 中打开「输入预测（Beta）」，然后切换到该插件提供的 GPT 模型。以下行为已用该插件 3.6.4、3.7.0 两版客户端和模拟服务验证。

- **空草稿**由 Codex 订阅处理。按 Tab 或点击它的建议只会填入草稿，仍需自己发送。本插件暂停回复后推荐，若账号没有预测权限或模型没有返回建议，输入框就保持空白。
- **已经输入文字**时，本插件继续提供灰字续写。接受 Codex 的建议后，先修改草稿才会触发新的续写。
- 关闭订阅插件的预测开关，或切换到其他提供方，本插件就会按照自己的设置提供推荐。即使模型同名，也按当前提供方判断。两边的开关互相独立。

## 模型和隐私

- 默认优先使用当前会话的模型，没有会话选择时使用 DSH 默认模型。模型不支持关闭推理时，插件会选择它支持的最低强度。无需另填密钥。
- 上下文只取当前会话里你输入的文字和助手展示的回答。以 `/` 开头的草稿会跳过补全。插件能识别部分密钥格式，仍可能漏掉敏感信息。处理机密内容前，请关闭两项功能。如果同时使用 Codex 订阅，也请关闭它的预测。
- 只有通过 DSH Web 鉴权的所有者可以调用插件接口。此分支移除了读取会话正文和上报客户端事件的调试接口。诊断日志默认关闭，开启后只记录时间、事件、状态与耗时。
- 开关和推荐条数保存在 `$DSH_HOME/input-prediction.settings.json`，优先于配置里的默认值。多个 profile 共用一个 `DSH_HOME` 时，默认共用这份偏好。

### 自定义模型与上下文

可在 Web profile 的 `cordis.patch.yml` 中按插件 id 覆盖配置。以下示例让补全只使用草稿，不发送对话历史，也会停用依赖历史的回复后推荐。

```yaml
- id: dsh-input-prediction
  config:
    contextMessages: 0
```

如已配置同一 id，请合并到现有的 `config`。更改后重新载入对应 profile。完整默认值见 [cordis.patch.yml](cordis.patch.yml)。

| 想调整的内容 | 配置项 | 默认值 |
| --- | --- | --- |
| 固定预测模型 | 一起填写 `provider` 和 `model` | 均留空，跟随会话 |
| 上下文范围 | `contextMessages`、`contextChars` | 最近 16 条，每条最多 600 字符 |
| 灰字和单条推荐的长度 | `maxSuggestionChars`、`chipMaxChars` | 60、40 个字符 |
| 续写风格 | `styleHint` | 留空。填写的要求也会发给模型 |
| 请求超时 | `requestTimeoutMs` | 20000 毫秒 |
| 偏好文件和日志位置 | `settingsFile`、`debugLog` | 默认偏好文件，关闭日志 |

## 常见问题

**为什么没有灰字？** 先确认会话已选模型、光标在末尾，输入框里没有附件、引用或打开的菜单。插件会跳过过长的草稿（约 4000 个汉字）。模型也可能返回空结果。同一轮相同草稿的结果在内存中缓存 60 秒，请求失败后会暂停重试 15 秒。

**为什么没有推荐？** 确认回答已经结束、没有待发送消息，且 `contextMessages` 大于 0。若使用 Codex 订阅，请检查它的「输入预测（Beta）」开关。

开发者可在仓库运行 `npm test`。安装 DSH、pnpm 和 Chrome 后，运行 `npm ci --ignore-scripts` 和 `npm run test:web` 即可用临时 Web 配置和模拟模型验证。

要同时验证两个版本，请将下方路径替换为各自的 DSH 入口。脚本先核对版本，再依次运行同一套 Web 测试，无需切换全局 DSH。

```sh
npm run test:web:compat -- /path/to/rc1/lib/bin.js /path/to/rc2/lib/bin.js
```

[MIT 许可](./LICENSE) · © 2026 [fishcg](https://github.com/fishcg/dsh-input-prediction)
