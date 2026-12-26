import { writePaperModelPack } from './paper-engine.mjs';

const [model, output] = process.argv.slice(2);
if (!model || !output || process.argv.length !== 4) {
  throw new Error(
    'Usage: npm run model:pack -- path/to/model.onnx path/to/zotero-neo-model-4.3.0.bin',
  );
}
const { sha256 } = writePaperModelPack(model, output);
console.log(`${sha256}  ${output}`);
