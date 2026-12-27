# 开发指南

## 兼容范围与验证

当前构建只支持 Zotero 11（`strict_min_version: 11.0`、`strict_max_version: 11.*`）。修改宿主接缝时，按 [Zotero 11 开发者指南](https://www.zotero.org/support/dev/zotero_11_for_developers)核对接口，并在隔离的 Zotero 配置中操作受影响的工作流。文库界面包括多个窗口和各自的文库标签；没有文库标签的窗口仍可打开阅读器或笔记。

需要 Node.js 24 和 npm。插件与 VitePress 文档站使用同一个仓库根目录，命令统一定义在根 `package.json`。先在该目录安装锁定依赖，再运行任一构建：

```bash
npm ci --ignore-scripts
npm ci --prefix packages/reader-ui
```

根目录依赖只用上游的提取源码，不需要 `onnxruntime-node` 安装脚本额外下载 Linux CUDA 二进制。

如果 npm 12 报 `EALLOWGIT` 或 `EALLOWREMOTE`，在同一根目录改用 `npm ci --allow-git=all --allow-remote=all --ignore-scripts`。这只为本次安装启用锁定的 Git 和远程归档依赖，不修改全局 npm 策略。

两种 XPI 构建入口都会调用 `npm run verify`。除格式、架构边界、类型、Vitest 和打包检查外，CI 还核对历史缺陷对应的测试是否实际通过，并运行交互负载。修改相关行为时，查阅[缺陷清单、不变量和实机复测步骤](https://github.com/zhongyangchuwu/Zotero-Neo/blob/main/evidence/engineering/README.md)。`npm run bench` 用于本机对照，`npm run --silent architecture -- --graph` 输出依赖图。

固定 PDF 的来源清单和历次核验记录见[解析质量评测](internal/QUALITY_EVALUATION.md)。其中旧解析器、云端、缓存及捕获命令是历史证据，不能据此推断当前实现或工具仍可运行。评测分别记录解析正确率和实际任务成功率；处理完成不能代替这两项结果。

## 构建

在仓库根目录运行：

```bash
./tools/build.sh
```

Windows 可使用：

```powershell
powershell -ExecutionPolicy Bypass -File tools\build.ps1
```

以上脚本产出同一个 `zotero-neo.xpi`。只打包并检查成员可运行 `npm run build:xpi`，从 `build/zotero-neo.xpi` 安装。无需下载模型即可构建。

在 Linux/Xvfb 下运行 `npm run test:zotero:trail` 可验证跳转轨迹、分屏、跨标签回收与卸载。需设置 `ZOTERO_NEO_ZOTERO_EXE`、`WORKBENCH_VAULT`，先由 `npm run test:zotero` 生成两篇样本的 `*.gecko.json`，或用 `WORKBENCH_TRAIL_INDEXES` 指定已有的同版索引目录。脚本为两组测试分别创建临时配置，输出 `build/ui-audit-jump-trail/index.html`。

### 获取开发构建

在 [main 分支的 GitHub Actions 构建记录](https://github.com/zhongyangchuwu/Zotero-Neo/actions/workflows/build.yml?query=branch%3Amain)中选择成功的运行，从 **Artifacts** 下载 `zotero-neo-linux`，解压得到 `zotero-neo.xpi`。下载通常需要登录 GitHub，旧构建附件可能过期；产物名称不限制系统。日常安装请用[正式发布包](GETTING_STARTED.md#获取-xpi-安装包)。

### 更新内置教程

只改 `assets/tutor/` 下的 `paper.typ` 和插图。用 Typst 0.15.1（`9dfd3a08`）及系统字体 Source Serif 4、Source Sans 3、IBM Plex Mono、Noto Sans CJK SC 运行 `npm run tutor:build`。将源码、`assets/tutor/manifest.json` 和 `assets/package/content/tutor.pdf` 一起提交。`npm run tutor:check` 仅用 Node.js 核对源文件和 PDF 的 SHA-256；`verify` 和 XPI 构建也会检查，不需要安装 Typst。

### 独立提取 PDF 图表

图表识别和命令行提取器在 [pdf-figures 独立仓库](https://github.com/zhongyangchuwu/pdf-figures)维护。需要脱离 Zotero 从 PDF 提取图表时，按该仓库的 README 构建和运行。

两档模式均复用 Zotero 自带的 PDF.js。快速模式只借文本和绘制几何；精准模式从固定归档 `vendor/pdf-figures/engine-browser.zip` 选取引擎和 ORT 的静态脚本。从压缩包校验源码成员，不打包另一套 PDF.js、ONNX 权重或 ORT WASM 二进制。

### 升级 pdf-figures

从已合入并发布标签的上游源码构建、核验 ZIP 后，在 Neo 根目录运行一次 `npm run engine:replace -- <engine-browser.zip> <ZIP 的 SHA-256>`。命令按 ZIP 中的引擎版本解析远端 `v<版本>` 标签，以完整提交 SHA 更新 `package.json` 和 `package-lock.json`，同时更新 ZIP 和 `src/core/paper-engine-release.json`。npm 12 若限制远程依赖，在 `npm` 与 `run` 之间加 `--allow-remote=all --allow-git=all`。

`npm run engine:check` 离线核对提交、npm 包版本与完整性、已安装的检测器版本、ZIP 及成员哈希。npm 包版本（当前 `0.1.0`）不是引擎版本（`4.3.0`）。若模型或 WASM 改变，按核验后的上游数据同步 `src/core/paper-model-assets.json`，再复验模型安装和真实索引。

直接导入 `@zotero-neo/pdf-figures/source/*` 的生产文件（相对 `src/`）：

- `document-analysis/native.ts`、`document-analysis/table-rules.ts`、`platform/paper-quick.ts`、`reader/local-layout.ts`、`toolkit/pdf-source.ts`
- `modules/reader-navigation/`：`caption-targets.ts`、`navigation.ts`、`outline-presentation.ts`
- `modules/reader-selection/`：`body-selection.ts`、`body-text.ts`、`paragraph-mapping.ts`、`structured-text.ts`
- `toolkit/reader/`：`annotation-targets.ts`、`links.ts`

评测工具 `tools/capture-document-quality.mjs` 也直接导入上游源码。

### 发布小版本

1. 同步 `manifest.json`、`package.json` 和 `package-lock.json` 的版本，在 `CHANGELOG.md` 写对应版本说明。扩展 ID 不变，只声明实际支持的 Zotero 版本。
2. 合并前通过 PR CI，并用确切的 `zotero-neo.xpi` 在隔离配置测试安装和升级。以 SHA-256 确认 CI 包和验收包相同。合并不会自动发版。
3. 发版时由维护者在已核验的 `main` 提交上推送 `v<版本>` 标签。`.github/workflows/release.yml` 构建并回验各通道资产和校验和后才更新清单。同版本的不同字节会被拒绝；不要移动已发布标签或覆盖其资产。

`X.Y.Z-beta.N` 和 `X.Y.Z-rc.N` 只更新 `updates-beta.json`。`X.Y.Z` 同时生成两种包：`updates.json` 指向正式包，`updates-beta.json` 指向同版本的 `-beta-channel.xpi`。后者包内的 `update_url` 仍指向 Beta 清单，用户升级后不会退出 Beta。两个清单都由仓库 `main` 的 raw 路径托管，不需要 Pages。

本地运行 `node tools/dry-run-release.mjs build/channel-check`，目标目录须不存在。分别检查 `1.1.0-beta.3` 和 `1.1.0` 的归档、更新地址与清单；不创建标签，不上传资产。

工作流的发布 job 需要仓库允许 GitHub Actions 写 Releases 和 `main` 上的更新清单。如果分支保护禁止机器人写入，先为发布身份开通相应权限；发布成功但清单未成功时，先修复权限再重跑该标签的工作流，不重打标签。远端在线升级应使用另一个保留旧版的隔离配置复验。

### 托管固定模型资产

用户点击「下载并安装」后，插件默认从 GitHub 下载一个固定版本的 `.bin` 模型包并校验。模型包包含 ONNX 权重和 ORT WASM，也可用于离线导入。用 `v4.3.0` 对应的已验证 ONNX 权重生成发布附件：

```bash
npm run model:pack -- /path/to/model.onnx build/zotero-neo-model-4.3.0.bin
sha256sum build/zotero-neo-model-4.3.0.bin
```

脚本只拼接固定权重与归档内的 ORT WASM，拒绝不匹配的输入。包大小为 `32527728` 字节，SHA-256 为 `663a2d3cf9b037416c7d35fe9124e282e7592119e49f1243b8a776ee5bfcaad7`。将 `zotero-neo-model-4.3.0.bin` 上传到独立的公开 [model-v4.3.0 Release](https://github.com/zhongyangchuwu/Zotero-Neo/releases/tag/model-v4.3.0)。这个标签不以 `v` 开头，不触发插件发版；插件小版本无须重复上传模型。镜像必须提供相同字节，可在 Zotero Neo 设置里填写完整模型包地址或镜像前缀。

### 文档站

仓库根目录也是 VitePress 文档站根目录，配置位于 `.vitepress/config.ts`，静态构建输出到 `.vitepress/dist/`。七篇日常用户文档位于 `docs/` 根目录；[内部归档](internal/README.md)不进用户侧边栏或搜索。GitHub 的 `README.md` 与站点首页 `index.md` 各有一处入口。中文文档规范见[文档编写规范](internal/DOCUMENTATION_AUTHORING.md)。

安装上述共享依赖后，在根目录运行：

```bash
npm run docs:dev
npm run docs:build
npm run docs:preview
```

编辑时使用 `docs:dev`。`docs:preview` 提供最近一次静态构建；重新构建后要重启预览服务，避免缓存的文件信息继续指向旧 HTML 或资源名。在 GitHub Pages 的 base 路径 `/Zotero-Neo/` 下检查构建结果。

`docs:build` 检查实际生成的页面。公开页面指向的本地文件、图片、视频、字幕和 HTML 锚点必须存在。检查不联网，也不检查内部历史归档向外引用的旧地址。工程证据只随仓库保存，不加入站内搜索。

仓库管理员需要将 Pages 构建来源设为 GitHub Actions。PR 只构建和检查站点，不发布；部署仅允许 `main`。文档站输出独立于 XPI 和插件运行时。

### Zotero 原生 React 界面

设置中心和 Picker 在实际 Zotero 窗口中使用静态打包的共享 React 界面。`src/platform/native-ui.ts` 按精确 Window／Document 管理运行时和视图，跨 compartment 只传递克隆的数据模型和显式命令；业务控制器继续负责输入、提交及异步工作。界面关闭时先卸载 React，再释放宿主节点。

按下文使用隔离配置在 Zotero 中验证受影响的设置、Picker 和 Reader 工作流，包括焦点、重开与释放。真实界面截图及历史设计图见[仓库 UI 评审资料](https://github.com/zhongyangchuwu/Zotero-Neo/tree/main/assets/ui-review)。

### 本地 Zotero GUI 迭代

使用专用 Zotero 开发 profile，并将其数据目录与个人文献库分开。开发工具只选择 profile，不会自动隔离数据目录。

#### Linux

可以直接使用未注册到 `profiles.ini` 的独立 profile。例如，先创建一次性测试目录：

```bash
mkdir -p /tmp/zotero-neo-dev/profile /tmp/zotero-neo-dev/data
```

在 `/tmp/zotero-neo-dev/profile/user.js` 中显式隔离数据目录，并跳过会触及个人文字处理器配置的插件安装：

```js
user_pref('extensions.zotero.dataDir', '/tmp/zotero-neo-dev/data');
user_pref('extensions.zotero.useDataDir', true);
user_pref('extensions.zoteroWinWordIntegration.skipInstallation', true);
user_pref('extensions.zoteroOpenOfficeIntegration.skipInstallation', true);
user_pref('extensions.zoteroMacWordIntegration.skipInstallation', true);
```

指定实际安装目录中的 `zotero` 启动程序，完成一次配置：

```bash
ZOTERO_NEO_ZOTERO_EXE=/path/to/Zotero_linux-x86_64/zotero \
  npm run dev:setup -- --profile /tmp/zotero-neo-dev/profile
```

可执行文件路径会写入本地配置，后续命令无需重复设置环境变量。`/tmp` 只适合一次性测试；长期开发时，把 profile、data 及上述路径一起换到自己的持久目录。

#### WSL 与 Windows Zotero

关闭该开发 profile 的 Zotero 后，只需配置一次：

```bash
npm run dev:setup -- --profile /mnt/c/Users/YOU/AppData/Roaming/Zotero/Zotero/Profiles/DEV.default
```

工具会把 WSL 的 `/mnt/<drive>/...` 转为 Windows 路径；Linux 原生 Zotero 则直接使用本地路径。

#### 启动、重载与检查

setup 开启本地远程调试，将 profile 和 Zotero 可执行文件路径记录到被 Git 忽略的 `.zotero-neo-dev.json`，并将 `build/addon/` 镜像到 profile 下的 `zotero-neo-rdp`。配置完成后，先关闭仍使用该 profile 的 Zotero，再启动开发实例：

```bash
npm run dev:start
```

该命令启动配置的 profile，并从解包镜像安装临时扩展。不要同时在这个 profile 中安装同 ID 的 Neo XPI；重复安装可能使 Main/Reader 处理器竞争，并显示旧版 Command Palette。

保持开发实例运行，使用以下命令迭代：

```bash
npm run dev
npm run dev:status
```

`dev` 重建并重载临时扩展；`dev:status` 报告 profile、RDP 连接、镜像和启动日志位置。卸载 Neo 不会清除 `extensions.zotero-neo.*` 偏好或条目标签、持久化 marks 等 Zotero 数据，因此重装不等于干净偏好测试。原生验证只创建并清理明确归本次测试所有的数据，不修改个人条目。

## 品牌与资源

- `assets/branding/` 保存 README 和文档站使用的品牌原图。
- `assets/package/` 是 XPI 的静态骨架，包含运行时图标和偏好页；包内路径保持 `icons/*` 和 `content/*`。VitePress 不发布此目录。
- `assets/docs/media/` 保存文档站的截图、视频和字幕，发布路径为 `/media/`。只有这里的媒体会作为站点公共文件发布。
- `assets/ui-review/screenshots/` 保存实机评审截图、历史基线与设计稿；索引和采集记录见 `assets/ui-review/README.md`。它们不发布到文档站，也不进入 XPI。


### 静态 React bundle

`vendor/react/` 固定 `react@19.3.1`、`react-dom@19.3.1` 和 `scheduler@0.28.0`，完整闭包记录在对应的 lockfile 和 provenance 文件中。共享 React bundle 供设置中心、Picker 等界面使用。

XPI 收录项目 `LICENSE`、`licenses/fuzzysort-LICENSE`，以及 React 的 `NOTICE` 和 provenance。可执行依赖静态进入生成的 bundle，不在运行时安装或下载，也不以原始 vendor 包作为单独的 XPI 成员。`tools/check-package.mjs` 核对成员及第三方发行声明。

### Neo 设置的 JSON 格式

操作见[导出和恢复配置](SETTINGS_GUIDE.md#导出和恢复配置)。明文 v1 文件的 `format` 是 `zotero-neo-settings`，设置位于 `sections` 的 `zotero-neo` 区段。仅显式白名单允许读写；`set` 设置指定值，`reset` 清除用户覆盖值，缺席的键保持不变。导入时先完整校验 Neo 区段，再在用户确认后写入；部分失败会保留已应用项。其他插件和 Zotero 原生偏好不进入写入计划。

## 运行时架构

交互模型与当前功能所有权见[架构](internal/ARCHITECTURE.md)。Neo 使用严格 TypeScript，通过打包生成 Gecko Bootstrap 运行时；内部 Toolkit 不新增运行时依赖。

`src/toolkit/main/private-types.ts` 和 `src/toolkit/reader/private-types.ts` 将宿主结构类型限制在 Toolkit 内。`src/toolkit/index.ts` 汇总 Main/Reader 入口；Main 包含 Note-pane 能力，无单独 Note Toolkit。功能代码使用这些能力入口，原生结构类型和私有实现留在 Toolkit 内。没有等价公开 API 时，保留契约后必需的私有能力。

`npm run lint` 直接运行 ESLint，检查宿主全局对象、私有属性、分层导入和类型绕过；四类规则均无存量豁免。反向分层导入也检查 `import type`。共享契约应放在底层，功能策略由上层通过参数或具名端口提供。

Core 保留日志与偏好存储契约，由 Platform 提供 Zotero 实现。Main、Reader 和功能模块通过现有 Platform 或 Toolkit 能力查询宿主状态、执行原生交互，不直接访问宿主全局对象。

Zotero 管理 Items、视图、标签页、Notes 和 Reader 状态。功能负责目标选择、基数、确认与反馈；Toolkit 负责宿主查找、原生协议、DOM 接缝、跨 compartment 载荷和资源退休。公开 API 能保留行为时优先使用；必要的私有依赖即使经过包装，仍属于私有能力。公开条目 API 和 `src/platform/zotero-items.ts` 可以直接使用，无需逐个套一对一包装。

按位置定位的标题和图表跳转显式采用原生 `behavior: 'instant'`：宿主 `navigate()` 的 Promise 不等待相邻页平滑滚动完成，不能据此认为已到达目标。连续 `j/k` 滚动仍沿用原有平滑滚动策略。

跳转历史按主窗口隔离。普通导航只在获得相应的落点证据后写入历史；Back/Forward 等待已接纳的跳转完成，只移动历史游标；Reader 原生硬跳转只上报落点，不再次执行。Reader 快照读取失败表示该位置不可用，Main 的状态提示失败不改变已提交的遍历结果。

### 本地规则内核

本地规则内核由 `@zotero-neo/pdf-figures` 提供，输入未旋转 PDF 用户坐标中的页面文字与绘图几何，返回纯数据区域；不读取 Zotero、DOM、偏好或磁盘。题注识别、正文阻隔、组件连接、图表关联和段落构建使用固定默认规则，不按论文或题号特判。Reader 不读取高级 JSON 规则偏好。

`src/reader/local-layout.ts` 按 ReaderSession 管理页面和图表结果。首次图表导航筛查全文文字，仅对题注候选页读取绘图指令并执行本地规则；打开侧栏不启动扫描，图表路径不调用 Zotero 全文 SDT。正文选择在空闲时自动准备当前可见的 1–2 页；Reading Mode 复用已加载视图能明确映射到 PDF 的可见文本块，不启动全文解析。页面缓存有界，图表目标在会话内复用，Reader 关闭或插件停用时释放；不写入附件目录。来源或视图退休时，异步结果不能应用到后继视图。

历史本地规则回放和图表质量数据见 [pdf-figures benchmark](https://github.com/zhongyangchuwu/pdf-figures/tree/main/benchmark)，旧工具链和缓存身份不是当前运行时契约。

### 模块基座与启动配置

每个 MainWindow 或 ReaderSession 有自己的模块宿主。`src/core/module-host.ts` 在调用工厂前占用模块 ID，工厂只接收自己的作用域。工厂返回后，已登记的 `(BindingContext, ActionId)` 才能执行。激活失败会释放已取得的资源，保留原错误，不撤销重入期间挂载的后继实例。退出时先停用全部回调，再逐个释放资源。

模块需要反复打开选择器时，用 `scope.latest()` 管理一次只允许一个的请求。打开被拒绝（返回 `null`）时原请求仍有效；取消或替换后，旧请求不能再确认，也不能关闭新面板。

`src/core/actions.ts` 按上下文声明命令组。按键设置里的动作顺序、执行类型和模块归属都从这些声明取得。`src/core/module-catalog.ts` 汇总模块支持的宿主；只有实际挂载到目标实例的贡献才可执行。独立 Reader 的标识符录入可交给打开它的主窗口，其他文库命令不能借用该窗口。

MainWindow 组合标签、扩展、分类、工作集、Library、Notes 和 Workspace。ReaderSession 组合导航、选择、批注、hints、独立 Library citekey 贡献及 Workspace 分屏/焦点。各模块仅接收具名端口；Operations 与 Toolkit 保持各自负责方。

`src/core/module-runtime.ts` 根据可选模块请求应用增强；`reader-hints` 和 `extensions` 默认开启。`src/platform/module-startup.ts` 在 Zotero 应用对象上保留请求的 JSON 快照，因此 Neo 热重载不会应用新请求，完全退出并重启 Zotero 后才会应用。旧启动快照缺少可选字段时，已应用值按关闭处理；旧核心键 `extensions.zotero-neo.modules.<core>.enabled=false` 不会关闭核心功能。

实机核对模块配置时使用专用 profile 和自有数据，确认可选功能请求保存、Neo 热重载与 Zotero 完全退出／重启的差异。恢复默认后两个可选模块均开启；关闭两者后核心模块仍须可用。恢复模块默认值不改变行为偏好。完整说明见[模块设置](SETTINGS_GUIDE.md#开关可选功能)。

结构不可用的绑定在 matcher/count/前缀、Guide 和 Palette 前过滤，不能改写保存的用户绑定或全局删除同名动作。Navigation 的 marks/侧栏获取必须在激活事务内，Base 启动失败释放未完成 session；失败实例不由定时重扫循环重建。模块清理错误通过显式 `CleanupFailure` 收集，不登记到会吞异常的通用清理层。

工作集拥有 SelectionStore、Visual 范围及 Selection Panel。Main Surface 继续初始化和取消原生 Cursor/多目标，持有共享行渲染，并向模块注入刷新、主题和现有 Reveal 导航端口。目标解析与 Library Trash 接收明确 Selection 端口；来源为空或退休后沿用当前目标。共享导航通过局部界面端口捕获原面板，避免读取已退休的 Selection 或 session 的 Selection Panel 状态。

Library 按 Main session 拥有 Local Find 查询/界面及最近回收批次。可见行查找保留原生 View；条目选择器显式注入 Library 候选，范围与个人库回退保持原义。Main 保留目标策略、焦点和唯一历史；历史通过 `MainViewOperations` 使用原生查询/标签过滤能力，Workspace 和工作集 Reveal 独立于 Library 动作。Reader citekey 仍可直接处理当前 Reader 条目。

共享 Picker 使用实际 Main session 的当前性端口；关闭先退休并清空运行时引用，再逐项释放资源。清理重入、异常或晚到的获取只能处理本次界面，不能关闭替换 Picker 或恢复旧焦点。Local Find 的主题句柄归单次界面，长期模块作用域不累计保留已关闭 DOM。

Notes 按窗口拥有候选和选择后的打开编排，通过共享导航沿用现有历史栈。Main 和 Reader 可调用笔记选择器；笔记输入、输入法、粘贴和撤销由 Zotero 原生编辑器处理。主栏及 Reader 侧栏笔记保留 Ctrl/⌘+Click 链接跳转，方向焦点仍可切换可用窗格。

主窗口和阅读器通过 `GuidedInput` 共用前缀、计数、退格和超时处理。指引按当前模式和有效绑定列出下一键，不限于 Space。纯前缀留出 5 秒阅读时间；Tutor 只要还有可选提示就不倒计时。Escape 取消整条输入，退格保留未删去的计数，不触发缩短后匹配的命令。短按键同时也是长命令的前缀时，只有发起视图、模式和短命令绑定仍有效才能超时执行。主窗口还会核对当时的焦点、光标与选区，避免把动作发给另一条目。

Reader 导航拥有页面/滚动/缩放/搜索、语义与批注位置遍历、marks、按需 captions、原生侧栏增强及平滑滚动状态，登记 Normal 与四个侧栏上下文的实际处理器。Surface 保留输入和精确视图、CurrentTarget、共享导航历史与 Toolkit 导航宿主；Workspace 复用该宿主处理分屏与方向焦点。marks 保存完成后重查发起交互，不能覆盖新的输入或界面状态；销毁视图时先清空 RAF/完成回调的所有权，再尝试原生取消，即使取消失败也不保留旧视图或阻塞下一次滚动。

Reader 选择拥有 DOM 范围、文本 motions、Flash 输入/标签、复制/搜索及动作面板；Surface 仍保留模式、输入仲裁、精确视图和共享滚动。交互同时捕获 ReaderView 与 Document，新的动作/原生选择接纳前先退休替换视图；旧输入、可用性判断和晚到结果不能操作后继界面。临时样式、anchor、主题与监听均随所属交互释放，具体边界见[架构](internal/ARCHITECTURE.md#reader)。

Reader 批注模块拥有创建、删除、改色、过滤和复制。评论动作只把可写目标交给 Zotero 原生评论框。正常输入、保存和 Escape 都由宿主处理。若页面销毁时首笔保存仍在途，Toolkit 在宿主事务中只接手既有批注已接纳的评论；目标、权限或评论已变则不覆盖。Tutor 不接入此通道。用两个独立空库分别运行 `tools/verify-reading.mjs PORT PROFILE DATA PDF escape` 和 `direct`，核对 `busy: true` 及关页后的数据库全文。

若高亮已创建却没进入评论框，可在另一份空库用 `node tools/verify-reading.mjs PORT PROFILE DATA PDF escape --echo` 重放迟到的选区通知。脚本先核对原 Range 和两端位置未变，不重新选择、不延迟关页。超时记录保留失败前的测量；`deactivatedAt` 表示检测到了失去前台的时刻，未到 `busy` 检查的样本不能用来判断持久化。

批注改动需用专用 profile 的自有附件验证 Select 高亮、下划线、添加评论、Normal 改色/过滤/删除确认，以及 Normal `i` / `Enter`、Select `za` / `i` 和选区面板添加评论能聚焦原生输入并保存；还需核对只读批注、蓝色下划线链接和普通文字点击。

Workspace 按 MainWindow 拥有标签页来源、确认与 Reader/Note 的 Show in Library，ReaderSession 拥有分屏切换和方向焦点。基座保留唯一历史、原生标签页重扫、精确视图发现以及通用面板焦点；笔记普通文字输入由原生编辑器处理。实机需确认标签页选择、关闭后的历史重开、主次分屏实际焦点及 Palette 路由；按键只有实际完成方向焦点移动才消费。Picker 应等待输入框实际聚焦后再发送 Enter；验证独立 Main 行选择时从 `itemsView.getSelectedItems(true)` 回读，`ZoteroPane.getSelectedItems(true)` 在 Reader 活跃时可能投影 Reader 条目，不能据此认定底层行选择相同。

### 宿主能力 Toolkit

| 能力 | Toolkit 负责方 | 边界与原因 |
| --- | --- | --- |
| Main 条目、标签页、Note 上下文与过滤 | `src/toolkit/main/host.ts` | `Space fc` 取 `getSelectedCollections()` 返回的首个分类，只有面板没有此接口时才读取原生树。空列表表示未选分类，不能再从树或分离的光标推断。Zotero 11 的单数方法仍存在，但调用会抛错。 |
| Main tree 焦点、ScopeSet 与行 Cursor | `src/toolkit/main/tree.ts`、`host.ts` | 保留原生 Scope 选择与仅焦点的条目行操作；generation 令牌隔离替换或尚未稳定的行视图回调。 |
| 分类身份、条目搜索与 Scope 选择 | `src/toolkit/main/collections.ts` | 提供稳定分类 ID、路径与库可写性；先限制原生搜索 ID 数量再加载候选。Enter、分类跳转与历史恢复共用同一条确认路径，等待 `onCollectionSelected()` 和条目视图加载后，核对原生选择、渲染范围和视图身份。 |
| 分类事务回调屏障 | `src/toolkit/main/collection-transactions.ts` | 只在进入的事务体内捕获回调，按实际所属 ID 分发一次。观察 Zotero 在 SQL 提交后更新的 `_commitCount`，在共享回调执行前区分 SQL 回滚与提交后回调失败。仅恢复自有临时 registrar/counter descriptor，保留外部替换，不清空共享队列，也不安装宿主常驻 patch。 |
| Main 渲染行装饰 | `src/toolkit/main/rendered-items.ts` | 管理行标记与观察者；安装失败时先退休回调，再释放资源，保留原错误。 |
| 已安装扩展与偏好 | `src/toolkit/main/plugins.ts` | 将 Mozilla AddonManager 和 Zotero 偏好注册表投影为元数据/能力；扩展管理策略仍属于 Plugin Manager。 |
| Reader 注册、清单与身份 | `src/toolkit/reader/host.ts` | Reader 身份就是原生句柄；只有权威原生清单才能据此退休缺失 session。 |
| Reader 按键转发 | `src/toolkit/reader/input-bridge.ts` | 包装私有 `PdfView._onKeyDown` 与 `_textAnnotationFocused`。Zotero 会在普通 DOM 传播之外转发 PDF 按键；ReaderSession 决定消费策略，原生评论输入仍由宿主处理。 |
| PDF 视图监听与发现 | `src/toolkit/reader/view-lifecycle.ts` | 管理主/次 PDF 视图的附着与释放；注册绑定 ReaderView、Window 与 Document，复用 Window 不复活旧监听，部分获取失败仍释放先前句柄。 |
| Reader 原生导航、搜索、缩放、分屏与焦点 | `src/toolkit/reader/navigation.ts` | 在当前原生视图执行操作，并将载荷克隆进其 realm。`prepareReaderSelectionSearch()` 返回精确 pane/原生 Find 状态的一次写入能力，不覆盖后续输入或重开的 Find；语义与历史仍由业务负责。 |
| 跳转捕获、重开与完成桥接 | `src/toolkit/reader/jump-host.ts`、`history-bridge.ts` | 在宿主边界保留视图/历史身份与完成来源；共享历史策略属于 `src/navigation/`。 |
| PDF 文本与选择几何 | `src/toolkit/reader/text-source.ts`、`selection-geometry.ts` | 读取文本层和 viewport 几何；不完整几何拒绝保存，不生成部分批注。 |
| 可见标识符文本与几何 | `src/toolkit/reader/identifier-text.ts` | 将可见 PDF.js 文本读成保留来源的同行片段，将文本范围映射成 viewport 矩形；不猜跨行拼接，不使用 OCR。 |
| PDF 链接 overlay 与原生委托 | `src/toolkit/reader/links.ts` | 读取 Zotero overlay 映射，并委托捕获的原生视图激活链接。 |
| Reader 目标 frame 可见性 | `src/toolkit/reader/visibility.ts` | 批注、标识符与原生链接共享窗口关闭及包含 frame 的可见性检查；Reading Mode 下隐藏的 PDF 不能成为操作目标。 |
| 原生 Reader 侧栏 | `src/toolkit/reader/sidebar.ts` | 为 Zotero 管理的 pane/行提供可逆展示与监听机制；绑定和目标策略在 `src/modules/reader-navigation/native-sidebar.ts`，Surface 独立使用 Toolkit 判断原生侧栏输入目标。 |
| 批注选择、过滤与 popup | `src/toolkit/reader/annotations.ts` | 适配 Reader 私有操作；条目写入继续使用公开 Zotero API。 |
| 可见批注模型与几何 | `src/toolkit/reader/annotation-targets.ts` | 只接纳当前过滤视图中、具有支持锚点且与 viewport 相交的原生批注；隐藏、已过滤、屏外及不支持的目标不进入候选。 |
| marks 几何与旧存储 | `src/toolkit/reader/marks.ts` | 提供宿主存储/几何；父条目或附件的存储策略由 `ReaderMarks` 决定。 |

全篇引文与书目快照由 Zotero Refs 提供。`tools/capture-document-quality.mjs` 的原生评测通过 [Host v1](ECOSYSTEM_SPEC.md) 获取 `refs.document@1`，按附件所在库和 key 读取快照并核对 PDF 字节身份。图表导航不请求全文 SDT。

分类工作流由 `src/modules/collections/` 拥有。Main/Reader 在发起 Surface 提供自己的目标解析器；模块固定来源、库与条目身份，并负责确认、草稿和工作流权限，不直接读取 Main session。`src/operations/collections.ts`、`item-collections.ts` 接收明确条目和分类 ID，在写入前重新验证身份、库与可编辑性。模块内的 Picker provider 只提供同库候选和直接成员覆盖率，不选择操作目标或写入数据。组合根提供精确交互代次与释放句柄；原生对话框返回后也必须重查当前性。

Neo 分类写入共享 Toolkit 接纳屏障，直到自有回调及 Operations 的回滚恢复完成。重载策略仍由 Operations 决定；前一操作恢复缓存成员/分类状态期间，后一 Neo 分类写入不能开始。SQL 已提交时不运行回滚恢复。外部原生回调失败而自有提交回调完成时，返回真实保存回执并通过共享 logger 记录原错误；自有提交回调失败仍是可见拒绝，不能卸载已提交对象或在后续事务重放旧回调。

分类条目 provider 每次查询最多通过 Toolkit 的原生标题/作者/年份搜索取得 100 个顶层条目。Toolkit 只加载这些有界候选的 creators、item data 和 memberships。只有 Enter 确认后才调用 `loadAllData()` 完整加载该条目，满足原生 Main 渲染对子条目数据的要求；该路径不枚举 `Items.getAll()`。

Reader 目标发现与交互由以下功能负责，上述 Toolkit 提供宿主数据和几何：

| 负责方 | 职责 |
| --- | --- |
| `src/identifiers/` | 纯 DOI、arXiv 和 HTTP(S) 识别，保留原始偏移。 |
| `src/modules/reader-hints/identifier-targets.ts` | 合并文本识别与原生链接，区分复制内容和跟随目的地。按批注分组显示摘录和评论，省略空字段，不与标识符去重。 |
| `src/modules/reader-hints/target-hints.ts` | 同一个视图负责提示、按键、布局和目的地标记。确认时核对窗口、文档和 PDF 视图；旧文档的按键不能选中新提示。 |
| `src/modules/reader-hints/link-hints.ts` | 把捕获的目的地交给原生导航，保留历史语义。失效后的回执不能改变新视图。 |

Reader 复用 Zotero 的 DOI/arXiv 匹配与清理规则，另外识别 HTTP(S)。扫描只检查当前视图可见的同行片段，保留每次出现的位置和 arXiv `vN` 版本，不猜跨行拼接或使用 OCR。批注目标遵守 Zotero 可见性和过滤状态，并要求支持的当前视图几何。摘录里的 DOI 仍是独立复制意图。裸 DOI/arXiv 跟随时构造解析 URL；HTTP(S) 字面量保留原始路径、查询、fragment 与大小写。

原生 Reader 按页、按矩形转换批注几何，并将载荷克隆进所属 realm。跨屏外片段的总包围盒不代表存在可见锚点。确认前重新验证原生模型身份、字段/过滤/视图快照；有界布局无法放下不重叠标签时，退休该交互，不提供被遮挡但仍能选择的目标。

绑定 schema 20 将 Select 的 `h/l/j/k` 默认映射到独立的词元动作，`H/L` 提供字符级退路。旧字符与行动作的 ID 和自定义绑定语义保留；显式取消 `h/l` 时，也取消尚未自定义的 `H/L` 退路，不重新启用已取消的动作。迁移写入失败不前进 schema，可安全重试。此前的 `copyIdentifier` / `followIdentifier` 仍在解析前迁移为 `copyTarget` / `followLink`，旧 ID 不作为运行时别名。

词元动作按需读取精确 PDF 视图已存在的文本层，复用 Flash 的来源映射与视觉 span 边界；不持有常驻全文索引。DOM Selection 的半开端点投影为锚词与活动词，跨锚点时改变端点所用边缘并保留锚词，接管的原生半词锚点保持精确。视觉行移动只考察可选的词元端点，保留吸附前的水平偏好；活动词元轮廓随选择样式、视图和模块清理，不改变原生批注几何安全校验。

Bootstrap chrome 与 Zotero content 之间传递对象时，必须克隆到接收窗口。`src/platform/cross-compartment.ts` 统一处理 `Components.utils.cloneInto`、wrapper 身份及 dead-wrapper；PDF 视图句柄保留原生身份，不在每个事件中分配包装器。

异步宿主工作在应用结果前检查捕获的 Reader/session/view 身份和 generation。退出先退休回调，再移除监听器；只在 wrapper 仍自有时恢复被 patch 的方法，并防护已销毁 Gecko wrapper。活宿主上的失败必须可观测。

标签过滤读取当前渲染 Scope 的完整行结果，包括原生多行选择，不扩大到全库。分类动作目标与确认见[交互模型](internal/INTERACTION_MODEL.md#动作目标契约)。

## 诊断

Bootstrap 将诊断写入 profile 下的 `zotero-neo-startup.log`，并通过 `Zotero.debug()` 报告运行时消息。`npm run dev:status` 显示日志路径。

## Reader 选择 API

新插件从 [Neo 生态协议 v1](ECOSYSTEM_SPEC.md) 的 `host.reader` 注册选择动作、侧栏和链接命中规则。下列兼容 API 与它共用同一实例。

`Zotero.Neo.reader.getSelection()` 返回当前 `ReaderSelectionContext` 或 `null`；`Zotero.Neo.reader.registerSelectionAction(action)` 注册扩展动作并返回 disposer。API 由 `src/addon.ts` 公开、`src/core/contracts.ts` 定义类型；`src/modules/reader-selection/` 负责选择上下文和动作运行时，`registry.ts` 的定义随应用存活，关闭一个 Reader 后仍保留。disposer 只删除自己的注册，同 ID 的后继注册受保护；选择模块退休后，旧上下文和回调均不可用。集成方继续使用原接口，Reader session 和 PDF.js 私有对象留在内部。

## 原生阅读视图与本地布局

`src/toolkit/reader/presentation.ts` 解析当前显示视图：分屏各自使用实际可见呈现。`ReaderViewLifecycle` 按精确 Window / Document 附着和释放监听器及来源映射租约；Reading Mode 沿用 Normal／Select 及既有绑定上下文。

`src/toolkit/reader/text-source.ts` 返回实际 Text 节点，词元、Flash、选择范围和视觉行移动共用业务实现。重排文本的视觉行来自 Range 客户矩形，段落来自原生 HTML 结构；`selection-geometry.ts` 将重排选区交给原生 SDT 映射，保留 Zotero 的 sortIndex、pageLabel 和 PDF 几何。图像裁图区不被冒充为可选文字。

图表跳转由 `reader-navigation` 消费会话本地布局。首次 `[f` / `]f`、`[t` / `]t` 或显式图表目标请求读取全文文字，宽筛题注候选页，仅对候选页读取绘图指令并调用固定默认的本地规则。没有题注的图不会成为目标；这是候选定位，不是完整图表识别。原生大纲独立于图表准备。正文选择的可见页处理是另一条自动空闲路径，不启动图表全文扫描。

`src/toolkit/pdf-source.ts` 使用 Zotero 自带 PDF.js 和其 `reader/pdf/web/wasm/` 解码资源；`pdf-figure-geometry.ts` 将路径、图像与字体度量经 CTM 转为未旋转 PDF 用户坐标，并处理绘制裁剪与 Form／Group。页面与图表结果只保存在当前 Reader 会话内，关闭会话或停用插件时释放，不写附件目录缓存。异步工作必须复查 PDF 来源、精确视图和作用域，不能向替换视图发布结果。

正文选择自动在空闲时准备当前可见的 1–2 个 PDF 页面，逐页结果只保存在会话内存，不写 sidecar。PDF 正文拖选的过滤结果用于原生复制和选区浮层；按住 `Alt`、从非正文区域开始，或页面尚未准备好时，首个手势保留原生行为。停用插件、关闭或切换视图时恢复对应的原生呈现。Reading Mode 不拦截鼠标手势：过滤仅用于 Neo Select，完整的可见原生文本块须经当前视图同步、明确地映射到单个源 PDF 页面，且本地几何确认应排除，才会被过滤；不完整、有歧义或跨页的映射保留可选。句段扩展在 Reading Mode 使用原生 DOM 段落，不触发 SDT 冷读取；PDF 视图优先使用已有内存页面结果，无可靠映射时回退到原生段落或词元，异步准备后重新检查选区端点和精确视图。

不再提供文档准备、解析对照、图表筛选、对象摘录、章节笔记或章节内查找；MinerU／OXR 后端、附件目录解析缓存、规则纠错及相关配置均已移除。Neo 不对既有 Zotero 笔记、标签或缓存做迁移写入。
