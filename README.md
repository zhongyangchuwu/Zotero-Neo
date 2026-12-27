# Zotero Neo

适用于 **Zotero 11**。在 PDF 阅读器里本地索引图、表和公式，悬停正文引用看原图，跨论文对比后导出带回跳链接的 Zotero 原生笔记。保留键盘查找文献、Flash 选词和批注导航。[键盘快速上手](docs/GETTING_STARTED.md)

## 安装

1. 从 [GitHub Releases](https://github.com/zhongyangchuwu/Zotero-Neo/releases) 下载 `zotero-neo.xpi`。在 Zotero 的「工具 → 插件 → 齿轮 → 从文件安装插件」中选择文件。
2. 打开 PDF，点 **Index figures**。快速模式无需模型或网络；要索引公式、复杂表和多联图，在「设置 → Zotero Neo」中下载或导入[精准模型](packages/reader-ui/ZOTERO_NEO_BRIDGE.md#本地模型)。
3. 在目录或 **Gallery** 中筛选结果；从「工具」菜单打开跨论文图表库。右键文献、附件或集合可排队索引。图表笔记的 **Go to Page** 返回原文，不新增 PDF 批注。

旧索引仍可读，快速索引可按需升级为精准索引。整篇成功后才替换索引，手工改框另存，不因升级或删除模型而清除。

预发布版通过 Beta 通道自动更新。收到正式版后仍留在 Beta；要改用 Stable，请手动安装正式 Release 中的 `zotero-neo.xpi`。

## BYOK 与隐私

索引、预览、对比和导出在本地完成。精准模型只有在点击下载后才联网。在线精读、精修与公式转 LaTeX 默认关闭；如需使用，在 **BYOK** 配置 OpenAI 或 Gemini 兼容服务，密钥仅存 Zotero 登录管理器。确认目的地址和请求内容后才发送，可能产生费用。公式转写只发送裁图与转写指令，页面精修发送整页；命中本地缓存无需再次请求。[文件位置与缓存规则](packages/reader-ui/ZOTERO_NEO_BRIDGE.md#附件与存储)

## 插件 API v1

在 Zotero 主窗口的特权脚本中，按版本获取[宿主能力](docs/ECOSYSTEM_SPEC.md)。把文献或 PDF 附件的 `libraryID` 和 `key` 一起传入，即使用户随后切库也能定位原条目。

```js
const win = Zotero.getMainWindow();
const host = Zotero.ZoteroNeo?.host;
const figures = host?.version === 1 && host.getCapability('figures.index', 1)?.api;
if (!figures) throw new Error('请先启用支持图表索引的 Zotero Neo');
const items = win.ZoteroPane.getSelectedItems().map(({ libraryID, key }) => ({ libraryID, key }));
const { queued, skipped } = await figures.enqueueBatchIndex({ items, window: win, showProgress: true });
```

`enqueueBatchIndex` 返回入队和跳过数量，不等待索引完成；`force: true` 可强制重建。索引完成后重新获取能力，调用 `figures.openComparison({ items, groupName: '文献对照', window: win })`。`window` 和 `groupName` 可省略。

旧入口 `Zotero.ZoteroNeo.api` 仍接受单个当前文库的 `keys`。`getIndexSummary(keys)` 按 key 返回 `indexed`、`engineVersion`、`figureCount`、`tableCount`、`equationCount`；父条目汇总有效 PDF 索引，没有索引或版本不一致时版本为 `null`。

## 从源码构建

安装根目录和 `packages/reader-ui` 的锁定依赖后，运行 `npm run build:xpi`，产物为 `build/zotero-neo.xpi`。[开发与验证](docs/DEVELOPMENT.md) · [更新记录](CHANGELOG.md)

本项目基于 [Zotero Vim Plus](https://github.com/ZorroStardust/zotero-vim-plus)，包含来自 [zotero-vim](https://codeberg.org/finktank/zotero-vim) 的工作。按 [AGPL-3.0](LICENSE) 发布，保留原版权声明和第三方许可。
