# RenderDomain 结构增量与微基准

## 如何选接口

| 场景 | 调用 | 本地语义 |
| --- | --- | --- |
| 建立场景、整场切换 | `scope.createRenderDomain(state)`、`domain.replace(state)` | 校验并持有完整状态 |
| 只更新现有节点 | `domain.update({ nodes, zIndex })` | 每个 key 至多一次，保留原有按路径复制的快路径 |
| 局部增删、移动，或同批更新属性和数据 | `domain.patch({ ops, zIndex })` | 按顺序求值，整批一次提交，允许后续操作引用新节点 |

`@loomrealm/subsystem` 导出 `RenderDomainPatch` 类型。三个接口均可在未连接时维护本地状态。两个增量接口的 `zIndex` 均可省略，提供时必须为安全整数。`patch` 要求提供稠密的 `ops` 数组，空数组仅允许配合 `zIndex`。代码中缺省字段应直接省略，显式传入 `undefined` 会被拒绝。

- `insert` 提供完整 `node` 子树、`parentKey` 和 `beforeKey`。`parentKey: null` 选择根列表，`beforeKey: null` 表示追加。整棵子树的键都必须可用。
- `move` 提供 `key` 和相同的两个位置字段。先摘下子树，再在目标列表中解析直接兄弟。不能移到自己或后代之下。节点的键和标签保持不变。
- `remove` 提供 `key`。删除会消费当前子树所有键，同一 wire domain 内不可复用。同代重连保留这段历史。
- `update` 提供 `key` 和至少一项 `attrs` 或 `data`。每项用 `set`、`remove` 改顶层成员，同一项内不得重叠。删除的成员必须存在。嵌套对象按顶层字段替换。协议细节见 [Render Update v1](../15-contracts/render-update-v1.md)。

无效输入同步抛出 `TypeError`，树、索引、键历史、zIndex 与发布队列保持不变。调用成功表示本地提交。已建立基线且没有待合并快照时，一批发布一条 `render.patch`，revision 前进 1。首次基线完成前或已有可合并快照时，状态变化可折入快照。`emit` 阻止后续状态并入事件之前的快照。重连先发 registry，再用当前完整状态建立 revision 1 的基线，不重放旧事件。

## MSC 接入示例

以下是 World Travel 与 Boss Battle 可共用的调用示例。这里假设 MSC 已缓存本次场景的节点身份、顺序和已发布值，能生成按依赖排序的编辑列表。示例中的 `batch` 是业务侧暂存结果。

```js
function publishProjection(domain, batch) {
  const { edits, updates, zIndex } = batch;
  const layer = zIndex === undefined ? {} : { zIndex };
  if (edits.length) {
    domain.patch({
      ...layer,
      ops: [...edits, ...updates.map(update => ({ op: "update", ...update }))],
    });
  } else if (updates.length || zIndex !== undefined) {
    domain.update({ ...layer, nodes: updates });
  }
  batch.commitCache();
}

publishProjection(domain, {
  edits: [
    { op: "remove", key: expiredKey },
    { op: "insert", node: freshLabel, parentKey: sceneKey, beforeKey: null },
    { op: "move", key: actorKey, parentKey: sceneKey, beforeKey: freshLabel.key },
  ],
  updates: [
    { key: actorKey, attrs: { set: { x: "240" } }, data: { set: { tick: 37 } } },
    { key: sceneKey, attrs: { set: { "camera-x": "120" } } },
  ],
  commitCache: () => staged.commit(),
});
```

MSC 应在同一模拟帧汇总相机、排名、布局和动态对象的变化。合并同键的更新，过滤已删除目标。若删除父节点时要保留某个孩子，先移出该孩子。创建锚点后才能使用它。依赖更复杂时直接按所需顺序构造 `ops`，包括穿插的 `update`。只有引用变化时先检查实际改变的字段，避免重发整张地图或动画表。槽位常驻时可更新其显示状态，删除后再创建则分配新键。发布抛错时保持缓存原样，沿用业务事务的失败处理。

框架只接收已确定的变更。静态资源缓存、动态节点生命周期、层级和排名规则由 MSC 决定。本轮未改游戏项目。手写的 `RenderDomain` 类型替身需要补充 `patch` 方法。升级时配套构建 data、subsystem 和 renderer，沿用 Renderer Data Profile v3。独立基线 `f2a2440a` 已在工作区补入下游 `13f357b3` 的两个 PWA 文件，安装上限为 16,384 条内容、512 MiB 总量，单对象仍为 64 MiB。

## 成本边界

两端通过 `stageRenderPatch` 暂存变化的节点、位置和删除键。仅复制受影响的祖先与兄弟列表，移动时检查目标祖先链。大列表中间插删仍要更新后续兄弟的位置，删除仍要遍历移除的子树。历史键集合随已消费的键增长。未变的子树和嵌套数据保留引用。引用共享属于实现优化，业务不应据此判断是否收到更新。

Web Projector 对相邻两次实际投影的可信 Store 树做比较。根顺序和域元数据稳定时，局部结构变化按键匹配孩子，跳过共享分支。跨父节点移动会核对相关分支。根结构、层叠、资格或代际改变时仍执行完整协调，保持全局顺序。相同数据引用直接跳过深比较，等值的新对象仍需比较。

## 2026-12-16 本地测量

Windows x64，AMD Ryzen AI 9 365，Node.js 24.19.0，npm 10.9.2。基线为 `f2a2440a`，新实现为同一工作区的结构增量改动。基准脚本 Git blob 为 `2e16c95f`，新版 stage、Store 和 Manager 源文件分别为 `8b494840`、`74fc63b5`、`b882b0f5`。在两个版本的独立目录中使用同一份 `scripts/benchmark-render-patch.mjs`。旧版需先放入该脚本，会自动跳过尚未实现的 author patch。

```sh
corepack npm ci
corepack npm run test:m11:qualification
node scripts/benchmark-render-patch.mjs 50
```

每组预热 5 批，再测 50 批。静态分支含 256 个节点，每节点 16 条带长字符串的记录。另有 48 个活动节点和 1 个临时节点。结构负载每批删除一个临时节点、将最后一个活动节点移到首位并追加新临时节点。混合负载还对 12 个活动节点同时改属性和数据。每轮校验动态分支和版本，结束时核对整树。复用统计要求前后静态分支根和首个节点的嵌套数组同时保持引用。

### 本地发布到 Store

包含同步 author 调用、真实 Profile 编解码、Store 提交。用内存发送替身捕获消息，记录 UTF-8 字节数中位数。计时排除场景构造、初始快照、队列等待、实际传输、DOM、绘制和断言。P50 与 P95 使用最近秩。

| 负载 | 版本及接口 | 字节 | P50 ms | P95 ms | 复用批次 |
| --- | --- | ---: | ---: | ---: | ---: |
| 结构 | 旧 replace | 1,214,417 | 20.5544 | 40.9710 | 0/50 |
| 结构 | 新 replace | 1,214,417 | 18.4698 | 21.3687 | 0/50 |
| 结构 | 新 patch | 311 | 0.0610 | 0.0876 | 50/50 |
| 混合 | 旧 replace | 1,214,481 | 18.6490 | 20.6263 | 0/50 |
| 混合 | 新 replace | 1,214,481 | 18.4554 | 21.8316 | 0/50 |
| 混合 | 新 patch | 1,295 | 0.2330 | 0.2929 | 50/50 |
| 纯更新 | 旧 update | 1,053 | 0.2592 | 1.8744 | 50/50 |
| 纯更新 | 新 update | 1,053 | 0.1698 | 0.2070 | 50/50 |

### 相同补丁单测 Store

两版都已有接收协议。直接提供同样的操作，只测 `onPatch`，排除发布和编解码，隔离接收端实现的影响。

| 负载 | 字节 | 旧 P50 / P95 ms | 新 P50 / P95 ms | 旧 → 新复用批次 |
| --- | ---: | ---: | ---: | ---: |
| 结构 | 311 | 1.1935 / 1.8737 | 0.0148 / 0.0286 | 0 → 50 |
| 混合 | 1,295 | 1.0600 / 1.3495 | 0.0411 / 0.0538 | 0 → 50 |
| 纯更新 | 1,053 | 0.0207 / 0.1594 | 0.0204 / 0.0988 | 50 → 50 |

单机单轮小样本会受 JIT、GC 和调度影响。纯更新的主要验证点是消息大小、路径复制和数据复用保持稳定。该基准不覆盖产品首帧资格或下游设备表现。MSC 接入后需在同一构建、地图和设备条件下另测临时节点出现及消失时的快照数、消息处理窗口、超过 100 ms 的帧间隔及最长状态更新间隔。
