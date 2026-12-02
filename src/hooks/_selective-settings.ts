import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { hookSetting, resolveSettingSecret } from "./_endpoint.js";

export function selectiveSettings(): { enabled: boolean; url: string; secret: string; selectiveSecret: string; owner?: string } {
  let local: { enabled?: boolean; url?: string; secret?: string; selectiveSecret?: string; owner?: string } = {};
  try {
    local = JSON.parse(readFileSync(join(homedir(), ".config", "agentmemory", "selective-context.json"), "utf8"));
  } catch { /* No local opt-in. */ }
  // Same sources as the capture hooks (resolveHookEndpoint): the Claude Code plugin options first, then the
  // environment. Reading only the environment sent prompts to localhost for a plugin configured with a remote URL.
  const url = hookSetting("AGENTMEMORY_URL") || local?.url || "http://localhost:3111";
  return {
    enabled: process.env.AGENTMEMORY_SELECTIVE_CONTEXT_INJECT !== undefined
      ? process.env.AGENTMEMORY_SELECTIVE_CONTEXT_INJECT === "true" : local?.enabled === true,
    url,
    secret: hookSetting("AGENTMEMORY_SECRET") || local?.secret || resolveSettingSecret(url),
    selectiveSecret: process.env.AGENTMEMORY_SELECTIVE_CONTEXT_SECRET || local?.selectiveSecret || "",
    owner: local?.owner,
  };
}

export function sharedSelectiveRecall(): boolean {
  const settings = selectiveSettings();
  return settings.enabled && settings.owner === "agent-hooks";
}
