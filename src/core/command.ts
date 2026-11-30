/**
 * 绘制命令编译器与执行器。
 *
 * 设计目标：
 * 1. 保持 regl 的调用风格：`regl({...})` 返回既可调用、又可作为 scope / batch 使用的命令。
 * 2. 放弃 `new Function` 代码生成，改为「编译层求值器 + 显式绘制计划」，兼顾 CSP、可读性和 WebGL2 扩展性。
 * 3. 关键路径（状态解析、属性绑定、uniform 上传）尽量做到零分配、可缓存。
 *
 * 命令的三种执行模式：
 * - draw：传入 props，执行一次绘制；
 * - batch：传入数组或数字，按 props 批量绘制；
 * - scope：传入回调，把当前状态、uniform / attribute 设置给子命令。
 */

import {
  DEV,
  check,
  checkCommand,
  checkCommandType,
  checkParameter,
  commandRaise,
  raise
} from '../util/check'
import { GL, primitiveTypes } from '../util/constants'
import { compileValue, EvalContext, CompiledValue, isDynamic } from './dynamic'
import {
  StateName,
  STATE_NAMES,
  applyStateValue,
  validateStateValue,
  isStateName
} from './state'
import {
  ProgramInfo,
  ShaderStore,
  uniformTypeInfo
} from './shader'
import type { Capabilities, GLContext } from './capabilities'
import type { Limits } from './limits'
import type { GLStateCache } from './state'
import type { BufferStore, Buffer } from '../resources/buffer'
import { isBufferData } from '../resources/buffer'
import {
  ElementBuffer,
  ElementsStore,
  ElementsWrapper,
  isElements
} from '../resources/elements'
import type {
  TextureStore,
  TextureInternal,
  Texture2DWrapper,
  TextureCubeWrapper,
  Texture3DWrapper,
  Texture2DArrayWrapper
} from '../resources/texture'
import {
  isTexture2D,
  isTextureCube,
  isTexture3D,
  isTexture2DArray
} from '../resources/texture'
import type {
  FramebufferStore,
  FramebufferInternal
} from '../resources/framebuffer'
import { isFramebuffer, isFramebufferCube } from '../resources/framebuffer'
import type { VertexArrayStore, VertexArray, VertexArrayWrapper } from '../resources/vao'
import { getVAO } from '../resources/vao'
import type { SamplerStore, SamplerInternal } from '../resources/sampler'
import { isSampler } from '../resources/sampler'
import {
  isUniformBuffer,
  isUniformBlockDescriptor,
  isUniformBlockValues,
  makeUniformBlockLayout,
  packUniformBlock,
  uniformBlockSignature,
  uploadUniformBlockData,
  UniformBlockLayout
} from '../resources/uniformbuffer'
import type { UniformBufferWrapper } from '../resources/uniformbuffer'

import {
  AttributeRecord,
  ATTRIB_STATE_CONSTANT,
  parseAttributeValue
} from './attribute'

export interface CommandStats {
  gpuTime: number
  cpuTime: number
  count: number
}

export interface TimerLike {
  beginQuery(stats: CommandStats): void
  endQuery(): void
  getNumPendingQueries(): number
  pushScopeStats(
    start: number,
    end: number,
    stats: CommandStats
  ): void
}

export interface CommandRuntime {
  readonly gl: GLContext
  readonly caps: Capabilities
  readonly limits: Limits
  readonly state: GLStateCache
  readonly shaders: ShaderStore
  readonly buffers: BufferStore
  readonly elements: ElementsStore
  readonly textures: TextureStore
  readonly samplers: SamplerStore
  readonly framebuffers: FramebufferStore
  readonly vaos: VertexArrayStore
  readonly scope: ScopeState
  /** 姣忓抚涓婁笅鏂囷紙鏃堕棿銆佽鍙ｅ昂瀵搞€佸儚绱犳瘮绛夛級銆?*/
  readonly context: Record<string, unknown>
  readonly profile: boolean
  readonly timer: TimerLike | null
  readonly stats: {
    vaoCount: number
    bufferCount: number
    elementsCount: number
    framebufferCount: number
    shaderCount: number
    textureCount: number
    cubeCount: number
    renderbufferCount: number
    samplerCount: number
    maxTextureUnits: number
  }
  contextLost: boolean
  /** 褰撳墠 batch id锛況egl.batch 鍐呯殑鍛戒护鍏变韩鍚屼竴涓?batchId銆?*/
  batchId: number
  currentFramebuffer: FramebufferInternal | null
  /** 当前嵌套 scope 深度；0 表示顶层命令。 */
  scopeDepth: number
  ensureUsable(): void
  bindFramebuffer(fb: FramebufferInternal | null): void
}

/**
 * 鍒嗗眰 scope map锛氬瓙灞傚彧璁板綍鏈 scope 鐨勬敼鍔紝璇诲彇鏃跺洖閫€鍒扮埗灞傘€?
 *
 * 涔嬪墠鐨?snapshot() 姣忔閮戒細 new Map 澶嶅埗涓夊紶琛紱宓屽 scope 鎴栨瘡甯ц皟鐢ㄦ椂
 * 浼氫骇鐢熷ぇ閲忕煭鍛藉璞°€傝繖閲屾敼涓?O(1) 鐨勭埗瀛愰摼锛宻napshot/restore 鍙垏鎹㈠紩鐢ㄣ€?
 */
class ScopeMap<K, V> extends Map<K, V> {
  private readonly parent: Map<K, V> | null

  constructor(parent: Map<K, V> | null = null) {
    super()
    this.parent = parent
  }

  override get(key: K): V | undefined {
    if (super.has(key)) return super.get(key)
    return this.parent ? this.parent.get(key) : undefined
  }

  override has(key: K): boolean {
    return super.has(key) || !!this.parent?.has(key)
  }

  /** 收集当前层及所有父层的值，父层先写入、子层覆盖。 */
  collect(): Map<K, V> {
    const result = this.parent
      ? (this.parent as ScopeMap<K, V>).collect()
      : new Map<K, V>()
    for (const [key, value] of this) result.set(key, value)
    return result
  }
}

  /** scope 鍛戒护鍏变韩鐨勭姸鎬併€?*/
  export class ScopeState {
  attributes: Map<string, AttributeRecord> = new ScopeMap()
  uniforms: Map<string, unknown> = new ScopeMap()
  uniformBlocks: Map<string, unknown> = new ScopeMap()
  state: Map<StateName, unknown> = new ScopeMap()
  shader: { vert?: string; frag?: string } = {}
  draw: {
    elements?: ElementBuffer | unknown
    count?: number
    offset?: number
    instances?: number
    primitive?: number
  } = {}
  vao: VertexArray | null = null
  framebuffer: FramebufferInternal | null | undefined = undefined

  snapshot(): ScopeSnapshot {
    const token: ScopeSnapshot = {
      attributes: this.attributes,
      uniforms: this.uniforms,
      uniformBlocks: this.uniformBlocks,
      state: this.state,
      shader: this.shader,
      draw: this.draw,
      vao: this.vao,
      framebuffer: this.framebuffer
    }
    // 鏂扮殑涓€灞傚彧璁板綍鏈眰鍐欏叆锛涜鍙栨椂閫氳繃 ScopeMap 鍥為€€鍒扮埗灞傘€?
    this.attributes = new ScopeMap(this.attributes)
    this.uniforms = new ScopeMap(this.uniforms)
    this.uniformBlocks = new ScopeMap(this.uniformBlocks)
    this.state = new ScopeMap(this.state)
    this.shader = { ...this.shader }
    this.draw = { ...this.draw }
    return token
  }

  restore(snapshot: ScopeSnapshot): void {
    this.attributes = snapshot.attributes
    this.uniforms = snapshot.uniforms
    this.uniformBlocks = snapshot.uniformBlocks
    this.state = snapshot.state
    this.shader = snapshot.shader
    this.draw = snapshot.draw
    this.vao = snapshot.vao
    this.framebuffer = snapshot.framebuffer
  }
}

interface ScopeSnapshot {
  attributes: Map<string, AttributeRecord>
  uniforms: Map<string, unknown>
  uniformBlocks: Map<string, unknown>
  state: Map<StateName, unknown>
  shader: { vert?: string; frag?: string }
  draw: ScopeState['draw']
  vao: VertexArray | null
  framebuffer: FramebufferInternal | null | undefined
}

/** 缂栬瘧鍚庣殑鍛戒护璁″垝銆?*/
export interface CommandPlan {
  commandName: string
  /** 闈欐€佺姸鎬侊紙涓嶄緷璧?props 鐨勫揩閫熻矾寰勶級銆?*/
  state: Map<StateName, CompiledValue>
  /** 鍔ㄦ€佸祵濂楃姸鎬侊紝渚嬪 blend: regl.prop('blend')銆?*/
  nestedState: { prefix: string; value: CompiledValue }[]
  framebuffer?: CompiledValue
  hasFramebuffer: boolean
  viewport?: CompiledValue

  elements?: CompiledValue
  staticElements: ElementBuffer | null
  ownedElements: ElementsWrapper[] | null

  count?: CompiledValue
  offset?: CompiledValue
  instances?: CompiledValue
  primitive?: CompiledValue

  vao?: CompiledValue
  staticVAO: VertexArray | null
  ownedVAO: VertexArrayWrapper | null
  /** 浣跨敤 VAO 鏃讹紝attributes 璧?VAO 缁戝畾銆?*/
  useVAO: boolean

  vert?: CompiledValue
  frag?: CompiledValue

  attributes: Map<string, CompiledAttribute>
  uniforms: Map<string, CompiledValue>
  uniformBlocks: Map<string, CompiledValue>
  context: Map<string, CompiledValue>
  profile?: CompiledValue

  /** 闈欐€?shader 瀵瑰簲鐨?program銆?*/
  programPlan: ProgramPlan | null
  /** 鍔ㄦ€?shader 鏃舵寜 program 缂撳瓨璁″垝銆?*/
  programPlans: Map<number, ProgramPlan>
  /** 鍛戒护鍒涘缓骞惰礋璐ｉ攢姣佺殑 buffer銆?*/
  ownedBuffers: Buffer[]
  /** 鏄惧紡 attribute location 缁戝畾銆?*/
  attribLocations: [number, string][] | null
}

interface CompiledAttribute {
  value: CompiledValue
  /** 闈欐€佽В鏋愬ソ鐨?attribute 璁板綍銆?*/
  record?: AttributeRecord
  /** 闈欐€?attribute 瀵瑰簲鐨?buffer銆?*/
  ownedBuffer?: Buffer
}

interface ProgramPlan {
  program: ProgramInfo
  attributes: AttributePlan[]
  uniforms: UniformPlan[]
  blocks: UniformBlockPlan[]
  /** 鏋勫缓鏃剁殑鍙嶅皠鐗堟湰锛況estore 鍚庢嵁姝ゅ埛鏂?location銆?*/
  version: number
}

interface UniformBlockPlan {
  info: ProgramInfo['uniformBlocks'][number]
  value: CompiledValue | null
  /** Phase 2锛氱粨鏋勫寲鍊艰嚜鍔ㄦ墦鍖呬娇鐢ㄧ殑鍐呴儴 UBO銆?*/
  owned?: OwnedUniformBlock
}

interface OwnedUniformBlock {
  buffer: Buffer
  layout: UniformBlockLayout
  signature: string
  blockInfo: ProgramInfo['uniformBlocks'][number]
  lastBytes: Uint8Array | null
  lastHandle: WebGLBuffer | null
}

interface AttributePlan {
  name: string
  location: number
  typeSize: number
  /** 鏄惁浣跨敤鏁存暟 attribute锛坕vec / uvec / int / uint锛夈€?*/
  integer: boolean
  value: CompiledValue | null
}

interface UniformPlan {
  name: string
  location: WebGLUniformLocation
  type: number
  value: CompiledValue | null
  /** 鏁扮粍 uniform 鐨勫熀鍚嶏紝渚嬪 u[2] -> u銆?*/
  arrayBase?: string
  arrayIndex?: number
}

/** 缂栬瘧鍚庣殑鍛戒护鍑芥暟銆?*/
export interface REGLCommand {
  (props?: Record<string, unknown>): void
  (count: number, body: CommandBody): void
  (props: Record<string, unknown>[], body: CommandBody): void
  (body: CommandBody): void
  stats: CommandStats
  /** 鑾峰彇 program 涓?uniform block 鐨勫叕鍏卞竷灞€锛涢潤鎬?shader 缂栬瘧鍚庡嵆鍙敤銆?*/
  uniformBlockLayout(blockName: string): UniformBlockLayout | null
  destroy(): void
}

export type CommandBody = (
  context: Record<string, unknown>,
  props: Record<string, unknown> | null,
  batchId: number
) => void

// ---------------------------------------------------------------------------
// 閫夐」鎵佸钩鍖?
// ---------------------------------------------------------------------------
const NESTED_KEYS = [
  'blend',
  'depth',
  'cull',
  'stencil',
  'polygonOffset',
  'scissor',
  'sample'
]

const OPTION_KEYS = new Set([
  'vert',
  'frag',
  'attributes',
  'uniforms',
  'uniformBlocks',
  'context',
  'framebuffer',
  'elements',
  'count',
  'offset',
  'instances',
  'primitive',
  'vao',
  'profile',
  ...STATE_NAMES
])

/**
 * 鎶婄敤鎴蜂紶鍏ョ殑宓屽閫夐」灞曞紑涓烘墎骞?key銆?
 *   stencil: { op: {...} }              -> 'stencil.opFront', 'stencil.opBack'
 *
 * 濡傛灉宓屽鍊兼暣浣撴槸鍔ㄦ€佸彉閲忥紙渚嬪 blend: regl.prop('blend')锛夛紝鍒欎繚鐣欎负 dynamicNested锛屽湪缁樺埗鏃跺啀灞曞紑銆?*/
function flattenOptions(options: Record<string, unknown>): {
  flat: Map<string, unknown>
  nested: { prefix: string; value: unknown }[]
} {
  const flat = new Map<string, unknown>()
  const nested: { prefix: string; value: unknown }[] = []

  for (const key of Object.keys(options)) {
    const value = options[key]
    // 鍏佽鏄惧紡浼?undefined 琛ㄧず銆屼笉璁剧疆杩欎釜鐘舵€併€嶏紝缁х画澶勭悊涓嬩竴涓€?
if (value === undefined) continue
    if (NESTED_KEYS.indexOf(key) >= 0) {
      if (isDynamicLike(value)) {
        nested.push({ prefix: key, value })
        continue
      }
      if (value && typeof value === 'object') {
        const obj = value as Record<string, unknown>
        for (const prop of Object.keys(obj)) {
          let propName = prop
          let propValue = obj[prop]
          if (key === 'stencil' && prop === 'op') {
            flat.set('stencil.opFront', propValue)
            flat.set('stencil.opBack', propValue)
            continue
          }
          const name = `${key}.${propName}`
          if (!isStateName(name)) {
            if (DEV) {
              raise(`unknown parameter "${name}"`)
            }
            continue
          }
          flat.set(name, propValue)
        }
        continue
      }
      // 甯冨皵绠€鍐欏彧鐢ㄤ簬 enable锛屽叾浠栧啓娉曠洿鎺ユ姤閿欍€?
      commandRaise(`invalid ${key} option`)
    }

    if (key === 'stencil' || key === 'attributes' || key === 'uniforms' || key === 'context') {
      // 鐢卞悇鍛戒护鑷澶勭悊銆?
}

    flat.set(key, value)
  }

  return { flat, nested }
}

function isDynamicLike(value: unknown): boolean {
  return isDynamic(value)
}

// ---------------------------------------------------------------------------
// 缂栬瘧
// ---------------------------------------------------------------------------
let COMMAND_COUNTER = 0

export function compileCommand(
  runtime: CommandRuntime,
  options: Record<string, unknown>
): REGLCommand {
  check(!!options, 'invalid args to regl({...})')
  checkCommandType(options, 'object', 'invalid args to regl({...})')

  const commandName = `anonymous_${COMMAND_COUNTER++}`
  const { flat, nested } = flattenOptions(options)

  // -------------------------------------------------------------------------
  // 鏍￠獙杈撳叆鍙傛暟
  // -------------------------------------------------------------------------
if (DEV) {
    for (const key of flat.keys()) {
      if (!OPTION_KEYS.has(key)) {
        commandRaise(`unknown parameter "${key}"`, commandName)
      }
    }
  }

  // -------------------------------------------------------------------------
  // 鐘舵€?
  // -------------------------------------------------------------------------
const state = new Map<StateName, CompiledValue>()
  for (const key of STATE_NAMES) {
    if (!flat.has(key)) continue
    const value = flat.get(key)
    const compiled = compileValue(value)
    if (!compiled.dynamic) {
      validateStateValue(key, compiled.staticValue, commandName)
    }
    state.set(key, compiled)
  }

  const nestedState = nested.map((entry) => ({
    prefix: entry.prefix,
    value: compileValue(entry.value)
  }))

  // -------------------------------------------------------------------------
  // framebuffer / viewport / scissor
  // -------------------------------------------------------------------------
const hasFramebuffer = flat.has('framebuffer')
  const framebuffer = hasFramebuffer
    ? compileValue(flat.get('framebuffer'))
    : undefined
  let viewport: CompiledValue | undefined
  if (flat.has('viewport')) {
    viewport = compileValue(flat.get('viewport'))
    const v = viewport
    if (!v.dynamic) {
      validateBox(v.staticValue, 'viewport', commandName)
    }
  }

  // -------------------------------------------------------------------------
  // 缁樺埗鍙傛暟
  // -------------------------------------------------------------------------
const elementsValue = flat.get('elements')
  let elements: CompiledValue | undefined
  let staticElements: ElementBuffer | null = null
  let ownedElements: ElementsWrapper[] | null = null

  if (flat.has('elements')) {
    if (elementsValue === null || elementsValue === undefined) {
      elements = compileValue(elementsValue)
    } else if (isElements(elementsValue)) {
      staticElements = (elementsValue as { _elements: ElementBuffer })._elements
      elements = compileValue(elementsValue)
    } else if (isBufferData(elementsValue)) {
      const wrapper = runtime.elements.create(
        elementsValue as Parameters<ElementsStore['create']>[0]
      )
      staticElements = wrapper._elements
      ownedElements = [wrapper]
      elements = compileValue(wrapper)
    } else if (isElementsConfig(elementsValue)) {
      const wrapper = runtime.elements.create(
        elementsValue as Parameters<ElementsStore['create']>[0]
      )
      staticElements = wrapper._elements
      ownedElements = [wrapper]
      elements = compileValue(wrapper)
    } else if (isDynamicLike(elementsValue)) {
      elements = compileValue(elementsValue)
    } else {
      commandRaise('invalid elements', commandName)
    }
  }

  const count = flat.has('count') ? compileValue(flat.get('count')) : undefined
  if (count && !count.dynamic) {
    const c = count.staticValue as number
    checkCommand(
      typeof c === 'number' && c >= 0 && (c | 0) === c,
      'invalid vertex count',
      commandName
    )
  }

  const offset = flat.has('offset') ? compileValue(flat.get('offset')) : undefined
  if (offset && !offset.dynamic) {
    const o = offset.staticValue as number
    checkCommand(
      typeof o === 'number' && o >= 0 && (o | 0) === o,
      'invalid offset',
      commandName
    )
  }

  const instances = flat.has('instances')
    ? compileValue(flat.get('instances'))
    : undefined
  if (instances && !instances.dynamic) {
    const i = instances.staticValue as number
    checkCommand(
      typeof i === 'number' && i >= -1 && (i | 0) === i,
      'invalid instances',
      commandName
    )
  }

  const primitive = flat.has('primitive')
    ? compileValue(flat.get('primitive'))
    : undefined
  if (primitive && !primitive.dynamic) {
    checkParameter(primitive.staticValue, primitiveTypes, 'invalid primitive')
  }

  // -------------------------------------------------------------------------
  // VAO
  // -------------------------------------------------------------------------
let vao: CompiledValue | undefined
  let staticVAO: VertexArray | null = null
  let ownedVAO: VertexArrayWrapper | null = null
  let useVAO = false

  if (flat.has('vao')) {
    const v = flat.get('vao')
    if (v !== null && v !== undefined) {
      useVAO = true
      if (isVAOValue(v)) {
        staticVAO = getVAO(v)
        vao = compileValue(v)
      } else if (typeof v === 'object' && !isDynamicLike(v)) {
        ownedVAO = runtime.vaos.create(v as never)
        staticVAO = ownedVAO._vao
        vao = compileValue(ownedVAO)
      } else {
        vao = compileValue(v)
        if (!vao.dynamic) {
          commandRaise('invalid vao', commandName)
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // shader
  // -------------------------------------------------------------------------
const vert = flat.has('vert') ? compileValue(flat.get('vert')) : undefined
  const frag = flat.has('frag') ? compileValue(flat.get('frag')) : undefined
  if (vert && !vert.dynamic) {
    checkCommandType(vert.staticValue, 'string', 'missing vertex shader', commandName)
  }
  if (frag && !frag.dynamic) {
    checkCommandType(frag.staticValue, 'string', 'missing fragment shader', commandName)
  }

  // -------------------------------------------------------------------------
  // attributes
  // -------------------------------------------------------------------------
const attributeOption = (flat.get('attributes') || {}) as Record<string, unknown>
  checkCommandType(attributeOption, 'object', 'invalid attributes', commandName)
  const attributes = new Map<string, CompiledAttribute>()
  const ownedBuffers: Buffer[] = []
  let attribLocations: [number, string][] | null = null

  const attributeKeys = Object.keys(attributeOption)
  if (attributeKeys.length > 0) {
    // 濡傛灉鎵€鏈?attribute 閮芥槸鏁板瓧锛屽垯瑙嗕负鏄惧紡 attribute location锛堥厤鍚?VAO 浣跨敤锛夈€?
let allNumbers = true
    for (const name of attributeKeys) {
      if (typeof attributeOption[name] !== 'number') {
        allNumbers = false
        break
      }
    }
    if (allNumbers) {
      // 鏄惧紡 attribute location 鏃朵娇鐢?VAO锛堝懡浠よ嚜宸辨垨 scope 鎻愪緵锛夈€?
      useVAO = true
      attribLocations = attributeKeys.map((name) => [
        attributeOption[name] as number,
        name
      ])
    } else {
      for (const name of attributeKeys) {
        const raw = attributeOption[name]
        const compiled = compileValue(raw)
        if (!compiled.dynamic && !useVAO) {
          const parsed = parseAttributeValue(
            compiled.staticValue,
            runtime.buffers,
            'static'
          )
          if (parsed.createdBuffer) ownedBuffers.push(parsed.createdBuffer)
          attributes.set(name, {
            value: compiled,
            record: parsed.record,
            ownedBuffer: parsed.createdBuffer || undefined
          })
        } else {
          attributes.set(name, { value: compiled })
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // uniforms / context
  // -------------------------------------------------------------------------
const uniformOption = (flat.get('uniforms') || {}) as Record<string, unknown>
  checkCommandType(uniformOption, 'object', 'invalid uniforms', commandName)
  const uniforms = new Map<string, CompiledValue>()
  for (const name of Object.keys(uniformOption)) {
    uniforms.set(name, compileValue(uniformOption[name]))
  }

  const uniformBlockOption = (flat.get('uniformBlocks') || {}) as Record<
    string,
    unknown
  >
  checkCommandType(
    uniformBlockOption,
    'object',
    'invalid uniformBlocks',
    commandName
  )
  const uniformBlocks = new Map<string, CompiledValue>()
  const uniformBlockNames = Object.keys(uniformBlockOption)
  if (uniformBlockNames.length > 0 && !runtime.caps.isWebGL2) {
    commandRaise('uniform blocks require WebGL2', commandName)
  }
  for (const name of uniformBlockNames) {
    uniformBlocks.set(name, compileValue(uniformBlockOption[name]))
  }

  const contextOption = (flat.get('context') || {}) as Record<string, unknown>
  checkCommandType(contextOption, 'object', 'invalid context', commandName)
  const context = new Map<string, CompiledValue>()
  for (const name of Object.keys(contextOption)) {
    context.set(name, compileValue(contextOption[name]))
  }

  const profile = flat.has('profile')
    ? compileValue(flat.get('profile'))
    : undefined

  // -------------------------------------------------------------------------
  // 缁勮璁″垝
  // -------------------------------------------------------------------------
const plan: CommandPlan = {
    commandName,
    state,
    nestedState,
    framebuffer,
    hasFramebuffer,
    viewport,
    elements,
    staticElements,
    ownedElements,
    count,
    offset,
    instances,
    primitive,
    vao,
    staticVAO,
    ownedVAO,
    useVAO,
    vert,
    frag,
    attributes,
    uniforms,
    uniformBlocks,
    context,
    profile,
    programPlan: null,
    programPlans: new Map(),
    ownedBuffers,
    attribLocations
  }

  // 闈欐€?shader 绔嬪嵆缂栬瘧锛屽敖鏃╂毚闇查敊璇€?
if (vert && frag && !vert.dynamic && !frag.dynamic) {
    const program = runtime.shaders.program(
      vert.staticValue as string,
      frag.staticValue as string,
      attribLocations,
      commandName
    )
    plan.programPlan = buildProgramPlan(plan, program)
  }

  return createCommandFunction(runtime, plan)
}

function isVAOValue(value: unknown): boolean {
  return (
    typeof value === 'function' &&
    (value as unknown as { _reglType?: string })._reglType === 'vao'
  )
}

  /** elements 鐨勯厤缃璞★紙涓嶆槸鏁版嵁锛屼篃涓嶆槸 Elements 璧勬簮锛夈€?*/
function isElementsConfig(value: unknown): boolean {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !ArrayBuffer.isView(value) &&
    !('shape' in (value as object) && 'stride' in (value as object)) &&
    ('data' in (value as object) ||
      'count' in (value as object) ||
      'length' in (value as object) ||
      'primitive' in (value as object))
  )
}

function validateBox(value: unknown, name: string, command: string): void {
  checkCommand(!!value && typeof value === 'object', `invalid ${name}`, command)
  const box = value as Record<string, unknown>
  if ('width' in box) {
    checkCommand(
      typeof box.width === 'number' && (box.width as number) >= 0,
      `invalid ${name}`,
      command
    )
  }
  if ('height' in box) {
    checkCommand(
      typeof box.height === 'number' && (box.height as number) >= 0,
      `invalid ${name}`,
      command
    )
  }
}

// ---------------------------------------------------------------------------
// Program 缂撳瓨
// ---------------------------------------------------------------------------

function buildProgramPlan(
  plan: CommandPlan,
  program: ProgramInfo
): ProgramPlan {
  const attributes: AttributePlan[] = []
  for (const info of program.attributes) {
    let value = plan.attributes.get(info.name)?.value || null
    // 鍏煎 WebGL2 缁撴瀯浣撴暟缁勶細attribute 鍚嶇О鍙兘甯︽暟缁勪笅鏍囷紝鏃犻渶棰濆澶勭悊銆?
    attributes.push({
      name: info.name,
      location: info.location as number,
      typeSize: attributeTypeSize(info.type),
      integer: isIntegerAttributeType(info.type),
      value
    })
  }

  const uniforms: UniformPlan[] = []
  for (const info of program.uniforms) {
    let value = plan.uniforms.get(info.name) || null
    let arrayBase: string | undefined
    let arrayIndex: number | undefined
    if (!value) {
      const match = /^(.+)\[(\d+)\]$/.exec(info.name)
      if (match) {
        const base = plan.uniforms.get(match[1])
        if (base) {
          value = base
          arrayBase = match[1]
          arrayIndex = parseInt(match[2], 10)
        }
      }
    }
    uniforms.push({
      name: info.name,
      location: info.location as WebGLUniformLocation,
      type: info.type,
      value,
      arrayBase,
      arrayIndex
    })
  }

  const blocks: UniformBlockPlan[] = []
  for (const info of program.uniformBlocks) {
    const value = plan.uniformBlocks.get(info.name) || null
    if (value && !value.dynamic) {
      attachStaticUniformBlock(value.staticValue, info)
    }
    blocks.push({ info, value })
  }

  return { program, attributes, uniforms, blocks, version: program.version }
}

function attachStaticUniformBlock(value: unknown, info: ProgramInfo['uniformBlocks'][number]): void {
  if (isUniformBuffer(value)) {
    value.attachLayout(info)
  } else if (isUniformBlockDescriptor(value)) {
    value.buffer.attachLayout(info)
  }
}

/**
 * 涓婁笅鏂囨仮澶嶅悗 program 鐨?uniform / attribute location 浼氬彉鍖栥€?
 * 杩欓噷鎸夊悕绉伴噸鏂板悓姝ヤ竴娆★紱鐗堟湰涓€鑷存椂鐩存帴杩斿洖銆?
 */
function refreshProgramPlan(plan: ProgramPlan): ProgramPlan {
  if (plan.version === plan.program.version) return plan
  for (const attribute of plan.attributes) {
    const info = plan.program.attributes.find((a) => a.name === attribute.name)
    if (info) attribute.location = info.location as number
  }
  for (const uniform of plan.uniforms) {
    const info = plan.program.uniforms.find((u) => u.name === uniform.name)
    if (info) uniform.location = info.location as WebGLUniformLocation
  }
  // block 淇℃伅鍦?restore 鍚庡彲鑳藉彉鍖栵紝鎸夊悕绉板悓姝ャ€?
for (const block of plan.blocks) {
    const info = plan.program.uniformBlocks.find(
      (b) => b.name === block.info.name
    )
    if (info) block.info = info
  }
  plan.version = plan.program.version
  return plan
}

  /** shader 涓?attribute 绫诲瀷鍗犵敤鐨勫垎閲忔暟銆?*/
function attributeTypeSize(type: number): number {
  switch (type) {
    case GL.FLOAT_VEC2:
    case GL.INT_VEC2:
    case GL.UNSIGNED_INT_VEC2:
    case GL.BOOL_VEC2:
      return 2
    case GL.FLOAT_VEC3:
    case GL.INT_VEC3:
    case GL.UNSIGNED_INT_VEC3:
    case GL.BOOL_VEC3:
      return 3
    case GL.FLOAT_VEC4:
    case GL.INT_VEC4:
    case GL.UNSIGNED_INT_VEC4:
    case GL.BOOL_VEC4:
      return 4
    default:
      return 1
  }
}

  /** WebGL2 涓娇鐢?vertexAttribIPointer 鐨勬暣鏁?attribute 绫诲瀷銆?*/
function isIntegerAttributeType(type: number): boolean {
  switch (type) {
    case GL.INT:
    case GL.INT_VEC2:
    case GL.INT_VEC3:
    case GL.INT_VEC4:
    case GL.UNSIGNED_INT:
    case GL.UNSIGNED_INT_VEC2:
    case GL.UNSIGNED_INT_VEC3:
    case GL.UNSIGNED_INT_VEC4:
      return true
    default:
      return false
  }
}

// ---------------------------------------------------------------------------
// 鎵ц鍛戒护
// ---------------------------------------------------------------------------
const EMPTY_PROPS: Record<string, unknown>[] = []

function createCommandFunction(
  runtime: CommandRuntime,
  plan: CommandPlan
): REGLCommand {
  const stats: CommandStats = { gpuTime: 0, cpuTime: 0, count: 0 }

  function REGLCommand(this: unknown, args?: unknown, body?: unknown): unknown {
    runtime.ensureUsable()

    if (typeof args === 'function') {
      return executeScope(runtime, plan, stats, this, undefined, args as CommandBody, runtime.batchId)
    }
    if (typeof body === 'function') {
      if (typeof args === 'number') {
        for (let i = 0; i < (args | 0); ++i) {
          executeScope(runtime, plan, stats, this, undefined, body as CommandBody, runtime.batchId + i)
        }
        return
      }
      if (Array.isArray(args)) {
        for (let i = 0; i < args.length; ++i) {
          executeScope(runtime, plan, stats, this, args[i], body as CommandBody, runtime.batchId + i)
        }
        return
      }
      return executeScope(
        runtime,
        plan,
        stats,
        this,
        args as Record<string, unknown> | undefined,
        body as CommandBody,
        runtime.batchId
      )
    }

    if (typeof args === 'number') {
      const n = args | 0
      if (n > 0) {
        return executeBatch(runtime, plan, stats, this, EMPTY_PROPS, n)
      }
      return
    }
    if (Array.isArray(args)) {
      if (args.length) {
        return executeBatch(runtime, plan, stats, this, args, args.length)
      }
      return
    }
    return executeDraw(runtime, plan, stats, this, args as Record<string, unknown> | undefined)
  }

  ;(REGLCommand as unknown as REGLCommand).stats = stats
  ;(REGLCommand as unknown as REGLCommand).uniformBlockLayout = (
    blockName: string
  ): UniformBlockLayout | null => {
    const find = (programPlan: ProgramPlan): UniformBlockLayout | null => {
      const block = programPlan.blocks.find(
        (b) => b.info.name === blockName
      )
      return block ? makeUniformBlockLayout(block.info) : null
    }
    if (plan.programPlan) {
      const layout = find(plan.programPlan)
      if (layout) return layout
    }
    for (const programPlan of plan.programPlans.values()) {
      const layout = find(programPlan)
      if (layout) return layout
    }
    return null
  }
  ;(REGLCommand as unknown as REGLCommand).destroy = () => {
    destroyPlan(runtime, plan)
  }

  return REGLCommand as unknown as REGLCommand
}

function destroyPlan(runtime: CommandRuntime, plan: CommandPlan): void {
  if (plan.programPlan) {
    for (const block of plan.programPlan.blocks) {
      destroyOwnedUniformBlock(runtime, block)
    }
    const program = plan.programPlan.program.program
    runtime.shaders.destroyProgram(plan.programPlan.program)
    runtime.state.forgetProgram(program)
    plan.programPlan = null
  }
  for (const programPlan of plan.programPlans.values()) {
    for (const block of programPlan.blocks) {
      destroyOwnedUniformBlock(runtime, block)
    }
    const program = programPlan.program.program
    runtime.shaders.destroyProgram(programPlan.program)
    runtime.state.forgetProgram(program)
  }
  plan.programPlans.clear()
  for (const buffer of plan.ownedBuffers) {
    if (buffer.handle) runtime.buffers.destroy(buffer)
  }
  plan.ownedBuffers.length = 0
  if (plan.ownedElements) {
    for (const elements of plan.ownedElements) {
      elements.destroy()
    }
    plan.ownedElements = null
  }
  if (plan.ownedVAO) {
    plan.ownedVAO.destroy()
    plan.ownedVAO = null
  }
}

// ---------------------------------------------------------------------------
// 缁樺埗涓婁笅鏂?

interface DrawFrame {
  thisArg: unknown
  props: unknown
  context: Record<string, unknown>
  batchId: number
}

/** 顶层命令开始前复位默认状态；scope 内部子命令继承父 scope 状态。 */
function resetCommandState(runtime: CommandRuntime): void {
  if (runtime.scopeDepth === 0) {
    runtime.state.resetFrameState()
  }
}

/** 每个 draw 都从默认状态开始；scope 的 uniforms/context 仍会继承。 */
function resetDrawState(runtime: CommandRuntime, keepCull = false): void {
  runtime.state.resetFrameState(keepCull)
}

function collectScopeState(
  runtime: CommandRuntime
): Map<StateName, unknown> {
  return (runtime.scope.state as ScopeMap<StateName, unknown>).collect()
}

/** 当前 scope / 命令是否会自己设置 cull，避免无意义的 disable+enable。 */
function shouldKeepCull(
  state: Map<StateName, unknown>,
  plan: CommandPlan
): boolean {
  if (state.has('cull.enable')) return true
  if (plan.state.has('cull.enable')) return true
  return false
}

/** 重新应用当前 scope 链上显式声明的状态。 */
function applyScopeState(
  runtime: CommandRuntime,
  state: Map<StateName, unknown> = collectScopeState(runtime)
): void {
  for (const [name, value] of state) {
    applyStateValue(runtime.state, name, value)
  }
}

/** 记录 scope 上声明的状态，供其子 draw 重新应用。 */
function captureScopeState(
  runtime: CommandRuntime,
  plan: CommandPlan,
  frame: DrawFrame
): void {
  for (const [name, value] of plan.state) {
    runtime.scope.state.set(name, value.resolve(frame as EvalContext))
  }
  for (const entry of plan.nestedState) {
    const object = entry.value.resolve(frame as EvalContext)
    if (!object || typeof object !== 'object') continue
    const obj = object as Record<string, unknown>
    for (const key of Object.keys(obj)) {
      if (entry.prefix === 'stencil' && key === 'op') {
        runtime.scope.state.set('stencil.opFront', obj[key])
        runtime.scope.state.set('stencil.opBack', obj[key])
      } else {
        const name = `${entry.prefix}.${key}` as StateName
        if (isStateName(name)) runtime.scope.state.set(name, obj[key])
      }
    }
  }
}

/** 应用 context 覆盖，返回恢复函数。 */
function applyContext(
  runtime: CommandRuntime,
  plan: CommandPlan,
  frame: DrawFrame
): (() => void) | null {
  if (plan.context.size === 0) return null
  const saves: [string, unknown][] = []
  for (const [name, value] of plan.context) {
    saves.push([name, runtime.context[name]])
    runtime.context[name] = value.resolve(frame as EvalContext)
  }
  return () => {
    for (const [name, old] of saves) {
      runtime.context[name] = old
    }
  }
}

/** 璁＄畻褰撳墠 framebuffer 鐨勫楂樸€?*/
function framebufferSize(
  runtime: CommandRuntime,
  fb: FramebufferInternal | null
): [number, number] {
  if (fb) return [fb.width, fb.height]
  return [
    runtime.gl.drawingBufferWidth,
    runtime.gl.drawingBufferHeight
  ]
}

function normalizeBox(
  value: unknown,
  fallbackWidth: number,
  fallbackHeight: number,
  name: string,
  command: string
): { x: number; y: number; width: number; height: number } {
  checkCommand(!!value && typeof value === 'object', `invalid ${name}`, command)
  const box = value as Record<string, unknown>
  const x = (box.x as number) | 0 || 0
  const y = (box.y as number) | 0 || 0
  const width =
    'width' in box ? ((box.width as number) | 0) : fallbackWidth - x
  const height =
    'height' in box ? ((box.height as number) | 0) : fallbackHeight - y
  checkCommand(
    width >= 0 && height >= 0,
    `invalid ${name}`,
    command
  )
  return { x, y, width, height }
}

/**
 * 缁戝畾 framebuffer 骞舵洿鏂颁笂灞傝褰曠殑 framebuffer 灏哄銆?*/
function setFramebuffer(
  runtime: CommandRuntime,
  fb: FramebufferInternal | null
): void {
  runtime.bindFramebuffer(fb)
  const [w, h] = framebufferSize(runtime, fb)
  runtime.context.framebufferWidth = w
  runtime.context.framebufferHeight = h
}

/** 鎭㈠鍒颁箣鍓嶇殑 framebuffer 鏃讹紝鍚屾鎭㈠榛樿 viewport銆?*/
function restoreFramebuffer(
  runtime: CommandRuntime,
  fb: FramebufferInternal | null
): void {
  setFramebuffer(runtime, fb)
  const [w, h] = framebufferSize(runtime, fb)
  runtime.state.viewport(0, 0, w, h)
  runtime.context.viewportWidth = w
  runtime.context.viewportHeight = h
}

/**
 * 瑙ｆ瀽 command 鐨?framebuffer锛泆ndefined 琛ㄧず銆屼笉鏀瑰彉銆嶃€?*/
function resolveFramebuffer(
  runtime: CommandRuntime,
  plan: CommandPlan,
  frame: DrawFrame
): FramebufferInternal | null | undefined {
  if (!plan.framebuffer) return undefined
  const value = plan.framebuffer.resolve(frame as EvalContext)
  if (!value) return null
  if (isFramebufferCube(value)) {
    commandRaise('can not use a cube framebuffer directly, use framebufferCube.faces[i]', plan.commandName)
  }
  const fb = runtime.framebuffers.get(value)
  if (!fb) {
    commandRaise('invalid framebuffer object', plan.commandName)
  }
  return fb
}

// ---------------------------------------------------------------------------
// 鍗曞抚缁樺埗
// ---------------------------------------------------------------------------

function executeDraw(
  runtime: CommandRuntime,
  plan: CommandPlan,
  stats: CommandStats,
  thisArg: unknown,
  props: Record<string, unknown> | undefined
): void {
  const frame: DrawFrame = {
    thisArg,
    props,
    context: runtime.context,
    batchId: runtime.batchId
  }
  const profiling = wantsProfile(runtime, plan, frame)
  const start = profiling ? now() : 0
  if (profiling && runtime.timer) runtime.timer.beginQuery(stats)

  const scopeState = collectScopeState(runtime)
  resetDrawState(runtime, shouldKeepCull(scopeState, plan))
  applyScopeState(runtime, scopeState)
  const restoreContext = applyContext(runtime, plan, frame)
  const previousFramebuffer = runtime.currentFramebuffer
  const streams: { buffer: Buffer; stream: boolean }[] = []
  const streamElements: ElementBuffer[] = []
  const boundTextures: TextureInternal[] = []

  try {
    // framebuffer
const fb = resolveFramebuffer(runtime, plan, frame)
    if (fb !== undefined) {
      setFramebuffer(runtime, fb)
    }

    // viewport / scissor
const [fbWidth, fbHeight] = framebufferSize(runtime, runtime.currentFramebuffer)
    if (plan.viewport) {
      const box = normalizeBox(
        plan.viewport.resolve(frame as EvalContext),
        fbWidth,
        fbHeight,
        'viewport',
        plan.commandName
      )
      runtime.state.viewport(box.x, box.y, box.width, box.height)
      runtime.context.viewportWidth = box.width
      runtime.context.viewportHeight = box.height
    } else if (fb !== undefined) {
      runtime.state.viewport(0, 0, fbWidth, fbHeight)
      runtime.context.viewportWidth = fbWidth
      runtime.context.viewportHeight = fbHeight
    }

    // 鐘舵€?
applyStatePlans(runtime, plan, frame)
    const scissorPlan = plan.state.get('scissor.box')
    if (scissorPlan) {
      const box = normalizeBox(
        scissorPlan.resolve(frame as EvalContext),
        fbWidth,
        fbHeight,
        'scissor.box',
        plan.commandName
      )
      runtime.state.scissor(box.x, box.y, box.width, box.height)
    }

    // VAO
const vao = resolveVAO(plan, frame, runtime.scope)
    if (vao) {
      vao.bind(runtime.state)
    }

    // program
const programPlan = ensureProgramPlan(runtime, plan, frame)
    runtime.state.useProgram(programPlan.program.program)
    bindUniformBlocks(runtime, plan, programPlan, frame)

    // attributes
if (!vao) {
      bindAttributes(runtime, plan, programPlan, frame, streams)
    }

    // uniforms
    uploadUniforms(runtime, programPlan, frame, boundTextures)

    // draw
    performDraw(
      runtime,
      plan,
      frame,
      vao,
      streamElements
    )

    if (profiling) stats.count++
  } finally {
    if (profiling) {
      stats.cpuTime += now() - start
      if (runtime.timer) runtime.timer.endQuery()
    }

    for (const texture of boundTextures) {
      runtime.textures.unbindTexture(texture)
    }
    for (const stream of streamElements) {
      runtime.elements.destroyStream(stream)
    }
    for (const entry of streams) {
      if (entry.stream) runtime.buffers.destroyStream(entry.buffer)
    }
    if (runtime.state.currentVAO) {
      // 瑙ｇ粦 VAO锛岄伩鍏嶆薄鏌撳悗缁粯鍒躲€?
if (runtime.caps.hasVAO) runtime.caps.bindVertexArray(null)
      runtime.state.currentVAO = null
      runtime.state.invalidateVertexArrays()
    }

    if (runtime.currentFramebuffer !== previousFramebuffer) {
      restoreFramebuffer(runtime, previousFramebuffer)
    }
    if (restoreContext) restoreContext()
  }
}

function applyStatePlans(
  runtime: CommandRuntime,
  plan: CommandPlan,
  frame: DrawFrame
): void {
  for (const [name, value] of plan.state) {
    if (name === 'scissor.box' || name === 'viewport') continue
    applyStateValue(
      runtime.state,
      name,
      value.resolve(frame as EvalContext),
      plan.commandName
    )
  }
  // 鍔ㄦ€佸祵濂楃姸鎬併€?
for (const entry of plan.nestedState) {
    const object = entry.value.resolve(frame as EvalContext)
    if (!object || typeof object !== 'object') {
      commandRaise(`invalid ${entry.prefix}`, plan.commandName)
    }
    const obj = object as Record<string, unknown>
    for (const key of Object.keys(obj)) {
      const stateName = `${entry.prefix}.${key}`
      if (entry.prefix === 'stencil' && key === 'op') {
        applyStateValue(runtime.state, 'stencil.opFront', obj[key], plan.commandName)
        applyStateValue(runtime.state, 'stencil.opBack', obj[key], plan.commandName)
        continue
      }
      if (!isStateName(stateName)) {
        commandRaise(`unknown parameter "${stateName}"`, plan.commandName)
      }
      applyStateValue(runtime.state, stateName as StateName, obj[key], plan.commandName)
    }
  }
  // scissor.box 闇€瑕佹牴鎹?framebuffer 灏哄琛ュ叏 width / height銆?
const scissor = plan.state.get('scissor.box')
  if (scissor) {
    const [w, h] = framebufferSize(runtime, runtime.currentFramebuffer)
    const box = normalizeBox(
      scissor.resolve(frame as EvalContext),
      w,
      h,
      'scissor.box',
      plan.commandName
    )
    runtime.state.scissor(box.x, box.y, box.width, box.height)
  }
}

function applyScissorPlan(
  runtime: CommandRuntime,
  plan: CommandPlan,
  frame: DrawFrame
): void {
  const scissor = plan.state.get('scissor.box')
  if (!scissor) return
  const [w, h] = framebufferSize(runtime, runtime.currentFramebuffer)
  const box = normalizeBox(
    scissor.resolve(frame as EvalContext),
    w,
    h,
    'scissor.box',
    plan.commandName
  )
  runtime.state.scissor(box.x, box.y, box.width, box.height)
}

/**
 * 搴旂敤鍔ㄦ€佸祵濂楃姸鎬侊紙渚嬪 blend: regl.prop('blend')锛夈€?
 * @param propDependent true 琛ㄧず搴旂敤渚濊禆 props 鐨勯」锛沠alse 琛ㄧず搴旂敤涓嶄緷璧?props 鐨勯」銆?
 */
function applyNestedState(
  runtime: CommandRuntime,
  plan: CommandPlan,
  frame: DrawFrame,
  propDependent: boolean
): void {
  for (const entry of plan.nestedState) {
    if (entry.value.propDep !== propDependent) continue
    const object = entry.value.resolve(frame as EvalContext)
    if (!object || typeof object !== 'object') {
      commandRaise(`invalid ${entry.prefix}`, plan.commandName)
    }
    const obj = object as Record<string, unknown>
    for (const key of Object.keys(obj)) {
      const name = `${entry.prefix}.${key}`
      if (entry.prefix === 'stencil' && key === 'op') {
        applyStateValue(runtime.state, 'stencil.opFront', obj[key], plan.commandName)
        applyStateValue(runtime.state, 'stencil.opBack', obj[key], plan.commandName)
        continue
      }
      if (!isStateName(name)) {
        commandRaise(`unknown parameter "${name}"`, plan.commandName)
      }
      if (name === 'scissor.box') {
        const [w, h] = framebufferSize(runtime, runtime.currentFramebuffer)
        const box = normalizeBox(
          obj[key],
          w,
          h,
          'scissor.box',
          plan.commandName
        )
        runtime.state.scissor(box.x, box.y, box.width, box.height)
        continue
      }
      applyStateValue(runtime.state, name as StateName, obj[key], plan.commandName)
    }
  }
}

function resolveVAO(
  plan: CommandPlan,
  frame: DrawFrame,
  scope: { vao: VertexArray | null }
): VertexArray | null {
  if (plan.vao) {
    const value = plan.vao.resolve(frame as EvalContext)
    if (value) {
      const vao = getVAO(value)
      if (!vao) {
        commandRaise('invalid vao', plan.commandName)
      }
      return vao
    }
    // 鏄惧紡 vao 瑙ｆ瀽涓?null 鏃讹紝鍥為€€鍒?scope 鐨?targetVAO锛堝拰 regl 涓€鑷达級銆?
return plan.useVAO ? scope.vao : null
  }
  // 浣跨敤 numeric attribute location 鐨勫懡浠わ紝VAO 浠?scope 缁ф壙銆?
if (plan.useVAO) {
    return scope.vao
  }
  return null
}

function ensureProgramPlan(
  runtime: CommandRuntime,
  plan: CommandPlan,
  frame: DrawFrame
): ProgramPlan {
  if (plan.programPlan) return refreshProgramPlan(plan.programPlan)

  const vert = plan.vert
    ? (plan.vert.resolve(frame as EvalContext) as string)
    : runtime.scope.shader.vert
  const frag = plan.frag
    ? (plan.frag.resolve(frame as EvalContext) as string)
    : runtime.scope.shader.frag

  if (typeof vert !== 'string' || !vert) {
    commandRaise('missing vertex shader', plan.commandName)
  }
  if (typeof frag !== 'string' || !frag) {
    commandRaise('missing fragment shader', plan.commandName)
  }

  // 濡傛灉璇?shader 缁勫悎宸茬粡鍦ㄦ湰鍛戒护鐨?programPlans 涓紝鐩存帴澶嶇敤锛?
  // 涓嶈鍏堣皟鐢?shader.program()锛屽惁鍒欐瘡娆?draw 閮戒細澧炲姞 refCount銆?
  const cached = runtime.shaders.findProgram(
    vert,
    frag,
    plan.attribLocations
  )
  if (cached) {
    const cachedPlan = plan.programPlans.get(cached.id)
    if (cachedPlan) return refreshProgramPlan(cachedPlan)
  }

  const program = runtime.shaders.program(
    vert,
    frag,
    plan.attribLocations,
    plan.commandName
  )

  let programPlan = plan.programPlans.get(program.id)
  if (!programPlan) {
    programPlan = buildProgramPlan(plan, program)
    plan.programPlans.set(program.id, programPlan)
  }
  return refreshProgramPlan(programPlan)
}

function bindAttributes(
  runtime: CommandRuntime,
  plan: CommandPlan,
  programPlan: ProgramPlan,
  frame: DrawFrame,
  streams: { buffer: Buffer; stream: boolean }[]
): void {
  for (const binding of programPlan.attributes) {
    const user = binding.value
    let record: AttributeRecord | null = null

    if (user) {
      const compiled = plan.attributes.get(binding.name)!
      if (compiled.record) {
        record = compiled.record
      } else {
        const raw = user.resolve(frame as EvalContext)
        const parsed = parseAttributeValue(raw, runtime.buffers, 'dynamic')
        record = parsed.record
        if (parsed.createdBuffer) {
          streams.push({ buffer: parsed.createdBuffer, stream: parsed.stream })
        }
      }
    } else {
      record = runtime.scope.attributes.get(binding.name) || null
    }

    if (!record) {
      commandRaise(`missing attribute ${binding.name}`, plan.commandName)
    }

    applyAttribute(runtime, binding, record!, frame, streams)
  }
}

function applyAttribute(
  runtime: CommandRuntime,
  binding: AttributePlan,
  record: AttributeRecord,
  frame: DrawFrame,
  streams: { buffer: Buffer; stream: boolean }[]
): void {
  void frame
  void streams
  if (record.state === ATTRIB_STATE_CONSTANT || !record.buffer) {
    runtime.state.setAttributeConstant(
      binding.location,
      record.x,
      record.y,
      record.z,
      record.w,
      binding.integer
    )
    return
  }

  const buffer = record.buffer
  if (!buffer.handle) {
    commandRaise('attribute buffer has been destroyed')
  }
  if (record.divisor > 0 && !runtime.caps.hasInstancing) {
    commandRaise(
      'attribute divisor requires WebGL2 or angle_instanced_arrays'
    )
  }
  const attributeType = record.type || buffer.dtype
  if (binding.integer && attributeType === GL.FLOAT) {
    commandRaise(
      `integer attribute "${binding.name}" requires an integer buffer type (int8/uint8/int16/uint16/int32/uint32)`
    )
  }
  runtime.state.setAttributePointer(binding.location, {
    buffer: buffer.handle!,
    size: record.size || binding.typeSize,
    type: attributeType,
    normalized: record.normalized,
    integer: binding.integer,
    stride: record.stride,
    offset: record.offset,
    divisor: record.divisor
  })
}

// ---------------------------------------------------------------------------
// uniform block 缁戝畾
// ---------------------------------------------------------------------------

function ensureOwnedUniformBlock(
  runtime: CommandRuntime,
  block: UniformBlockPlan
): OwnedUniformBlock {
  const info = block.info
  let owned = block.owned

  if (
    owned &&
    owned.buffer.handle &&
    owned.buffer.byteLength >= info.dataSize &&
    owned.blockInfo === info
  ) {
    return owned
  }

  if (owned && owned.buffer.handle) {
    const signature = uniformBlockSignature(info)
    if (
      owned.buffer.byteLength >= info.dataSize &&
      owned.signature === signature
    ) {
      // restore 鍚?block 淇℃伅鍙兘鍙樺寲锛屾寜鍚嶇О閲嶆柊鍚屾銆?
      owned.blockInfo = info
      owned.layout = makeUniformBlockLayout(info)
      return owned
    }
    runtime.buffers.destroy(owned.buffer)
    block.owned = undefined
    owned = undefined
  }

  const wrapper = runtime.buffers.create(
    { length: info.dataSize, usage: 'dynamic' },
    GL.UNIFORM_BUFFER,
    false
  )
  owned = {
    buffer: wrapper._buffer,
    layout: makeUniformBlockLayout(info),
    signature: uniformBlockSignature(info),
    blockInfo: info,
    lastBytes: null,
    lastHandle: null
  }
  block.owned = owned
  return owned
}

function destroyOwnedUniformBlock(
  runtime: CommandRuntime,
  block: UniformBlockPlan
): void {
  if (!block.owned) return
  if (block.owned.buffer.handle) {
    runtime.buffers.destroy(block.owned.buffer)
  }
  block.owned = undefined
}

function isPlainBlockValues(
  value: unknown
): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !ArrayBuffer.isView(value) &&
    !(value instanceof ArrayBuffer)
  )
}

function bindUniformBlocks(
  runtime: CommandRuntime,
  plan: CommandPlan,
  programPlan: ProgramPlan,
  frame: DrawFrame
): void {
  for (const block of programPlan.blocks) {
    const value = block.value
      ? block.value.resolve(frame as EvalContext)
      : runtime.scope.uniformBlocks.get(block.info.name)

    if (value === undefined || value === null) continue

    let owner: UniformBufferWrapper | null = null
    let buffer: Buffer
    let offset = 0
    let size = 0
    let binding = block.info.index
    let values: Record<string, unknown> | null = null

    if (isUniformBuffer(value)) {
      owner = value
      buffer = value._buffer
    } else if (isUniformBlockDescriptor(value)) {
      owner = value.buffer
      buffer = owner._buffer
      offset = value.offset! | 0
      if (value.size !== undefined) {
        size = value.size | 0
      } else if (value.offset !== undefined) {
        size = block.info.dataSize
      }
      if (value.binding !== undefined) binding = value.binding | 0
    } else if (isUniformBlockValues(value)) {
      values = value.values
      if (value.binding !== undefined) binding = value.binding | 0
    } else if (isPlainBlockValues(value)) {
      values = value
    } else {
      commandRaise(
        `invalid uniform block "${block.info.name}"`,
        plan.commandName
      )
      continue
    }

    if (values) {
      // Phase 2锛氱粨鏋勫寲鍊肩敱鍛戒护鎸佹湁鍐呴儴 UBO銆?
const owned = ensureOwnedUniformBlock(runtime, block)
      const staticValue = !!block.value && !block.value.dynamic
      const handle = owned.buffer.handle
      const canSkip =
        staticValue &&
        owned.lastBytes !== null &&
        owned.lastHandle === handle

      if (!canSkip) {
        const previous =
          owned.lastHandle === handle ? owned.lastBytes : null
        const packed = packUniformBlock(owned.layout, values, previous)
        uploadUniformBlockData(
          runtime.buffers,
          owned.buffer,
          owned.layout,
          packed,
          previous
        )
        owned.lastBytes = packed
        owned.lastHandle = handle
      }
      buffer = owned.buffer
    } else {
      // Phase 1锛氳В鏋愬苟鏍￠獙 std140 layout锛涢娆＄粦瀹氭椂椤轰究鍒嗛厤 buffer銆?
      owner!.attachLayout(block.info)
      buffer = owner!._buffer
    }

    if (!buffer.handle) {
      commandRaise(
        `uniform buffer for block "${block.info.name}" has been destroyed`,
        plan.commandName
      )
    }
    if (buffer.byteLength < block.info.dataSize) {
      commandRaise(
        `uniform buffer too small for block "${block.info.name}": ` +
          `need ${block.info.dataSize} bytes, have ${buffer.byteLength}`,
        plan.commandName
      )
    }
    if (binding < 0 || binding >= runtime.limits.maxUniformBufferBindings) {
      commandRaise(
        `invalid uniform block binding ${binding} for "${block.info.name}"`,
        plan.commandName
      )
    }
    if (offset < 0 || size < 0) {
      commandRaise(
        `invalid uniform buffer range for block "${block.info.name}"`,
        plan.commandName
      )
    }
    if (size > 0) {
      const alignment = runtime.limits.uniformBufferOffsetAlignment
      if (alignment > 0 && offset % alignment !== 0) {
        commandRaise(
          `uniform buffer offset ${offset} is not aligned to ${alignment}`,
          plan.commandName
        )
      }
      if (size < block.info.dataSize) {
        commandRaise(
          `uniform buffer range too small for block "${block.info.name}"`,
          plan.commandName
        )
      }
      if (offset + size > buffer.byteLength) {
        commandRaise(
          `uniform buffer range out of bounds for block "${block.info.name}"`,
          plan.commandName
        )
      }
    }

    runtime.state.bindUniformBuffer(
      programPlan.program.program,
      block.info.index,
      binding,
      buffer.handle,
      offset,
      size
    )
  }
}

// ---------------------------------------------------------------------------
// uniform 涓婁紶
// ---------------------------------------------------------------------------
const matrixScratch = new Float32Array(16)

function uploadUniforms(
  runtime: CommandRuntime,
  programPlan: ProgramPlan,
  frame: DrawFrame,
  boundTextures: TextureInternal[],
  mode: 'all' | 'static' | 'dynamic' = 'all'
): void {
  const gl = runtime.gl

  for (const uniform of programPlan.uniforms) {
    if (mode === 'static' && uniform.value?.propDep) continue
    if (mode === 'dynamic' && !uniform.value?.propDep) continue
    let value: unknown
    if (uniform.value) {
      value = uniform.value.resolve(frame as EvalContext)
      if (uniform.arrayBase !== undefined && Array.isArray(value)) {
        value = value[uniform.arrayIndex!]
      }
    } else {
      value = runtime.scope.uniforms.get(uniform.name)
      if (value === undefined && uniform.arrayBase !== undefined) {
        value = runtime.scope.uniforms.get(uniform.arrayBase)
        if (Array.isArray(value)) value = value[uniform.arrayIndex!]
      }
    }

    if (value === undefined) {
      if (DEV) {
        commandRaise(`missing uniform "${uniform.name}"`, programPlan.program.style)
      }
      continue
    }

    const info = uniformTypeInfo(uniform.type)
    if (!info) {
      if (DEV) {
        console.warn(
          `(regl) unsupported uniform type 0x${uniform.type.toString(16)} for "${uniform.name}"`
        )
      }
      continue
    }

    if (info.sampler) {
      const resolved = resolveSamplerTexture(
        runtime,
        value,
        info.textureTarget!,
        uniform.name
      )
      const unit = runtime.textures.bindTexture(resolved.texture)
      runtime.state.bindSampler(
        unit,
        resolved.sampler ? resolved.sampler.handle : null
      )
      gl.uniform1i(uniform.location, unit)
      boundTextures.push(resolved.texture)
      continue
    }

    if (info.matrixDim || info.matrixCols) {
      let data: Float32Array
      if (value instanceof Float32Array) {
        data = value
      } else if (ArrayBuffer.isView(value)) {
        // Float64Array 涓嶈兘鐩存帴鎸夊瓧鑺傞噸瑙ｉ噴锛岄渶閫愬厓绱犺浆鎹€?
const source = value as unknown as ArrayLike<number>
        if (DEV) {
          checkCommand(
            source.length === info.components,
            `invalid matrix for uniform ${uniform.name}`,
            programPlan.program.style
          )
        }
        data = matrixScratch.subarray(0, info.components)
        for (let i = 0; i < info.components; ++i) {
          data[i] = +source[i] || 0
        }
      } else {
        checkCommand(
          Array.isArray(value) && value.length === info.components,
          `invalid matrix for uniform ${uniform.name}`,
          programPlan.program.style
        )
        for (let i = 0; i < info.components; ++i) {
          matrixScratch[i] = +(value as number[])[i] || 0
        }
        data = matrixScratch.subarray(0, info.components)
      }
      ;(gl as unknown as Record<string, Function>)[`uniform${info.infix}`](
        uniform.location,
        false,
        data
      )
      continue
    }

    if (info.components === 1) {
      if (DEV) {
        if (value === null || value === undefined) {
          commandRaise(
            `missing uniform "${uniform.name}"`,
            programPlan.program.style
          )
        }
        if (uniform.type === GL.FLOAT && typeof value !== 'number') {
          commandRaise(
            `invalid type for uniform ${uniform.name}, expected number`,
            programPlan.program.style
          )
        }
        if (uniform.type === GL.INT && typeof value !== 'number') {
          commandRaise(
            `invalid type for uniform ${uniform.name}, expected number`,
            programPlan.program.style
          )
        }
        if (
          uniform.type === GL.BOOL &&
          typeof value !== 'boolean' &&
          typeof value !== 'number'
        ) {
          commandRaise(
            `invalid type for uniform ${uniform.name}, expected boolean`,
            programPlan.program.style
          )
        }
      }
      if (info.infix === '1i') {
        const intValue =
          typeof value === 'boolean' ? (value ? 1 : 0) : (value as number) | 0
        gl.uniform1i(uniform.location, intValue)
      } else if (info.infix === '1ui') {
        ;(gl as WebGL2RenderingContext).uniform1ui(
          uniform.location,
          (value as number) >>> 0
        )
      } else {
        gl.uniform1f(uniform.location, +(value as number) || 0)
      }
      continue
    }

    // 鍚戦噺鏃㈡帴鍙?TypedArray锛屼篃鎺ュ彈鏍囬噺锛堟爣閲忚涓洪噸澶嶅垎閲忥級銆?
checkCommand(
      (Array.isArray(value) || ArrayBuffer.isView(value)) &&
        (value as ArrayLike<number>).length === info.components,
      `invalid vector for uniform ${uniform.name}, expected length ${info.components}`,
      programPlan.program.style
    )
    const v = value as ArrayLike<number>
    switch (info.infix) {
      case '2f':
        gl.uniform2f(uniform.location, +v[0], +v[1])
        break
      case '3f':
        gl.uniform3f(uniform.location, +v[0], +v[1], +v[2])
        break
      case '4f':
        gl.uniform4f(uniform.location, +v[0], +v[1], +v[2], +v[3])
        break
      case '2i':
        gl.uniform2i(uniform.location, v[0] | 0, v[1] | 0)
        break
      case '3i':
        gl.uniform3i(uniform.location, v[0] | 0, v[1] | 0, v[2] | 0)
        break
      case '4i':
        gl.uniform4i(uniform.location, v[0] | 0, v[1] | 0, v[2] | 0, v[3] | 0)
        break
      case '2ui':
        ;(gl as WebGL2RenderingContext).uniform2ui(
          uniform.location,
          v[0] >>> 0,
          v[1] >>> 0
        )
        break
      case '3ui':
        ;(gl as WebGL2RenderingContext).uniform3ui(
          uniform.location,
          v[0] >>> 0,
          v[1] >>> 0,
          v[2] >>> 0
        )
        break
      case '4ui':
        ;(gl as WebGL2RenderingContext).uniform4ui(
          uniform.location,
          v[0] >>> 0,
          v[1] >>> 0,
          v[2] >>> 0,
          v[3] >>> 0
        )
        break
    }
  }
}

interface ResolvedSamplerTexture {
  texture: TextureInternal
  sampler: SamplerInternal | null
}

function isSamplerTextureValue(
  value: unknown
): value is { texture: unknown; sampler?: unknown } {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'texture' in value
  )
}

function resolveSamplerTexture(
  runtime: CommandRuntime,
  value: unknown,
  target: number,
  uniformName: string
): ResolvedSamplerTexture {
  let textureValue = value
  let sampler: SamplerInternal | null = null

  if (isSamplerTextureValue(value)) {
    textureValue = value.texture
    if (value.sampler !== undefined && value.sampler !== null) {
      if (!isSampler(value.sampler)) {
        raise(`invalid sampler for uniform ${uniformName}`)
      }
      sampler = runtime.samplers.get(value.sampler)
      if (!sampler || !sampler.handle) {
        raise(`sampler for uniform ${uniformName} has been destroyed`)
      }
    }
  }

  // framebuffer -> 棰滆壊闄勪欢绾圭悊锛坮egl 鐨勪究鍒╄涓猴級銆?
if (isFramebuffer(textureValue)) {
    const fb = runtime.framebuffers.get(textureValue)
    if (!fb || fb.colorAttachments.length === 0) {
      raise(`invalid framebuffer for uniform ${uniformName}`)
    }
    const attachment = fb.colorAttachments[0]
    if (!attachment.texture) {
      raise(`framebuffer has no texture color attachment for uniform ${uniformName}`)
    }
    return { texture: attachment.texture._texture, sampler }
  }
  if (isFramebufferCube(textureValue)) {
    const cube = textureValue as unknown as {
      color: import('../resources/texture').TextureCubeWrapper[]
    }
    if (!cube.color || cube.color.length === 0) {
      raise(`invalid cube framebuffer for uniform ${uniformName}`)
    }
    return { texture: cube.color[0]._texture, sampler }
  }

  if (target === GL.TEXTURE_2D) {
    if (!isTexture2D(textureValue)) {
      raise(`invalid texture for uniform ${uniformName}`)
    }
    return {
      texture: (textureValue as Texture2DWrapper)._texture,
      sampler
    }
  }
  if (target === GL.TEXTURE_CUBE_MAP) {
    if (!isTextureCube(textureValue)) {
      raise(`invalid cube texture for uniform ${uniformName}`)
    }
    return {
      texture: (textureValue as TextureCubeWrapper)._texture,
      sampler
    }
  }
  if (target === GL.TEXTURE_3D) {
    if (!isTexture3D(textureValue)) {
      raise(`invalid 3D texture for uniform ${uniformName}`)
    }
    return {
      texture: (textureValue as Texture3DWrapper)._texture,
      sampler
    }
  }
  if (target === GL.TEXTURE_2D_ARRAY) {
    if (!isTexture2DArray(textureValue)) {
      raise(`invalid 2D array texture for uniform ${uniformName}`)
    }
    return {
      texture: (textureValue as Texture2DArrayWrapper)._texture,
      sampler
    }
  }
  // 鍏跺畠閲囨牱绫诲瀷锛?D / 2D array 绛夊彧鎺ュ彈甯?_texture 鐨勮祫婧愩€?
const texture = (textureValue as { _texture?: TextureInternal })?._texture
  if (!texture) {
    raise(`invalid texture for uniform ${uniformName}`)
  }
  return { texture, sampler }
}

// ---------------------------------------------------------------------------
// draw 璋冪敤
// ---------------------------------------------------------------------------

function performDraw(
  runtime: CommandRuntime,
  plan: CommandPlan,
  frame: DrawFrame,
  vao: VertexArray | null,
  streamElements: ElementBuffer[]
): void {
  const gl = runtime.gl
  const ec = frame as EvalContext

  // 瑙ｆ瀽 elements
let elements: ElementBuffer | null = null
  let elementsValue: unknown = undefined
  if (plan.elements) {
    elementsValue = plan.elements.resolve(ec)
  } else if (runtime.scope.draw.elements !== undefined) {
    elementsValue = runtime.scope.draw.elements
  } else if (vao && vao.elements) {
    elements = vao.elements._elements
  }

  if (elementsValue !== undefined && elementsValue !== null) {
    if (isElements(elementsValue)) {
      elements = (elementsValue as { _elements: ElementBuffer })._elements
    } else if (isBufferData(elementsValue)) {
      elements = runtime.elements.createStream(
        elementsValue as never
      )
      streamElements.push(elements)
    } else if (isElementsConfig(elementsValue)) {
      elements = runtime.elements.createStream(elementsValue as never)
      streamElements.push(elements)
    } else {
      commandRaise('invalid elements', plan.commandName)
    }
  }

  // count
let count: number
  let countFromElements = false
  if (plan.count) {
    count = (plan.count.resolve(ec) as number) | 0
  } else if (runtime.scope.draw.count !== undefined) {
    count = runtime.scope.draw.count | 0
  } else if (elements) {
    count = elements.vertCount
    countFromElements = true
  } else if (vao) {
    count = vao.count
    countFromElements = true
  } else {
    count = -1
  }
  checkCommand(count >= 0, 'missing vertex count', plan.commandName)

  // offset / instances / primitive
let offset: number
  if (plan.offset) {
    offset = (plan.offset.resolve(ec) as number) | 0
  } else if (runtime.scope.draw.offset !== undefined) {
    offset = runtime.scope.draw.offset | 0
  } else if (vao) {
    offset = vao.offset
  } else {
    offset = 0
  }
  checkCommand(offset >= 0, 'invalid offset', plan.commandName)
  if (elements && countFromElements) {
    count -= offset
    checkCommand(count >= 0, 'invalid vertex offset/element buffer too small', plan.commandName)
  }

  let instances: number
  if (plan.instances) {
    instances = (plan.instances.resolve(ec) as number) | 0
  } else if (runtime.scope.draw.instances !== undefined) {
    instances = runtime.scope.draw.instances | 0
  } else if (vao) {
    instances = vao.instances
  } else {
    instances = -1
  }
  checkCommand(
    instances >= -1,
    'invalid instances',
    plan.commandName
  )
  if (instances >= 0 && !runtime.caps.hasInstancing) {
    commandRaise(
      'instancing requires WebGL2 or angle_instanced_arrays',
      plan.commandName
    )
  }

  let primitive: number
  if (plan.primitive) {
    const p = plan.primitive.resolve(ec) as string
    checkCommand(p in primitiveTypes, `invalid primitive ${p}`, plan.commandName)
    primitive = primitiveTypes[p]
  } else if (runtime.scope.draw.primitive !== undefined) {
    primitive = runtime.scope.draw.primitive
  } else if (elements) {
    primitive = elements.primType
  } else if (vao) {
    primitive = vao.primitive
  } else {
    primitive = GL.TRIANGLES
  }

  if (count <= 0) return

  if (elements) {
    // 浣跨敤 VAO 鏃?ELEMENT_ARRAY_BUFFER 宸茬粡缁戝畾鍦?VAO 閲屻€?
if (!vao) {
      if (!elements.buffer.handle) {
        commandRaise('element buffer has been destroyed', plan.commandName)
      }
      runtime.state.bindElementBuffer(elements.buffer.handle)
    }
    const offsetBytes = offset * indexByteSize(elements.type)
    if (instances >= 0) {
      runtime.caps.drawElementsInstanced(
        primitive,
        count,
        elements.type,
        offsetBytes,
        instances
      )
    } else {
      gl.drawElements(primitive, count, elements.type, offsetBytes)
    }
  } else {
    if (instances >= 0) {
      runtime.caps.drawArraysInstanced(primitive, offset, count, instances)
    } else {
      gl.drawArrays(primitive, offset, count)
    }
  }
}

function indexByteSize(type: number): number {
  if (type === GL.UNSIGNED_BYTE) return 1
  if (type === GL.UNSIGNED_SHORT) return 2
  return 4
}

// ---------------------------------------------------------------------------
// 鎵归噺缁樺埗
// ---------------------------------------------------------------------------

function executeBatch(
  runtime: CommandRuntime,
  plan: CommandPlan,
  stats: CommandStats,
  thisArg: unknown,
  propsList: unknown[],
  count: number
): void {
  const profileFrame: DrawFrame = {
    thisArg,
    props: propsList[0],
    context: runtime.context,
    batchId: runtime.batchId
  }
  const profileByProp = !!plan.profile?.propDep
  const profiling = profileByProp
    ? runtime.profile || !!plan.profile
    : wantsProfile(runtime, plan, profileFrame)
  const start = profiling ? now() : 0
  if (profiling && runtime.timer) runtime.timer.beginQuery(stats)

  const batchScopeState = collectScopeState(runtime)
  resetDrawState(runtime, shouldKeepCull(batchScopeState, plan))
  applyScopeState(runtime, batchScopeState)
  const previousFramebuffer = runtime.currentFramebuffer
  const restoredScope = runtime.scope.snapshot()
  const restoreContext = contextInvariant(plan)
    ? applyContext(runtime, plan, {
        thisArg,
        props: undefined,
        context: runtime.context,
        batchId: runtime.batchId
      })
    : null

  const fbInvariant = !plan.framebuffer || !plan.framebuffer.propDep
  if (fbInvariant && plan.framebuffer) {
    const fb = resolveFramebuffer(runtime, plan, {
      thisArg,
      props: undefined,
      context: runtime.context,
      batchId: runtime.batchId
    })
    if (fb !== undefined) setFramebuffer(runtime, fb)
  }

  // 搴旂敤涓嶄緷璧?props 鐨勭姸鎬併€?
for (const [name, value] of plan.state) {
    if (name === 'scissor.box' || name === 'viewport') continue
    if (!value.propDep) {
      applyStateValue(
        runtime.state,
        name,
        value.resolve({ thisArg, props: undefined, context: runtime.context, batchId: runtime.batchId }),
        plan.commandName
      )
    }
  }
  applyNestedState(runtime, plan, {
    thisArg,
    props: undefined,
    context: runtime.context,
    batchId: runtime.batchId
  }, false)
  const scissorInvariant = plan.state.get('scissor.box')
  if (scissorInvariant && !scissorInvariant.propDep) {
    applyScissorPlan(runtime, plan, {
      thisArg,
      props: undefined,
      context: runtime.context,
      batchId: runtime.batchId
    })
  }

  const streams: { buffer: Buffer; stream: boolean }[] = []
  const streamElements: ElementBuffer[] = []
  const boundTextures: TextureInternal[] = []

  const contextStatic = contextInvariant(plan)
  const fastStatic =
    contextStatic &&
    !(plan.vert?.dynamic || plan.frag?.dynamic) &&
    !plan.vao?.dynamic &&
    !plan.elements?.dynamic &&
    Array.from(plan.attributes.values()).every(
      (entry) => !entry.value.dynamic
    ) &&
    Array.from(plan.uniformBlocks.values()).every(
      (value) => !value.dynamic
    )
  let fastVAO: VertexArray | null = null
  let fastProgram: ProgramPlan | null = null

  try {
    if (fastStatic) {
      const setupFrame: DrawFrame = {
        thisArg,
        props: propsList[0],
        context: runtime.context,
        batchId: runtime.batchId
      }
      fastVAO = resolveVAO(plan, setupFrame, restoredScope)
      if (fastVAO) fastVAO.bind(runtime.state)
      fastProgram = ensureProgramPlan(runtime, plan, setupFrame)
      runtime.state.useProgram(fastProgram.program.program)
      bindUniformBlocks(runtime, plan, fastProgram, setupFrame)
      if (!fastVAO) {
        bindAttributes(runtime, plan, fastProgram, setupFrame, streams)
      }
      uploadUniforms(runtime, fastProgram, setupFrame, boundTextures, 'static')
    }

    for (let i = 0; i < count; ++i) {
      const props = propsList[i]
      const frame: DrawFrame = {
        thisArg,
        props,
        context: runtime.context,
        batchId: runtime.batchId + i
      }
      const restoreItemContext = !contextStatic
        ? applyContext(runtime, plan, frame)
        : null
      try {
        // framebuffer
if (!fbInvariant) {
          const fb = resolveFramebuffer(runtime, plan, frame)
          if (fb !== undefined) setFramebuffer(runtime, fb)
        }

        // viewport / scissor
const [fbWidth, fbHeight] = framebufferSize(
          runtime,
          runtime.currentFramebuffer
        )
        if (plan.viewport) {
          if (!plan.viewport.propDep && !plan.viewport.contextDep) {
            if (i === 0) {
              const box = normalizeBox(
                plan.viewport.resolve(frame as EvalContext),
                fbWidth,
                fbHeight,
                'viewport',
                plan.commandName
              )
              runtime.state.viewport(box.x, box.y, box.width, box.height)
              runtime.context.viewportWidth = box.width
              runtime.context.viewportHeight = box.height
            }
          } else {
            const box = normalizeBox(
              plan.viewport.resolve(frame as EvalContext),
              fbWidth,
              fbHeight,
              'viewport',
              plan.commandName
            )
            runtime.state.viewport(box.x, box.y, box.width, box.height)
            runtime.context.viewportWidth = box.width
            runtime.context.viewportHeight = box.height
          }
        } else if (runtime.currentFramebuffer) {
          // batch 缁樺埗鍒?FBO 鏃讹紝涔熻搴旂敤榛樿 viewport銆?
          // state cache 浼氭秷闄ら噸澶嶇殑 gl.viewport 璋冪敤銆?
          runtime.state.viewport(0, 0, fbWidth, fbHeight)
          runtime.context.viewportWidth = fbWidth
          runtime.context.viewportHeight = fbHeight
        }

        // 搴旂敤渚濊禆 props 鐨勭姸鎬併€?
for (const [name, value] of plan.state) {
          if (name === 'scissor.box' || name === 'viewport') continue
          if (value.propDep) {
            applyStateValue(
              runtime.state,
              name,
              value.resolve(frame as EvalContext),
              plan.commandName
            )
          }
        }
        applyNestedState(runtime, plan, frame, true)
        const scissor = plan.state.get('scissor.box')
        if (scissor && scissor.propDep) {
          applyScissorPlan(runtime, plan, frame)
        }

        // VAO / program
let vao: VertexArray | null
        let programPlan: ProgramPlan
        if (fastStatic) {
          vao = fastVAO
          programPlan = fastProgram!
          uploadUniforms(runtime, programPlan, frame, boundTextures, 'dynamic')
        } else {
          vao = resolveVAO(plan, frame, restoredScope)
          if (vao) vao.bind(runtime.state)
          programPlan = ensureProgramPlan(runtime, plan, frame)
          runtime.state.useProgram(programPlan.program.program)
          bindUniformBlocks(runtime, plan, programPlan, frame)
          if (!vao) bindAttributes(runtime, plan, programPlan, frame, streams)
          uploadUniforms(runtime, programPlan, frame, boundTextures)
        }
        performDraw(runtime, plan, frame, vao, streamElements)

        if (profileByProp && plan.profile!.resolve(frame as EvalContext)) {
          stats.count++
        }
      } finally {
        if (restoreItemContext) restoreItemContext()
      }
    }

    if (profiling && !profileByProp) {
      stats.count += count
    }
  } finally {
    if (profiling) {
      stats.cpuTime += now() - start
      if (runtime.timer) runtime.timer.endQuery()
    }
    for (const texture of boundTextures) {
      runtime.textures.unbindTexture(texture)
    }
    for (const elements of streamElements) {
      runtime.elements.destroyStream(elements)
    }
    for (const entry of streams) {
      if (entry.stream) runtime.buffers.destroyStream(entry.buffer)
    }
    if (runtime.state.currentVAO) {
      if (runtime.caps.hasVAO) runtime.caps.bindVertexArray(null)
      runtime.state.currentVAO = null
      runtime.state.invalidateVertexArrays()
    }
    runtime.scope.restore(restoredScope)
    if (runtime.currentFramebuffer !== previousFramebuffer) {
      restoreFramebuffer(runtime, previousFramebuffer)
    }
    if (restoreContext) restoreContext()
  }
}

function contextInvariant(plan: CommandPlan): boolean {
  for (const value of plan.context.values()) {
    if (value.propDep) return false
  }
  return true
}

// ---------------------------------------------------------------------------
// Scope 鍛戒护
// ---------------------------------------------------------------------------

function executeScope(
  runtime: CommandRuntime,
  plan: CommandPlan,
  stats: CommandStats,
  thisArg: unknown,
  props: Record<string, unknown> | undefined,
  body: CommandBody,
  batchId: number
): void {
  const frame: DrawFrame = {
    thisArg,
    props,
    context: runtime.context,
    batchId
  }
  const profiling = wantsProfile(runtime, plan, frame)
  const start = profiling ? now() : 0
  const profileStart =
    profiling && runtime.timer ? runtime.timer.getNumPendingQueries() : 0
  resetCommandState(runtime)
  const restoreContext = applyContext(runtime, plan, frame)
  const previousFramebuffer = runtime.currentFramebuffer
  const snapshot = runtime.scope.snapshot()
  const streams: { buffer: Buffer; stream: boolean }[] = []

  try {
    // framebuffer
const fb = resolveFramebuffer(runtime, plan, frame)
    if (fb !== undefined) {
      setFramebuffer(runtime, fb)
      runtime.scope.framebuffer = fb
    }

    // viewport / scissor / state
const [fbWidth, fbHeight] = framebufferSize(runtime, runtime.currentFramebuffer)
    if (plan.viewport) {
      const box = normalizeBox(
        plan.viewport.resolve(frame as EvalContext),
        fbWidth,
        fbHeight,
        'viewport',
        plan.commandName
      )
      runtime.state.viewport(box.x, box.y, box.width, box.height)
      runtime.context.viewportWidth = box.width
      runtime.context.viewportHeight = box.height
    } else if (fb !== undefined) {
      runtime.state.viewport(0, 0, fbWidth, fbHeight)
      runtime.context.viewportWidth = fbWidth
      runtime.context.viewportHeight = fbHeight
    }
    applyStatePlans(runtime, plan, frame)
    captureScopeState(runtime, plan, frame)

    // 淇濆瓨褰撳墠 scope锛岃 body 鍐呯殑瀛愬懡浠ょ户鎵裤€?
for (const [name, value] of plan.uniforms) {
      runtime.scope.uniforms.set(name, value.resolve(frame as EvalContext))
    }
    for (const [name, value] of plan.uniformBlocks) {
      runtime.scope.uniformBlocks.set(
        name,
        value.resolve(frame as EvalContext)
      )
    }
    for (const [name, compiled] of plan.attributes) {
      if (compiled.record) {
        runtime.scope.attributes.set(name, compiled.record)
      } else {
        const raw = compiled.value.resolve(frame as EvalContext)
        const parsed = parseAttributeValue(raw, runtime.buffers, 'dynamic')
        runtime.scope.attributes.set(name, parsed.record)
        if (parsed.createdBuffer) {
          streams.push({ buffer: parsed.createdBuffer, stream: parsed.stream })
        }
      }
    }
    // shader
if (plan.vert) {
      runtime.scope.shader.vert = plan.vert.resolve(frame as EvalContext) as string
    }
    if (plan.frag) {
      runtime.scope.shader.frag = plan.frag.resolve(frame as EvalContext) as string
    }
    // draw 鍙傛暟
if (plan.elements) {
      runtime.scope.draw.elements = plan.elements.resolve(frame as EvalContext) as never
    }
    if (plan.count) runtime.scope.draw.count = plan.count.resolve(frame as EvalContext) as number
    if (plan.offset) runtime.scope.draw.offset = plan.offset.resolve(frame as EvalContext) as number
    if (plan.instances) {
      runtime.scope.draw.instances = plan.instances.resolve(frame as EvalContext) as number
    }
    if (plan.primitive) {
      const p = plan.primitive.resolve(frame as EvalContext) as string
      checkCommand(p in primitiveTypes, `invalid primitive ${p}`, plan.commandName)
      runtime.scope.draw.primitive = primitiveTypes[p]
    }
    // vao
const vao = resolveVAO(plan, frame, snapshot)
    if (vao) runtime.scope.vao = vao

    // 鎵ц body
const previousBatchId = runtime.batchId
    runtime.batchId = batchId
    runtime.scopeDepth++
    try {
      body.call(thisArg, runtime.context, props || null, batchId)
    } finally {
      runtime.scopeDepth--
      runtime.batchId = previousBatchId
    }

    if (profiling) stats.count++
  } finally {
    if (profiling) {
      stats.cpuTime += now() - start
      if (runtime.timer) {
        runtime.timer.pushScopeStats(
          profileStart,
          runtime.timer.getNumPendingQueries(),
          stats
        )
      }
    }
    for (const entry of streams) {
      if (entry.stream) runtime.buffers.destroyStream(entry.buffer)
    }
    runtime.scope.restore(snapshot)
    if (runtime.currentFramebuffer !== previousFramebuffer) {
      restoreFramebuffer(runtime, previousFramebuffer)
    }
    if (restoreContext) restoreContext()
  }
}

// ---------------------------------------------------------------------------
// 宸ュ叿

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

/** 鍒ゆ柇褰撳墠鍛戒护鏄惁闇€瑕佹€ц兘缁熻銆?*/
function wantsProfile(
  runtime: CommandRuntime,
  plan: CommandPlan,
  frame: DrawFrame
): boolean {
  if (plan.profile) {
    return !!plan.profile.resolve(frame as EvalContext)
  }
  return runtime.profile
}
