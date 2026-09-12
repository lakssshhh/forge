const fs = require("fs");
const path = require("path");

const chunk = path.join(
  __dirname,
  "..",
  "node_modules",
  "@inngest",
  "agent-kit",
  "dist",
  "chunk-BSWKEFTT.js"
);

if (!fs.existsSync(chunk)) {
  console.log("agent-kit chunk not found; skipping patch (node_modules not installed)");
  process.exit(0);
}

let source = fs.readFileSync(chunk, "utf8");

if (source.includes("thought_signature")) {
  console.log("agent-kit chunk already patched; skipping");
  process.exit(0);
}

function replaceOnce(text, needle, replacement, label) {
  const index = text.indexOf(needle);
  if (index === -1) {
    throw new Error(`patch-agent-kit: ${label} needle not found in ${path.basename(chunk)}`);
  }
  if (text.indexOf(needle, index + needle.length) !== -1) {
    throw new Error(`patch-agent-kit: ${label} needle is ambiguous in ${path.basename(chunk)}`);
  }
  return text.slice(0, index) + replacement + text.slice(index + needle.length);
}

const parserSource = [
  '              type: "tool",',
  '              id: content.functionCall.name',
  "            }",
].join("\n");

const parserTarget = [
  '              type: "tool",',
  '              id: content.functionCall.name,',
  "              thought_signature: content.thoughtSignature",
  "            }",
].join("\n");

const converterSource = [
  '    case "assistant":',
  "      switch (m.type) {",
  '        case "tool_call":',
  "          if (m.tools.length === 0) {",
  '            throw new Error("Tool call message must have at least one tool");',
  "          }",
  "          return {",
  '            role: "model",',
  "            parts: [",
  "              {",
  "                functionCall: {",
  "                  name: m.tools[0].name,",
  "                  args: m.tools[0].input",
  "                }",
  "              }",
  "            ]",
  "          };",
].join("\n");

const converterTarget = [
  '    case "assistant":',
  "      switch (m.type) {",
  '        case "tool_call":',
  "          if (m.tools.length === 0) {",
  '            throw new Error("Tool call message must have at least one tool");',
  "          }",
  "          return {",
  '            role: "model",',
  "            parts: [",
  "              {",
  "                functionCall: {",
  "                  name: m.tools[0].name,",
  "                  args: m.tools[0].input",
  "                },",
  "                ...(m.tools[0].thought_signature ? { thought_signature: m.tools[0].thought_signature } : {})",
  "              }",
  "            ]",
  "          };",
].join("\n");

try {
  source = replaceOnce(source, parserSource, parserTarget, "responseParser4");
  source = replaceOnce(source, converterSource, converterTarget, "messageToContent");
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

fs.writeFileSync(chunk, source);
console.log(`patched ${path.relative(process.cwd(), chunk)} with thought_signature support`);