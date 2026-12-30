import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const agentDir = process.env["PI_CODING_AGENT_DIR"];
const configPath = process.env["MCP_CHILD_CONFIG"];
const projectDir = process.env["MCP_CHILD_PROJECT_DIR"];
const adapterPath = process.env["MCP_CHILD_ADAPTER_PATH"];
const probePath = process.env["MCP_CHILD_PROBE_PATH"];
if (
  agentDir === undefined ||
  agentDir === "" ||
  configPath === undefined ||
  configPath === "" ||
  projectDir === undefined ||
  projectDir === "" ||
  adapterPath === undefined ||
  adapterPath === "" ||
  probePath === undefined ||
  probePath === ""
) {
  throw new Error("Missing direct-tool child harness environment");
}

const settingsManager = SettingsManager.inMemory();
const loader = new DefaultResourceLoader({
  cwd: projectDir,
  agentDir,
  settingsManager,
  additionalExtensionPaths: [adapterPath, probePath],
});
await loader.reload();
const modelRuntime = await ModelRuntime.create({
  authPath: `${agentDir}/auth.json`,
  modelsPath: null,
});
const { session } = await createAgentSession({
  cwd: projectDir,
  agentDir,
  resourceLoader: loader,
  sessionManager: SessionManager.inMemory(projectDir),
  settingsManager,
  modelRuntime,
  tools: ["demo_reload_identity"],
});
session.extensionRunner.setFlagValue("mcp-config", configPath);
await session.bindExtensions({ mode: "print", onError: (error) => console.error(error.error) });

try {
  await session.reload();
  await session.extensionRunner.emit({ type: "agent_start" });
} finally {
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  await Promise.try(() => session.dispose());
}
