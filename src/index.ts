/**
 * regl-next 公共入口。
 *
 * 默认导出的就是创建函数，既支持 ESM：
 *   import createREGL from '@dxyl/regl-next'
 * 也提供命名导出：
 *   import { createREGL } from '@dxyl/regl-next'
 */

import { createREGL } from './core/regl'

declare const __REGL_VERSION__: string | undefined

/** 当前包版本；构建时由 package.json 注入。 */
export const VERSION: string =
  typeof __REGL_VERSION__ === 'undefined' ? '0.0.0-dev' : __REGL_VERSION__

/** 兼容常见的小写版本字段命名。 */
export const version = VERSION

export { createREGL }
export { createWEBGPU, createGPU } from './webgpu'
export type * from './webgpu'
export default createREGL

// 公共类型
export type {
  Regl,
  InitializationOptions,
  InitializationArgs,
  DefaultContext,
  FrameCallback,
  Cancellable,
  DynamicVariable,
  DynamicVariableFn,
  MaybeDynamic,
  ClearOptions,
  ReadOptions,
  BlitOptions,
  BlitRect,
  BlitMask,
  ReadPixelsToBufferOptions,
  GetBufferSubDataOptions,
  DrawConfig,
  DrawCommand,
  CommandBodyFn,
  PrimitiveType,
  Uniform,
  Uniforms,
  Attribute,
  Attributes,
  AttributeConfig,
  ConstantAttribute,
  BlendingOptions,
  DepthTestOptions,
  StencilOptions,
  CullingOptions,
  PolygonOffsetOptions,
  SamplingOptions,
  ScissorOptions,
  BoundingBox,
  Buffer,
  BufferOptions,
  BufferDataOptions,
  BufferData,
  BufferUsageHint,
  BufferDataType,
  Elements,
  ElementsOptions,
  ElementsData,
  ElementsDataType,
  VertexArrayObject,
  VertexArrayOptions,
  UniformBuffer,
  UniformBufferOptions,
  UniformBlockLayout,
  UniformBlockLayoutMember,
  UniformBlockRange,
  UniformBlockValue,
  UniformBlockValues,
  Sampler,
  SamplerCompare,
  SamplerOptions,
  SamplerTexture,
  Texture,
  Texture2D,
  Texture2DArray,
  Texture2DArrayOptions,
  Texture3D,
  Texture3DOptions,
  TextureCube,
  Texture2DOptions,
  TextureCubeOptions,
  TextureFormatType,
  TextureDataType,
  TextureMagFilterType,
  TextureMinFilterType,
  TextureWrapModeType,
  TextureMipmapHintType,
  TextureColorSpaceType,
  TextureChannelsType,
  TextureUnpackAlignmentType,
  TextureImageData,
  Renderbuffer,
  RenderbufferOptions,
  RenderbufferFormat,
  Framebuffer,
  Framebuffer2D,
  FramebufferCube,
  FramebufferOptions,
  FramebufferCubeOptions,
  Framebuffer2DAttachment,
  FramebufferTextureLayer,
  FramebufferColorFormat,
  Limits,
  Stats,
  CommandStats,
  Vec2,
  Vec3,
  Vec4,
  BVec2,
  BVec3,
  BVec4,
  Mat2,
  Mat3,
  Mat4
} from './types'

export type { WebGLVersion } from './core/webgl'
