import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "pi-agentrouter-test-"));
const settingsPath = join(dir, "settings.json");
const extension = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const deepseek = "deepseek-v4.1-flash";
const gpt = "gpt-6.2-sol";
const state = { type: "get_state" };
const select = (modelId: string) => ({ type: "set_model", provider: "agentrouter", modelId });

function run(command: { type: string }, flags: string[] = []): string | undefined {
  const result = spawnSync("pi", [
    "--agent-dir", dir, "--mode", "rpc", "--offline", "--no-session",
    "--no-extensions", "--no-skills", "-e", extension, ...flags,
  ], {
    cwd: dir,
    env: { ...process.env, AGENTROUTER_API_KEY: "offline-test" },
    input: JSON.stringify(command) + "\n",
    encoding: "utf8",
    timeout: 20_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const reply = result.stdout.trim().split("\n").map((line) => JSON.parse(line))
    .find((entry) => entry.type === "response" && entry.command === command.type);
  assert.ok(reply, `Pi did not reply to ${command.type}: ${result.stderr}`);
  assert.equal(reply.success, true, JSON.stringify(reply));
  if (command.type === "get_state") {
    assert.equal(reply.data.model.provider, "agentrouter");
    return reply.data.model.id;
  }
}

try {
  const initial = {
    defaultProvider: "agentrouter",
    defaultModel: deepseek,
    enabledModels: [`agentrouter/${deepseek}`, `agentrouter/${gpt}`],
    theme: "dark",
  };
  writeFileSync(settingsPath, JSON.stringify(initial));
  const saved = () => JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.equal(run(state), deepseek);
  run(select(gpt));
  assert.deepEqual(saved(), { ...initial, defaultModel: gpt });
  assert.equal(run(state), gpt);

  assert.equal(run(state, ["--model", `agentrouter/${deepseek}`]), deepseek);
  assert.equal(saved().defaultModel, gpt, "one-off CLI override must not replace the saved model");

  run({ type: "cycle_model" });
  assert.deepEqual(saved(), initial);
  assert.equal(run(state), deepseek);
  console.log("ok: AgentRouter model switches persist across fresh Pi launches");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
