# opencode-reasoning-translate

OpenCode Desktop 侧边栏插件：把当前会话里每段「思考 / reasoning」用 Bing 翻译或 Azure AI Translator 译成目标语言。
默认原文仍显示在对话中间，侧边栏只放译文，并跟随新出现的思考块自动翻译；也可以在设置中开启「替换原文」，直接把主对话里的思考原文替换成译文。

- **替换原文（可选，0.3.0 新增）**：开启后服务端在模型响应进入 OpenCode 前按完整 Markdown 段落翻译 `reasoning_content` / `reasoning` 并替换主对话里的思考原文；只影响新消息，已有历史不变，翻译失败自动回退原文；Markdown 代码块与行内代码原样保留
- 侧边面板逐段列出思考，流式输出时防抖翻译，文本更新会自动重译
- 按用户消息分组：每条用户消息的思考归为一组（组头显示轮次、提问摘要和块数），跨多条 assistant 消息 / 工具调用循环的思考都归在同一组；没有思考的用户消息不产生空组
- 每个组头左侧的小箭头折叠 / 展开整组，右侧有「翻译各块」与「折叠各块 / 展开各块」按钮：前者翻译该组内尚未翻译或失败的块（已完成的不重复请求），后者折叠 / 展开组内所有思考块；顶部「全部折叠 / 全部展开」只折叠 / 展开每个分组，不改变各块自己的折叠状态；折叠状态和译文在当前窗口内保持
- 每段有「翻译这段」/「重试」按钮；已翻译好的块有「重新翻译」按钮，点击后立即重新请求翻译并替换旧译文，同时绕过服务端翻译缓存（RPC `translate` 的 `fresh: true`）真正重新请求一次
- 面板可见时才自动翻译（默认最新 30 段），旧的段落可手动翻译，顶部可「全部翻译」
- 右侧可拖拽滚动条，拖动滑块或点击轨道快速定位，靠近底部时恢复自动跟随最新内容
- 虚拟列表只渲染可见行，长会话也不卡顿
- 分页读取会话时只保留思考文本与用户消息锚点（id、时间、单行摘要），及时释放工具输出等大消息缓存；GUI 只保留最近 6 个会话的状态（切回旧会话时自动重新加载），长会话不会触发 GUI 插件的 64 MiB 内存限制
- 新提问通过 `session.inbox.delivered` 与新回合的思考事件增量同步用户消息，回答开始流式输出时新分组就已就位，不必等待整轮结束后的完整刷新
- 被翻译缓存淘汰的段落不会被自动翻译反复重新请求
- 支持会话撤销（revert）：被撤销的提问和回答对应的译文会一起隐藏，取消撤销后自动恢复
- 翻译在服务端完成（窗口不直接访问 bing.com，无 CORS/CSP 问题），相同文本会命中缓存，不会重复请求；点「重新翻译」时传入 `fresh: true` 跳过服务端缓存并覆盖旧结果；Bing 与 Azure 请求都带超时，任务取消会及时释放并发槽
- 保护 `+` 号（Bing 网页接口会吞掉加号），`1+1` 和 diff 中的加号不会丢失
- 面板关闭后重新打开会恢复自动翻译；滚动定位目标会按当前段数裁剪

## 兼容性

- 目标版本：**OpenCode 2.7.0**（GUI 插件契约 `1.23`）
- 服务端依赖：`@opencode/plugin@2.7.0`
- GUI 部分：OpenCode Desktop 的 Psychoscript 插件（`gui/plugin.toml` + 直接加载的源码），不需要构建

## 安装

通过 CLI 安装：

```sh
opencode plugin add opencode-reasoning-translate
```

或者在全局 `opencode.json(c)` 的 `plugins` 里注册包名：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "opencode-reasoning-translate"
  ]
}
```

需要传配置项时用对象形式：

```jsonc
{
  "plugins": [
    {
      "package": "opencode-reasoning-translate",
      "options": {
        "target": "zh-Hans",
        "provider": "bing",
        "replace": false
      }
    }
  ]
}
```

配置保存后 OpenCode 会自动检测并安装该 npm 包，无需手动重启。GUI 插件首次加载时会请求启用并声明 `server-rpc` 权限（用于调用本插件的服务端翻译接口）；在 **设置 → 扩展 → 插件** 中可以查看状态、关闭 GUI 或重新加载。

### 从源码安装（开发 / 调试）

若需要修改代码，可克隆仓库到本地插件目录（Windows 路径用正斜杠）：

```powershell
git clone https://github.com/XH-Jie666/opencode-reasoning-translate.git "$env:USERPROFILE\.config\opencode\plugins\opencode-reasoning-translate"
cd "$env:USERPROFILE\.config\opencode\plugins\opencode-reasoning-translate"
npm install
```

`~/.config/opencode/plugins/` 下的插件目录会被自动发现；也可以把本地路径写进配置：

```jsonc
{
  "plugins": [
    "C:/Users/<你>/.config/opencode/plugins/opencode-reasoning-translate"
  ]
}
```

传配置项时把 `package` 写成上面的本地路径即可。

## 使用

- 侧边栏 `+` → **思考翻译**，或按 `Mod+Alt+Shift+T`（Windows / Linux 上为 `Ctrl+Alt+Shift+T`，macOS 上为 `Cmd+Alt+Shift+T`），可在 设置 → 快捷键 修改；避开 OpenCode 内置终端的 `Ctrl+Alt+T`
- 面板顶部显示「已翻译 x/y」；「全部折叠 / 全部展开」折叠 / 展开**所有分组**（不改变组内各块自己的折叠状态）；「全部翻译」翻译当前加载的全部思考段
- 思考按用户消息分组：组头左侧 chevron 收起 / 展开整组，组头右侧「翻译各块」翻译本组内尚未翻译或失败的思考块（全部完成后按钮置灰），旁边按钮折叠 / 展开该组内的所有思考块；每段左侧 chevron 仍单独收起 / 展开该段译文
- 已翻译的块右侧有「重新翻译」按钮，重新请求翻译并替换原译文（失败时显示错误与「重试」）；翻译中的块显示加载状态，等待并发槽的任务也显示为翻译中
- 右侧滚动条可用鼠标拖动，点击轨道可跳转到对应位置
- 设置 → **思考翻译**：目标语言、自动翻译开关、**替换原文**开关、自动翻译最新段数（0 = 全部）

### 替换原文的说明

开启「替换原文」后，插件会在服务端 `http.response` 阶段重写模型返回的 SSE 流：

- 目前只处理 **OpenAI 兼容 Chat Completions 流式格式**（`choices[].delta.reasoning_content` 或 `reasoning`）。Anthropic、OpenAI Responses 等其他协议保持原样，侧边栏翻译仍可用
- 只影响开启后**新产生**的消息；已经保存的历史消息不会改变
- 采用**段落级缓冲**：思考文本先按完整 Markdown 段落（空行边界，代码围栏内除外）缓冲，只有拿到完整段落（或思考块结束）时才整段翻译并写回；不会按字符数硬切句子，也不会切开代码块或行内代码。思考会在每个段落完成后分段出现，而不是逐字流式出现；没有空行的超长段落会等到思考块结束时一次性出现。翻译请求超时（10 秒）、结果为空或失败时自动退回对应段落的原文，不中断回答
- 若服务商在携带 reasoning 的同一块里同时发送 `content`、`finish_reason` 或 `usage`，这些部分会原样保留并在译文后补发，不会丢字或让流缺少结束标记
- Markdown 围栏代码块（`` ``` `` / `~~~`）和行内代码（`` `...` ``）原样保留、不送入翻译器；围栏内的空行不会被当作段落边界，未闭合围栏的剩余内容也按代码保留，避免代码、注释、文件标识符和围栏被改写
- 中英混合的思考按句处理：目标为简体中文时，中文句子（即使夹带英文代码标识符、文件名或技术词）保持原样，只有其他语言的句子送去翻译；英文句子即使夹带较长中文引用也会正常翻译；如果 Bing 把中文为主的句子反向译成英文，会丢弃该结果并保留该句原文，避免整段变成英文
- 译文会被 OpenCode 当作该条消息的 reasoning 保存；同一模型继续对话或工具调用循环时，回传给模型的也是译文
- 同时开着侧边栏自动翻译时，侧边栏仍会拿主对话里的 reasoning 文本调用 `translate` RPC，但不会再真正翻译一遍：替换原文时生成的译文会记入服务端有界缓存（每个服务进程最多 2000 条），命中后直接返回原文；文本本身已是目标文字（简体中文、日文、韩文）时也会直接跳过，不调用 Bing / Azure。缓存不持久化：服务重启后，旧消息如果目标是英文 / 法语 / 繁体中文等无法只凭文字判断的语言，侧边栏首次打开可能再调用一次翻译（结果不变）
- OpenCode 为每个工作区位置加载独立的插件实例：设置会持久化到共享存储，`http.response` hook 每次请求前刷新设置，因此在任意窗口切换「替换原文」后，其他已打开的位置也会生效

## 配置项

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `target` | `zh-Hans` | 默认目标语言；设置页会覆盖它。语言代码如 `zh-Hans`、`zh-Hant`、`en`、`ja`，也可以传入列表之外的自定义代码。 |
| `replace` | `false` | 0.3.0 新增。是否替换主对话里的思考原文（仅新消息，仅 OpenAI 兼容流式思考）；设置页的「替换原文」开关会覆盖它并同步到服务端。 |
| `provider` | 自动 | `bing` 或 `azure`。不设置（或值无效）时：配置了 `azureKey` 则自动使用 `azure`，否则使用 `bing`；显式写 `bing` 时始终使用 Bing。 |
| `hosts` | `["cn.bing.com", "www.bing.com"]` | Bing 翻译页面主机，按顺序尝试。 |
| `azureKey` | 无 | Azure AI Translator 密钥；设置后未显式指定 `provider` 时会自动选择 Azure。 |
| `azureRegion` | 无 | Azure 资源区域（可选）。 |

Bing 走的是 `bing.com/translator` 网页用的 `ttranslatev3` 接口，不是官方 API：token 会过期（插件自动刷新），
请求过多可能被限流。如果经常失败，配置 Azure key（会自动切换到 Azure）或显式设置 `"provider": "azure"` 更稳。

## 组成

- `src/bing.ts`：翻译后端（Bing 网页接口 / Azure 官方接口、分块、重试、超时与取消、缓存、`+` 保护）
- `src/stream.ts`：OpenAI 兼容 SSE 流重写（识别 `reasoning_content` / `reasoning`，段落级缓冲，Markdown 代码块/行内代码保护，混合语言按句处理，失败回退原文，译文缓存）
- `src/rpc.ts`：服务端与窗口之间的 RPC 契约（id `reasoning-translate`，`translate`（可选 `fresh` 跳过服务端缓存）与 `configure`）
- `src/index.ts`：服务端 part，注册 `reasoning-translate` 插件、`http.response` 流替换与 RPC
- `gui/plugin.toml`：GUI part 清单（`./gui-experimental` 导出指向它，契约 `1.23`）
- `gui/init.js`：GUI window half，注册侧边面板、侧边栏启动项、命令、设置页与自定义滚动条；分组、折叠与用户消息增量同步也在这里
- `gui/locales/*.json`：界面文案（en / zh / zht）
- `scripts/test-translator.mjs`：翻译后端测试（模拟 Bing 接口，不访问真实网络；含 `fresh` 绕过并替换缓存）
- `scripts/test-stream.mjs`：SSE 流替换测试（翻译、透传、回退、段落级缓冲、目标语言判断、Markdown 代码块与行内代码保护、混合语言按句处理、混合 chunk 保留与译文缓存）
- `scripts/test-gui.mjs`：GUI 离线测试（模拟 OpenCode 窗口 API，覆盖按用户消息分组、组/块/全局折叠、组与块的翻译 / 重新翻译 / 重试、分页加载、实时新提问入组与摘要截断）

## 开发

```sh
npm run build      # 仅检查 gui/init.js 语法
npm run typecheck  # 服务端 TypeScript 类型检查（tsc --noEmit）
npm test           # 翻译后端、流替换与 GUI 测试（全部离线，不访问真实网络或模型）
```

服务端 part 改动保存后自动重载；GUI 源码直接在 Desktop 内加载，修改后可在 设置 → 扩展 → 插件 点击重新加载（或重启 Desktop）。

## 更新日志

### 0.3.0

- 侧边栏按用户消息分组思考块：每条用户消息一组（组头显示「第 N 轮」、提问单行摘要与块数），该轮跨多条 assistant 消息与工具调用步骤的思考都归入同一组；没有思考的用户消息不会产生空组，第一条用户消息之前的思考归入「会话开头」组
- 每个组头左侧的小箭头折叠 / 展开整个组，右侧「翻译各块」按钮翻译该组内尚未翻译或失败的块（全部完成后置灰），旁边的按钮折叠 / 展开该组内所有思考块；顶部全局按钮改为只折叠 / 展开每个分组，不再改动各块自己的折叠状态；折叠状态在当前窗口内保持，组折叠后再展开不会丢失块的折叠状态
- 已翻译的块新增「重新翻译」按钮：立即重新请求翻译并替换旧译文（失败显示错误，可点「重试」）；重新翻译任务的 RPC 传入 `fresh: true` 跳过服务端翻译缓存，避免拿到旧结果（已是目标语言的文本仍直接返回原文）
- 翻译队列中等待并发槽的块显示为翻译中，不再显示可点击的「翻译这段」；组头按钮在全部块翻译完成后自动置灰，不会重复请求已完成的块
- 用户消息锚点与思考分段交替分页读取（`type=user`，每页 3 条，只保留 id、创建时间与最多 80 字的单行摘要，并按 (创建时间, id) 排序，处理后立即释放宿主缓存）；新提问通过 `session.inbox.delivered` 与新回合首个思考事件增量同步最新用户消息，流式回答开始时新分组即就位
- 服务端 `translate` RPC 新增可选输入 `fresh`，`Translator.translate` 支持第 4 个参数跳过并刷新内存缓存
- 新增 `scripts/test-gui.mjs`，以模拟的 OpenCode 窗口 API 离线测试分组、组/块/全局折叠、组翻译、重新翻译、失败重试、分页加载、同毫秒消息归属与实时新提问入组
- 新增设置项「替换原文」与服务端配置项 `replace`：开启后通过 `ctx.session.hook("http.response")` 重写 OpenAI 兼容 SSE 流里的 `reasoning_content` / `reasoning`，使主对话和之后保存的历史消息直接显示译文；仅对新消息生效，不影响已保存历史
- 「替换原文」采用**段落级缓冲**：只在完整 Markdown 段落边界（空行，代码围栏内除外）或思考块结束时整段翻译，保留原文空白与换行；不再按 300 字符/句内硬切，也不会在代码块或行内代码中间切开
- Markdown 围栏代码块（`` ``` `` / `~~~`，含内部空行和未闭合围栏）与行内代码原样保留，不送入翻译器
- 中英混合按句处理：中文为主、夹带多个英文术语的句子保持原样；英文句子即使夹带较长中文引用也会正常翻译；当 Bing 将中文为主的句子反向译成纯英文时丢弃结果并回退该句原文
- 翻译超时（10 秒）、空结果或失败时，仅对应段落退回原文，不中断回答；与 `reasoning` 同块发送的 `content`、`finish_reason`、`usage` 等载荷会原样保留，SSE 注释 / 心跳不会打断缓冲
- 支持通过 RPC `configure` 同步并持久化设置；多个工作区位置的插件实例通过共享存储刷新设置；GUI 快速连续切换设置时，同步请求完成后会补发最新的偏好
- 与侧边栏协同：同时开启「替换原文」与侧边栏自动翻译时，`translate` RPC 遇到已是目标语言的文本或命中替换生成的译文缓存会直接返回原文，不再重复调用翻译服务
- GUI 设置页、设置搜索项与中文 / 英文 / 繁体文案加入「替换原文」开关
- 适配 OpenCode **2.7.0**：服务端依赖升级到 `@opencode/plugin@2.7.0`
- 新增 `scripts/test-stream.mjs`，覆盖段落级缓冲、Markdown / 行内代码保护、混合语言分流、反向翻译回退与译文缓存；`npm test` 同时运行翻译后端、流替换与 GUI 测试

### 0.2.0

- 快捷键改为 `Mod+Alt+Shift+T`，避免与 OpenCode 内置终端新建的 `Ctrl+Alt+T` 冲突
- 适配 OpenCode **2.6.7**：服务端依赖升级到 `@opencode/plugin@2.6.7`，GUI 插件契约升级到 `1.23`
- 修复仅配置 `azureKey` 时仍使用 Bing 的问题：未显式指定 `provider` 时按 `azureKey` 自动选择 Azure，显式 `provider: "bing"` 仍优先
- 修复切换会话后自动翻译可能失效或串用的问题：自动翻译键与防抖定时器归属于当前可见面板（`autoOwner`），切换会话时重新建立；关闭面板只释放自己持有的键
- 翻译后端：修复长单行被分块后译文被插入多余换行的问题，按原文的换行与空行精确拼接各块，单行硬切分不再加入换行；升级缓存版本使旧结果失效
- 翻译后端：修复并发信号量竞态，等待队列支持取消，分块之间检查 `AbortSignal`，页面与翻译请求增加超时（10 秒 / 20 秒），刷新 Bing 会话请求去重；Azure 不再替换 `+`
- 翻译后端：并发请求失败时不再各自强制刷新 Bing 会话，若已有其他请求刷新过会话则直接复用
- 面板：关闭后重新打开会恢复自动翻译；滚动定位目标按当前段数裁剪并在关闭时清理；折叠状态变化正确触发重新布局，展开/折叠思考块时滚动条保持稳定，不再因估算高度而跳动
- 时间显示：每段的时间改用应用自己的 `I18n.Date(ms, "time")` 按本地时区和界面语言格式化，与主界面一致；实时消息优先使用 reasoning part 的创建时间
- 内存与缓存：GUI 只保留最近 6 个会话的思考状态，切回旧会话时自动重新加载；被翻译缓存淘汰的段落不会被自动翻译反复请求，淘汰记录同时受条数与字符数限制
- 设置页目标语言下拉框会包含当前自定义语言代码
- GUI：没有思考内容的 assistant 消息不再保留在会话状态中，进一步降低 64 MiB 堆占用
- GUI：加载失败时不再遗留挂起的 `reloadQueued` 标记，如有排队刷新会延迟重试；按下滑块本身时不再触发列表跳动
- 工程：补齐 `tsconfig.json`、离线测试脚本 `scripts/test-translator.mjs`，`npm run build` / `npm run typecheck` / `npm test` 均可直接运行

### 0.1.1

- 修复长会话打开面板时触发 `Execution exceeded its memory limit of 67108864 bytes` 的问题：
  - 会话消息改为每页 5 条的小分页加载，仅请求 assistant 消息，并在渲染线程外拆分列表项；
  - 只保留思考内容，不再保存工具输出（如 base64 图片）等完整消息，并释放已处理分页的宿主缓存；
  - `session.message.content.updated` 不再保存完整消息内容；
  - 翻译缓存增加总字符数上限；
  - 会话忙碌时合并刷新，避免流式输出期间反复重载完整历史。

### 0.1.0

- 首个版本：侧边栏逐段翻译思考内容，支持流式防抖、自动翻译、折叠、虚拟列表、自定义滚动条与 revert 过滤。

## License

MIT
