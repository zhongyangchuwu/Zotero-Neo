# Neo 生态协议 v1

适用于 Zotero 11 特权插件。入口是 `Zotero.ZoteroNeo?.host`，先核对 `host.version === 1`。插件可单独安装、任意顺序启动；Neo 不加载第三方代码，也不替插件管理其业务状态。

## 1. 发现、启停与条目身份

先用 `Services.obs.addObserver` 订阅 `zotero-neo-host-changed`，再立即读取一次入口。通知的 `data` 为 `ready` 或 `retired`。每次重新读取，只在宿主实例变化时解绑旧实例、连接新实例。退出时移除观察者，调用自己持有的释放函数。

- `registerCapability({ id, version, providerId, instanceId, api })` 返回释放函数。`id` 用小写点分名称，`version` 为正整数，`providerId` 是插件 ID，`instanceId` 标识本次启动，`api` 是接口对象。同名不同版本可并存；相同名称和版本拒绝重复注册。
- `getCapability(id, version)` 精确返回上述描述符或 `undefined`。`onCapabilityChange(id, listener)` 不重放旧事件，返回退订函数。`listener({ kind, capability })` 收到 `ready` 时已可查询，收到 `retired` 时该实例已撤销。跨 `await` 后重新核对实例，不复用已退休的接口。
- Neo 发布 `figures.index@1`、`reader.selection@1` 后才通知宿主就绪；停用时移除入口，清空能力表，再通知退休。`Zotero.Neo.reader` 与 `host.reader` 共用同一实例；旧 `zotero-neo-reader-api-changed` 通知保留。Bases 在宿主存在时发布 `bases.workspace@1`，其 `api.open({ window?, mode? })` 与 `Zotero.ZoteroBases.api.open` 相同。只有宿主缺失时才探测旧接口，不能用旧全局绕过版本不匹配或能力退休。

Refs 在宿主存在时发布 `refs.document@1`。`api.getDocument({ libraryID, key })` 异步返回已打开 PDF 附件的离线书目和正文引文快照，`key` 必须是附件 key。找不到对应 Reader 或文档已失效时拒绝请求。快照只含数据，不包含 Reader、DOM 或可写入的文库对象。

`ZoteroItemRef = { libraryID: number; key: string }`。使用本机文库的正整数 ID 和八位大写字母或数字组成的条目 key。两个库的同名 key 是两个目标。不要传群组 ID、DOI、路径或从当前焦点推断文库。

```js
const host = Zotero.ZoteroNeo?.host;
const figures = host?.version === 1 && host.getCapability('figures.index', 1)?.api;
if (figures) {
  const items = selected.map(({ libraryID, key }) => ({ libraryID, key }));
  const admission = await figures.enqueueBatchIndex({ items, window, showProgress: true });
}
```

`enqueueBatchIndex({ items, window?, force?, showProgress? })` 返回入队结果 `Promise<{ queued, skipped }>`，不代表索引已完成。`openComparison({ items, window?, groupName? })` 返回 `Promise<void>`。`items` 可混合文献和 PDF 附件，按库解析父项，按实际附件去重；缺失、已删除或不可用的目标不向其他库重试。一次对比最多 12 个 PDF。`window` 指定界面归属，不决定条目身份。兼容入口 `Zotero.ZoteroNeo.api` 也接受 `items`，或单独传旧 `keys`；裸 key 和 `getIndexSummary(keys)` 只用于明确选中一个文库的窗口。

## 2. 命令与可撤销键位

`host.registerCommand({ id, title, surfaces, defaultBinding?, isAvailable?, run })` 返回释放函数。外部命令使用点分 ID，独立于内置 `ActionId`。`isAvailable` 和 `run` 接收 `{ window, surface, count }`；前者同步返回布尔值，后者可返回 `Promise<void>`。`main` 和 `reader` 在各自命令面板中显示可用命令，Reader 的 `window` 是发起按键的 PDF 视图。失效的面板项不得再执行。

- `bases.open` 默认 `<leader>ob`，在主窗口和阅读器打开工作区。命令面板优先显示插件命令；仅旧版 Bases 提供启动 API 时显示兼容项 `openZoteroBases`，未安装或停用时两项均不显示。原快捷键仍可提示安装或启用。工作区自身的 `bases.commands` 默认 `<C-k>`，Ctrl 与 Meta 采用同一记法。
- 第三方界面用 `attachCommandSurface(surface, window)` 显式接入，销毁时释放。先处理局部事件，再调用 `dispatchKey(event, { window, surface })`。返回 `true` 表示宿主已消费，不能二次执行。Neo 不从主窗口接管 `zoterobases` 标签页；`Escape`、输入法组合、编辑控件、原生 `select`、菜单和弹层先由局部界面处理。
- `isBindingClaimed(commandId, window?)` 只报告活跃界面上真正可用、无冲突的绑定。插件应传自己的窗口，并在 `onHandoverChange(listener)` 回调里重新查询。没有租约就走插件原快捷键；解绑、释放注册、窗口销毁或 Neo 停用后恢复。两个订阅接口都返回释放函数。
- `extensions.zotero-neo.bindings.leader` 默认 `<Space>`。在设置的「快捷键 → 前导键」修改；只接受一个有效键，排除数字、Escape、Tab、Shift+Tab 和 Backspace。原绑定 schema 不变，已有显式物理键不随前导键迁移。`extensions.zotero-neo.commands.bindings` 保存 JSON，如 `{"bases.open":"<leader>ob","bases.commands":null}`；`null` 解除外部绑定，不删除命令。内置绑定保留优先权，外部显式覆盖优先于默认值，同优先级冲突由后注册者取得。
- Refs 在 `reader` 注册 `refs.toggle-list`、`refs.jump-bibliography`、`refs.jump-back` 和 `refs.jump-forward`，默认键依次为 `Alt+R`、`Alt+B`、`Alt+Left`、`Alt+Right`。在 Neo 中使用 `Ctrl+O` / `Ctrl+I` 回溯全局历史；独立模式保留自己的前后位置。

## 3. 统一跳转

```js
const result = await host.jump.navigate({
  sourceWindow: mainWindow,
  source: 'refs.citation',
  target: { libraryID, attachmentKey, pageIndex, top, left },
  openInNewTab: false,
  signal,
});
```

`sourceWindow` 是确切的 Zotero 主窗口，`source` 为点分调用方名称。`target` 必须给 `libraryID`，并给 `itemID` 或 `attachmentKey`。二者同时存在时，ID 必须指向该附件或它的父项。普通条目定位文库行；附件默认复用该窗口匹配的标签，`openInNewTab: true` 要求新标签。`pageIndex` 从 0 开始，PDF 页内的 `top`、`left` 或 `rect: [x1,y1,x2,y2]` 必须带页码，矩形与点坐标互斥。`signal` 可选。

窗口的 `NavigationCoordinator` 捕获来源，串行执行并核验条目、标签和视口。真实位移只提交一次；`unchanged`、`unavailable`、`failed`、`cancelled`、`stale` 不入栈。以返回值的 `kind` 和 `recorded` 判定，不自行补写历史。`Ctrl+O` 后退、`Ctrl+I` 前进，恢复原分屏位置。Gallery 用 `neo.gallery` 和图框调用同一总线。

Bases 从工作区标签页打开内置 PDF 阅读器时以 `bases.open-pdf` 提交附件身份。返回表格后，仅当 `bases.workspace` 主动调用 `dispatchKey` 且没有局部命令命中，才按当前全局历史键位继续往返。外部阅读器和新窗口由 Zotero 处理。

## 4. Reader 槽位与样式

以下方法均位于 `host.reader`，注册后返回释放函数。注册属于本次插件生命周期，视图资源只属于对应文档，不能跨文档保存 DOM 或 PDF 私有对象。

- `getSelection()` 返回 `{ text, itemID, pageLabel, position }` 或 `null`。`registerSelectionAction({ id, label, isAvailable?, run })` 沿用现有选区动作注册表和返回值约定。
- `registerSidebarSection({ id, title, mount })` 在每个普通 Reader 的原生侧栏创建独立折叠区。`mount({ reader, window, root })` 同步挂载，可返回清理函数。分屏不重复挂载；文档替换、Reader 关闭或注销时先清理再移除容器。Tutor 不挂载。
- `registerOverlayOwner({ id, priority, owns })` 不得自行包装 `_getSelectableOverlay`。宿主每个 PDF 呈现只包一层。仅当指针命中原生内部链接时，按有限数值 `priority` 从高到低、同值按 ID 字典序，依次调用 `owns({ reader, window, pageIndex, x, y })`。首个同步返回 `true` 的 owner 屏蔽该处原生链接；抛错或未命中继续。内置 `neo.figures` 优先级为 0。其他链接照常处理，最后一个 owner 释放后恢复原方法。
- Refs 用 `refs.list` 挂载书目侧栏，用优先级 −10 的 `refs.citation` 声明引文热区。离线书目解析和测试由独立仓库 `Zotero-Refs` 维护。
- CSS 限定在自己的挂载根内，新增公共类分别使用 `.neo-*`、`.zb-*`、`.zr-*`；禁止覆盖宿主或其他插件的全局选择器。

## 5. 包、偏好、目录与更新

Manifest v2 的 `applications.zotero` 和 `browser_specific_settings.gecko` 必须给出相同 ID、兼容范围 `11.0` 至 `11.*` 和 `update_url`。Neo 沿用 `zotero-neo@zotero-neo`，Bases 沿用 `zotero-bases@zhongyangchuwu.github.io`。偏好使用 `extensions.zotero-<slug>.*`，插件私有数据放在 Profile 的 `zotero-<slug>/` 下，例如 `zotero-neo/paper-workbench/`、`zotero-neo/models/`、`zotero-bases/page-cache-v1/`。旧版缩略图首次使用时迁移，不移动用户文件。

Refs 的 ID 为 `zotero-refs@zhongyangchuwu.github.io`，更新清单与 Bases 采用相同的托管方式。配置使用 `extensions.zotero-refs.*`，可重建的书目快照和持久设置分别放在 `zotero-refs/cache/` 与 `zotero-refs/state/`，仅真正卸载时清理缓存。

| 新版本 | `updates.json` | `updates-beta.json` |
| --- | --- | --- |
| `X.Y.Z-beta.N`、`X.Y.Z-rc.N` | 不改 | 预发布 XPI，包内指向 Beta |
| `X.Y.Z` | 正式 XPI，包内指向 Stable | 同版本 `-beta-channel.xpi`，包内仍指向 Beta |

数段为无前导零的非负整数，最大 `2147483647`。清单按插件 ID 提供版本、下载链接、对应 XPI 的 `sha256:` 摘要和 Zotero 兼容范围。Neo 两个清单托管在 `main`；Bases 使用正式 Release 的 `updates.json` 和 `update-feeds` 分支的 `updates-beta.json`。安装正式版的 Beta 通道包不会退订；要切回 Stable，手动安装普通正式包。历史清单不重写已发布文件的字节或摘要。
