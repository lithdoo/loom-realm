# Hostra Game Launcher / Node Subsystem Runner Profile v1

> 层级：正式契约 / Hostra Launch Profile  
> 状态：Active / Normative  
> Profile Version：1  
> M6 Runtime Slice：Frozen / Implemented / Qualified；conditional Electron-composition execution corrected by [ADR 0033](../decisions/0033-electron-hostra-run-as-node.md)  
> M8+ Data / M12+ Content slices：Implemented / qualified on their owner milestones  
> Shared State slice：Implemented / dedicated Hostra binding / independently qualified
> M6 冻结日期：2026-09-02  
> 依赖：[Game Package v1](./game-package-v1.md)、[Shared State v1](./shared-state-v1.md)、[Subsystem Control v1](./subsystem-control-protocol-v1.md)、[Runtime Control Profile v1](./runtime-control-profile-v1.md)、[Renderer Data Profile v1](./renderer-data-profile-v1.md)、[ADR 0020](../decisions/0020-game-entry-consumer-boundary.md)  
> 相关：[ADR 0033](../decisions/0033-electron-hostra-run-as-node.md)、[ADR 0034](../decisions/0034-hostra-owned-desktop-composition.md)  
> 最近复核：2026-10-05

本文使用 `MUST`、`MUST NOT`、`SHOULD`、`MAY` 表达规范强度。

> **本 Profile 描述 `@loomrealm/game-launcher-hostra` 的 PREPARE + Node Runner contract。它不描述 external `lithdoo/hostra` Electron shell/window manager。Canonical M15 outer composition由 ADR0034 + M15 physical SSOT拥有。Shared State v1 使用独立 binding 与 qualification，且不扩大历史 M6/M8/M12/M15 evidence。**

核心原则：

> **Hostra Launcher 是 Hostra launch-profile Runtime-product Game Entry consumer。它在任何 Subsystem Runtime side effect 前完成 common Game validation、Hostra executable binding、安全 preflight、immutable HostraLaunchPlan，并分别投影 Main 的 LogicalGameBootstrap 与 Shared State 的 PreparedSharedStateDefinition。Host-owned Node Runner 是唯一 business Runtime process entry；它只安装 Runtime-scoped SharedStateClient，不拥有 SharedStateAuthority。**

---

## 1. Milestone Applicability

Profile v1 是跨 milestone 累积契约，不要求 M6 创建尚无消费者的未来 capability。

```text
M6
    Game PREPARE
    HostraLaunchPlan
    LogicalGameBootstrap
    Node RuntimeHosting
    Node Runner
    Runtime Control WebSocket
    physical Runtime supervision/termination

M8+
    Runner provisioning capability
    Subsystem Data binding/provisioning

M12+
    ContentClient / Content integration

Shared State v1 slice
    validate Game Entry optional state through Game Package
    project PreparedSharedStateDefinition
    Session SharedStateAuthority READY barrier
    Runtime-scoped SharedStateClient binding
```

因此：

```text
M6 MUST NOT create dormant provisioning IPC merely for future conformance
M6 Runtime slice conformance != full future Profile v1 capability completion
historical M6/M8/M12/M15 qualification != Shared State qualification
```

Sections explicitly describing later capability additions do not retroactively change frozen historical implementation evidence。

---

## 2. Runtime Product Flow

Current + Shared State prepared target：

```text
Hostra installation
        ↓
Hostra Launcher PREPARE
    ├── @loomrealm/game-package
    │      validates optional state document
    ├── launch.hostra.json
    ├── exact Subsystem key-set join
    ├── all module/security preflight
    ├── current trusted process.execPath / Runner preflight
    ├── immutable HostraLaunchPlan
    ├── immutable LogicalGameBootstrap
    └── immutable PreparedSharedStateDefinition
        ↓
PreparedHostraGame
        ↓
session-scoped composition installs plan
        ↓
construct SharedStateAuthority from prepared State
→ optional validated Load current overrides
→ Shared State READY
        ↓
existing Main launch({subsystemKey, bootstrapToken})
        ↓
plan-bound RuntimeHosting
        ↓
attempt-local WS + Host-owned Node Runner
        ↓
install Runtime-scoped SharedStateClient
        ↓
selected Definition Module
```

```text
PREPARE valid
!= Shared State READY
!= Runner spawned
!= business module imported
!= connected
!= identified
!= ready
```

Business Runtime side effect requires PREPARE complete + Shared State READY once the Shared State slice is implemented。

Product application MUST NOT be required to call `@loomrealm/game-package` before Hostra Launcher。

---

## 3. Hostra Launch Manifest

Installation convention：

```text
launch.hostra.json
```

Normative model：

```ts
interface HostraLaunchManifestV1 {
  readonly formatVersion: 1;
  readonly subsystems: readonly HostraSubsystemBindingV1[];
}

interface HostraSubsystemBindingV1 {
  readonly key: string;
  readonly module: string;
}
```

The manifest only selects installation-local business implementation artifacts。

MUST NOT configure/replace Host policy：

```text
Node/Runner executable
Runner entry
shell
arbitrary argv/flags
env
ELECTRON_RUN_AS_NODE
NODE_OPTIONS / NODE_PATH
Control endpoint
bootstrap token
Data endpoint/ticket
Content credential
Shared State endpoint/credential/persistence policy
Supervisor policy
absolute path
external URL
```

Shared State namespace/key/value MUST NOT appear in Hostra Launch Manifest as executable configuration；they remain Game Package document/business facts。

---

## 4. Game Entry Consumption / Prepared Projection

Launcher MUST own Runtime-product common Game validation：

```text
read <installationRoot>/game.json
→ @loomrealm/game-package parse/validate
→ internal ValidatedGameEntryV1 document fact
```

Validated Game representation MUST NOT be required from product caller and MUST NOT be passed to Main。

Hostra source representation remains：

```text
HostraGameSource { installationRoot }
```

No universal cross-platform GameSource abstraction is required by v1。

After common validation + Hostra preflight, Launcher owns two logical projections：

```text
ValidatedGameEntryV1.initial/subsystems
    → LogicalGameBootstrap

ValidatedGameEntryV1.state
    → PreparedSharedStateDefinition
```

`SharedStateGameDefinitionV1` is a Game Package document type。It MUST NOT be passed directly to SharedStateAuthority as runtime bootstrap ABI。`PreparedSharedStateDefinition` is owned by Shared State semantics and MUST be detached/immutable/platform-neutral。

---

## 5. Exact Key-set Join

Before HostraLaunchPlan construction：

```text
keys(GameEntry.subsystems)
=
keys(HostraLaunchManifest.subsystems)
```

Errors：

```text
Game key missing Hostra binding
    → PLATFORM_BINDING_MISSING

Hostra binding for undeclared Game key
    → PLATFORM_BINDING_UNDECLARED

duplicate Hostra binding key
    → PLATFORM_LAUNCH_MANIFEST_INVALID
```

Ordering MAY differ。Runtime identity always comes from logical key；module path is never a second identity。

Shared State Record identities do not participate in executable key-set join。

---

## 6. Hostra `module` Grammar

`module` is relative to trusted Installation Root and MUST：

1. be non-empty；
2. be ASCII；
3. use `/` as the only directory separator；
4. not start/end with `/`；
5. contain no empty segment；
6. contain no `.` / `..` segment；
7. contain no `\\`；
8. contain no `:`；
9. contain no NUL/control char；
10. have the `.mjs` suffix.
11. Each segment MUST match `^[A-Za-z0-9][A-Za-z0-9._-]*$`. The target filesystem determines the representable path and segment lengths.

Reject examples：

```text
../subsystem.mjs
./subsystem.mjs
/subsystem.mjs
C:/game/subsystem.mjs
file:///subsystem.mjs
https://example/subsystem.mjs
foo\\subsystem.mjs
foo//subsystem.mjs
foo/subsystem.js
foo/subsystem.cjs
```

---

## 7. Module Resolution and Installation Stability

Launcher MUST：

```text
validate logical module syntax
→ resolve under canonical Installation Root
→ reject symlink/junction/reparse escape in path chain
→ canonical containment verification
→ require regular file
→ require .mjs
→ create host-private resolved module fact
```

Conceptual resolved fact：

```ts
interface ResolvedHostraSubsystemModuleV1 {
  readonly subsystemKey: string;
  readonly logicalModule: string;
  readonly physicalModule: string; // launch-profile private
}
```

`physicalModule` MUST NOT enter Game Entry、LogicalGameBootstrap、PreparedSharedStateDefinition、Main authority、Shared State values、Renderer、Frame、Data、Render or business payload。

M6 freezes：

> **Prepared installation MUST remain stable for the lifetime of the prepared Platform Session.**

Installation update/replacement/switch requires a new Session + new PREPARE。Live executable mutation/content-addressed executable identity is outside M6。

---

## 8. M6 Node Runtime and Runner Policy

Hostra launch profile keeps one trusted executable-selection rule：

```text
Runner executable = canonical process.execPath
supported embedded Node = process.versions.node major >= 20
Runner entry = package-owned dist/runner/entry.js
```

There is no public or manifest-selected Node executable。

Physical start mode is determined only by the **trusted RuntimeHosting composition process**：

```text
ordinary Node composition
    process.execPath RunnerEntry

conditional Electron composition (ADR0033)
    host synthesizes ELECTRON_RUN_AS_NODE=1
    process.execPath RunnerEntry
```

ADR0033 is conditional：it applies only when this RuntimeHosting composition process itself is Electron。It preserves the same Node Runner model rather than adding a second RuntimeHosting。

Canonical M15 under ADR0034 runs this launch profile inside the plain-Node LoomRealm `HOSTRA_SUBCMD` process, so M15 uses the **ordinary Node composition** branch。The external Hostra shell's Electron process is not this RuntimeHosting composition process。

PREPARE MUST statically verify：

```text
process.versions.node major >= 20
process.execPath canonical regular file
POSIX executable access
package-owned Runner entry canonical regular file
```

No Runner/business execution is permitted for this preflight。

If a real product uses the conditional Electron composition branch, that product MUST separately qualify its Electron build's `runAsNode` capability；that requirement is not part of canonical M15 qualification after ADR0034。

Frozen Runner policy：

```ts
interface HostraRunnerPolicyV1 {
  readonly helloDeadlineMs: number;
  readonly frameDeadlineMs: number;
  readonly terminalCleanupDeadlineMs: number;
  readonly terminationGraceMs: number;
}
```

Values MUST satisfy：

```text
helloDeadlineMs             integer in [1, 2_147_483_647]
frameDeadlineMs             integer in [1, 2_147_483_647]
terminalCleanupDeadlineMs   integer in [1, 2_147_483_647]
terminationGraceMs          integer in [1, 2_147_483_647]
```

PREPARE validates this domain before any Runtime side effect。

M6 Control protocol versions are fixed：

```text
[1]
```

Product composition MUST ensure：

```text
terminationGraceMs < Main terminationDeadlineMs
```

---

## 9. Immutable HostraLaunchPlan

Plan MAY freeze only after：

```text
Game Entry valid
Hostra manifest valid
exact key-set join valid
all logical module paths valid
all modules safely resolved
current process.execPath / embedded Node supported
package-owned Runner entry available
Runner policy valid
```

Conceptual model：

```ts
interface HostraLaunchPlanV1 {
  readonly canonicalInstallationRoot: string;
  readonly canonicalNodeExecutable: string;
  readonly runnerEntry: string;
  readonly runnerPolicy: HostraRunnerPolicyV1;
  readonly runtimes: readonly ResolvedHostraSubsystemModuleV1[];
}
```

`canonicalNodeExecutable` retains its historical field name；its value is canonical trusted `process.execPath`。In the conditional Electron branch the same executable enters Node mode through host-owned environment, not by changing plan shape。

Plan MUST be deeply immutable plain data。

Before plan + logical projections are complete：

```text
MUST NOT spawn Subsystem Runner
MUST NOT import Definition Module
MUST NOT establish Runtime Control WS
```

Ordinary launch MUST NOT re-read Game/manifest or re-resolve selected module policy。

---

## 10. Main / Shared State Prepared Projections

Main projection：

```ts
interface LogicalGameBootstrap {
  readonly subsystemKeys: readonly string[];
  readonly initial: {
    readonly subsystemKey: string;
    readonly input: JsonValue;
  };
}
```

Shared State sibling projection：

```ts
interface PreparedLogicalGame {
  readonly main: LogicalGameBootstrap;
  readonly state: PreparedSharedStateDefinition;
}
```

`LogicalGameBootstrap` MUST preserve exact Game logical topology/input semantics and MUST NOT contain：

```text
formatVersion
validated Game brand/model
Shared State records
module/logicalModule/physicalModule
HostraLaunchPlan
Node/Runner/process material
```

`PreparedSharedStateDefinition` MUST contain only Shared State prepared baseline facts allowed by Shared State v1 and MUST NOT contain：

```text
Game Package formatVersion/document brand
HostraLaunchPlan/module/path
Runtime revision/version
Frame/Activation/InputTarget
```

Prepared result MUST NOT be released until HostraLaunchPlan + both logical projections are complete and immutable。

Shared State physical realization remains independent from projection：Hostra uses its dedicated private State WebSocket plane；this rule does not create a universal transport。

---

## 11. RuntimeHosting Boundary

Existing M5 platform port remains authoritative：

```text
launch({subsystemKey, bootstrapToken}, signal)
→ HostedRuntime
```

Main MUST NOT pass GameEntry、manifest、module/path、Node flags、PreparedSharedStateDefinition、Shared State value/revision or Hostra material。

No public `launchId` is required。Internal attempt ids MAY exist for diagnostics but are not Runtime identity/protocol/request material。

RuntimeHosting owns physical creation facts only；it does not own Frame/Activation/InputTarget/Runtime ready/failure unwind authority，也不拥有 Shared State Record/OCC/Session-terminal policy。

---

## 12. Attempt-local Runtime Establishment

Each launch owns exactly：

```text
one child process
one 127.0.0.1:0 WebSocket listener
one base64url(randomBytes(32)) path capability
one valid accepted Control connection
one single-use MainRuntimeControlBinding.acquire()
one terminal child exit fact
```

WS listener MUST be listening before Runner spawn。

Only exact attempt path may upgrade。Wrong paths MUST be rejected without consuming the valid connection slot。

```text
WS capability != bootstrapToken != Runtime identity
```

MUST NOT add query-token、Authorization or custom transport hello。Existing Runtime Control `subsystemKey + bootstrapToken` owns identification/authentication。

Shared State binding is a separate Runtime-scoped capability and MUST NOT be encoded as Runtime Control identity/auth material。

---

## 13. Child Event Ordering and Launch Abort

Frozen creation sequence：

```text
runnerEnv = strict copied allowlist + Hostra reserved material
if trusted RuntimeHosting composition process is Electron:
    runnerEnv.ELECTRON_RUN_AS_NODE = "1"
child = spawn(process.execPath, [RunnerEntry], shell=false, env=runnerEnv)
→ synchronously install spawn/error/exit observers
→ only then await spawn-or-error
```

`ELECTRON_RUN_AS_NODE` MUST NOT come from Game/manifest/caller environment。

Canonical facts：

```text
spawn event = OS process creation succeeded
exit event  = actual process termination authority
close event = stdio/resource closure diagnostic only
```

Errors before ownership transfer include：

```text
PROCESS_SPAWN_FAILED
PROCESS_EXITED_DURING_BOOTSTRAP
```

Launch AbortSignal owns the physical attempt only before ownership transfer：

```text
abort while pending
→ mark attempt abandoned first-wins
→ close WS server
→ force-converge any spawned child
→ retain exit observation until actual exit
→ never return HostedRuntime
```

Abort cleanup MUST continue even when outer Main deadline already rejected。No abandoned attempt may leave live listener/child indefinitely。

---

## 14. Runtime Control Binding / Ready

`runtimeControl.acquire(signal)` is single-use：

```text
first call → wait exact attempt connection → return MessageCarrier
second call → reject
```

Abort before connection closes listener and rejects acquire。Child exit before acquire rejects acquire。Carrier loss does not permit same-attempt reconnect。

```text
spawned != connected != identified != ready
```

RuntimeHosting owns spawned/connected；existing Runtime Control/Main own identified/ready。

Shared State READY is a sibling Session bootstrap condition and MUST NOT be inferred from Runtime Control connected/identified/ready。

---

## 15. Runner Bootstrap Context

The parent writes the UTF-8 bootstrap JSON to the child’s private stdin pipe and closes the writer. The Runner consumes the pipe to EOF before loading any business module.

Normative envelope：

```ts
interface HostraNodeRunnerBootstrapContextV1 {
  readonly version: 1;
  readonly subsystemKey: string;
  readonly physicalModule: string;
  readonly controlEndpoint: string;
  readonly sharedStateEndpoint: string;
  readonly bootstrapToken: string;
  readonly controlProtocolVersions: readonly [1];
  readonly helloDeadlineMs: number;
  readonly frameDeadlineMs: number;
  readonly terminalCleanupDeadlineMs: number;
}
```

The Runner MUST validate the closed envelope and all field types. The encoding has no product byte budget.

MUST NOT contain：

```text
GameEntryV1 / LogicalGameBootstrap / PreparedSharedStateDefinition
Shared State business values/revision/version
Frame/Activation
business initial input
Renderer/Data material
Content bearer
```

The dedicated Shared State endpoint belongs to the concrete composition. Shared State operations use that endpoint independently of Runtime Control.

Runner MUST consume/scrub Control bootstrap before business import：

```text
read private stdin pipe to EOF
→ parse/validate/freeze local context
→ release encoded text
→ only then import business module
```

---

## 16. Safe Runner Environment

Parent-env allowlist remains copy-if-defined only：

```text
PATH
HOME
USERPROFILE
HOMEDRIVE
HOMEPATH
TMPDIR
TMP
TEMP
SystemRoot
WINDIR
```

Host-owned values MAY then be synthesized：

```text
LOOMREALM_HOSTRA_SESSION_EVENTS_ENDPOINT
LOOMREALM_HOSTRA_CONTENT_ACCESS     // M12+ when supplied
ELECTRON_RUN_AS_NODE=1             // conditional Electron RuntimeHosting composition only
```

No arbitrary parent env is inherited by default, including：

```text
NODE_OPTIONS
NODE_PATH
npm_*
HOSTRA_RPC_TOKEN
application credentials
arbitrary secrets
```

External Hostra shell credentials MUST NOT leak merely because canonical M15 LoomRealm Desktop is its `HOSTRA_SUBCMD` child；the launch profile's child env remains this strict allowlist + explicitly frozen LoomRealm host-owned values。

Shared State binding material MUST NOT reuse Content bearer、Data ticket、bootstrapToken or external Hostra credential。

---

## 17. Host-owned Node Runner — M6 + Current Role Slices

Only process entry remains the package-owned Runner：

```text
ordinary Node RuntimeHosting composition:
    process.execPath <package-owned Runner Entry>

conditional Electron RuntimeHosting composition (ADR0033):
    ELECTRON_RUN_AS_NODE=1 process.execPath <package-owned Runner Entry>
```

Canonical M15 uses the first branch because LoomRealm Desktop is a plain Node `HOSTRA_SUBCMD` under ADR0034。

```text
shell = false
cwd   = canonical Installation Root
```

Business Definition Module is never argv entry。

Current M6 sequence：

```text
consume/scrub Control bootstrap
→ validate bootstrap
→ convert exact physical .mjs to file URL
→ import exact module once
→ require default export
→ accept SubsystemDefinitionFactory candidate
→ establish Runtime Control WS MessageCarrier
→ create RuntimeControlBinding + DeadlineScheduler
→ runSubsystem(...)
```

Shared State v1 adds only role-local capability installation before business Definition can observe scope：

```text
Shared State already READY at Session level
→ concrete composition establishes Runtime-scoped SharedStateClient binding
→ Runner passes binding/client into @loomrealm/subsystem/host
→ Business Definition observes scope.state
```

Runner MUST NOT：

```text
create SharedStateAuthority
parse GameEntryV1.state / PreparedSharedStateDefinition
interpret Shared State namespace/value
require Frame/Activation to authorize state.commit()
map State binding loss to Main Runtime/Session failure by itself
```

Runner MUST NOT fallback to package main、directory index、CommonJS、alternate module or arbitrary argv。

M6 historical `runSubsystem` received Runtime Control capability only。Subsystem Data binding is M8+；Content integration is M12+；Shared State v1 is now a separately implemented/qualified slice。

---

## 18. Definition Module ABI

Selected module MUST：

```text
load as ESM .mjs
have default export
be accepted as SubsystemDefinitionFactory by @loomrealm/subsystem/host
```

Different platforms MAY select different artifacts while preserving shared author/host ABI and business-observable semantics。

Shared State author surface, when implemented, is supplied through `@loomrealm/subsystem` as Runtime-scoped `scope.state`; Definition Module MUST NOT import launcher/Authority/transport internals。

Runner-local module load/ABI failures MAY use bounded diagnostics and nonzero exit；M6 does not require a second Runner→Parent typed-status protocol。

---

## 19. WebSocket MessageCarrier

```text
one WS text message = one MessageCarrier string
```

MUST：

```text
reject binary as lost
preserve order
resolve send on local send acceptance only
single logical inbound reader
idempotent close
normal close → {kind:"closed"}
unexpected socket/error → {kind:"lost", cause}
```

MUST NOT parse JSON/JSON-RPC、authenticate Runtime hello、retry、reconnect or own application deadlines。

This M6 Runtime Control WS is not Shared State transport。Shared State uses a separate private WebSocket endpoint without changing this Control profile。

---

## 20. Physical Termination

`HostedRuntime.terminated` settles only from child `exit` observation。

```text
kill requested           != stopped
Control closed           != stopped
requestTermination done  != stopped
child close event alone  != stopped
child exit               = stopped physical fact
```

`requestTermination(signal)` MUST be idempotent：

```text
first non-aborted request
→ commit normal host termination once
→ install terminationGraceMs force fallback
→ if child exits, cancel fallback
→ if grace expires while alive, force terminate once

subsequent requests
→ join same committed convergence
```

Caller abort before commit rejects without starting convergence。Caller abort after commit MUST NOT cancel already-committed convergence。

POSIX/Windows mechanics MAY differ；observable requirement is bounded physical convergence + actual exit fact。No automatic restart in v1。

Shared State binding loss alone MUST NOT trigger this physical Runtime termination convergence。SharedStateAuthority fatal is reported to Main/Session owner; only the owner-committed Session terminal feeds the existing product termination/cleanup chain。

M15 external Hostra shell may independently signal its direct LoomRealm `HOSTRA_SUBCMD` child；that product-level signal is outside this Profile and must converge through Main/RuntimeHosting rather than directly killing this Runner from Desktop code。

---

## 21. M6 Failure Ownership

Parent-observable categories：

```text
PLATFORM_LAUNCH_MANIFEST_INVALID
PLATFORM_BINDING_MISSING
PLATFORM_BINDING_UNDECLARED
SUBSYSTEM_MODULE_INVALID
SUBSYSTEM_MODULE_NOT_FOUND
SUBSYSTEM_MODULE_OUTSIDE_INSTALLATION
PLATFORM_RUNTIME_UNSUPPORTED
LAUNCH_RUNTIME_UNAVAILABLE
PROCESS_SPAWN_FAILED
PROCESS_EXITED_DURING_BOOTSTRAP
PROCESS_TERMINATION_FAILED
```

Runner-local diagnostics MAY include：

```text
SUBSYSTEM_MODULE_LOAD_FAILED
SUBSYSTEM_MODULE_ABI_INVALID
bootstrap validation failure
Subsystem host fatal failure
```

After HostedRuntime ownership transfer, unexpected process exit—including code 0 without Main termination intent—is a physical fact consumed by existing Main Runtime failure authority；Launcher MUST NOT duplicate that state machine。

Shared State failure ownership remains separate：

```text
State invalid/limit/conflict
    caller-visible Shared State result

State subscription listener failure
    Runtime-local containment / diagnostics

State physical binding loss
    affected State binding/client terminal only

SharedStateAuthority fatal
    Session-fatal condition report to Main/Session lifecycle owner
```

Launcher/Runner MUST NOT convert these facts into a second Runtime/Session failure state machine。

User-facing material MUST NOT leak bootstrap token、attempt capability、sensitive env、Shared State private binding material、unnecessary physical paths or internal stack。

---

## 22. M8+ Platform Provisioning Slice

Each Runner gains a Host-owned provisioning capability distinct from stdout/stderr、Runtime Control and Data carrier。

```text
Desktop DataConnectionBroker
→ Runner provisioning integration
→ one-time endpoint/ticket for current DataAuthority(S,G,P)
→ target validates own S/G/P
→ Data WebSocket
→ MessageCarrier
→ SubsystemDataBinding
```

Broker/Launcher MUST NOT mint generation/profile。Provisioning failure remains distinct from Runtime/Frame failure unless an owning later contract explicitly says otherwise。

This extension reuses the same Runner child/process boundary；it is independent of whether the conditional ADR0033 Electron execution branch is used。

Shared State binding MUST NOT use Data candidate/current provisioning or generation/profile as its identity/currentness model。

---

## 23. M12+ Content Slice

ContentClient/Content bearer integration enters the same Runner only through the M12 Content realization。Content bearer remains distinct from Runtime bootstrap and Data provisioning material。

Runner environment MAY contain the dedicated host-generated Content access value required by current M12 implementation；business code receives only bound `ContentClient` and not bearer/origin/path。

Content bearer MUST NOT be reused as Shared State credential/binding authority。Readonly Content definition and mutable Shared State remain separate application authorities/capabilities。

---

## 24. Shared State v1 Slice — Implemented Boundary

This section is **not historical M6/M8/M12 evidence**。The implemented Hostra State plane and its independent qualification preserve the ownership compatibility required by Shared State v1。

Required logical flow：

```text
Hostra Launcher PREPARE
    validates GameEntryV1.state through Game Package
    projects PreparedSharedStateDefinition

Session composition
    constructs one SharedStateAuthority
    applies optional validated Load seed
    reaches State READY

for each Runtime
    concrete composition creates Runtime-scoped SharedStateClient binding
    Runner installs it before business Definition observes scope
```

Hostra Shared State implementation MUST NOT：

```text
put State business values in LogicalGameBootstrap
put PreparedSharedStateDefinition in Main RuntimeLaunchRequest
put State requests in Runtime Control / renderer-data
use Frame/Activation as commit authorization
let Runner own SharedStateAuthority
let State binding loss fail Runtime/Session automatically
let Authority directly own Main Session/Frame unwind
reuse Content/Data credentials implicitly
```

SharedStateAuthority MAY run in the LoomRealm Desktop process next to Main, but same-process placement MUST preserve separate logical owner/API。

Subscription callbacks MUST execute outside Authority serialized lane；listener failure remains Runtime-local, and listener reentrancy MUST NOT deadlock Authority。

SharedStateAuthority fatal only reports Session-fatal condition。Main/Session lifecycle owner commits terminal; concrete Hostra product then converges through its existing termination/cleanup chain。

Exact client/binding interface、queue bound、wire/error shape and qualification remain owned by Shared State v1 and its independent ledger。

---

## 25. Hostra Launch-profile Conformance

Owner-local historical qualification preserves at minimum：

```text
Launcher accepts installation root without manual Game Package caller step
Game Entry validation occurs inside PREPARE
closed Hostra manifest
missing/duplicate/extra key rejection
exact Game↔Hostra key equality
module grammar/containment/security rejection
all module + current process.execPath/Runner static preflight before plan freeze
no Runner/business import/Runtime WS before PREPARE success
LogicalGameBootstrap contains no executable material
Main RuntimeLaunchRequest contains only logical key + bootstrap token
no public launchId requirement
WS listener ready before Runner spawn
child observers installed before awaiting spawn
exit is canonical termination fact
launch abort converges pending physical resources
package-owned Runner is argv entry
Runner consumes the bootstrap pipe and scrubs dedicated binding variables before business import
safe copied parent-env allowlist
Runtime Control text MessageCarrier
spawn != connected != identified != ready
single-use Control binding / no reconnect
unexpected post-transfer code-0 exit reaches Main Runtime failure
idempotent bounded physical termination
no auto restart
Linux + Windows qualification
actual packed Runner artifact smoke
```

Shared State slice, once frozen/implemented, additionally requires its own qualification evidence for：

```text
Game document state → PreparedSharedStateDefinition projection
State READY before business Runtime side effect
Main launch request contains no State material
Runner installs Runtime-scoped client but owns no Authority
state.commit has no Frame/Activation dependency
State binding loss does not fail Runtime/Session
Authority fatal report flows to Main/Session owner
listener failure/reentrancy isolation
```

Conditional ADR0033 conformance belongs to any product whose **RuntimeHosting composition process is Electron**：

```text
current Electron executable is process.execPath
runAsNode capability enabled for that product build
host synthesizes ELECTRON_RUN_AS_NODE=1 only for exact Runner child
real child reaches existing Runtime Control path
real child terminates through existing HostedRuntime/Main owner chain
```

Canonical M15 does not qualify this branch merely because the external Hostra shell itself is Electron。M15 instead qualifies：

```text
external pinned Hostra shell
→ HOSTRA_SUBCMD LoomRealm plain Node product
→ this Profile's ordinary Node RuntimeHosting branch
→ Runner
```

The two evidence subjects must not be conflated；neither is Shared State qualification by itself。

---

## 26. Final Invariants

1. Hostra Launcher owns launch-profile Runtime-product Game Entry consumption；
2. common Game validation including optional State document happens inside Launcher PREPARE；
3. Game/Hostra Subsystem key sets are exactly equal；Shared State keys do not participate in executable join；
4. HostraLaunchPlan + LogicalGameBootstrap + PreparedSharedStateDefinition freeze before business Runtime side effects；
5. Game Package State document type is not SharedStateAuthority bootstrap ABI；
6. trusted Runner executable remains canonical `process.execPath`, embedded Node major ≥20；
7. ADR0033 Electron Node mode is conditional on the RuntimeHosting composition process itself being Electron；
8. canonical M15 under ADR0034 uses ordinary Node RuntimeHosting inside the LoomRealm `HOSTRA_SUBCMD` child；
9. Main receives no Game/module/path/Node/Shared State prepared/business material；
10. physical module material stays launch-profile private；
11. package-owned Runner is the only business Runtime process entry；
12. Runner may install SharedStateClient but does not own SharedStateAuthority、Frame/Activation authority or Session terminal policy；
13. manifest cannot select executable/Runner/argv/env/endpoint/credential/Shared State physical policy；
14. no public `launchId` is required；
15. Runtime Control transport capability is not Runtime identity/authentication and is not Shared State transport；
16. child `exit` is the sole successful stopped physical fact；State binding loss is not stopped/failure fact；
17. launch abort cannot orphan a pending child/listener；
18. physical termination is idempotent and bounded with force fallback；
19. no automatic Runtime restart/reconnect；
20. M8 Data、M12 Content、Shared State v1 extend the same Runner boundary without merging application authorities；
21. Shared State operations do not consume Frame/Activation authority；
22. Shared State binding loss does not automatically fail Runtime/Session；Authority fatal reports to Main/Session owner；
23. external Hostra shell Window/RPC/HOSTRA_SUBCMD ownership is outside this Profile and must not be folded into Launcher/Runner contracts；
24. product-level M15 termination converges through existing Main/RuntimeHosting owner chain and does not add a second Runner kill authority。
