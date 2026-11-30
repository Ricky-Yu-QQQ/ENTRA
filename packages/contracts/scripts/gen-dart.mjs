import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "../../..");
const descriptorsPath = resolve(__dirname, "../src/descriptors.ts");
const outPath = resolve(rootDir, "apps/client/lib/contracts/entra_contracts.g.dart");

// Parse DART_CONTRACT_MODELS cleanly by evaluating the array literal from descriptors.ts
const source = readFileSync(descriptorsPath, "utf8");
const marker = "export const DART_CONTRACT_MODELS: DartModelSpec[] = ";
const idx = source.indexOf(marker);
if (idx === -1) {
  throw new Error("Could not find DART_CONTRACT_MODELS in descriptors.ts");
}
const arrayLiteral = source.slice(idx + marker.length).trim().replace(/;$/, "");
const models = new Function(`return (${arrayLiteral});`)();

const customModelNames = new Set(models.map((m) => m.name));

function fromJsonExpr(field) {
  const key = `json['${field.name}']`;
  const t = field.type;
  if (t === "String") {
    if (field.nullable) return `${key} as String?`;
    return `(${key} as String?) ?? ${field.defaultExpr ?? "''"}`;
  }
  if (t === "int") {
    if (field.nullable) return `(${key} as int?)`;
    return `(${key} as int?) ?? ${field.defaultExpr ?? "0"}`;
  }
  if (t === "double") {
    if (field.nullable) return `(${key} as num?)?.toDouble()`;
    return `(${key} as num?)?.toDouble() ?? ${field.defaultExpr ?? "0.0"}`;
  }
  if (t === "bool") {
    if (field.nullable) return `${key} as bool?`;
    return `(${key} as bool?) ?? ${field.defaultExpr ?? "false"}`;
  }
  if (t === "List<String>") {
    if (field.nullable) {
      return `(${key} as List<dynamic>?)?.map((e) => e.toString()).toList()`;
    }
    return `(${key} as List<dynamic>? ?? const []).map((e) => e.toString()).toList()`;
  }
  if (t === "Map<String, dynamic>") {
    if (field.nullable) {
      return `${key} is Map<String, dynamic> ? Map<String, dynamic>.from(${key} as Map) : null`;
    }
    return `${key} is Map ? Map<String, dynamic>.from(${key} as Map) : const <String, dynamic>{}`;
  }
  if (t.startsWith("List<") && t.endsWith(">")) {
    const inner = t.slice(5, -1);
    if (customModelNames.has(inner)) {
      if (field.nullable) {
        return `(${key} as List<dynamic>?)?.map((e) => ${inner}.fromJson(Map<String, dynamic>.from(e as Map))).toList()`;
      }
      return `(${key} as List<dynamic>? ?? const []).map((e) => ${inner}.fromJson(Map<String, dynamic>.from(e as Map))).toList()`;
    }
  }
  if (customModelNames.has(t)) {
    if (field.nullable) {
      return `${key} is Map ? ${t}.fromJson(Map<String, dynamic>.from(${key} as Map)) : null`;
    }
    return `${t}.fromJson(${key} is Map ? Map<String, dynamic>.from(${key} as Map) : const <String, dynamic>{})`;
  }
  return `${key} as ${t}${field.nullable ? "?" : ""}`;
}

function toJsonExpr(field) {
  const t = field.type;
  if (t.startsWith("List<") && t.endsWith(">")) {
    const inner = t.slice(5, -1);
    if (customModelNames.has(inner)) {
      return field.nullable
        ? `${field.name}?.map((e) => e.toJson()).toList()`
        : `${field.name}.map((e) => e.toJson()).toList()`;
    }
  }
  if (customModelNames.has(t)) {
    return field.nullable ? `${field.name}?.toJson()` : `${field.name}.toJson()`;
  }
  return field.name;
}

const lines = [
  "// GENERATED CODE - DO NOT MODIFY BY HAND.",
  "// Source: packages/contracts/src/descriptors.ts",
  "// Run `npm run gen:contracts` from repo root to regenerate.",
  "",
];

for (const model of models) {
  lines.push(`class ${model.name} {`);
  for (const f of model.fields) {
    lines.push(`  final ${f.type}${f.nullable ? "?" : ""} ${f.name};`);
  }
  lines.push("");
  lines.push(`  const ${model.name}({`);
  for (const f of model.fields) {
    if (f.nullable) {
      lines.push(`    this.${f.name},`);
    } else if (f.defaultExpr) {
      lines.push(`    this.${f.name} = ${f.defaultExpr},`);
    } else {
      lines.push(`    required this.${f.name},`);
    }
  }
  lines.push("  });");
  lines.push("");
  lines.push(`  factory ${model.name}.fromJson(Map<String, dynamic> json) {`);
  lines.push(`    return ${model.name}(`);
  for (const f of model.fields) {
    lines.push(`      ${f.name}: ${fromJsonExpr(f)},`);
  }
  lines.push("    );");
  lines.push("  }");
  lines.push("");
  lines.push("  Map<String, dynamic> toJson() {");
  lines.push("    return {");
  for (const f of model.fields) {
    lines.push(`      '${f.name}': ${toJsonExpr(f)},`);
  }
  lines.push("    };");
  lines.push("  }");
  lines.push("}");
  lines.push("");
}

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, lines.join("\n"), "utf8");
console.log(`Generated ${outPath} (${models.length} models)`);
