# Changelog

本项目的重要变更都记录在这里。

## [Unreleased]

## [0.1.2] - 2026-11-30

### Changed

- `VERSION` / `version` 不再硬编码，构建时通过 esbuild / Vite `define` 从 `package.json` 注入 `__REGL_VERSION__`。

## [0.1.1] - 2026-11-30

### Added

- 增加 `regl-example/` 的 Vite 开发预览模式，可直接运行官方 regl 示例，不需要每次执行 `npm run build`。
- 开发预览支持在 `regl-next` 和原始 `regl` 之间切换，用于并排对比渲染结果。
- 增加官方 regl 示例的共享 runtime、静态构建页面和 `compare.html`。
- 增加 scope 状态、stencil、批量绘制、纹理等场景的浏览器回归测试。
- 从 `src/index.ts` 导出当前版本号：`VERSION` / `version`。

### Fixed

- 修复默认 depth test 与 regl 不一致，导致 camera 示例出现三角形穿透的问题。
- 修复 FBO scope / batch 退出后没有恢复 framebuffer viewport 的问题（cube-fbo）。
- 修复 draw 之间 depth / cull / blend / frontFace 状态泄漏的问题（deferred_shading、envmap、theta360）。
- 修复 scope 嵌套状态没有传递给子 draw 的问题（stencil-transition、planar-reflection）。
- 修复 stencil op 残留导致 stencil-transition 的 bunny 无法显示的问题。
- 修复 cull face 残留导致 planar-reflection 地板被错误剔除的问题。
- 修复批量绘制每个实例都重复绑定 attribute / 上传静态 uniform 的问题。
- 修复 packed RGBA 二维数组纹理的通道解析和 mipmap 上传，mipmap 示例恢复正常。
- 修复 attribute buffer 在切换 attribute 时没有重新绑定的问题。
- 修复 scope props uniform 的解析和回归覆盖。

### Performance

- 批量绘制复用 program、VAO、attribute 和静态 uniform，仅按实例更新依赖 props 的 uniform / state。
- 跳过当前 scope / 命令已经声明的重复 cull enable/disable。
- scope GPU profile 复用子查询区间，避免嵌套 timer query。
- 在 stats 示例中，批量绘制的 `bindBuffer`、`uniformMatrix4fv`、`uniform1f` 和状态切换调用显著减少，归一化到单 draw 后与 regl 基本一致。

### Compatibility

- 原始 regl 示例源码未做修改；兼容性差异统一在库层修复。
- 官方 regl 仓库示例全部跑通：

```text
48 个官方示例 × 2 个实现（regl-next / regl） = 96/96
```

- 其他验证结果：

```text
124/124 WebGL browser tests
28/28 WebGPU tests
25/25 examples
13/13 unit tests
```

## [0.1.0] - 2026-11-30

### Added

- 初始版本：使用 TypeScript 重写 regl 风格 API。
- 支持 WebGL1 / WebGL2 命令、FBO、MRT、float texture、VAO、instancing、stencil 等能力。
- 提供 WebGPU-first PoC 和对应运行时。
- 建立 Node 单元测试、浏览器集成测试和示例冒烟测试。
