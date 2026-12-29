import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const botDir: string = process.env.MAKEFUN_BOT_DIR ?? "/bot";
const outputDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

const sourcePath: string = join(botDir, "PREDICTED.json");
const targetPath: string = join(outputDir, "PREDICTED.json");

if (!existsSync(sourcePath)) {
  console.error(`Missing bot manifest: ${sourcePath}`);
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(sourcePath, targetPath);
console.log(`Copied ${sourcePath} -> ${targetPath}`);
