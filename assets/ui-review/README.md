# Zotero 原生界面截图

设置中心、Picker 和引用详情使用静态打包的 React，在 Zotero 原生窗口中运行；不再提供独立浏览器设计工作台。

| 界面 | Zotero 实机截图 |
| --- | --- |
| 设置中心与主题 | [设置中心](screenshots/native/settings.png) |
| 快捷键编辑 | [快捷键](screenshots/native/keybindings.png) |
| Picker 搜索与预览 | [Picker](screenshots/native/picker.png) |
| 引用详情的本地匹配 | [引用详情](screenshots/native/references.png) |

截图使用 Zotero 10.0.8 和隔离测试配置，数据为公开文献及测试条目。采集后正常退出并删除测试配置。文件尺寸、摘要及构建来源见 [capture-manifest.json](capture-manifest.json)。

`screenshots/native/` 保存上表的实机评审截图；`screenshots/baseline/` 和 `screenshots/design/` 分别保存历史 Zotero 基线与浏览器设计图，不代表当前生产界面。运行时边界见[架构说明](ARCHITECTURE_REVIEW.md)，开发和验证步骤见[开发指南](../../docs/DEVELOPMENT.md)。

本次在实际 Zotero 中检查了设置焦点循环、快捷键录制、Picker 搜索与确认、引用本地匹配、缓存空状态、重启和视图释放。键盘检查使用 Gecko 测试输入事务，不等同物理键盘或系统输入法认证；没有发起 AI 请求，也未进行实机联网元数据刷新。

## Reader 链接提示（`f`）

以下截图来自 Windows Zotero 10.0.10 的隔离文库。改前为正式版 v0.9.0；改后包的 SHA-256 为 `61c8dac9a65789b35061a871e4de830a3f51e6dc2b3c3f4a2cb2ce153b0e4eec`。

| 场景 | 改前 | 改后 |
| --- | --- | --- |
| [公开论文](https://arxiv.org/abs/2307.09288)第 8 页，36 个目标 | [旧版](screenshots/link-hints/before-dense.png) | [目标高亮与就近标签](screenshots/link-hints/final-dense.png) · [输入 `S`](screenshots/link-hints/final-prefix.png) |
| 同一页，927 × 471 CSS px，中文 | [旧版](screenshots/link-hints/before-zh-narrow.png) | [目标高亮与中文提示](screenshots/link-hints/final-zh-narrow.png) |
| [BERT](https://arxiv.org/abs/1810.04805v1)，深色 Neo、501 px 宿主分屏 | — | [仅活动窗格出现提示](screenshots/link-hints/final-dark-split.png) |
| 193 个原生 PDF 链接，整页缩放 | — | [首键分区](screenshots/link-hints/final-spatial-groups.png) · [分区内的精确目标](screenshots/link-hints/final-spatial-prefix.png) |

[双边栏方案](screenshots/link-hints/alternative-margin-rail.png)在同一 Zotero 视口试排。它移开了标签，却让连线穿过表格和正文，因而没有采用。正式布局优先用目标附近的空白，给目标本身着色，只在标签和目标有距离时画连接。空间过密时，先显示首字符分区；展开分区所需的按键本来就是链接代码的一部分。

实机读取每枚标签、遮挡框、高亮区域和连线端点。在 36 个目标的相同视口里，标签与 PDF 文本框重叠由 8,218 降为 87 CSS px²；输入 `S` 后，10 枚剩余标签无位移，`Backspace` 恢复全量，`Esc` 清除标记并保留 PDF 焦点。逐个展开 8 个分区，193 个链接均可用两字符代码定位；用原生链接跳转验证目标页，不只检查 DOM。中文空页显示“没有可见的链接”，无残留。

文本框相交面积是遮挡的近似值，不能替代图像审查。跨行来源只有在 Zotero 提供多个投影矩形时才能逐段高亮；测试 PDF 中由宿主合并为单矩形的 QuadPoints 不被猜测成多个区域。[实机几何检查](../../tools/ui-quality.mjs)与[布局回归](../../tests/unit/link-hint-layout.test.ts)分别记录宿主 DOM 和算法边界。

## 评审规则

- **先让操作对象可辨认。** 阅读中的提示贴近原文；列表把名称、范围和快捷键分开；批处理保留目标范围。不要用颜色替代对象或状态的文字说明。
- **强调可执行的状态。** 强调色用于当前输入、当前目标或明确的下一步。辅助说明放在次要层级，仍须清楚可读。
- **固定不需要移动的部分。** 筛选时保留窗口框架和可继续操作的焦点；已不适用的预览、确认提示与键盘目标一起撤下。取消应返回打开界面前的原生焦点。
- **按任务调整密度。** 阅读标记不改变论文排版；命令面板只保留可执行列表；文献选择需要预览，设置需要清楚的字段标签与分组。各界面共用明暗主题的前景、底色、强调色与焦点令牌。
- **实机验收。** 前后截图保持数据、窗口、主题和动作相同。记录绑定路径、焦点、视口及可量化的状态；单独判断高亮归属、视觉层级和阅读干扰。

## Picker、命令面板和 Which-key

在 Windows Zotero 10.0.10 的中文窄窗中对比：

| 场景 | 改前 | 改后 |
| --- | --- | --- |
| 命令面板 | [行内混排与重复预览](screenshots/keyboard-surfaces/before-commands.png) | [单面板、三列和真实范围](screenshots/keyboard-surfaces/after-commands.png) |
| Picker 无匹配 | [空列表加空预览](screenshots/keyboard-surfaces/before-empty.png) | [唯一的空状态和退出提示](screenshots/keyboard-surfaces/after-empty.png) |
| Which-key | [单列](screenshots/keyboard-surfaces/before-guide.png) | [双列，减少遮挡高度](screenshots/keyboard-surfaces/after-guide.png) |

在有结果的 Picker 中，`Tab` 在搜索、结果和预览间循环。筛选为零后，整个弹窗的边界不动，搜索继续持有焦点；`Esc` 回到原生文库条目树。实机搜索 `findnotes` 后确认命令，验证命令面板关闭、笔记选择器获得焦点，随后取消回到条目树。

## Flash 与复制提示

| 场景 | 改前 | 改后 |
| --- | --- | --- |
| 同一篇论文、同一页，Flash 搜索 `s` | [标签压住文字，两个浮层](screenshots/reader-transient/before-flash.png) | [高亮可选词，共用提示框](screenshots/reader-transient/after-flash.png) |
| 合成 PDF 中的 37 个可复制网址 | [每个标签重复“网址”](screenshots/reader-transient/before-copy.png) | [只提示一次目标类型](screenshots/reader-transient/after-copy.png) · [输入 `S`](screenshots/reader-transient/after-copy-prefix.png) |

Flash 从打开时的可见文本选择较少遮挡的角落，打开后不再移动输入框。其高亮显示确认后会选择的词，而不是只标首字母。实机 `s` 返回 22 个目标，无标签重叠；按 Enter 选中 `Comprehension`，焦点保留在 PDF 中。Copy 逐一核对 37 个网址的高亮和线端点，前缀 `S` 的 11 个标签位置不变。不同复制角色仍保留“摘录”“评论”等标识。

[Flash 的后续精简](screenshots/reader-transient/quiet-flash-match.png)把旧说明换成行尾的匹配数或已输入的前缀。同一页仍有 22 个结果，面板由 360 × 76 缩到 280 × 37 CSS px。只有[无匹配](screenshots/reader-transient/quiet-flash-no-match.png)或需要缩小范围时，搜索框下才显示下一步提示；键盘帮助保留给辅助技术。
