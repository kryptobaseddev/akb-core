// Turns schema/core.yaml, the review screen and the version into code, so the library reads no files at run time and bundles cleanly.
import { readFileSync, writeFileSync } from "node:fs";
import { parse } from "yaml";
const at = (p: string) => new URL(`../${p}`, import.meta.url);
writeFileSync(at("src/core-schema.ts"), `// Generated from schema/core.yaml by npm run generate. Do not edit.\nimport type { SchemaFile } from "./schema.ts";\nexport const CORE_SCHEMA: SchemaFile = ${JSON.stringify(parse(readFileSync(at("schema/core.yaml"), "utf8")), null, 2)};\n`);
writeFileSync(at("src/review-ui.ts"), `// Generated from ui/review.js by npm run generate. Do not edit.\nexport const REVIEW_UI = ${JSON.stringify(readFileSync(at("ui/review.js"), "utf8").replaceAll("\r\n", "\n"))};\n`);
writeFileSync(at("src/version.ts"), `// Generated from package.json by npm run generate. Do not edit.\nexport const VERSION = ${JSON.stringify(JSON.parse(readFileSync(at("package.json"), "utf8")).version)};\n`);
const { Schema, generateTypes } = await import("../src/schema.ts");
writeFileSync(at("src/core-types.ts"), generateTypes(new Schema()));
