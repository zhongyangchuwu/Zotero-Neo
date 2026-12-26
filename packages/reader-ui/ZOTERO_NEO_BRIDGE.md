# 在 Zotero 11 的 Neo 插件中挂载图表工作台

在仓库根目录运行 `npm run build:xpi:full`。从 Zotero 11 的「工具 → 插件 → 齿轮 → 从文件安装插件」选择 `build/zotero-neo-full.xpi`。打开 PDF 附件，点右上角 **Index figures**。图表会逐页进入目录和 **Gallery**；切回 **Reader** 可边读边看已识别图表的引用。其他附件排队等待。点击 **Cancel** 或关闭对应标签会停止检测，不保存半成品。

旧索引可继续使用，点 **Upgrade index** 可按需升级。**Figures → Re-index figures** 会强制重新检测。新索引整篇成功后才替换旧索引，人工修改单独保留。文档内容改变会得到新的 `docHash`，不会套用其他版本的改框。

也可以直接右键文献或 PDF 附件，选择「Neo：批量索引图表」，或右键集合，选择「Neo：索引当前集合论文图表」。在窗口底部确认开始。默认跳过内容摘要和引擎版本都匹配的有效索引。勾选「强制重新索引」不会清除人工改框。可暂停、继续、跳过当前或取消全部；每篇完成后即可在图表库查看，失败的附件列在进度条下方。

## 本地模型

- 完整版默认读取 `../pdf-figures/build/v4/vision/model.onnx` 打包，也可以指定 `WORKBENCH_MODEL`。固定 DocLayout-YOLO Q8 的 SHA-256 为 `6c25a56caf796a074e26def15eea9018686836155fd9e15e5e0950e9c08a4cac`。
- `npm run build:xpi` 生成不含权重的 `build/zotero-neo.xpi`。在「设置 → Zotero Neo」导入本地权重，或选择文件原地使用。插件先使用指定路径，其次检查配置目录的 `zotero-neo/paper-workbench/model.onnx`，最后使用内置权重。指定的文件丢失或校验失败时请重新选择；重置只删除导入副本并清除路径，不删除外部原件。
- 读取或推理失败时，修正配置后点 **Retry**，或点 **Use native detector**，根据可提取的文字和版面在本机查找图表。两种方式都不需要服务器，也不调用 BYOK。

鼠标停在正文引用上看预览，单击钉图，Ctrl / Cmd 加单击跳到原图。在 **Gallery** 里按 `J`、`K` 选择图表，空格打开或关闭详情，`P` 钉图，`G` 定位，`/` 搜索。按 `E` 编辑当前图表的位置，拖动控制点后等待 **Saved locally**。**Undo item** 撤回当前项的修改，**Reset all edits** 恢复原始检测结果。焦点回到正文或输入框后，这些工作台快捷键不再生效。

## 附件与存储

插件以 PDF 的 SHA-256 小写十六进制摘要作为 `docHash`，文件位于 Zotero 配置目录的 `zotero-neo/paper-workbench/<docHash>/`，不在附件目录里。

| 文件 | 内容 |
| --- | --- |
| `index.<docHash>.json` | 保留 `schemaVersion: "1.0"`、引擎原始 `engineVersion`（当前为 `"4.3.0"`）和检测结果。页码从 1 开始，框为未旋转 CropBox 左上角起算的点 `[left,top,right,bottom]`，已计入 `UserUnit`。 |
| `overrides.<docHash>.json` | 按图表 ID 保存的人工修改历史，不覆盖检测结果。 |
| `vlm-cache.<docHash>.json` | 精读结果和用量按端点、模型和请求内容缓存。公式转写按文档、公式 ID、页码和裁图框缓存，改框后需重新确认识别。 |

原生降级与旧版 V1 保留从 0 开始的物理页和 PDF 坐标 `[left,bottom,right,top]`。也可读取 v3/v3.1 数组或 `items`、`figures`、`records` 封装，首次读取时补齐引用。改框使用原生 PDF 坐标，按稳定图表 ID 关联。导出单页回归用例时，**Export regression fixture** 默认询问位置；在配置编辑器中把字符串首选项 `extensions.zotero-neo.paper-workbench.exportDirectory` 设为已存在的目录，即可直接保存到该目录。

## BYOK

在 **BYOK** 中选 OpenAI 或 Gemini，设置 Base URL 和模型。保存时在 Zotero 的独立密码窗口中输入密钥。密钥保存在 Zotero 登录管理器中，不进入 PDF 窗口；更改服务端点时须重新输入。只使用 HTTPS 或本机回环 HTTP。请求由 Zotero 主窗口发送，不转发到重定向地址。确认前可核对裁图、目的地址、请求大小、输入 token 估算及输出上限；填写单价后可看费用估算。阅读器裁图长边不超过 1600 像素，图表库公式裁图长边不超过 2048 像素，编码后不超过 2 MiB。关闭识别对话框会中止请求。

v4.3.0 在本地识别公式，不需要额外权重。可在目录、回廊、图表库和矩阵筛选公式，在正文 `式 (4)` 或 `Eq. (2)` 等引用处悬浮预览。点「识别为 LaTeX」并确认发送后，只上传公式裁图和转写指令。命中缓存时可直接复制行内或独立公式。导出笔记时保留高清图和已有的 LaTeX 代码；点图片的 **Go to Page** 回到原文，不新增 PDF 批注。

精修会发送整页而非单张图。查看前后对照，必要时切换坐标解释；只有 **Apply corrections** 会改动本地框。`npm run smoke:byok` 默认离线。仅在确认可能产生费用后设置 `WORKBENCH_BYOK_API_KEY` 并执行 `npm run smoke:byok -- --live`，发送一张空白小图；可选 `WORKBENCH_BYOK_PROVIDER`、`WORKBENCH_BYOK_BASE_URL`、`WORKBENCH_BYOK_MODEL`。

## 宿主边界

`ReaderViewLifecycle` 管理原生视图。正文、可见页面的引用层、矢量裁图和改框都复用 Zotero 已打开的 PDF。单篇索引和批量索引共用队列。批量任务串行复用一个 ONNX 会话，每篇完成后释放该篇的 PDF 和画布。关闭视图不会销毁 Zotero 的文档。插件包不包含独立 Web 阅读器或开发服务器。

## 本地验证

用 `ZOTERO_NEO_ZOTERO_EXE=/path/to/zotero npm run test:zotero` 在图形桌面或 Xvfb 下安装完整版，运行两次 Zotero 11。测试使用全新配置和数据目录，不预置检测结果。需要下述开发集、同级 `pdf-figures` 已构建的 Node CPU 入口和权重；可用 `WORKBENCH_ENGINE_ROOT` 和 `WORKBENCH_MODEL` 改路径。CPU 仅在宿主测试退出后运行，逐项对照两篇论文。SSE 只连接回环测试服务，不使用个人密钥。退出后删除临时配置，`build/ui-audit/` 保留真机截图、开发集索引和对照结果。

加 `-- --light` 验证轻量版的缺权重提示、原生降级和外部模型。加 `-- --wasm-fault` 则只在临时副本中截断 ORT 的 WASM 文件，验证引擎无法运行时仍能改用原生检测；原安装包不变。

`npm run test:zotero:release` 需要 Linux 图形桌面或 Xvfb、上述两篇论文和 `pdf-figures/build/v42/modern/source` 下的三篇 PDF。它先用临时包实测 Worker 能否传递共享内存和 ORT 实际线程数，再验证轻量包、WASM 损坏降级、正式完整包的冷索引、跨插件 API、批量队列和本机 SSE。检测结果均来自 PDF；截图和记录位于 `build/ui-audit-v1.0.0/`。`npm run verify:release` 还会先做类型检查、lint、单测、浏览器测试和双包构建。

升级复验使用 `npm run test:zotero:upgrade`，用 `WORKBENCH_PREVIOUS_XPI` 指定原 v4.2.0 引擎完整包（默认 `build/track-g/zotero-neo-full.xpi`）。测试先用旧版实际索引并改框，再安装新包，检查升级前后的改框文件摘要。`npm run bench:zotero` 单独复测 Zotero Figure 1.0.9 与旧版 Neo，测速时请勿并行跑其他任务。

在仓库根目录首次运行 `npm --prefix packages/reader-ui ci`，然后 `npm run dev:workbench`，访问 `http://127.0.0.1:4178/`。默认从同级 `figure-lab/Vault/dev` 及 `pdf-figures/build/v31/dev-run-dev-final31` 读取三篇开发集论文；可用 `WORKBENCH_VAULT`、`WORKBENCH_DETECTIONS` 指定其他位置。Web 版 JSON 存在 `build/reader-ui-data/`，可用 `WORKBENCH_DATA` 改目录。打开其他本地文件用 **Open local PDF**，不上传 PDF。

`npm run build:workbench` 做严格类型检查并构建；`npm run test:workbench` 在端口 4191 和独立临时数据目录运行 Chromium，使用本地测试服务验证两个协议，不调用付费模型。浏览器可用 `WORKBENCH_CHROMIUM` 指定。截图总览在 `build/ui-audit/index.html`。测试直接导入同级 `pdf-figures` 的评分器验证单页导出；主体和题注齐全的记录进入 `checks`，其余保留在 `unpaired`，不自动写入冻结评测集。
