import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectiveSettings } from "../src/hooks/_selective-settings.js";

let home = "";
afterEach(() => {
  vi.unstubAllEnvs();
  if (home) rmSync(home, { recursive: true, force: true });
  home = "";
});

function withEnvFileSecret(url: string): void {
  home = mkdtempSync(join(tmpdir(), "am-selective-secret-"));
  const envFile = join(home, "agentmemory.env");
  writeFileSync(envFile, "AGENTMEMORY_SECRET=env-file-secret\n");
  vi.stubEnv("HOME", home);
  vi.stubEnv("AGENTMEMORY_ENV_FILE", envFile);
  vi.stubEnv("AGENTMEMORY_SECRET", "");
  vi.stubEnv("AGENTMEMORY_URL", url);
}

describe("selective hook settings", () => {
  it("does not send the env-file secret to a non-loopback server", () => {
    withEnvFileSecret("http://192.0.2.10:3111");
    expect(selectiveSettings().secret).toBe("");
  });

  it("sends the env-file secret to a loopback server", () => {
    withEnvFileSecret("http://127.0.0.1:3111");
    expect(selectiveSettings().secret).toBe("env-file-secret");
  });
});

describe("selective hook settings from Claude Code plugin options", () => {
  function withPluginOptions(url: string, secret: string): void {
    home = mkdtempSync(join(tmpdir(), "am-selective-plugin-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("AGENTMEMORY_ENV_FILE", join(home, "missing.env"));
    vi.stubEnv("AGENTMEMORY_URL", "");
    vi.stubEnv("AGENTMEMORY_SECRET", "");
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENTMEMORY_URL", url);
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENTMEMORY_SECRET", secret);
  }

  it("uses the server URL and secret entered in the plugin settings", () => {
    withPluginOptions("https://memory.example.test", "plugin-secret");
    const settings = selectiveSettings();
    expect(settings.url).toBe("https://memory.example.test");
    expect(settings.secret).toBe("plugin-secret");
  });

  it("resolves the same endpoint as the capture hooks", async () => {
    withPluginOptions("https://memory.example.test", "plugin-secret");
    const { resolveHookEndpoint } = await import("../src/hooks/_endpoint.js");
    const endpoint = resolveHookEndpoint();
    const settings = selectiveSettings();
    expect({ url: settings.url, secret: settings.secret }).toEqual({ url: endpoint.url, secret: endpoint.secret });
  });
});
