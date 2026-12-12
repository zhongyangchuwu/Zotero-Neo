# Neo 回归证据和成本基线

在仓库根目录运行 `npm run verify`。CI 先查依赖边界与类型，再把 Vitest 的实际通过记录与本目录的缺陷清单关联。删掉、跳过或改名后找不到已登记的测试会让检查失败。最后用小样本跑性能负载，检查结果与重复执行的一致性，不拿共享机器的墙钟时间做门槛。

## 怎样读历史清单

基线 `a2f47c44b456d32687de26931e7c50937363661b`。沿 `git log --reverse --topo-order` 检查 711 个提交、GitHub #1–376（119 个 Issue、257 个 PR）、328 条讨论及 2 条行内评审。按症状和约束分行，同一修复的提交、合并和报告可以有多个出处。一次故障有多个独立失效条件时分开记录。提案、无故障证据的版本调整、纯复验、测试夹具跟随改名不作为产品缺陷。清单也收录构建、验收及发布工具错误，不能用行数估计用户遇到故障的概率。

- [早期交互与重构](origins.tsv)：提交 1–453，含 #123 的实际修复；[模块与宿主](runtime.tsv)：454–610，合并点 #123 的重复记录已归入前表；[后续产品与交付](current.tsv)：611–711。
- TSV 各列依次为稳定编号、出处、失效现象、应保持的性质、证据等级、测试文件与运行标题片段。`%s` 对应参数化标题。`test` 为有直接行为断言，`partial` 只覆盖部分条件，`host` 依赖真实宿主，`gap` 未找到可依赖的自动断言，`retired` 已移除。`-` 表示没有绑定的 Vitest 证据。宿主脚本通过不会自动把一行算作 `test`。
- `tree` 对应 `tools/check-regressions.mjs` 的 Git 索引路径禁令，不计入行为测试。CI 检查包括符号链接在内的已跟踪路径；在没有 `.git` 的源码包里，`trackedFiles: null` 表示这项未执行。`--history` 还会用每行首个提交的真实错误目录树回放反例。
- `npm run regressions` 统计并检查格式。完整克隆还可执行 `npm run regressions -- --history`，核对 SHA 归属、97 个以 Fix/fix 开头的提交是否都能回溯。只对有明确前缀的集合做机械完整性承诺；无标题、无记录的历史行为无法用该分母证明穷尽。审查证据仍要判断断言是否覆盖实际故障，不能只看标题。

## 不变量与验证域

| 约束 | 可复核证据 | 不能据此推断 |
| --- | --- | --- |
| 核心、纯算法、写入操作不反向读取界面；私有类型留在 Toolkit | `npm run architecture`、`npm run lint`，检查静态依赖、模块环、私有入口、宿主全局与 DOM 构造器 | 反射访问与私有 API 下一版本的行为 |
| 生命周期内每个贡献只有一个当前负责方；退出后旧回调无权提交 | `module-host`、`reader-view-lifecycle`、`reader-host-key-bridge`、`bootstrap-lifecycle` | 原生窗口销毁的所有时序 |
| 命令的显示、前缀、执行都服从当前有效绑定；IME 和原生编辑保留输入 | `module-manifest-runtime`、`input-runtime`、`key-guide-runtime`、`main-focus-ownership` | 实体键盘和每种输入法 |
| 选择集只影响 Main 批处理；Reader 使用当前附件，笔记输入归原生编辑器；练习不能写库 | `state-machines` 对两个库各两个 ID 的 256 对集合检查原子切换，包括重复和非法 ID；`item-targets`、`notes-module`、两个宿主脚本 | 任意 Gecko 原生菜单、第三方扩展引起的写入 |
| 只有当前跳转的有效回执能提交，后退和前进不增加历史 | `state-machines` 用双栈模型对照三个标签与前后退的全部 3,125 条五步路径；三个在途调用的 6 种完成次序 × 4 个失效点 × 3 种失效方式。`jump-history` 另查重开、丢失和恢复 | 无限路径的形式证明、PDF 像素级复位 |
| 已接纳批注的目标和持久化不取决于输入框寿命 | `reader-annotations`、`reader-controller`，再用 `verify-reading.mjs` 立即关页查库 | 宿主崩溃、磁盘故障或未接纳的输入 |
| 改绑迁移保留取消语义，写入失败不提前推进；热重载不同于冷启动 | `preferences`、`neo-settings-json`、`module-startup`、`bootstrap-lifecycle` | 安装包真正覆盖更新或平台差异 |

这是有限验证、差分和实机观察，不是对整个插件的形式证明。表中省略后缀的测试位于 `tests/unit/*.test.ts`，模型在 `tests/contract/state-machines.test.ts`。

## 复测性能和依赖

- `npm run --silent architecture` 统计 `src/` 全部文件（含声明与本地化）、`assets/package` 的 XHTML 和 `manifest.json`。不计二进制 PDF/图标、第三方代码、构建输出、文档和测试。按 LF 归一化字节和物理行；另计非空行、TS/TSX 语法节点、类字段，以及 if、条件表达式、case、循环、catch 的合计。`npm run --silent architecture -- --graph` 输出 Mermaid，数字是跨目录的值导入/再导出数。一个目录可能同时收纳策略和契约，目录双向引用不等于运行时文件环。
- `npm run --silent bench > sample.json`，从同一台机器的独立进程比较。`first` 是该工作负载入表的第一轮，不是冷启动 Zotero；排除这轮和接下来三轮，取后续 25 次的中位数、最近秩 p95 与最大值（毫秒）。内存为强制 GC 前后相对初始堆的差值（字节，可负），受 JIT、共享缓存和 GC 影响；进程峰值 RSS 用 KiB。不要把短时循环的堆差当作常驻泄漏证明。
- [交互负载](../../tests/performance/interactions.ts)：交替启动两种配置、128 轮混合命令、12,000 篇文献加 400 个非文献候选、连续八次输入（含重复、零结果、清空）、同值输入、100 条结果上八次方向键。额外记录只预览五行的宿主子列表读取次数。[阅读负载](../../tests/performance/reading.ts)：挂载和释放视图、每轮 20 次挂载与 160 次重扫、16 页中 4 页含题注的冷/热图表识别、70 行文本上的 Flash 输入与选择。使用真实生产算法和组件，JSDOM、人工几何和宿主数据不包含真实布局、磁盘和跨域通信。
- 在[隔离开发配置](../../docs/DEVELOPMENT.md#本地-zotero-gui-迭代)中使用全新空库，只安装一个待测 XPI，开启仅本机 RDP，关闭邀请、保持文库在前台。按次序运行 `node tools/verify-tutor.mjs PORT PROFILE DATA` 和 `node tools/verify-reading.mjs PORT PROFILE DATA PDF`。路径都用 Zotero 所在系统的绝对路径，PDF 是 `assets/package/content/tutor.pdf` 的本地副本。第二个脚本**会写入两篇文献、一个附件和一条批注**，复跑请另开空库。脚本核对路径和初始库状态，通过 Gecko 输入，按实际出现的焦点、文本层、题注落页、选区和 SQL 持久化判定；采样间隔约 10 毫秒。首次阅读和已分析路径分开报告，不用单样本估计尾部。
