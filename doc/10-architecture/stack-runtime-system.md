# 栈式运行系统

> 层级：系统架构
> 状态：Active Design
> 稳定程度：Implemented / Qualified
> 主要定义：调用栈、Frame 生命周期、Activation、事务提交、Renderer projection 与 Runtime failure unwind
> 正式化：[Frame / Call Protocol v1](../15-contracts/frame-call-protocol-v1.md)、[Renderer Control v2](../15-contracts/main-renderer-control-v2.md)
> 最近复核：2026-11-29

本文描述当前 Frame/Stack authority；精确 wire/error/deadline/conformance 由 Frame/Call v1 定义。旧 Framework `InputTarget` 已从 Control v2 和 Main current model 移除。

## 1. Authority 与 Identity

Main 唯一拥有：

```text
frameId / subsystemKey / callerFrameId
Frame lifecycle/outcome
LIFO Stack
Activation epoch
normal transaction serialization
Renderer Control stack projection
failure unwind
```

Subsystem 只维护 local Frame context/mutation gate；Renderer 只观察 committed Control v2 projection。PID、Worker、connection、RenderDomain 或 DOM identity 不能替代 Frame identity。

`frameId` 与 `activationId` 在 Session 内 unique/never reused；`callerFrameId` 和 `subsystemKey` 对一 Frame immutable。

## 2. Lifecycle

```text
starting → active ⇄ suspended → closing → closed
```

稳定状态：Stack empty，或 exactly one active Frame = Stack Top，所有更低 live Frames suspended。Transaction/recovery gap 中可以暂时 zero active。

Active Frame 有 exactly one current Activation；其他 lifecycle 无 current Activation。Activation 是当前 Frame work 与 call/return continuation 的 fresh epoch，不是 resumable token。

## 3. Initial Frame

```text
allocate F0 starting
Stack = [F0]
→ frame.initialize ACK
→ mint A0
→ frame.activate(F0,A0) ACK
→ commit F0 active/A0
→ publish Control v2 stack snapshot
```

ACK-before-publication。Renderer 只有在 committed snapshot 后才能从 Top Frame 派生 trusted Presentation Event destination lease。

## 4. Call Acceptance

从 `F1/A1 active Stack Top` 接受合法 call 时，Main 原子执行：

```text
revoke A1 permanently
F1 → suspended(cause=child-call)
allocate F2 starting / caller=F1
push F2
commit/publish updated stack
```

Main 先完成 call Response，再发 dependent child initialize/activate：

```text
call Response
→ frame.initialize(F2)
→ mint A2
→ frame.activate(F2,A2) ACK
→ commit/publish F2 active/A2
```

Old A1 永不恢复。

## 5. Return Acceptance

从 `F2/A2 active Top` 接受 return 时：

```text
store immutable F2 outcome
revoke A2
F2 → closing
commit/publish
```

先完成 return Response，再：

```text
frame.close(F2) ACK
→ F2 closed/pop
→ mint fresh A3
→ frame.resume(F1,A3,F2,outcome) ACK
→ commit/publish F1 active/A3
```

Accepted outcome 不可覆盖或回滚。

## 6. Administrative Suspend

`frame.suspend` 是 Main explicit administrative operation，不用于 ordinary child call。Success 后 current Activation revoked，Frame 进入 `suspended(cause=administrative)`。v1 没有 generic normal reactivation；后续只 close/failure cleanup。

## 7. Commit Evidence 与 Mutation Gate

```text
Success Response → known committed
Explicit Error   → contract-defined known no-commit or fatal
Timeout/loss     → applied/not-applied ambiguous → Runtime failure
```

无 application retry/replay/idempotency journal。Subsystem outbound `frame.call`/`frame.return` pending 时阻止第二个 control mutation；只有明确 recoverable pre-commit error 才能在仍 current 的 Activation 上继续。

Main 必须 complete `frame.call` Response before child initialize/activate，complete `frame.return` Response before close/resume，避免依赖 same-Subsystem nested request reentrancy。

## 8. Runtime Failure Unwind

Main 对 failed Runtime set：

```text
find lowest live Frame whose subsystemKey failed
→ root..top suffix doomed
→ cleanup Top→Bottom
→ failed Runtime Frames logical retire
→ healthy descendants best-effort close
→ cleanup failure may expand failed set
→ repeat to fixed point
→ preserve accepted root outcome, otherwise synthesize failure
→ resume direct healthy caller with fresh Activation or leave Stack empty
```

同一 Runtime 多次出现在 Stack 时取最低 occurrence。Renderer、Subsystem、Platform 不得自行计算 unwind root。

## 9. Presentation / Render / Data Independence

Frame/Activation 只通过 Control v2 提供 current topology。Presentation Interest 由 Subsystem Frame-scoped listener 拥有；它不改变 Stack/Activation。Top Frame Event 必须同时满足 current Control lease、Data `/3` binding 和 Interest，old Activation Event 不能投递到 fresh Activation。

```text
Frame create  != Data create
Frame close   != Data retire
Frame active  != Render visible
Frame suspend != Render hidden
Frame close   != RenderDomain destroy
```

Data reconnect 不能证明 Frame RPC commit，也不能恢复 revoked Activation。RenderDomain owner 决定 domain lifetime；Main 不以 Stack visibility 直接控制 DOM。

## 10. SDK Projection

`@loomrealm/subsystem` 可以把 child call/return 映射为 async continuation，但必须保留：

```text
child terminal Outcome resolves call result
recoverable pre-commit rejection may reject
Runtime-fatal/ambiguous must not re-enter business continuation
```

## 11. Final Invariants

1. Main 是 Frame/Stack/Activation 唯一公共 authority；
2. Frame/Activation identity never reused；
3. stable Stack 至多一个 active Top；
4. first activate/resume 使用 fresh Activation；
5. accepted call permanently revokes caller old Activation；
6. accepted outcome cannot roll back；
7. response-before-dependent-RPC and ACK-before-Control-publication；
8. timeout/loss ambiguity is Runtime-fatal with no retry；
9. failure unwind uses lowest failed occurrence and whole suffix；
10. Presentation Interest does not own control authority；
11. Frame/Data/Render lifetimes remain independent；
12. SDK cannot turn Runtime-fatal into ordinary catch-and-continue business flow。
