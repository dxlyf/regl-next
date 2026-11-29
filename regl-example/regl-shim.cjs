/**
 * Compatibility shim: original regl examples do `require('../regl')`.
 *
 * The upstream examples are WebGL1-era. Force WebGL1 by default so extensions
 * such as webgl_draw_buffers / oes_texture_float behave like the original
 * regl examples, while still preserving explicit options/canvas/gl inputs.
 */
const api = require('../dist/regl-next.cjs')
const create = api.createREGL || api.default

function compat (options) {
  if (!options) {
    return create({ version: 1 })
  }
  if (typeof options === 'string') {
    return create({ version: 1, canvas: options })
  }
  if (typeof options === 'object' && options.nodeType === 1) {
    return create({ version: 1, canvas: options })
  }
  if (
    typeof WebGLRenderingContext !== 'undefined' &&
    options instanceof WebGLRenderingContext
  ) {
    return create({ version: 1, gl: options })
  }
  if (
    typeof WebGL2RenderingContext !== 'undefined' &&
    options instanceof WebGL2RenderingContext
  ) {
    return create({ version: 1, gl: options })
  }
  return create(Object.assign({ version: 1 }, options))
}

module.exports = compat
