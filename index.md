---
layout: home
hero:
  name: Zotero Neo
  text: 找到图表，回到原文
  tagline: 在 Zotero 里找图表、对照原文、留下批注。不用先学 Vim，也可以用一篇离线论文练习。
  actions:
    - theme: brand
      text: 下载稳定版 XPI
      link: https://github.com/zhongyangchuwu/Zotero-Neo/releases/latest/download/zotero-neo.xpi
    - theme: alt
      text: 看实机演示
      link: '#实机演示'
    - theme: alt
      text: 安装与上手
      link: /docs/GETTING_STARTED
features:
  - title: 找到上次读过的论文
    details: 按标题或第一位作者的姓查找文献，预览附件，回到条目列表打开 PDF。
    link: /docs/MAIN_GUIDE#开始浏览文库
    linkText: 浏览和整理文库
  - title: 对照图表和原文
    details: 按图号或表号跳转，再回到刚才读的段落。选中一句话，写下准备在组会上问的问题。
    link: /docs/READER_GUIDE#搜索正文-跳到标题和图表
    linkText: 阅读和批注 PDF
  - title: 切换阅读标签页，换设备不用重配
    details: 用选择器查找已打开的标签页，沿跳转历史回到阅读位置。集中管理已装扩展，用本地 JSON 文件把 Neo 设置带到另一台设备。
    link: /docs/MAIN_GUIDE#切换标签页和返回
    linkText: 管理标签页与工作区
---

<script setup>
import FeatureMedia from './.vitepress/theme/FeatureMedia.vue'
</script>

## 实机演示

<FeatureMedia
  kind="video"
  title="找图 → 回原文 → 留批注（19 秒，无声）"
  src="/media/reading-workflow.mp4"
  poster="/media/reading-workflow.webp"
  captions="/media/reading-workflow.zh-CN.vtt"
>

在 Zotero 中按 `]f` 去图 1，按 `Ctrl+o` 回到摘要，再用 Flash 选中 `ranking` 并高亮。[跟着练一遍](/docs/GETTING_STARTED)

</FeatureMedia>
