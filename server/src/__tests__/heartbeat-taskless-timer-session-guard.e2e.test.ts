import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentRuntimeState,
  companies,
  createDb,
  heartbeatRuns,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";

async function writeFakeCodexCommand(commandPath: string): Promise<void> {
  const script = `#!/usr/bin/env node
const fs = require("node:fs");

const capturePath = process.env.PAPERCLIP_TEST_CAPTURE_PATH;
const payload = {
  argv: process.argv.slice(2),
  prompt: fs.readFileSync(0, "utf8"),
  codexHome: process.env.CODEX_HOME || null,
};
if (capturePath) {
  fs.writeFileSync(capturePath, JSON.stringify(payload), "utf8");
}
console.log(JSON.stringify({ type: "thread.started", thread_id: "codex-fresh-session-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "timer heartbeat complete" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }));
`;
  await fs.writeFile(commandPath, script, "utf8");
  await fs.chmod(commandPath, 0o755);
}

async function waitForTerminalRun(
  heartbeat: ReturnType<typeof heartbeatService>,
  runId: string,
  timeoutMs = 10_000,
) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const run = await heartbeat.getRun(runId);
    if (run && run.status !== "queued" && run.status !== "running") {
      return run;
    }
    await delay(50);
  }
  throw new Error(`Timed out waiting for run ${runId} to finish`);
}

type CapturePayload = {
  argv: string[];
  prompt: string;
  codexHome: string | null;
};

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat session guard tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("heartbeat taskless timer session guard", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let tempRoot: string | null = null;

  const previousHome = process.env.HOME;
  const previousPaperclipHome = process.env.PAPERCLIP_HOME;
  const previousPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
  const previousPaperclipInWorktree = process.env.PAPERCLIP_IN_WORKTREE;
  const previousCodexHome = process.env.CODEX_HOME;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-session-guard-");
    db = createDb(tempDb.connectionString);
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-heartbeat-session-guard-"));
  }, 20_000);

  afterAll(async () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = previousPaperclipHome;
    if (previousPaperclipInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
    else process.env.PAPERCLIP_INSTANCE_ID = previousPaperclipInstanceId;
    if (previousPaperclipInWorktree === undefined) delete process.env.PAPERCLIP_IN_WORKTREE;
    else process.env.PAPERCLIP_IN_WORKTREE = previousPaperclipInWorktree;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;

    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
    await tempDb?.cleanup();
  });

  it("rotates oversized codex sessions before executing a taskless timer wake", async () => {
    const heartbeat = heartbeatService(db);
    const companyId = randomUUID();
    const agentId = randomUUID();
    const priorRunId = randomUUID();
    const oversizedSessionId = "codex-oversized-session";
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    const root = path.join(tempRoot!, "codex-runtime");
    const workspaceRoot = path.join(root, "workspace-home");
    const sharedCodexHome = path.join(root, "shared-codex-home");
    const paperclipHome = path.join(root, "paperclip-home");
    const commandPath = path.join(root, "codex");
    const capturePath = path.join(root, "capture.json");

    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.mkdir(sharedCodexHome, { recursive: true });
    await fs.writeFile(path.join(sharedCodexHome, "auth.json"), '{"token":"shared"}\n', "utf8");
    await fs.writeFile(path.join(sharedCodexHome, "config.toml"), 'model = "codex-mini-latest"\n', "utf8");
    await writeFakeCodexCommand(commandPath);

    process.env.HOME = workspaceRoot;
    process.env.PAPERCLIP_HOME = paperclipHome;
    delete process.env.PAPERCLIP_INSTANCE_ID;
    delete process.env.PAPERCLIP_IN_WORKTREE;
    process.env.CODEX_HOME = sharedCodexHome;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "QA Lead",
      role: "qa",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {
        command: commandPath,
        env: {
          PAPERCLIP_TEST_CAPTURE_PATH: capturePath,
        },
        promptTemplate: "Follow the paperclip heartbeat.",
      },
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(agentRuntimeState).values({
      agentId,
      companyId,
      adapterType: "codex_local",
      sessionId: oversizedSessionId,
      stateJson: {},
    });

    await db.insert(heartbeatRuns).values({
      id: priorRunId,
      companyId,
      agentId,
      invocationSource: "timer",
      triggerDetail: "system",
      status: "succeeded",
      startedAt: new Date("2026-05-05T22:14:53.743Z"),
      finishedAt: new Date("2026-05-05T23:41:20.162Z"),
      sessionIdBefore: oversizedSessionId,
      sessionIdAfter: oversizedSessionId,
      usageJson: {
        rawInputTokens: 177_274_235,
        rawCachedInputTokens: 0,
        rawOutputTokens: 1,
        inputTokens: 177_274_235,
        cachedInputTokens: 0,
        outputTokens: 1,
      },
      resultJson: {
        summary: "Empty inbox.",
      },
      contextSnapshot: {
        wakeSource: "timer",
        wakeReason: "heartbeat_timer",
      },
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "timer",
      triggerDetail: "system",
      reason: "heartbeat_timer",
      requestedByActorType: "system",
      requestedByActorId: "test",
      contextSnapshot: {
        source: "scheduler",
        reason: "interval_elapsed",
      },
    });

    expect(run?.id).toBeTruthy();

    const finishedRun = await waitForTerminalRun(heartbeat, run!.id);
    expect(finishedRun.status).toBe("succeeded");
    expect(finishedRun.sessionIdBefore).toBeNull();
    expect(finishedRun.sessionIdAfter).toBe("codex-fresh-session-1");
    expect(finishedRun.contextSnapshot).toMatchObject({
      wakeSource: "timer",
      wakeReason: "heartbeat_timer",
      paperclipPreviousSessionId: oversizedSessionId,
    });
    expect(
      String(
        (finishedRun.contextSnapshot as Record<string, unknown>)?.paperclipSessionRotationReason ?? "",
      ),
    ).toContain("taskless timer wake resumed an oversized session");

    const capture = JSON.parse(await fs.readFile(capturePath, "utf8")) as CapturePayload;
    expect(capture.argv).toEqual(["exec", "--json", "-"]);
    expect(capture.prompt).toContain("Paperclip session handoff:");
    expect(capture.prompt).toContain(`Previous session: ${oversizedSessionId}`);

    const runtimeState = await heartbeat.getRuntimeState(agentId);
    expect(runtimeState?.sessionId).toBe("codex-fresh-session-1");
  });
});
