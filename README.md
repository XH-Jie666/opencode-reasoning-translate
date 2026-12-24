# opencode-reasoning-translate

OpenCode Desktop 侧边栏插件：把当前会话里每段「思考 / reasoning」用 Bing 翻译或 Azure AI Translator 译成目标语言。
原文仍显示在对话中间，侧边栏只放译文，并跟随新出现的思考块自动翻译。

- 侧边面板逐段列出思考，流式输出时防抖翻译，文本更新会自动重译
- 面板可见时才自动翻译（默认最新 30 段），旧的段落可手动翻译，顶部可「全部翻译」
- 每段可折叠，顶部提供「全部折叠 / 全部展开」；折叠状态和译文在当前窗口内保持
- 右侧可拖拽滚动条，拖动滑块或点击轨道快速定位，靠近底部时恢复自动跟随最新内容
- 虚拟列表只渲染可见行，长会话也不卡顿
- 分页读取会话时只保留思考文本，及时释放工具输出等大消息缓存；GUI 只保留最近 6 个会话的状态（切回旧会话时自动重新加载），长会话不会触发 GUI 插件的 64 MiB 内存限制
- 被翻译缓存淘汰的段落不会被自动翻译反复重新请求
- 支持会话撤销（revert）：被撤销的提问和回答对应的译文会一起隐藏，取消撤销后自动恢复
- 翻译在服务端完成（窗口不直接访问 bing.com，无 CORS/CSP 问题），相同文本会命中缓存，不会重复请求；Bing 与 Azure 请求都带超时，任务取消会及时释放并发槽
- 保护 `+` 号（Bing 网页接口会吞掉加号），`1+1` 和 diff 中的加号不会丢失
- 面板关闭后重新打开会恢复自动翻译；滚动定位目标会按当前段数裁剪

## 兼容性

- 目标版本：**OpenCode 2.6.7**（GUI 插件契约 `1.23`）
- 服务端依赖：`@opencode/plugin@2.6.7`
- GUI 部分：OpenCode Desktop 的 Psychoscript 插件（`gui/plugin.toml` + 直接加载的源码），不需要构建

## 安装

推荐用 CLI 安装：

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
        "provider": "bing"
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
- 面板顶部显示「已翻译 x/y」；「全部折叠 / 全部展开」切换所有思考块；「全部翻译」翻译当前加载的全部思考段
- 每段左侧 chevron 收起 / 展开该段译文
- 右侧滚动条可用鼠标拖动，点击轨道可跳转到对应位置
- 设置 → **思考翻译**：目标语言、自动翻译开关、自动翻译最新段数（0 = 全部）

## 配置项

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `target` | `zh-Hans` | 默认目标语言；设置页会覆盖它。语言代码如 `zh-Hans`、`zh-Hant`、`en`、`ja`，也可以传入列表之外的自定义代码。 |
| `provider` | 自动 | `bing` 或 `azure`。不设置（或值无效）时：配置了 `azureKey` 则自动使用 `azure`，否则使用 `bing`；显式写 `bing` 时始终使用 Bing。 |
| `hosts` | `["cn.bing.com", "www.bing.com"]` | Bing 翻译页面主机，按顺序尝试。 |
| `azureKey` | 无 | Azure AI Translator 密钥；设置后未显式指定 `provider` 时会自动选择 Azure。 |
| `azureRegion` | 无 | Azure 资源区域（可选）。 |

Bing 走的是 `bing.com/translator` 网页用的 `ttranslatev3` 接口，不是官方 API：token 会过期（插件自动刷新），
请求过多可能被限流。如果经常失败，配置 Azure key（会自动切换到 Azure）或显式设置 `"provider": "azure"` 更稳。

## 组成

- `src/bing.ts`：翻译后端（Bing 网页接口 / Azure 官方接口、分块、重试、超时与取消、缓存、`+` 保护）
- `src/rpc.ts`：服务端与窗口之间的 RPC 契约（id `reasoning-translate`）
- `src/index.ts`：服务端 part，注册 `reasoning-translate` 插件与 `translate` RPC
- `gui/plugin.toml`：GUI part 清单（`./gui-experimental` 导出指向它，契约 `1.23`）
- `gui/init.js`：GUI window half，注册侧边面板、侧边栏启动项、命令、设置页与自定义滚动条
- `gui/locales/*.json`：界面文案（en / zh / zht）
- `scripts/test-translator.mjs`：翻译后端测试（模拟 Bing 接口，不访问真实网络）

## 开发

```sh
npm run build      # 仅检查 gui/init.js 语法
npm run typecheck  # 服务端 TypeScript 类型检查（tsc --noEmit）
npm test           # 翻译后端测试（模拟 Bing 接口：分块换行、+ 号保护、会话刷新）
```

服务端 part 改动保存后自动重载；GUI 源码直接在 Desktop 内加载，修改后可在 设置 → 扩展 → 插件 点击重新加载（或重启 Desktop）。

## 更新日志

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
