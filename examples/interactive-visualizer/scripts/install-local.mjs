import {
  distServer,
  isInstalledExample,
  loadConfig,
  mutateConfig,
  runCli,
  serverName,
  writeConfig,
} from "./local-config.mjs";

await runCli(async () => {
  await mutateConfig(async (targetPath) => {
    const config = await loadConfig(targetPath);
    const servers = config?.servers;
    const hasExisting =
      servers !== undefined && servers !== null && Object.hasOwn(servers, serverName);
    const existing = hasExisting ? servers[serverName] : undefined;

    if (hasExisting && !isInstalledExample(existing)) {
      throw new Error(
        `Refusing to overwrite existing ${serverName} entry in ${targetPath} because it does not match this local example install.`,
      );
    }

    await writeConfig(targetPath, config, {
      command: process.execPath,
      args: [distServer],
      lifecycle: "lazy",
    });
    console.log(`Installed ${serverName} at ${targetPath}`);
  });
});
