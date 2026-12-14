import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "adapters/ai": "src/adapters/ai.ts",
    "adapters/openai": "src/adapters/openai.ts",
    "adapters/chat-sdk": "src/adapters/chat-sdk.ts",
    "adapters/claude": "src/adapters/claude.ts",
    "adapters/langgraph": "src/adapters/langgraph.ts",
    "testing/index": "src/testing/index.ts",
  },
  format: ["esm"],
  dts: true,
  sourcemap: true,
  clean: true,
  splitting: false,
  treeshake: true,
});
