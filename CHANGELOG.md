## v0.2.6 (2026-12-24)

### Bug Fixes

- **claude:** prevent empty result from combining native, custom tools ([7e4fc73](https://github.com/heycomputah/agents/commit/7e4fc73ca8ee06fdfa0acaf75b983e823f902559))

## v0.2.5 (2026-12-24)

### Bug Fixes

- **claude:** prevent subagent hang after custom tool result ([92756ef](https://github.com/heycomputah/agents/commit/92756ef06c4100cda5b72eabb87c8cb328cdf6d4))

### Other

- bump dependencies ([7c52c0f](https://github.com/heycomputah/agents/commit/7c52c0f3ef44ca4f0eab3fceb4250f49b896a690))

## v0.2.4 (2026-12-22)

### Features

- antigravity provider ([7d7b94f](https://github.com/heycomputah/agents/commit/7d7b94f00f349e2476ed721c03d51bc7455c838c))

## v0.2.3 (2026-12-20)

### Other

- bump dependencies ([668b67f](https://github.com/heycomputah/agents/commit/668b67f123d621ac3ecec7c70ceef5fd8a6c688d))

## v0.2.2 (2026-12-16)

### Other

- bump dependencies ([72fcedf](https://github.com/heycomputah/agents/commit/72fcedfc3ef78aebbab0e55691763f85cbe94ef8))

## v0.2.1 (2026-11-28)

### Other

- rename package, organize exports, add docs ([91ebcbe](https://github.com/heycomputah/agents/commit/91ebcbe47f7d95298c864b1985de32905b5a676d))
- restore dev engine range ([1513511](https://github.com/heycomputah/agents/commit/1513511e66fef7d08f0fe59c6d75b46a2cdddd20))

## v0.2.0 (2026-11-24)

### Breaking Changes

- move sdk fallbacks to ./local, make main bundle browser safe ([6cb8219](https://github.com/heycomputah/agents/commit/6cb8219749cca7250fc83bd8a15c6bb9046fda23))

## v0.1.9 (2026-11-20)

### Other

- bump dependencies ([237f242](https://github.com/heycomputah/agents/commit/237f2425b359ffabfc765da33d7422845407b2e3))

## v0.1.8 (2026-11-17)

### Bug Fixes

- **codex:** always end step when all tool calls return ([2b31481](https://github.com/heycomputah/agents/commit/2b3148179a847b22d7a0a772297572096fef2649))

## v0.1.7 (2026-11-14)

### Bug Fixes

- **claude:** match part to task, drop empty parts ([e10aabe](https://github.com/heycomputah/agents/commit/e10aabe92a75f1f3e35a7fb4eb567ec1ced255af))

## v0.1.6 (2026-11-12)

### Bug Fixes

- follow .cmd shims on windows ([0466fe9](https://github.com/heycomputah/agents/commit/0466fe9ffe6e3a04b26ecd3fb0a383c9924238b4))

## v0.1.5 (2026-11-11)

### Bug Fixes

- find executables on windows paths ([e08da52](https://github.com/heycomputah/agents/commit/e08da52e13b769e2283b50a333c548e896299b1a))

## v0.1.4 (2026-11-09)

### Bug Fixes

- prevent race condition in native tool results ([c30e3c2](https://github.com/heycomputah/agents/commit/c30e3c238814f610eade75cf1aeb4284287c1bdf))

## v0.1.3 (2026-11-09)

### Bug Fixes

- **codex:** thread can continue without permission changes ([9022f55](https://github.com/heycomputah/agents/commit/9022f55593f6b663601b476f4be126b7843b3060))
- **cursor:** custom tool calls can never resolve ([9022f55](https://github.com/heycomputah/agents/commit/9022f55593f6b663601b476f4be126b7843b3060))

## v0.1.2 (2026-11-07)

### Other

- bump dependencies ([6c6fc4e](https://github.com/heycomputah/agents/commit/6c6fc4e9fb02ed7580287616434a9c0217728f27))

## v0.1.1 (2026-11-07)

### Features

- cursor provider ([8a76075](https://github.com/heycomputah/agents/commit/8a76075c4b28b7829194ad20fb039e4efe33a4f1))
- **claude:** background command output read ([8a76075](https://github.com/heycomputah/agents/commit/8a76075c4b28b7829194ad20fb039e4efe33a4f1))

### Bug Fixes

- **claude:** preliminary flag dropped from tool calls ([8a76075](https://github.com/heycomputah/agents/commit/8a76075c4b28b7829194ad20fb039e4efe33a4f1))

### Other

- build and release ([167da09](https://github.com/heycomputah/agents/commit/167da096e956d68564f322e2f9dd3a68e763a7e5))
