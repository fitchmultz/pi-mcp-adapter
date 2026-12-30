import {
  configFileExists,
  getConfigPath,
  isInstalledExample,
  isMissingFileError,
  loadConfig,
  mutateConfig,
  runCli,
  serverName,
  writeConfig,
} from "./local-config.mjs";

async function uninstall() {
  const targetPath = getConfigPath();
  if (!configFileExists(targetPath)) {
    console.log(`No MCP config found at ${targetPath}`);
    return;
  }
  await mutateConfig(async (lockedPath) => {
    const config = await loadConfig(lockedPath);
    if (config === undefined) {
      console.log(`No MCP config found at ${lockedPath}`);
      return;
    }
    const servers = config.servers;
    const hasEntry =
      servers !== undefined && servers !== null && Object.hasOwn(servers, serverName);
    const entry = hasEntry ? servers[serverName] : undefined;
    if (!hasEntry) {
      console.log(`${serverName} is not installed in ${lockedPath}`);
    } else if (!isInstalledExample(entry)) {
      console.log(
        `Left ${serverName} unchanged because the existing entry does not match this local example install.`,
      );
    } else {
      await writeConfig(lockedPath, config);
      console.log(`Removed ${serverName} from ${lockedPath}`);
    }
  });
}

await runCli(uninstall, (error) => {
  if (!isMissingFileError(error)) {
    return false;
  }
  console.log(`No MCP config found at ${getConfigPath()}`);
  return true;
});
