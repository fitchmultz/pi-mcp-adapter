import type { JsonObject, MessageData } from "@earendil-works/pi-roam/v1";
import type {
  CardCall,
  Label,
  ToolCall,
  ToolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { messages } from "./messages.ts";

function field(args: JsonObject, key: string): string | undefined {
  const raw = args[key];
  if (typeof raw !== "string") {
    return undefined;
  }
  const value = raw.trim().replace(/\s+/gu, " ");
  if (value === "" || value === "undefined" || value.startsWith("{") || value.startsWith("[")) {
    return undefined;
  }
  return value;
}

function subject(server: string | undefined, name: string | undefined): string | undefined {
  if (name === undefined) {
    return server;
  }
  if (name.startsWith("mcp__")) {
    return name.slice(5).replace("__", "/");
  }
  if (server === undefined || name.startsWith(`${server}/`)) {
    return name;
  }
  return `${server}/${name}`;
}

const labels = {
  status: ["read", "checked", "checking"],
  search: ["search", "searched", "searching"],
  describe: ["read", "described", "describing"],
  call: ["tool", "called", "calling"],
  "read-result": ["read", "readResult", "readingResult"],
  "list-resources": ["read", "listedResources", "listingResources"],
  "read-resource": ["read", "readResource", "readingResource"],
  "list-templates": ["read", "listedTemplates", "listingTemplates"],
  "list-prompts": ["read", "listedPrompts", "listingPrompts"],
  "get-prompt": ["read", "gotPrompt", "gettingPrompt"],
  connect: ["command", "connectedServer", "connectingServer"],
  "auth-start": ["tool", "signedIn", "signingInServer"],
} as const;

type Action = keyof typeof labels;

function actionOf(name: string, args: JsonObject): Action {
  const key = name === "mcp" ? (field(args, "action") ?? "call") : name;
  switch (key) {
    case "list_mcp_resources":
      return "list-resources";
    case "list_mcp_resource_templates":
      return "list-templates";
    case "read_mcp_resource":
      return "read-resource";
    case "reconnect":
      return "connect";
    case "auth-complete":
      return "auth-start";
    default:
      return Object.keys(labels).find((action): action is Action => key === action) ?? "call";
  }
}

function objectOf(action: Action, args: JsonObject): string | undefined {
  const server = field(args, "server");
  switch (action) {
    case "status":
      return undefined;
    case "search":
      return field(args, "query");
    case "describe":
    case "call":
      return subject(server, field(args, "tool"));
    case "read-result":
      return field(args, "ref");
    case "read-resource":
      return field(args, "uri") ?? server;
    case "get-prompt":
      return subject(server, field(args, "prompt"));
    case "list-templates":
    case "list-prompts":
    case "list-resources":
    case "connect":
    case "auth-start":
      return server;
  }
}

function line(call: CardCall, running: boolean): Label {
  const args = call.args.kind === "object" ? call.args.value : {};
  const action = actionOf(call.name, args);
  const [kind, past, present] = labels[action];
  const verb = messages.message(running ? present : past);
  const object = objectOf(action, args);
  return object === undefined ? { kind, verb } : { kind, verb, object };
}

function failure(call: ToolCall): MessageData {
  if (call.status === "cancelled") {
    return messages.message("cancelled");
  }
  if (call.status === "interrupted") {
    return messages.message("interrupted");
  }
  const action = call.args.kind === "object" ? call.args.value.action : undefined;
  if (action === "connect" || action === "reconnect") {
    return messages.message("failed");
  }
  if (action === "auth-start" || action === "auth-complete") {
    return messages.message("signInFailed");
  }
  if (action === "search") {
    return messages.message("searchFailed");
  }
  return messages.message(
    action === "read-resource" || call.name === "read_mcp_resource" ? "readFailed" : "callFailed",
  );
}

function description(call: ToolCall): MessageData | string | undefined {
  if (call.status === "error" || call.status === "interrupted" || call.status === "cancelled") {
    return failure(call);
  }
  const details = call.details;
  if (typeof details === "object" && details !== null && !Array.isArray(details)) {
    if (
      details.mode === "status" &&
      typeof details.connectedCount === "number" &&
      typeof details.totalTools === "number"
    ) {
      return messages.message("summary", details.connectedCount, details.totalTools);
    }
    if (details.mode === "search" && typeof details.count === "number") {
      return messages.message("tools", details.count);
    }
    if (typeof details.toolCount === "number") {
      return messages.message("tools", details.toolCount);
    }
  }
  const args = call.args.kind === "object" ? call.args.value : {};
  return field(args, "server");
}

function card(summary: "calls" | "resourceLists" | "templateLists" | "resourcesRead"): ToolCard {
  return {
    describe: (call) => line(call, false),
    running: (call) => line(call, true),
    description,
    failure,
    summary: (count, place) => ({ message: messages.message(summary, count, place), count }),
    outputLanguage: ({ output }) => (/^\s*[[{]/u.test(output) ? "json" : undefined),
  };
}

export const toolCards = {
  mcp: card("calls"),
  list_mcp_resources: card("resourceLists"),
  list_mcp_resource_templates: card("templateLists"),
  read_mcp_resource: card("resourcesRead"),
};
