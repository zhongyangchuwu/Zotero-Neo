# Zotero Neo 1.0.0

适用于 **Zotero 11**。在 PDF 阅读器里本地索引图、表和公式，悬停正文引用看原图，跨论文对比后导出带回跳链接的 Zotero 原生笔记。保留键盘查找文献、Flash 选词和批注导航。[键盘快速上手](docs/GETTING_STARTED.md)

## 安装

1. 从 [GitHub Release](https://github.com/zhongyangchuwu/Zotero-Neo/releases/tag/v1.0.0) 二选一：推荐离线版 [`zotero-neo-full.xpi`](https://github.com/zhongyangchuwu/Zotero-Neo/releases/download/v1.0.0/zotero-neo-full.xpi)（含引擎和权重）；已有 DocLayout-YOLO Q8 权重选轻量版 [`zotero-neo.xpi`](https://github.com/zhongyangchuwu/Zotero-Neo/releases/download/v1.0.0/zotero-neo.xpi)。两包使用同一个插件 ID，不要并装。
2. 在 Zotero 的「工具 → 插件 → 齿轮 → 从文件安装插件」中选中 XPI。轻量版还需在「设置 → Zotero Neo」导入或指定 [模型文件](packages/reader-ui/ZOTERO_NEO_BRIDGE.md#本地模型)。不会自动下载。模型或 WASM 不可用时，可选 **Use native detector** 在本机提取图表。
3. 打开 PDF，点 **Index figures**。在目录或 **Gallery** 中按类型筛选；在「工具」菜单打开跨论文图表库。右键文献、附件或集合可批量索引，默认跳过已有的当前版本索引。

内置引擎 v4.3.0。旧索引仍可读，点 **Upgrade index** 才重建。新索引整篇成功后才替换旧索引；改框历史独立保存。导出笔记不会自动创建 PDF 图片批注。点笔记图片的 **Go to Page** 返回原文。

## BYOK 与隐私

索引、预览、对比和笔记导出均在本地完成。公式检测无需额外模型或密钥。在线精读、精修与公式转 LaTeX 默认不发送请求。若选择使用，在 **BYOK** 中配置 OpenAI 或 Gemini 兼容服务；密钥仅存 Zotero 登录管理器。发送前核对服务地址、裁图、上下文和用量，确认后才联网，可能产生费用。公式识别只发送裁图与转写指令，页面精修会发送整页。命中本地缓存无需再次请求。[文件位置与缓存规则](packages/reader-ui/ZOTERO_NEO_BRIDGE.md#附件与存储)

## 插件 API v1

在 Zotero 主窗口的特权脚本中调用。`keys` 是当前文库的文献或 PDF 附件 **key**，不是数字 ID、DOI 或文件名。

```js
const win = Zotero.getMainWindow();
const api = Zotero.ZoteroNeo?.api;
if (api?.version !== 1) throw new Error('请先启用 Zotero Neo 1.0.0');
const keys = win.ZoteroPane.getSelectedItems().map(item => item.key);
const summary = await api.getIndexSummary(keys);
const ready = keys.filter(key => summary[key]?.indexed);
if (ready.length) await api.openComparison({ keys: ready, groupName: '文献对照', window: win });
const { queued, skipped } = await api.enqueueBatchIndex({ keys, window: win });
```

`getIndexSummary` 按 key 返回 `indexed`、`engineVersion`、`figureCount`、`tableCount`、`equationCount`。父条目汇总有效 PDF 索引；没有索引或版本不一致时版本为 `null`。`enqueueBatchIndex` 返回入队和跳过数量，不等待完成；`force: true` 可强制重建。完成后再查询摘要并调用 `openComparison`。`window` 和 `groupName` 可省略。请在每次调用前获取当前接口，插件停用或卸载后命名空间会移除。

## 从源码构建

安装依赖后运行 `npm run build:release`。默认从 `../pdf-figures/build/v4/vision/model.onnx` 读取权重，也可设置 `WORKBENCH_MODEL`。[开发与验证](docs/DEVELOPMENT.md) · [更新记录](CHANGELOG.md)

本项目基于 [Zotero Vim Plus](https://github.com/ZorroStardust/zotero-vim-plus)，包含来自 [zotero-vim](https://codeberg.org/finktank/zotero-vim) 的工作。按 [AGPL-3.0](LICENSE) 发布，保留原版权声明和第三方许可。
