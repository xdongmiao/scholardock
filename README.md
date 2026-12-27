# ScholarDock 1.7.2

Windows x64 便携版。左栏管理 Zotero 和本地文献，中间阅读 PDF、摘录和编辑 Markdown，右栏可登录 Gemini、ChatGPT 或 Claude 网页版。

## 1.7.2 更新

- 收录批注会记住点击时的文献。若保存期间切换文献或 AI 会话，尚未发出的 AI 操作会取消。
- 评论、星标和删除按同一条批注的操作顺序保存。刷新文献库时保留正在提交的修改，使用 Zotero 提供的最新原文与位置。
- 关闭窗口会等待阅读进度、批注和笔记写入。遇到写入错误可在修复磁盘或权限问题后重试。
- 若启动时无法解析本地配置、文献绑定、批注或独立文献库，程序会显示文件路径并停止加载。请先复制该文件留存，检查权限或用可靠备份恢复后再启动。不要直接删除原文件。

## 首次启动与升级

1. 把 ZIP 解压到一个新目录，双击 `ScholarDock.exe`。请保留同目录里的资源文件。
2. 应用沿用当前 Windows 用户的 ScholarDock 设置、阅读进度和笔记目录。程序可以移动，账号和设置不会随 ZIP 一起迁移。升级前建议备份笔记和配置。
3. 如果没有自动识别 Zotero，在左上角设置中选择含 `zotero.sqlite` 的数据目录。使用链接附件时还要填写附件根目录。程序读取数据库快照，不写回 Zotero。看到 WAL 警告时，显示的数据可能滞后。
4. 在右栏登录所选服务。ScholarDock 使用 Electron 原生 User-Agent 和 Client Hints，不伪装 Chrome。1.3.1 首次启动会在确认没有 Google 登录 Cookie 时清理旧的被拒登录残留。已有登录会话不会被清理。登录、附件、配额和可用性由服务商决定。使用单位资料、未发表论文或含个人信息的文件前，先确认是否允许上传。使用系统剪贴板的操作会替换原剪贴板内容。

## 阅读与提问

- 从左栏打开论文，或者拖入本地 PDF。可选择页码、缩放，重开时恢复阅读位置。
- 划选文本可引用、解析、精翻或摘录。笔记预览中的页码链接可跳回原文。
- 用“框选截图”或 Alt + 左键拖动选择区域。“截图同步入笔记”会保存 PNG 和页码链接。若保存失败，修复目录权限后可在退出前重试本地写入，无需再次粘贴到网页。
- 点击“投喂整篇 PDF”或将按钮拖到右侧网页。网页可能在粘贴时就开始上传文件。发送前请核对目标会话、附件和文字。若输入框或会话变化导致粘贴中止，请确认页面就绪后再试。
- 自动绑定只记录已识别的对话。绑定失效时可以重试或解除绑定。在 AI 页面复制回答后点“收录剪贴板 AI 回复”，把内容加入本地笔记。

## 共享目录、冲突与恢复

笔记默认在“文档”中的 `ScholarDock-Notes` 文件夹。可以改为 Obsidian 库，建议使用专门的子目录。勾选迁移会复制原目录顶层所有 Markdown 和 `assets`，不删除原件。新目录已有不同内容的同名笔记会保留，旧内容另存为带 `_migrated_` 的副本。切换前关闭其他正在编辑同一文件的应用可减少冲突。

- 保存时若检测到外部修改，原件保留，当前草稿写入同目录的 `*.conflict-*.md`。点击笔记栏的文件夹按钮定位当前副本。副本再次被外部编辑后，继续保存会另建副本。重新打开论文时默认载入主文件，请自行比较合并需要的内容。
- Windows 版使用 [ReplaceFileW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew) 替换笔记全文时，在笔记目录下的 `.scholardock-history` 存放最近 5 份替换前的版本。每个文件有独立子目录，文件名以毫秒时间戳开头。若替换瞬间还检测到并发修改，会额外保留恢复文件，查看应用提示中的路径。备份目录内的 `.pending` 可能是中断时留下的旧版本。目录同步工具也可能同步这些备份。
- 恢复时先关闭相关编辑器，把选中的 `.bak` 或 `.pending` **复制**到其他位置并改成 `.md`，确认内容再合并。历史目录不包含所有追加操作，也不代替独立备份。
- 设置保存前可以取消等待。提交时暂时锁定编辑，避免旧草稿写到新路径。遇到写入错误请先解决权限、磁盘空间或文件头未闭合问题，再确认已保存并退出。

## 预览和本地文件

笔记预览通过 [DOMPurify](https://github.com/cure53/DOMPurify) 仅保留允许的排版元素。主窗口按 [Electron 安全指南](https://www.electronjs.org/docs/latest/tutorial/security) 限制页面导航、新窗口和 IPC 调用来源。点击网页链接会交给系统浏览器，页码链接仍在阅读器内跳转。预览仅显示嵌入的 PNG、JPEG、WebP、GIF 和笔记目录内的相对路径图片。PDF 路径、笔记库根目录及其上级目录可以经本地符号链接或目录联接跨盘访问。程序会先解析真实根目录，再拒绝图片路径和截图保存目录中的任何库内链接或联接。远程图片、绝对图片路径和网络共享不会自动加载。图片名中的百分号可写成 `100%.png` 或 `100%25.png`。大于 20 MiB 的本地图片不加载。PDF 读取、拖放和发送要求本地常规 PDF 文件。截图写入失败后，可修复问题再点重试。重试跟随当前草稿，外部编辑过的冲突副本会保留。

## 源码与验证

在工程根目录使用 Node.js 24 和 npm。Windows PowerShell 默认策略若阻止执行 npm.ps1，可用 `npm.cmd` 执行脚本，例如 `npm.cmd test`。保留 npm 的可选依赖，Windows 文件替换依赖 Koffi 的 x64 原生组件。

```powershell
npm ci
npm start
npm run check
npm run pack:win
npm run verify:win
npm run verify:win -- .\dist\1.7.2\ScholarDock-win32-x64-portable.zip
```

`npm run check` 依次运行 ESLint、TypeScript 的 JavaScript 类型检查、格式检查及测试。`npm run format` 统一格式。打包产物位于 `dist/<版本号>/`，不会覆盖旧版本目录。新版本请在新的目录中解压。

`npm test` 包含隐藏窗口、合成 PDF、临时 SQLite 库和本地模拟网页测试。验证脚本比对源码，使用便携版的运行时加载原生依赖，再用项目的 Electron 和打包资源测试临时 SQLite 数据库、PDF 正文、本地目录联接下的 Markdown 预览与截图、含百分号的图片名、笔记写入和替换前的备份正文。测试不需要真实 AI 账号，所有 AI 回归页面只访问 127.0.0.1 本地模拟服务。实际网页更新可能改变输入框和登录流程。

## 开发入口

- `src/renderer/app.js` 组装阅读器、布局、文献库、AI 面板及设置。笔记会话、草稿版本、状态提示及截图重试位于 `src/renderer/notes/`。
- `src/main/notes/` 负责笔记归属检查、文件映射、按文献排队、冲突副本与文件替换。通过 `StorageService` 调用，避免在 IPC 内直接改写 Markdown。
- `src/main/ai/providers/` 分别维护服务地址、会话标识和消息输入框选择器。页面交互与剪贴板投递位于 `src/main/ai/`，`ai-bridge.js` 管理窗口，`ai/navigation-state.js` 负责识别导航完成、过期请求和会话归属。
- `src/main/settings.js` 统一处理设置提交与代理失败恢复。
- `src/main/zotero-service.js` 负责查询 SQLite 文献库。`zotero/` 中的模块分别处理数据库快照、元数据与本地 API 补充读取。
- `src/main/annotations.js` 管理批注格式与来源合并。渲染进程用 `annotation-store.mjs` 按批注排队，只将成功提交的修改合并到刷新结果中。
- 阅读器在 `src/renderer/reader.mjs` 中协调文献打开与交互。`reading-progress.mjs` 管理进度写入，`reader-navigation.mjs` 维护目录和缩略图，`region-crop.mjs` 处理框选与坐标换算。
- 同一文献的不同 PDF 共享 Markdown 与 AI 会话，阅读进度和高亮位置按附件隔离。涉及异步回调时，在用户点击时记录来源及打开序号，提交前检查目标是否仍然有效。
