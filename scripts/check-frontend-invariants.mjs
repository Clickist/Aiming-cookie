#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const defaultOutDir = join(repoRoot, "webapp", "frontend", "out");
const frontendRequire = createRequire(join(repoRoot, "webapp", "frontend", "package.json"));
const ts = frontendRequire("typescript");

const ENV_SYMBOL = "NEXT_PUBLIC_DIAGNOSTICS_UPLOAD_TOKEN";
const HEADER_NAME = "X-AC-Token";
const TAG = "[check-frontend-invariants]";

const outDir = resolve(process.argv[2] ?? defaultOutDir);
const chunksDir = join(outDir, "_next", "static", "chunks");

if (!existsSync(chunksDir)) {
  console.error(`${TAG} 找不到 chunk 目录：${chunksDir}`);
  console.error(`${TAG} 先跑一次前端构建（cd webapp/frontend && npm run build:tauri）再来校验。`);
  process.exit(2);
}

function listChunkFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listChunkFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".js")) files.push(full);
  }
  return files;
}

const chunkFiles = listChunkFiles(chunksDir).sort();
const program = ts.createProgram(chunkFiles, {
  allowJs: true,
  noLib: true,
  noResolve: true,
  skipLibCheck: true,
});
const checker = program.getTypeChecker();
const violations = [];
const inlined = [];
let headerSeen = false;

for (const file of chunkFiles) {
  const relative = file.slice(outDir.length + 1).replace(/\\/g, "/");
  const source = readFileSync(file, "utf8");
  const sourceFile = program.getSourceFile(file);

  if (source.includes(ENV_SYMBOL)) {
    violations.push(
      relative + ": 仍残留 " + ENV_SYMBOL + " 运行时引用 —— 该构建没在构建期读到 .env.production.local（token 未内联）",
    );
  }
  if (!source.includes(HEADER_NAME) || !sourceFile) continue;

  const inspect = (node) => {
    if (
      ts.isPropertyAssignment(node)
      && ts.isStringLiteralLike(node.name)
      && node.name.text === HEADER_NAME
    ) {
      headerSeen = true;
      const value = node.initializer;
      let length = null;
      let expression = value.getText(sourceFile);
      if (ts.isStringLiteralLike(value)) {
        length = value.text.length;
      } else if (ts.isIdentifier(value)) {
        const declaration = checker.getSymbolAtLocation(value)?.valueDeclaration;
        if (
          declaration
          && ts.isVariableDeclaration(declaration)
          && declaration.initializer
          && ts.isStringLiteralLike(declaration.initializer)
        ) {
          length = declaration.initializer.text.length;
        }
        expression = value.text;
      }

      if (length === 0) {
        violations.push(relative + ": " + HEADER_NAME + " 的值是空字符串（token 未内联）");
      } else if (length != null) {
        inlined.push(relative + ": " + HEADER_NAME + " 已内联，值长度 " + length);
      } else if (ts.isIdentifier(value) || ts.isPropertyAccessExpression(value)) {
        violations.push(
          relative + ": " + HEADER_NAME + " 的取值来自运行时表达式（" + expression.slice(0, 24) + "…）—— token 未内联",
        );
      } else {
        violations.push(relative + ": " + HEADER_NAME + " 的取值不可解析（" + expression.slice(0, 24) + "）");
      }
    }
    ts.forEachChild(node, inspect);
  };
  inspect(sourceFile);
}

if (!headerSeen && violations.length === 0) {
  violations.push(`${HEADER_NAME} 未出现在任何 chunk —— 诊断包上传链路不在产物里`);
}

console.log(`${TAG} 扫描 ${chunkFiles.length} 个 chunk：${chunksDir}`);
for (const line of inlined) console.log(`  OK  ${line}`);
if (violations.length > 0) {
  console.error(`${TAG} 违反 ${violations.length} 项构建不变量：`);
  for (const line of violations) console.error(`  失败 ${line}`);
  console.error(
    `${TAG} 提示：确认 webapp/frontend/.env.production.local 存在且被构建目录读取（scripts/build-tauri-frontend.ps1 会把它镜像进 staging）。`,
  );
  process.exit(1);
}
console.log(`${TAG} OK：诊断包上传 token 已在构建期内联进客户端 chunk`);
