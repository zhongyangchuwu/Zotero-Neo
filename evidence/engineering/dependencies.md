# Neo 运行依赖：重构前后

箭头从导入方指向依赖方，权重为跨目录的值导入或再导出声明数。不画目录内部、类型导入、第三方实现和运行时注册。总边数按来源文件和目标文件去重，包含目录内部，不能与图中权重直接相加。目录级双向箭头仍在，例如 Main 与功能模块；检查拒绝的是具体文件的运行环。

最重要的变化是输入层不再读取 Main、Reader 和模块。反方向导入现由 [架构检查](../../tools/architecture.mjs) 拒绝，含类型引用。核心层仍需维护命令能力和作用域的类型约束；Toolkit 仍是宿主升级风险集中的地方。

## 交付代码 198e60ca（792 条文件边）

```mermaid
flowchart LR
  entry -->|5| core
  entry -->|1| i18n
  entry -->|1| input
  entry -->|2| main
  entry -->|1| modules
  entry -->|6| platform
  entry -->|1| reader
  entry -->|1| toolkit
  input -->|10| core
  input -->|2| i18n
  main -->|28| core
  main -->|1| entry
  main -->|9| i18n
  main -->|19| input
  main -->|9| modules
  main -->|2| navigation
  main -->|1| operations
  main -->|20| platform
  main -->|1| settings-snapshots
  main -->|10| toolkit
  main -->|7| ui
  modules -->|35| core
  modules -->|5| document-analysis
  modules -->|25| i18n
  modules -->|1| identifiers
  modules -->|17| input
  modules -->|7| main
  modules -->|8| operations
  modules -->|35| platform
  modules -->|3| reader
  modules -->|35| toolkit
  modules -->|10| ui
  operations -->|2| core
  operations -->|3| platform
  operations -->|3| toolkit
  platform -->|6| core
  platform -->|1| settings-snapshots
  preferences -->|1| platform
  preferences -->|2| ui
  reader -->|8| core
  reader -->|1| document-analysis
  reader -->|1| i18n
  reader -->|11| input
  reader -->|14| modules
  reader -->|1| navigation
  reader -->|11| platform
  reader -->|8| toolkit
  reader -->|2| ui
  settings-snapshots -->|3| core
  settings-snapshots -->|1| input
  toolkit -->|10| core
  toolkit -->|5| document-analysis
  toolkit -->|1| identifiers
  toolkit -->|2| input
  toolkit -->|29| platform
  ui -->|5| core
  ui -->|3| i18n
  ui -->|6| input
  ui -->|1| main
  ui -->|6| platform
```

## 基线 a2f47c44（809 条文件边）

```mermaid
flowchart LR
  entry -->|5| core
  entry -->|1| i18n
  entry -->|1| input
  entry -->|2| main
  entry -->|1| modules
  entry -->|6| platform
  entry -->|1| reader
  entry -->|1| toolkit
  input -->|8| core
  input -->|2| i18n
  input -->|2| main
  input -->|1| modules
  input -->|1| reader
  main -->|26| core
  main -->|1| entry
  main -->|9| i18n
  main -->|22| input
  main -->|13| modules
  main -->|2| navigation
  main -->|1| operations
  main -->|20| platform
  main -->|1| settings-snapshots
  main -->|10| toolkit
  main -->|7| ui
  modules -->|25| core
  modules -->|5| document-analysis
  modules -->|25| i18n
  modules -->|1| identifiers
  modules -->|18| input
  modules -->|7| main
  modules -->|8| operations
  modules -->|35| platform
  modules -->|5| reader
  modules -->|35| toolkit
  modules -->|10| ui
  operations -->|2| core
  operations -->|3| platform
  operations -->|3| toolkit
  platform -->|6| core
  platform -->|1| settings-snapshots
  preferences -->|1| platform
  preferences -->|2| ui
  reader -->|8| core
  reader -->|1| document-analysis
  reader -->|1| i18n
  reader -->|11| input
  reader -->|18| modules
  reader -->|1| navigation
  reader -->|11| platform
  reader -->|8| toolkit
  reader -->|2| ui
  settings-snapshots -->|3| core
  settings-snapshots -->|1| input
  toolkit -->|10| core
  toolkit -->|5| document-analysis
  toolkit -->|1| identifiers
  toolkit -->|2| input
  toolkit -->|28| platform
  ui -->|5| core
  ui -->|3| i18n
  ui -->|5| input
  ui -->|1| main
  ui -->|6| platform
```

复算：在目标源码上运行 `npm run --silent architecture -- --graph`。原始基线没有此命令；使用 [#378 的工具](https://github.com/zhongyangchuwu/Zotero-Neo/blob/460cc5719fc155585a54c18d88f948830a6c2d54/tools/architecture.mjs) 与该阶段工作树，生产内容未变。计数定义见[复测方法](./README.md#复测性能和依赖)。
