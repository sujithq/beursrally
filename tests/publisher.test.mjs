import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import {
  publicationMode,
  publishMarketData,
} from "../scripts/publish-market-data.mjs";

const execFileAsync = promisify(execFile);

async function git(cwd, args) {
  const result = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
  });
  return result.stdout.trim();
}

async function createFixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "keystone-publisher-test-"));
  const bare = path.join(root, "remote.git");
  const publisher = path.join(root, "publisher");
  const competitor = path.join(root, "competitor");
  await mkdir(root, { recursive: true });
  await git(root, ["init", "--bare", "--initial-branch=main", bare]);
  await git(root, ["clone", bare, publisher]);
  await git(publisher, ["config", "user.name", "Publisher Test"]);
  await git(publisher, ["config", "user.email", "publisher@example.test"]);
  await writeFile(path.join(publisher, "quotes.json"), `${JSON.stringify({
    status: "complete",
    checkedAt: "2026-12-15T12:00:00.000Z",
    quotes: [],
    errors: [],
    version: 1,
  })}\n`);
  await writeFile(path.join(publisher, "market-history.json"), `${JSON.stringify({
    status: "complete",
    generatedAt: "2026-12-15T23:00:00.000Z",
    series: {},
    errors: [],
    version: 1,
  })}\n`);
  await git(publisher, ["add", "quotes.json", "market-history.json"]);
  await git(publisher, ["commit", "-m", "Initial market data"]);
  await git(publisher, ["push", "-u", "origin", "HEAD:main"]);
  await git(root, ["clone", bare, competitor]);
  await git(competitor, ["config", "user.name", "Competing Publisher"]);
  await git(competitor, ["config", "user.email", "competitor@example.test"]);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, bare, publisher, competitor };
}

async function remoteJson(bare, file) {
  const output = await git(path.dirname(bare), [
    "-c",
    "safe.bareRepository=all",
    "--git-dir",
    bare,
    "show",
    `main:${file}`,
  ]);
  return JSON.parse(output);
}

test("selects publication mode from the scheduled or manual invocation", () => {
  assert.equal(publicationMode({
    eventName: "schedule",
    schedule: "*/5 7-17 * * 1-5",
  }), "quotes");
  assert.equal(publicationMode({
    eventName: "schedule",
    schedule: "30 22 * * 1-5",
  }), "history");
  assert.equal(publicationMode({
    eventName: "workflow_dispatch",
    manualMode: "both",
  }), "both");
  assert.throws(() => publicationMode({
    eventName: "schedule",
    schedule: "17 * * * *",
  }), /Unsupported market-data invocation/);
});

test("quote publication retries on latest main without losing history", async (t) => {
  const fixture = await createFixture(t);
  let generations = 0;
  const result = await publishMarketData({
    root: fixture.publisher,
    mode: "quotes",
    tempRoot: path.join(fixture.root, "worktrees"),
    generators: {
      quotes: async ({ worktree }) => {
        generations += 1;
        const history = JSON.parse(
          await readFile(path.join(worktree, "market-history.json"), "utf8"),
        );
        await writeFile(path.join(worktree, "quotes.json"), `${JSON.stringify({
          status: "complete",
          checkedAt: `2026-12-16T12:0${generations}:00.000Z`,
          quotes: [{
            instrumentKey: "TEST",
            price: generations,
            stale: false,
          }],
          errors: [],
          historyVersionSeen: history.version,
          version: 2,
        })}\n`);
      },
    },
    beforePush: async ({ attempt }) => {
      if (attempt !== 1) {
        return;
      }
      await writeFile(path.join(fixture.competitor, "market-history.json"), `${JSON.stringify({
        status: "complete",
        generatedAt: "2026-12-16T23:00:00.000Z",
        series: {},
        errors: [],
        version: 2,
      })}\n`);
      await git(fixture.competitor, ["add", "market-history.json"]);
      await git(fixture.competitor, ["commit", "-m", "Concurrent history update"]);
      await git(fixture.competitor, ["push", "origin", "HEAD:main"]);
    },
  });

  assert.equal(result.changed, true);
  assert.equal(result.attempts, 2);
  assert.equal(generations, 2);
  assert.equal((await remoteJson(fixture.bare, "market-history.json")).version, 2);
  assert.equal((await remoteJson(fixture.bare, "quotes.json")).historyVersionSeen, 2);
  assert.match(
    await git(fixture.publisher, ["log", "-1", "--format=%B", result.commitSha]),
    /Co-authored-by: Copilot App <223556219\+Copilot@users\.noreply\.github\.com>/,
  );
});

test("history publication retries on latest main without losing quotes", async (t) => {
  const fixture = await createFixture(t);
  let generations = 0;
  const result = await publishMarketData({
    root: fixture.publisher,
    mode: "history",
    tempRoot: path.join(fixture.root, "worktrees"),
    generators: {
      history: async ({ worktree }) => {
        generations += 1;
        const quotes = JSON.parse(
          await readFile(path.join(worktree, "quotes.json"), "utf8"),
        );
        await writeFile(path.join(worktree, "market-history.json"), `${JSON.stringify({
          status: "complete",
          generatedAt: `2026-12-16T23:0${generations}:00.000Z`,
          series: {},
          errors: [],
          quoteVersionSeen: quotes.version,
          version: 2,
        })}\n`);
      },
    },
    beforePush: async ({ attempt }) => {
      if (attempt !== 1) {
        return;
      }
      await writeFile(path.join(fixture.competitor, "quotes.json"), `${JSON.stringify({
        status: "complete",
        checkedAt: "2026-12-16T12:00:00.000Z",
        quotes: [],
        errors: [],
        version: 2,
      })}\n`);
      await git(fixture.competitor, ["add", "quotes.json"]);
      await git(fixture.competitor, ["commit", "-m", "Concurrent quote update"]);
      await git(fixture.competitor, ["push", "origin", "HEAD:main"]);
    },
  });

  assert.equal(result.changed, true);
  assert.equal(result.attempts, 2);
  assert.equal(generations, 2);
  assert.equal((await remoteJson(fixture.bare, "quotes.json")).version, 2);
  assert.equal((await remoteJson(fixture.bare, "market-history.json")).quoteVersionSeen, 2);
  assert.match(
    await git(fixture.publisher, ["log", "-1", "--format=%B", result.commitSha]),
    /Co-authored-by: Copilot App <223556219\+Copilot@users\.noreply\.github\.com>/,
  );
});
