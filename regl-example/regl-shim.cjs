/**
 * Runtime-agnostic shim for the upstream regl examples.
 *
 * The page selects an implementation before loading the example bundle and
 * installs its factory on globalThis.__REGL_FACTORY__. The bundle itself has
 * no regl/regl-next copy, so switching implementations does not require
 * rebuilding examples.
 */
module.exports = function () {
  const factory = globalThis.__REGL_FACTORY__
  if (typeof factory !== 'function') {
    throw new Error(
      'regl runtime is not loaded; open the generated HTML page, not the JS bundle directly'
    )
  }
  if (globalThis.__REGL_IMPL__ === 'regl-next') {
    const options = arguments[0]
    if (!options) {
      return factory({ version: 1 })
    }
    if (typeof options === 'string' || options.nodeType === 1) {
      return factory({ version: 1, canvas: options })
    }
    if (
      (typeof WebGLRenderingContext !== 'undefined' &&
        options instanceof WebGLRenderingContext) ||
      (typeof WebGL2RenderingContext !== 'undefined' &&
        options instanceof WebGL2RenderingContext)
    ) {
      return factory({ version: 1, gl: options })
    }
    return factory(Object.assign({ version: 1 }, options))
  }
  return factory.apply(null, arguments)
}
