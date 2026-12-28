import { mcpAdapterPlugin } from "./plugin.ts";

function tools(count: number): string {
  return count === 1 ? "1 tool" : `${count} tools`;
}

type Place = "first" | "later";

export const messages = mcpAdapterPlugin.messages({
  en: {
    title: "MCP servers",
    empty: "No adapter-managed MCP servers",
    emptyNative:
      "Only adapter servers appear here. Pi manages any servers added through its built-in MCP support.",
    loading: "Loading MCP servers…",
    offline: "Server status is available when this session is running.",
    machineUnavailable: "This session's machine is unavailable.",
    startupFailed: "MCP servers didn’t start.",
    refreshFailed: "MCP servers couldn’t refresh.",
    summary: (connected: number, count: number) => `${connected} connected · ${tools(count)}`,
    tools,
    connected: "Connected",
    connecting: "Connecting…",
    cached: "Cached",
    onDemand: "On demand",
    needsAuth: "Needs sign-in",
    failed: "Can't connect",
    disabled: "Disabled",
    connect: "Connect",
    reconnect: "Reconnect",
    signIn: "Sign in",
    signingIn: "Signing in…",
    cancelSignIn: "Cancel sign-in",
    openSignIn: "Open sign-in page",
    signInTabBlocked: (server: string) =>
      `Sign-in didn’t open a tab. Use the sign-in link for ${server}.`,
    signInFailed: "Sign-in didn’t finish. Try again.",
    refresh: "Refresh",
    checked: "Checked MCP servers",
    checking: "Checking MCP servers",
    searched: "Searched MCP tools",
    searching: "Searching MCP tools",
    described: "Described MCP tool",
    describing: "Describing MCP tool",
    describeTool: "Describe MCP tool",
    called: "Called MCP tool",
    calling: "Calling MCP tool",
    callTool: "Call MCP tool",
    checkServers: "Check MCP servers",
    searchTools: "Search MCP tools",
    readResult: "Read MCP result",
    readingResult: "Reading MCP result",
    listedResources: "Listed MCP resources",
    listingResources: "Listing MCP resources",
    listResources: "List MCP resources",
    listedTemplates: "Listed MCP resource templates",
    listingTemplates: "Listing MCP resource templates",
    listTemplates: "List MCP resource templates",
    readResource: "Read MCP resource",
    readingResource: "Reading MCP resource",
    listedPrompts: "Listed MCP prompts",
    listingPrompts: "Listing MCP prompts",
    listPrompts: "List MCP prompts",
    gotPrompt: "Read MCP prompt",
    gettingPrompt: "Reading MCP prompt",
    connectedServer: "Connected MCP server",
    connectingServer: "Connecting MCP server",
    connectServer: "Connect MCP server",
    startedSignIn: "Started MCP sign-in",
    signedIn: "Signed in to MCP server",
    signingInServer: "Signing in to MCP server",
    startSignIn: "Start MCP sign-in",
    signInServer: "Sign in to MCP server",
    callFailed: "MCP request failed",
    readFailed: "Couldn't read MCP resource",
    searchFailed: "Couldn't search MCP tools",
    cancelled: "Cancelled",
    interrupted: "Interrupted",
    calls: (count: number, place: Place) =>
      `${place === "first" ? "Made" : "made"} ${count} MCP ${count === 1 ? "request" : "requests"}`,
    resourceLists: (count: number, place: Place) =>
      `${place === "first" ? "Listed" : "listed"} MCP resources${count === 1 ? "" : ` ${count} times`}`,
    templateLists: (count: number, place: Place) =>
      `${place === "first" ? "Listed" : "listed"} MCP resource templates${count === 1 ? "" : ` ${count} times`}`,
    resourcesRead: (count: number, place: Place) =>
      `${place === "first" ? "Read" : "read"} ${count} MCP ${count === 1 ? "resource" : "resources"}`,
  },
});
