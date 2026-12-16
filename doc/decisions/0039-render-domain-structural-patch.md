# ADR 0039：RenderDomain 原子结构增量与端点边界

> 状态：Proposed，已在本地实现，待维护者确认
>
> 日期：2026-12-16
>
> 范围：Subsystem 作者接口、RenderManager 与 Renderer Store 的私有实现
>
> 关联：[ADR 0025](./0025-renderer-data-profile-v1-preimplementation-closure.md)、[ADR 0035](./0035-render-domain-existing-node-update.md)、[ADR 0038](./0038-render-data-runtime-pre-release-correction.md)

## 重新评估的依据

[ADR 0035 的 Reopen 条件](./0035-render-domain-existing-node-update.md#reopen)允许真实使用方证明需要结构型操作。一个保留大量静态数据的场景中，6 次临时元素出现和消失触发 12 次完整快照。每次消息约 128 万字符。现有 `update` 无法同时描述新节点和同帧属性变化，分开提交还会暴露中间状态。

[框架微基准](../30-development/render-patch.md)在相同最终树上比较了完整替换和结构增量。设备观察只说明使用需求。框架基准单独验证消息体积、处理时间和引用复用。

## 决策提案

1. 限定修订 ADR 0035 中“结构变化继续使用 replace”的约束。保留完整替换和现有节点更新，新增 `RenderDomain.patch({ ops, zIndex? })`。一次调用按数组索引顺序处理插入、删除、移动和属性或数据变更。后续操作可引用前一步插入的节点。整批成功后只提交一次。
2. `RenderDomainPatch` 和 `RenderDomainOperation` 属于 Subsystem 作者 API。RenderManager 在校验时构造协议操作。作者不控制 registry、domainId、generation、revision、消息选择、发送游标或确认机制。字段相似不要求作者依赖版本化的协议操作类型。
3. 入参的稠密数组按自有数据属性的数字索引读取，输出使用框架创建的普通数组。禁止借用调用方的 `map`、迭代器或派生数组构造器。否则可能跳过校验、保留可变引用，或使本地执行顺序与序列化顺序不同。插入子树和新值在提交前脱离调用方并冻结。
4. 延续 ADR 0025 的角色划分。Data 负责消息格式、静态校验、读写及连接终止。Subsystem 持有权威树和发布队列。Renderer 持有副本并检查版本连续性。两端分别管理索引、键历史、错误分类和最终提交。
5. 两端共用 `packages/render-internal/render-patch.ts` 的候选树算法。它只读取已校验的输入和当前索引，返回下一组根、变更索引项及删除键，不写入已提交状态。该目录没有 npm 清单。两个端点在构建时各自编译到 `dist/internal/shared`，使用包内相对导入。没有新增包、公开子路径或跨包私有导入。代价为两个包各携带一份小型实现，源码和语义测试仍可共同维护。

## 兼容性与取舍

- 沿用 [Render Update v1](../15-contracts/render-update-v1.md) 和 [Renderer Data Profile v3](../15-contracts/renderer-data-profile-v3.md)。首次及重连基线、同代键历史、版本连续性、事件屏障与不重放语义不变。纯 `update` 保持每个键最多一次的约束和现有快路径。
- 现有调用方无需改写 `replace`、`update`、`emit` 或 `close`。自行实现 `RenderDomain` 的类型替身需补齐 `patch`。移除开发提交 `fbf75a08` 中临时暴露的 Data 根导出 `stageRenderPatch`。该函数未进入 `v0.1.0-beta.2` 标签对应的接口。
- 不向业务开放候选树、历史键集合、索引、Store 或协议消息。避免两套独立的结构算法长期产生语义分歧。选择显式编辑列表，避免对完整业务树做自动差异比较。业务缓存、节点分配和显示策略仍由调用方决定。
- 作者输入错误同步抛出 `TypeError`。失败时树、索引、键历史、zIndex、版本与待发布队列保持原值。接收端仍区分协议错误与本地执行失败。Web Projector 只读已提交副本，共享引用是内部优化。

## 验证与重新评估

对新提交重新运行 M11、M13、包回归、PWA、干净构建及打包隔离检查。覆盖调用方数组钩子、协议往返后的操作顺序、回滚重试、事件和重连、未变分支复用。基准使用同一脚本交替测量两个构建。发布前另按[发布门禁](../30-development/releasing.md)执行同一提交的完整资格验证。

若出现现有协议无法表达的原子变更、端点语义分歧或真实兼容性冲突，再评估接口及实现边界。单个产品希望复用缓存不足以扩展框架职责。
