# Zotero 原生界面截图

最早一批截图来自 Zotero 10.0.8；其中独立的引用详情已退役，当前使用 Zotero 原生预览。下面各节记录最新的对应实机，不再使用独立浏览器原型验收。

| 界面 | Zotero 实机截图 |
| --- | --- |
| 设置中心与主题 | [设置中心](screenshots/native/settings.png) |
| 快捷键编辑 | [快捷键](screenshots/native/keybindings.png) |
| Picker 搜索与预览 | [Picker](screenshots/native/picker.png) |
| 引用详情的本地匹配 | [引用详情](screenshots/native/references.png) |

这批历史截图使用 Zotero 10.0.8 和隔离测试配置，数据为公开文献及测试条目。文件尺寸、摘要及构建来源见 [capture-manifest.json](capture-manifest.json)。

`screenshots/native/` 保存上表的实机评审截图；`screenshots/baseline/` 和 `screenshots/design/` 分别保存历史 Zotero 基线与浏览器设计图，不代表当前生产界面。运行时边界见[架构说明](ARCHITECTURE_REVIEW.md)，开发和验证步骤见[开发指南](../../docs/DEVELOPMENT.md)。

键盘检查使用 Gecko 测试输入事务，不等同物理键盘或系统输入法认证。隔离配置不使用个人资料，验收不进行联网元数据刷新或安装第三方扩展。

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

普通密集页可复跑：在隔离 Zotero 启用本机 RDP，打开上表第 8 页，按页宽缩放并把焦点放进 PDF。最后两个参数是该视口应有的提示数和可缩小候选的一位前缀（不是完整标签）：

```sh
node tools/verify-link-hints.mjs PORT NATIVE_PROFILE_PATH NATIVE_DATA_PATH 37 s
```

命令执行 `f`、前缀、`Backspace` 和 `Esc`，检查重叠、目标归属、视口溢出、前缀位移、未激活窗格、残留与焦点。927 × 470 CSS px 的中文视口验证了 37 → 11 → 37 → 0 个标签；标签与文本框相交约 164 CSS px²，最长连线 20 CSS px。分区、实际链接确认和截图对照是单独的实机用例。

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

## 选择集、批注、设置和扩展

以下为同一隔离配置中的 Windows Zotero 10.0.10，改后包的 SHA-256 为 `52cabe4110bfcc6d67340e3c62abb5f82ec8c2ce91c8a32ca26b140217062105`。

| 界面 | 改前 | 改后 |
| --- | --- | --- |
| 选区操作 | [大菜单与冲突的常驻键位](screenshots/native-state/before-selection-actions.png) | [保留原文、为每个动作标键](screenshots/native-state/after-selection-actions.png) · [明色英文评论](screenshots/native-state/after-comment-light-en.png) |
| 选择集 | [重复预览和内部 ID](screenshots/native-state/before-workset.png) | [单列表](screenshots/native-state/after-workset.png) · [所选不在当前列表](screenshots/native-state/after-workset-hidden.png) · [空状态](screenshots/native-state/after-workset-empty.png) |
| 设置中心 | [标题重复和整卡高亮](screenshots/native-state/before-settings.png) | [中文暗色](screenshots/native-state/after-settings.png) · [英文亮色](screenshots/native-state/after-settings-light-en.png) |
| 扩展管理器 | [深色主题的浅底按钮](screenshots/native-state/before-plugins.png) | [可读按钮与原生设置入口](screenshots/native-state/after-plugins.png) · [570 px 视口](screenshots/native-state/after-plugins-narrow.png) |

- 选区操作从 451 × 186 缩至 300 × 116 CSS px。菜单接管按键时，底层选区说明不再并排显示；`Esc` 返回选区，点击可写入原生下划线，数字键可写入高亮。英文评论关页后在原生库中读回一次。
- 选择集的 `Tab` 与 `Shift+Tab` 不离开面板。移出最后一项后，“刷新”接替焦点，文库条目不受影响。被搜索滤掉的条目仍可用 `Enter` 定位到原生列表。
- 设置打开时焦点落在标题，Tab 焦点环只出现在可操作控件上。扩展安装按钮在暗色下为 `rgb(238,238,238)` / `rgb(40,40,40)`；筛选为空后可退回列表，设置按钮由 Zotero 打开对应的原生设置。

[BERT 的双引文详情](screenshots/native-state/native-citation.png)仍是 Zotero 自带预览：Neo 不添加第二个浮层，也不纠正原生引文识别的误报。[535 px Tutor](screenshots/native-state/before-tutor-narrow.png)的重来和退出可用，实机 `]f` 从第 1 页到第 3 页、重来回第 1 页、退出还焦点给文库。这个宽度下宿主 PDF 工具栏会截断，Neo 没有隐藏原生功能来避开它。
