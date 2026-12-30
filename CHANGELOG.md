# Changelog

All notable changes to this project will be documented in this file. See [standard-version](https://github.com/conventional-changelog/standard-version) for commit guidelines.

### 0.3.11 (2026-12-30)


### Bug Fixes

* **compile:** give each set of dependencies its own install directory ([#119](https://github.com/Kikobeats/isolated-function/issues/119)) ([efb68b1](https://github.com/Kikobeats/isolated-function/commit/efb68b1ae1ab13a6f484de207a2ba74775606a2f))

### 0.3.10 (2026-12-30)


### Bug Fixes

* **compile:** bundle a versioned require of a builtin-named package ([#118](https://github.com/Kikobeats/isolated-function/issues/118)) ([ad3246d](https://github.com/Kikobeats/isolated-function/commit/ad3246dc51db0c6233f6cb2f556b27def3f9c906))

### 0.3.9 (2026-12-30)


### Bug Fixes

* **template:** keep the function result when the memory reading fails ([#117](https://github.com/Kikobeats/isolated-function/issues/117)) ([a292f17](https://github.com/Kikobeats/isolated-function/commit/a292f17551870c9eb65f42be77646ec4022b6b8e))

### 0.3.8 (2026-12-29)


### Bug Fixes

* **compile:** keep build reads inside the install directory ([#116](https://github.com/Kikobeats/isolated-function/issues/116)) ([e8cf89c](https://github.com/Kikobeats/isolated-function/commit/e8cf89c2ba169e2b8a94564a7a9c98a2d277461f))

### 0.3.7 (2026-12-28)


### Bug Fixes

* **compile:** refuse dependencies that install from the host's filesystem ([#115](https://github.com/Kikobeats/isolated-function/issues/115)) ([16fd9bb](https://github.com/Kikobeats/isolated-function/commit/16fd9bb22ff9d5bd193d2444abd0070045115c20))

### 0.3.6 (2026-12-27)


### Features

* **compile:** accept a tmpdir per call ([#114](https://github.com/Kikobeats/isolated-function/issues/114)) ([544f830](https://github.com/Kikobeats/isolated-function/commit/544f8303fd673ff756fd30923a3f4d172e94a6b4)), closes [microlink/api#541](https://github.com/microlink/api/issues/541)

### 0.3.5 (2026-12-27)

### 0.3.4 (2026-12-27)


### Bug Fixes

* **template:** report a crash the function does not await as its failed result ([#112](https://github.com/Kikobeats/isolated-function/issues/112)) ([86728a2](https://github.com/Kikobeats/isolated-function/commit/86728a231bb398c064ca2c742d533eb1549f0b4f))

### 0.3.3 (2026-12-27)


### Features

* add the installSsrf option for dependency installs ([#111](https://github.com/Kikobeats/isolated-function/issues/111)) ([c1bdfa0](https://github.com/Kikobeats/isolated-function/commit/c1bdfa0c5b7216ee6680dd31d1737568af40472d))

### 0.3.2 (2026-12-27)


### Bug Fixes

* treat every Node builtin as Node's own module ([#110](https://github.com/Kikobeats/isolated-function/issues/110)) ([26d7a4f](https://github.com/Kikobeats/isolated-function/commit/26d7a4f4186040d709ecf4401e6d3619f1f25e8a))

### 0.3.1 (2026-12-27)


### Features

* apply ssrf and hosts to UDP sockets and DNS servers ([#109](https://github.com/Kikobeats/isolated-function/issues/109)) ([9654578](https://github.com/Kikobeats/isolated-function/commit/9654578dc68235666b1edd31fd13c06b822c3dfd))

## 0.3.0 (2026-12-10)


### ⚠ BREAKING CHANGES

* **deps:** errors thrown by the isolated code come back with
serialize-error 13 semantics: a thrown non-error value has the message
`Non-error value: <value>` instead of its JSON, a thrown object without
`message` is a NonError, and built-in error classes are real instances.

Co-authored-by: Claude Opus 5.5 <noreply@anthropic.com>

### build

* **deps:** upgrade serialize-error to 13 ([#108](https://github.com/Kikobeats/isolated-function/issues/108)) ([7368145](https://github.com/Kikobeats/isolated-function/commit/7368145539024e1807a9a8ade2e2e5a2f9ef3dfe))

### 0.2.26 (2026-11-20)


### Features

* run the code through execPath in place of node ([#106](https://github.com/Kikobeats/isolated-function/issues/106)) ([145de8b](https://github.com/Kikobeats/isolated-function/commit/145de8bcdc275e7648f6c00e26674899368aae41))

### 0.2.25 (2026-11-08)


### Bug Fixes

* subpath requires, and bundle only modules required with a string literal ([#105](https://github.com/Kikobeats/isolated-function/issues/105)) ([71c90cd](https://github.com/Kikobeats/isolated-function/commit/71c90cd48530507b3b2f936b140d6b5211a49448))

### 0.2.24 (2026-11-02)


### Bug Fixes

* bound what the host keeps per run ([#102](https://github.com/Kikobeats/isolated-function/issues/102)) ([f6375f6](https://github.com/Kikobeats/isolated-function/commit/f6375f640076525786a4f5ebd49ea4f915ae88e4)), closes [#88](https://github.com/Kikobeats/isolated-function/issues/88)

### 0.2.23 (2026-10-27)


### Bug Fixes

* log memory and phases as flat fields ([#101](https://github.com/Kikobeats/isolated-function/issues/101)) ([e2f87b5](https://github.com/Kikobeats/isolated-function/commit/e2f87b51cbbb82f6d6e00deb9dbd29f0a26a9a43))

### 0.2.22 (2026-10-26)

### 0.2.21 (2026-10-22)


### Bug Fixes

* limit isolate dials to named hosts ([#94](https://github.com/Kikobeats/isolated-function/issues/94)) ([4cf0d94](https://github.com/Kikobeats/isolated-function/commit/4cf0d9408fcb501d8b2634c53b0d712095c3b998))

### 0.2.20 (2026-10-22)


### Bug Fixes

* cap isolate address space and report an external kill as out of memory ([#95](https://github.com/Kikobeats/isolated-function/issues/95)) ([2e74cae](https://github.com/Kikobeats/isolated-function/commit/2e74caedeac42416236508a3e9f22d7a576ca58d))

### 0.2.19 (2026-10-14)


### Bug Fixes

* buffer writes until an isolate dial is allowed ([#93](https://github.com/Kikobeats/isolated-function/issues/93)) ([8d54fce](https://github.com/Kikobeats/isolated-function/commit/8d54fce1cdcc7fbac6819935ea9423e5764a1a65))

### 0.2.18 (2026-10-14)


### Bug Fixes

* ask the host which addresses an isolate can dial ([#92](https://github.com/Kikobeats/isolated-function/issues/92)) ([8514afa](https://github.com/Kikobeats/isolated-function/commit/8514afa5d194e7735a2d19b6398d62ca74c241f5))

### 0.2.17 (2026-10-11)


### Bug Fixes

* disable node:sqlite in the isolate ([#91](https://github.com/Kikobeats/isolated-function/issues/91)) ([a18c752](https://github.com/Kikobeats/isolated-function/commit/a18c752d55cf06a5c0dfebbc06eec9114a0e1ed0))

### 0.2.16 (2026-10-09)

### 0.2.15 (2026-10-05)

### 0.2.14 (2026-10-01)

### 0.2.13 (2026-10-01)

### 0.2.12 (2026-10-01)


### Features

* take a named span out of run so the phases add up ([#86](https://github.com/Kikobeats/isolated-function/issues/86)) ([508107a](https://github.com/Kikobeats/isolated-function/commit/508107a550c646acb75a3fbcd1e9e3c9a96123ac))

### 0.2.11 (2026-09-30)


### Features

* let a program name spans inside its own run ([#85](https://github.com/Kikobeats/isolated-function/issues/85)) ([445aa21](https://github.com/Kikobeats/isolated-function/commit/445aa21646deaea41dcbe16c42974b0c13cfa206))

### 0.2.10 (2026-09-28)


### Features

* let a snippet call back into the host ([#83](https://github.com/Kikobeats/isolated-function/issues/83)) ([8b4ae1a](https://github.com/Kikobeats/isolated-function/commit/8b4ae1a1905b21ea96a880821cb320097be6e579))

### 0.2.9 (2026-09-28)


### Features

* install dependencies with upm ([#82](https://github.com/Kikobeats/isolated-function/issues/82)) ([9f625cf](https://github.com/Kikobeats/isolated-function/commit/9f625cf83d92417cdadfaa17bf4ede359f22c9c8))

### 0.2.8 (2026-09-21)


### Features

* add slot to skip rebuilding a shared program ([#81](https://github.com/Kikobeats/isolated-function/issues/81)) ([85588e6](https://github.com/Kikobeats/isolated-function/commit/85588e67cfe75b7475a2c37d6137f8b4dce99ec3))

### 0.2.7 (2026-09-20)


### Bug Fixes

* pass function arguments on stdin ([#80](https://github.com/Kikobeats/isolated-function/issues/80)) ([041462e](https://github.com/Kikobeats/isolated-function/commit/041462e755c7938f2ae61dcff1fe7b7da4ad3f24))

### 0.2.6 (2026-09-11)


### Bug Fixes

* install [@latest](https://github.com/latest) past pnpm minimumReleaseAge ([#79](https://github.com/Kikobeats/isolated-function/issues/79)) ([eb60d41](https://github.com/Kikobeats/isolated-function/commit/eb60d41f1512f074cc0c77bcd0cb8160d7d9fdfb))

### 0.2.5 (2026-09-10)


### Features

* accept extra esbuild compile options ([#78](https://github.com/Kikobeats/isolated-function/issues/78)) ([7f2df9b](https://github.com/Kikobeats/isolated-function/commit/7f2df9bd1a57f3bd555da37de7aa455ff0bed022))

### 0.2.4 (2026-09-02)


### Bug Fixes

* stop inheriting process.env in the child ([#76](https://github.com/Kikobeats/isolated-function/issues/76)) ([6a992a3](https://github.com/Kikobeats/isolated-function/commit/6a992a3ec03b7aadcf4119d139fe3d0c1e234ce4))

### 0.2.3 (2026-08-03)

### 0.2.2 (2026-07-30)

### 0.2.1 (2026-07-29)

## 0.2.0 (2026-07-17)


### ⚠ BREAKING CHANGES

* profiling.memory is an object instead of a number.
Callers reading it as a number should read profiling.memory.used
for the memory attributable to the function, or .total for the
previous RSS value.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01CTJQQb6p1UWdkireDjCVri

* Report memory as a breakdown, and fix OOM detection (#70) ([fda9eb9](https://github.com/Kikobeats/isolated-function/commit/fda9eb928e9bf8bc498cf1c59e8d58bb593e384a)), closes [#70](https://github.com/Kikobeats/isolated-function/issues/70)

### 0.1.66 (2026-06-19)

### 0.1.65 (2026-06-12)

### 0.1.64 (2026-05-22)

### 0.1.63 (2026-05-22)


### Bug Fixes

* **compile:** check nodePaths directly instead of require.resolve ([#66](https://github.com/Kikobeats/isolated-function/issues/66)) ([9e16358](https://github.com/Kikobeats/isolated-function/commit/9e16358631414ca095f3a47b509e89ee4c693513))

### 0.1.62 (2026-05-20)

### 0.1.61 (2026-05-20)


### Bug Fixes

* size report ([#65](https://github.com/Kikobeats/isolated-function/issues/65)) ([6f83550](https://github.com/Kikobeats/isolated-function/commit/6f8355027cb83fff13457746af223244d23d81fe))

### 0.1.60 (2026-05-20)

### 0.1.59 (2026-05-20)

### 0.1.58 (2026-05-20)


### Features

* node paths ([#64](https://github.com/Kikobeats/isolated-function/issues/64)) ([34dd7b7](https://github.com/Kikobeats/isolated-function/commit/34dd7b74a5aa3b203cb7034455d909e73752aa85))

### 0.1.57 (2026-05-20)

### 0.1.56 (2026-05-19)

### 0.1.55 (2026-05-19)

### 0.1.54 (2026-05-18)

### 0.1.53 (2026-05-18)

### 0.1.52 (2026-04-14)

### 0.1.51 (2026-04-03)

### 0.1.50 (2026-03-18)

### 0.1.49 (2026-02-22)

### [0.1.48](https://github.com/Kikobeats/isolated-function/compare/v0.1.47...v0.1.48) (2025-12-02)

### 0.1.47 (2025-12-02)

### [0.1.46](https://github.com/Kikobeats/isolated-function/compare/v0.1.45...v0.1.46) (2025-12-02)

### [0.1.45](https://github.com/Kikobeats/isolated-function/compare/v0.1.44...v0.1.45) (2025-12-02)

### [0.1.44](https://github.com/Kikobeats/isolated-function/compare/v0.1.43...v0.1.44) (2025-12-02)

### 0.1.43 (2025-11-22)

### 0.1.42 (2025-11-10)

### 0.1.41 (2025-11-10)

### 0.1.40 (2025-10-21)

### [0.1.39](https://github.com/Kikobeats/isolated-function/compare/v0.1.38...v0.1.39) (2025-10-21)

### 0.1.38 (2025-10-21)

### 0.1.37 (2025-10-21)

### 0.1.36 (2025-10-20)

### 0.1.35 (2025-10-20)

### 0.1.34 (2025-10-14)

### 0.1.33 (2025-09-05)

### 0.1.32 (2025-06-09)

### 0.1.31 (2025-05-20)

### 0.1.30 (2025-04-29)

### [0.1.29](https://github.com/Kikobeats/isolated-function/compare/v0.1.28...v0.1.29) (2025-04-01)

### [0.1.28](https://github.com/Kikobeats/isolated-function/compare/v0.1.27...v0.1.28) (2025-03-13)

### 0.1.27 (2025-03-10)

### 0.1.26 (2024-10-28)

### 0.1.25 (2024-10-16)

### [0.1.24](https://github.com/Kikobeats/isolated-function/compare/v0.1.23...v0.1.24) (2024-09-23)

### 0.1.23 (2024-09-14)

### 0.1.22 (2024-09-14)

### 0.1.21 (2024-09-14)

### 0.1.20 (2024-09-14)

### 0.1.19 (2024-09-14)


### Features

* detect builtin modules ([4c32e59](https://github.com/Kikobeats/isolated-function/commit/4c32e59c4acbb84aa119c482bbfaf57dc1a0c615))

### 0.1.18 (2024-09-14)

### 0.1.17 (2024-09-13)

### 0.1.16 (2024-09-13)

### 0.1.15 (2024-09-13)

### 0.1.14 (2024-09-12)

### 0.1.13 (2024-09-12)


### Bug Fixes

* preserver names ([d65993f](https://github.com/Kikobeats/isolated-function/commit/d65993f91a186e62a211cc8903f112d3849f8cbe))

### 0.1.12 (2024-09-12)

### 0.1.11 (2024-09-12)

### 0.1.10 (2024-09-11)


### Bug Fixes

* escape arguments ([927f52f](https://github.com/Kikobeats/isolated-function/commit/927f52fe326092c36ca2c06d105339acad35a7c5))

### 0.1.9 (2024-09-11)


### Bug Fixes

* serialize logs ([68a1358](https://github.com/Kikobeats/isolated-function/commit/68a135809c43db224120019f0e0b0074c6f8bda6))

### 0.1.8 (2024-09-09)

### 0.1.7 (2024-09-09)

### 0.1.6 (2024-09-09)


### Features

* add scoped packages support ([bda3eab](https://github.com/Kikobeats/isolated-function/commit/bda3eab471956152933e1094dff8795a4587f6ee))

### 0.1.5 (2024-09-08)


### Features

* add throwError ([016a8cb](https://github.com/Kikobeats/isolated-function/commit/016a8cbe7ab3d0b3fd91e0595b9ad205f6ecf720))

### 0.1.4 (2024-09-07)

### 0.1.3 (2024-09-07)

### 0.1.2 (2024-09-02)

### 0.1.1 (2024-09-01)

## [0.1.0](https://github.com/Kikobeats/isolated-function/compare/v0.0.6...v0.1.0) (2024-09-01)

### 0.0.6 (2024-09-01)

### 0.0.5 (2024-09-01)

### 0.0.4 (2024-09-01)

### 0.0.3 (2024-08-31)

### 0.0.2 (2024-08-28)


### Bug Fixes

* add missing dependency ([fca2b3e](https://github.com/Kikobeats/isolated-function/commit/fca2b3e926167594bcc6ad158b08d0fa5f5f9c0d))

### 0.0.1 (2024-08-28)
