const path = require('path');
const fs = require('fs');

function copySqlWasm() {
  const wasmSource = require.resolve('sql.js/dist/sql-wasm.wasm');
  const outDir = path.join(__dirname, '..', 'dist');
  const outFile = path.join(outDir, 'sql-wasm.wasm');
  fs.mkdirSync(outDir, { recursive: true });
  fs.copyFileSync(wasmSource, outFile);
  console.log(`Copied sql-wasm.wasm -> ${outFile}`);
}

copySqlWasm();
