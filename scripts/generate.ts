// Turns schema/core.yaml into code, so the library reads no files at run time and bundles cleanly.
import { readFileSync, writeFileSync } from "node:fs";
import { parse } from "yaml";
const at = (p: string) => new URL(`../${p}`, import.meta.url);
writeFileSync(at("src/core-schema.ts"), `// Generated from schema/core.yaml by npm run generate. Do not edit.\nexport const CORE_SCHEMA = ${JSON.stringify(parse(readFileSync(at("schema/core.yaml"), "utf8")), null, 2)};\n`);
const { Schema, generateTypes } = await import("../src/schema.ts");
writeFileSync(at("src/core-types.ts"), generateTypes(new Schema()));
