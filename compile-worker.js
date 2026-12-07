// Runs the browser compiler (avr-gcc-wasm's compiler.js) off the station page's main thread.
// Loaded as compile-worker.js?compiler=<URL of compiler.js>: the worker must come from the
// module's own origin, compiler.js may come from any server that sends CORS headers.
// in:  { id, type: 'preload' } | { id, type: 'compile', board, sketch: { files, main } }
// out: { id, ok: true, hex, log } | { id, ok: false, log } (compile error) | { id, ok: false, error }
let CompileError = class {}
const compiler = import(new URL(location.href).searchParams.get('compiler')).then((m) => {
  CompileError = m.CompileError
  return m
})
compiler.catch(() => {}) // a failed download is reported on the first message instead

onmessage = async ({ data: { id, type, board, sketch } }) => {
  try {
    const { compile, preload } = await compiler
    if (type === 'preload') {
      await preload()
      postMessage({ id, ok: true })
    } else {
      const r = await compile(board, sketch)
      postMessage({ id, ok: true, hex: r.hex, log: r.log })
    }
  } catch (error) {
    if (error instanceof CompileError) postMessage({ id, ok: false, log: error.log })
    else postMessage({ id, ok: false, error: error.message || String(error) })
  }
}
