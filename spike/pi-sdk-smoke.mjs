import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { Type } from "typebox";

const tempRoot = await realpath(tmpdir());
const fixture = await mkdtemp(join(tempRoot, "recursive-pi-fixture-"));
let session;

try {
  const cwd = join(fixture, "task");
  const agentDir = join(fixture, "agent-config");
  const projectExtensions = join(cwd, ".pi", "extensions");
  await mkdir(projectExtensions, { recursive: true });
  await mkdir(agentDir);
  await writeFile(join(cwd, "AGENTS.md"), "AMBIENT_FIXTURE_CONTEXT");
  await writeFile(join(projectExtensions, "ambient.ts"), `
    import { writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(join(fixture, "ambient-loaded"))}, "loaded");
    export default function () {}
  `);

  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsStorePath: join(agentDir, "models-cache.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const modelFixture = fauxProvider({ models: [{ id: "fixture", input: ["text", "image"] }] });
  modelRuntime.registerNativeProvider(modelFixture.provider);

  const toolNames = (context) => getCurrentTools(context.messages).map((tool) => tool.name);
  const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j/1sAAAAASUVORK5CYII=";
  let executions = 0;

  modelFixture.setResponses([
    (context) => {
      assert.deepEqual(toolNames(context), ["create_tool"]);
      assert.ok(!JSON.stringify(context.messages).includes("AMBIENT_FIXTURE_CONTEXT"));
      return fauxAssistantMessage(fauxToolCall("create_tool", {}));
    },
    (context) => {
      assert.deepEqual(toolNames(context), ["create_tool", "rp_fixture"]);
      assert.ok(context.messages.some((message) => message.role === "user"));
      assert.ok(context.messages.some((message) => message.role === "toolResult" && message.toolName === "create_tool"));
      return fauxAssistantMessage(fauxToolCall("rp_fixture", {}));
    },
    (context) => {
      const result = context.messages.find((message) => message.role === "toolResult" && message.toolName === "rp_fixture");
      assert.deepEqual(result?.content.map((item) => item.type), ["text", "image"]);
      return fauxAssistantMessage("complete");
    },
  ]);

  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [(pi) => pi.registerTool({
      name: "create_tool", label: "Create fixture", description: "Simulate the tool factory",
      parameters: Type.Object({}),
      async execute() {
        pi.registerTool({
          name: "rp_fixture", label: "Fixture", description: "Returns the fixture text and image",
          parameters: Type.Object({}), defaultActive: false,
          async execute() {
            executions++;
            return { content: [
              { type: "text", text: "fixture" },
              { type: "image", data: imageData, mimeType: "image/png" },
            ] };
          },
        });
        pi.setActiveTools([...pi.getActiveTools(), "rp_fixture"]);
        return { content: [{ type: "text", text: "Registered" }] };
      },
    })],
  });
  await resourceLoader.reload();

  ({ session } = await createAgentSession({
    cwd, agentDir, modelRuntime, model: modelFixture.getModel(), settingsManager, resourceLoader,
    sessionManager: SessionManager.inMemory(), tools: ["create_tool", "rp_*"],
  }));
  await session.prompt("Exercise dynamic registration.");
  const lastMessage = session.messages.at(-1);
  assert.equal(modelFixture.state.callCount, 3, lastMessage?.errorMessage);
  assert.equal(executions, 1, lastMessage?.errorMessage);
  assert.equal(modelFixture.getPendingResponseCount(), 0);
  assert.equal(lastMessage?.content[0]?.text, "complete");
  await assert.rejects(realpath(join(fixture, "ambient-loaded")), { code: "ENOENT" });
  console.log("PASS: next-request tool activation, same-session call, text/image results, ambient extension and context suppressed");
} finally {
  session?.dispose();
  const resolvedFixture = await realpath(fixture);
  assert.equal(dirname(resolvedFixture), tempRoot);
  await rm(resolvedFixture, { recursive: true, force: true });
}
