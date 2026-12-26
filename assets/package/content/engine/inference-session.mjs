import { InferenceSession, Tensor, env } from './ort/ort.wasm.min.mjs';
import { INPUT_SIZE } from './v4/preprocess.js';
import { fetchBytes, wasmThreads } from './v4/wasm.js';

// One actual session per batch. Independent, disposable raster workers receive
// a page-data port, but only the host can attach a document or release the lock.
self.onmessage = ({ data }) => {
  void serve(data.model).then(
    () => self.postMessage({ type: 'released' }),
    () => self.postMessage({ type: 'failed' }),
  );
  data.model = null;
};

function serve(model) {
  const stop = Promise.withResolvers();
  let port;
  let session;
  let opened;
  let pending;
  let failure;
  let closing = false;
  const finish = (error) => {
    failure ??= error;
    closing = true;
    stop.resolve();
  };
  self.onmessage = ({ data }) => {
    if (data.type === 'release') {
      finish();
      return;
    }
    if (data.type !== 'attach' || closing) return;
    port?.close();
    const connection = (port = data.port);
    connection.onmessageerror = () => finish(new Error('Invalid raster message'));
    connection.onmessage = ({ data }) => {
      if (closing || connection !== port) return;
      if (data.type !== 'run' || !session || pending) {
        finish(new Error('Unexpected inference request'));
        return;
      }
      pending = run(session, connection, data.input).then(
        () => { pending = undefined; },
        (error) => finish(error),
      );
    };
    if (opened) connection.postMessage(opened);
  };

  // Keep the lock through release, also when a timeout or an interrupted
  // synchronous Run forces the host to terminate the whole ONNX realm.
  return navigator.locks.request('zotero-neo-paper-onnx', async () => {
    try {
      if (closing) return;
      const started = performance.now();
      session = await openSession(model);
      model = null;
      opened = {
        type: 'opened', sessionId: crypto.randomUUID(), initMs: performance.now() - started,
        threads: env.wasm.numThreads,
        isolated: self.crossOriginIsolated,
        sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
      };
      if (!closing) self.postMessage({ type: 'ready' });
      await stop.promise;
      await pending;
      if (failure) throw failure;
    } finally {
      self.onmessage = null;
      port?.close();
      await session?.release();
    }
  });
}

async function openSession(model) {
  // Probe in this worker, not the chrome window. In Gecko a shared WASM
  // allocation can succeed even when posting its buffer to a pthread cannot.
  env.wasm.numThreads = wasmThreads(2);
  env.wasm.proxy = false;
  env.wasm.wasmPaths = { mjs: new URL('./ort/ort-wasm-simd-threaded.mjs', import.meta.url) };
  env.wasm.wasmBinary = await fetchBytes(new URL('./ort/ort-wasm-simd-threaded.wasm', import.meta.url));
  try {
    return await InferenceSession.create(model, {
      executionProviders: ['wasm'],
      logSeverityLevel: 3,
      // Do not reserve an ORT arena or a fixed-shape allocation pattern.
      enableCpuMemArena: false,
      enableMemPattern: false,
    });
  } finally {
    delete env.wasm.wasmBinary;
  }
}

async function run(session, port, input) {
  const images = new Tensor('float32', input, [1, 3, INPUT_SIZE, INPUT_SIZE]);
  try {
    const started = performance.now();
    const { output0 } = await session.run({ images }, ['output0']);
    const runMs = performance.now() - started;
    try {
      const output = output0.data;
      const [batch, rows, anchors] = output0.dims;
      if (!(output instanceof Float32Array) || output0.dims.length !== 3 ||
          batch !== 1 || rows !== 14 || anchors !== 8400)
        throw new Error('Unexpected DocLayout-YOLO output shape');
      port.postMessage({ type: 'output', input, output, startedAt: performance.timeOrigin + started, runMs }, [input.buffer, output.buffer]);
    } finally {
      output0.dispose();
    }
  } finally {
    images.dispose();
  }
}
