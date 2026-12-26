// Installed only in a disposable copy for --thread-probe. Unlike the shipping
// worker, explicitly ask ORT for two threads even when Gecko declines sharing.
import { InferenceSession, Tensor, env } from './ort/ort.wasm.min.mjs';
import { INPUT_SIZE } from './v4/preprocess.js';
import { fetchBytes, wasmThreads } from './v4/wasm.js';

self.onmessage = async () => {
  const report = {
    isolated: self.crossOriginIsolated,
    sharedArrayBuffer: typeof SharedArrayBuffer,
    concurrency: wasmThreads(2),
    requested: 2,
  };
  const channel = new MessageChannel();
  try {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    report.buffer = memory.buffer.constructor.name;
    channel.port1.postMessage(memory.buffer);
    report.transfer = true;
  } catch (error) {
    report.transfer = false;
    report.reason = String(error);
  } finally {
    channel.port1.close();
    channel.port2.close();
  }
  const bytes = (path) => fetchBytes(new URL(path, import.meta.url));
  env.wasm.numThreads = report.requested;
  env.wasm.proxy = false;
  env.wasm.wasmPaths = { mjs: new URL('./ort/ort-wasm-simd-threaded.mjs', import.meta.url) };
  env.wasm.wasmBinary = await bytes('./ort/ort-wasm-simd-threaded.wasm');
  const session = await InferenceSession.create(await bytes('./model.onnx'), {
    executionProviders: ['wasm'],
    logSeverityLevel: 3,
    enableCpuMemArena: false,
    enableMemPattern: false,
  });
  const images = new Tensor('float32', new Float32Array(3 * INPUT_SIZE ** 2), [
    1,
    3,
    INPUT_SIZE,
    INPUT_SIZE,
  ]);
  try {
    const { output0 } = await session.run({ images }, ['output0']);
    report.effective = env.wasm.numThreads;
    report.shape = output0.dims;
    output0.dispose();
  } finally {
    images.dispose();
    await session.release();
  }
  self.postMessage(report);
};
