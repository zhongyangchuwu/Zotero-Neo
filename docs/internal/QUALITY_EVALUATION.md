# 核对 PDF 解析质量

> 本页保留 Zotero 宿主的历史评测与实际界面核验，不代表旧云端解析、磁盘缓存或对照链路仍在当前 Reader 中提供。历史结果不能作为当前实现的验收结果。

图表引擎的评测数据、回放和第三方工具对照已移至 [pdf-figures 的评测基准](https://github.com/zhongyangchuwu/pdf-figures/blob/084327a8f02e36eff40ce0cf67707754cb10ef4c/benchmark/README.md)。本仓库用固定 PDF 核验 Reader 引文与书目，静态结果和实际阅读任务分别记录。捕获时请使用隔离的测试文库。

## 区分三种结果

- 处理完成：适配器返回了可校验的数据。`completed`、`failed`、`unsupported` 和 `not-performed` 分别统计，网络失败、来源变化和授权状态都保留在记录中。
- 选定核验点通过：结果匹配来源标注中的原文、图表、书目或引文，报告列出通过数和实际核验数。缺少对应数据的能力标为未测；全文准确率和召回率需要完整标注另行评估。
- 实际任务成功：在 Zotero 中完成定位、复制或保存，再核对原文。`taskOutcomes` 按已执行操作记录 PASS，静态匹配和缓存命中各自记录。

对象评分采用待测解析器提供的图表组或明确成员关系。主体框要求 IoU ≥ 0.5；提供 `captionRect` 时，题注框也须达到 IoU ≥ 0.5，题注文字可保留上游的部分转录。旧核验点沿用原文匹配，其结果说明可定位，关联正确性需结合主体框核对。相同候选按唯一资源分配，避免重复得分。

Precision（精确率）是正确候选占全部输出候选的比例，recall（召回率）是找回的真实目标占全部真实目标的比例。两者须先固定“题注”或“主体与题注关联”的目标定义，额外题注、错误主体和漏检分别记账。选定配对通过数不是全文 precision／recall，框过阈值也不保证文字或裁图完整。

## 固定语料与标注边界

`evidence/document-quality/corpus-a.json` 和 `corpus-b.json` 共包含 24 篇固定 arXiv v1 英文论文、97 个选定核验点：36 个文字、25 个对象、24 个书目和 12 个正文引文。覆盖单／双栏、密集图表、机器学习、文档理解、OCR 和机器人论文。

A/B 清单记录下载 URL、SHA-256、许可证、物理页序号和标注来源。标注类型为 `agent-source-verified`，表示代理对照原始 PDF 核验；人工金标准复审需单独完成。当前范围是数字版英文论文，中文、扫描页、全文阅读顺序和全文漏检保留为未测。OCR 主题是论文题材，扫描页识别需使用相应样例。A/B 中 OmniDocBench 的两个表体有近似来源框，几何结论限于这两项。

新增核验点时，以原始 PDF 或独立发布的标注为来源，保留原文、来源说明和人工复核状态。`pageIndex` 从零开始，主体框使用未旋转 PDF 用户坐标 `[left, bottom, right, top]`，题注框单独记录。标注内容在评测前固定，解析器输出只作为待测结果。

## 准备并捕获原生结果

准备仓库开发依赖、公开 PDF 网络访问和一个文库／数据目录均已隔离的 Zotero 配置，再按[本地 GUI 迭代](../DEVELOPMENT.md#本地-zotero-gui-迭代)配置 RDP。两种捕获都会导入 PDF；Reader 引文捕获还会逐篇打开、关闭 Reader。请使用专门的测试文库。

```bash
npm run quality:prepare -- \
  --corpus evidence/document-quality/corpus-a.json \
  --corpus evidence/document-quality/corpus-b.json \
  --directory /tmp/neo-quality-pdfs \
  --output /tmp/neo-quality-downloads.json --download yes

npm run quality:capture -- \
  --corpus evidence/document-quality/corpus-a.json \
  --corpus evidence/document-quality/corpus-b.json \
  --directory /tmp/neo-quality-pdfs \
  --profile /tmp/zotero-neo-dev/profile --port 6100 \
  --output /tmp/neo-quality-observations.json
```

从 WSL 连接 Windows Zotero 时，将 PDF 放在 `/mnt/<drive>/...`，`--profile` 填写该 Zotero 实际使用的 Windows 配置路径。导入前会核对 PDF 哈希和宿主配置路径，匹配后才继续。每轮选择新的输出路径，已有捕获文件会保留。

`quality:prepare` 在传入 `--download yes` 后下载并逐份校验字节，只复用校验有效的文件。`quality:capture` 打包当前工作树的采集适配器，也可用 `--source-root` 指定兼容源码树。报告记录源码 HEAD、工作树标记、辅助 bundle 哈希和宿主。

默认的 `native` 流程需要在隔离配置启用 Neo 和 Refs，通过 `refs.document@1` 读取书目快照。`cold` 和 `warm` 分别计时新附件打开后第一次、第二次请求，不含导入和 Reader 初始化。Refs 可能在打开时就开始提取，缓存也会影响耗时。这些数据不能直接与旧版主动提取耗时比较。`local` 流程不需要 Refs。

### 可选：捕获宿主本地几何结果

`--backend local` 使用 Zotero 内置 PDF.js 读取每篇新附件的原有文字和绘图几何，再调用本地图表规则。不打开 Reader，不读取旧解析缓存，也不调用模型或网络服务。评估范围是未旋转坐标中的本地布局；书目、引文和 OCR 不在本流程测量范围内。

可使用上面准备的 A/B 语料，将 `quality:capture` 命令中的输出路径改为新的文件，并加上 `--backend local`。评分时传入同一语料和捕获文件。复现历史独立首测须使用对应冻结源码和几何版本。

## 生成报告

```bash
npm run quality:evaluate -- \
  --corpus evidence/document-quality/corpus-a.json \
  --corpus evidence/document-quality/corpus-b.json \
  --observations /tmp/neo-quality-observations.json \
  --output /tmp/neo-quality-report.json \
  --markdown /tmp/neo-quality-report.md
```

准备和捕获步骤负责 PDF 字节身份，评测器负责校验标注、观测身份与数据形状。报告保留逐项结果、未测原因和后端／冷／暖／缓存分组。空分组显示执行状态；同一附件的冷暖观测用于复用对照，独立质量样本仍按文档计数。

真实阅读任务按 `checkId` 写入对应观测的 `taskOutcomes`，使用 `status` 和 `detail` 记录操作、结果与证据位置。状态为 `passed`、`failed`、`unsupported` 或 `not-performed`；尚未执行的任务使用最后一项。

完整捕获文字保留在测试环境，仓库提交来源清单和评分报告。报告只引用核验所需的少量原文，论文的发行许可继续适用。

## 历史验证：整组连续截图

旧版图表列表与对象摘录使用每页整组外框内的连续原 PDF 图像，不再只复制成员框后将其余像素涂白。外框、题注关联与全部成员坐标保持不变；当时的精确区域及 AI 证据截图仍使用原有成员遮罩，正文归属也不改变。截图策略当时未改变本地适配器／引擎／几何修订（4／4／2），旧版解析缓存可复用。下述结果是历史记录，不代表当前仍提供图表预览、摘录或解析缓存功能。

离线核验使用已见 C/D/E/F 的 137 个选定组，另加 `e-icml10_9` 第 7 页 Figure 2／3 和 `f-icml12_6` 第 8 页 Figure 4，共 140 组。全部外框与关联未变；五个旋转轴标题均在原整组外框内，连续截图已显示它们。这不是主体成员几何修复，也不增加原配对得分。

| 137 个选定组的截图变化 | 组数 |
| --- | --- |
| 新增非白像素 | 68 |
| 没有新增非白像素 | 69 |

实际查看 35 张比较页上的全部 140 组、9 张原整页、2 张主要案例比较图与 5 张标题细节，共 51 张图；生成的 538 张图并非逐张打开。未发现新带入完整的无关邻图或题注，但截图不保证内容纯净：`e-icml10_9` 第 3 页 Figure 1 新显露约 18.22 pt 宽的邻近正文窄条，旧主体已含有上部正文及标题片段；`c-icml13_2` 第 2 页 Table 1 原已带入两行后续正文／公式，新旧截图相同。按优先保全作者内容的取舍保留这些上下文，不用遮罩隐藏。

本轮未运行新的解析或评分，也没有独立新样本。比较基于 Poppler 原页栅格，不冒充 PDF.js 的逐字节结果；五个标题、完整来源身份、范围与上下文风险见 [`object-envelope-capture.json`](../../evidence/document-quality/object-envelope-capture.json)。

Windows Zotero 10.0.8 专属 profile 的六例真实界面验证中，图表列表、对象摘录和保存笔记的 PNG 逐字节一致；每例首次保存均新建连续截图笔记，重复及重开后保存均复用新笔记。六份旧笔记与图片保持不变，包括加入手工内容的旧笔记；四份解析缓存指纹不变，六例原文导航均确认实际渲染。初次原页空白失败及冷启动恢复过程保留，不用正常预览冒充原页渲染。未改动全局剪贴板，未实测原生复制图片、物理键盘／IME 或持久 XPI 安装；界面、图片、身份、缓存和清理记录见 [`object-envelope-capture-uat.json`](../../evidence/document-quality/object-envelope-capture-uat.json)。

## 历史 Reader 界面与缓存核验

以下记录均为当时的 Windows Zotero 10.0.8 隔离配置结果；旧预览、摘录、纠错和解析缓存不代表当前 Reader 功能。

- [首轮](../../evidence/document-quality/local-rules-uat.json)验证了图表列表、预览、原文跳转、缓存保存与复用，以及图文笔记保存和打开。物理键盘与输入法未测。
- [代次 2](../../evidence/document-quality/local-rules-v2-uat.json)记录了缓存升级、预览和定位。
- [代次 3](../../evidence/document-quality/local-rules-v3-uat.json)记录了少线表与复合图的预览和定位、摘录保存与复用，以及旧缓存跳过和新缓存重开后复用。未发生远端 HTTP；物理键盘与输入法未测。
- [代次 4 架构核验](../../evidence/document-quality/local-rules-v4-uat.json)记录了不同配置的缓存隔离、错误 JSON、配置切换及默认缓存复用。
- [质量核验](../../evidence/document-quality/local-rules-v4-quality-uat.json)记录了复合图预览、定位、摘录保存与复用，以及新旧缓存身份。
- [召回修复核验](../../evidence/document-quality/local-rules-v4-recall-uat.json)记录了三处界面预览、原文定位、摘录保存和缓存升级；三张笔记嵌图与各自预览 PNG 逐字节相同。
- [裁图完整性核验](../../evidence/document-quality/local-rules-v4-completeness-uat.json)记录了六处预览、定位、重复保存和缓存复用；最终冷启动后五例预览与新建笔记 PNG 逐字节相同，一例有 22 个像素差异。热重载后原生视图停止绘制的失败未计为通过，冷启动恢复绘制后重验成功。

这些历史核验使用临时加载插件与程序化输入；物理键盘、输入法及持久 XPI 安装的未测范围以各报告为准。

## 已测原生基线

基线源码为 `61bcbdf415c1785fe925cd4d78024fdc2c0c4af1`，宿主 Windows Zotero 10.0.8，使用独立配置。实际捕获辅助 bundle SHA-256 为 `231a7870c04f8aa5077a14a033751c47fa59d950de3e7c4d213448a58ba8e373`。逐项结果保存在 [`native-baseline.json`](../../evidence/document-quality/native-baseline.json)。

| 原生能力 | 冷启动处理完成 | 选定核验点通过 |
| --- | --- | --- |
| SDT 文字 | 24/24 | 33/36 |
| SDT 对象定位 | 同一批 SDT 观测 | 21/25 |
| Reader 书目 | 24/24 | 15/24 |
| Reader 引文关联 | 同一批 Reader 观测 | 3/12 |

冷暖运行的质量结果相同。96 次原生观测均完成，48 次云端观测记为未执行，质量统计按各自状态分列。所有基线实际任务均为未执行，端到端任务成功率保持未测。

| 能力／模式 | 次数 | 最小耗时（ms） | 中位耗时（ms） | 最大耗时（ms） |
| --- | --- | --- | --- | --- |
| SDT 冷 | 24 | 678 | 1192 | 3963 |
| SDT 暖 | 24 | 23 | 46 | 131 |
| Reader 书目／引文冷 | 24 | 4568 | 7734.5 | 43024 |
| Reader 书目／引文暖 | 24 | 2894 | 5521.5 | 27103 |

表中记录程序处理时间，Reader 暖提取仍可能耗时数十秒。本轮描述现有成本，人工核对时间和操作数另行测量。软件驱动界面的耗时按自动化操作记录，云端首次提交与缓存读取的流程对照见下节。

失败点包括三处文字、四处对象、九处书目和九处引文关联。书目输出需逐条核对，可能存在漏项或将编号任务／示例当成参考文献；OpenVLA 与 OmniDocBench 的输出均有选定书目缺失。界面中的“已识别编号列表，完整性未核验”说明已得到列表结构。旧 `bibliographyCoverage: complete` 保留适配器当时的元数据，书目完整性以逐条核验为准。

OmniDocBench 两个标框表体均记录 `no-matched-object`，IoU 保持未测，均值只统计实际匹配项。其余对象的通过结果说明可定位，题注关联质量需要主体框核验。局部纠错按精确来源调整用户指定归属，效果在独立任务记录中展示，原始基线保留。

## 已授权 MinerU 云端与缓存对比

这轮授权覆盖 24 篇固定公开 PDF，使用 Windows Zotero 10.0.8 的独立配置。OmniDocBench 先经实际对照界面上传，其余 23 篇由生产 `DocumentPreparationQueue` 首次提交；批量准备复用已有 OmniDocBench 结果。后续观测均读取本机缓存，涉及的服务限于本轮已授权的 MinerU。

请求使用官方 v4 API、`model_version: vlm`、英文及表格／公式识别设置，服务响应中的具体模型修订缺失。生产辅助 bundle SHA-256 为 `5335ad672ffdc05305916e8cfe367d5816f75d012248e7dcf5cad8d083072971`，来源是上述基线提交上的任务工作树。完整配置、PDF 身份和逐项结果见 [`mineru-authorized.json`](../../evidence/document-quality/mineru-authorized.json)。

| MinerU 能力 | 首次提交处理完成 | 选定核验点通过 |
| --- | --- | --- |
| 文字 | 24/24 | 34/36 |
| 对象定位／已标框主体匹配 | 同一批观测 | 23/25 |

24 次缓存观测均完成，质量与首次提交一致，用于验证复用行为，独立样本仍是这 24 篇 PDF。结构化书目、引文和实际任务在本轮观测中保持未测。

| 模式 | 次数 | 最小耗时（ms） | 中位耗时（ms） | 最大耗时（ms） |
| --- | --- | --- | --- | --- |
| 首次云端提交 | 24 | 24121 | 65010 | 152670 |
| 本地缓存读取 | 24 | 255 | 831 | 3103 |

首次提交记录上传、远端排队、处理和下载，本地读取记录准备、来源校验与缓存 I/O。服务端内部缓存状态未测。这些是各自流程的耗时，原生提取表的计时范围还省略了 Reader 初始化，比较时需保留这一区别。

文字失败点位于 OpenVLA 和 Pix2Struct。OmniDocBench 的 Table 2 题注关联到 Table 3 主体，Table 3 题注关联到 Table 4 主体，两处主体 IoU 均为 0，按关联失败计分。其余 23 个无框对象通过定位核验，主体关联仍需原文确认。缓存保留服务当时的输出，后续纠错效果独立记录，基线继续保留。

## 局部纠错与实际任务

基线完成后，对 OmniDocBench 第 6 页的两个错误表组保存了局部题注关联。实际安装 XPI、成员框、缓存哈希和操作结果见 [`local-correction-uat.json`](../../evidence/document-quality/local-correction-uat.json)，与原始基线分别保存。

| 核验点 | 原始主体 IoU | 纠错后主体 IoU | 已执行任务 |
| --- | --- | --- | --- |
| Table 2 | 0 | 0.9899 | 查看正确表体与题注，实际定位到第 6 页对应成员框 |
| Table 3 | 0 | 0.9852 | 图表预览与摘录 PNG 一致；实际保存并打开笔记，核对嵌入图片、题注和来源链接 |

这些是代理对照 PDF 得到的近似框，人工金标准复审另行完成。两项任务验证了该论文两个对象的纠错和操作结果，结论范围限定于这两个对象。

另在实际界面把 Table 3 的主体保存为正文：正文过滤开启时，原本整个可见区显示 `No visible text`；修正后 Flash 可以选择原生文字 `0.044`。随后恢复原始归属，并显式重建因正文变更而移除的冲突题注关联。两处题注修正已通过完整重启 Zotero、重开 Reader 的复用检查；原始 MinerU 与 SDT 缓存哈希未改变。

来源失效验证包括两种情形：Table 2 摘录在切换为 OXR 后退休，保存入口随之关闭；读取已有侧车时，分别改变内存中的 PDF 指纹、解析文字、区域几何、页面旋转或模型修订，旧修正均失效。仅改变耗时仍接纳两个修正。后者检查的是实际存储边界与内存输入身份，真实文件替换需另做 GUI 核验；本次使用已有结果完成检查。

软件驱动的“保存为正文并回读有效来源”耗时 669 ms，计时覆盖保存和来源回读。人类阅读、核对、决策及选择候选的时间需单独测量，人工核对成本保持未测。
