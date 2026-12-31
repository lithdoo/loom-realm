# `@loomrealm/shared-state`

Shared State v1 的平台中立实现。包内包含确定性验证/计量、参考内存 Authority、Runtime-scoped logical client、可替换 binding 与独立 carrier protocol。规范语义以 `doc/15-contracts/shared-state-v1.md` 为准。

The shared Wire channel streams immutable JSON with a single in-flight fragment in each direction. Acknowledgements refer to physical progress. Clients observe complete results only. Captured immutable record references keep every scan page on one revision. Commits stage all changed rows before publication.

本包不拥有 Main 生命周期、Frame/Activation、Renderer、Save/Load 或平台 executable policy。
