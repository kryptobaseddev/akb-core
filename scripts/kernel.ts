// Compiles the Rust kernel to WebAssembly and stores it as text, so the package is plain JavaScript:
// no install script, no download, no binary per platform, and every bundler can carry it.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
const at = (p: string) => new URL(`../${p}`, import.meta.url);
execFileSync("cargo", ["build", "--release", "--locked", "--target", "wasm32-unknown-unknown"], { cwd: at("kernel"), stdio: "inherit", env: { ...process.env, RUSTFLAGS: `-C target-feature=+simd128 --remap-path-prefix=${fileURLToPath(at("kernel"))}=kernel --remap-path-prefix=${homedir()}=~` } });
const wasm = readFileSync(at("kernel/target/wasm32-unknown-unknown/release/akb_kernel.wasm"));
writeFileSync(at("src/kernel-wasm.ts"), `// Built from kernel/ by npm run build:kernel. Do not edit.\nexport const WASM: string = "${wasm.toString("base64")}";\n`);
console.log(`kernel: ${(wasm.length / 1024).toFixed(0)} KB`);
