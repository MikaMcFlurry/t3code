const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

test("restart waits for old runs and background work after completion", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "idle-"));
  const file = join(dir, "test.sqlite");
  const db = new DatabaseSync(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true });
  });
  const count = (ignore = "") =>
    Number(execFileSync(process.execPath, [join(__dirname, "t3mika-idle.cjs"), file, ignore]));
  db.exec(`
    CREATE TABLE orchestration_v2_projection_runs(run_id, thread_id, status, requested_at);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id, payload_json);
    CREATE TABLE orchestration_v2_projection_turn_items(thread_id, run_id, type, status, payload_json);
    INSERT INTO orchestration_v2_projection_runs VALUES ('r','t','running','2020-01-01');
  `);
  assert.equal(count(), 1);
  db.exec("UPDATE orchestration_v2_projection_runs SET status='completed'");
  assert.equal(count(), 0);
  db.exec(`INSERT INTO orchestration_v2_projection_provider_threads VALUES
    ('t','{"pendingBackgroundTasks":[{"kind":"background_task","taskId":"b"}]}')`);
  assert.equal(count(), 1);
  assert.equal(count("t"), 0);
  db.exec(`DELETE FROM orchestration_v2_projection_provider_threads;
    INSERT INTO orchestration_v2_projection_turn_items VALUES
    ('t','r','command_execution','running','{"monitor":true}')`);
  assert.equal(count(), 1);
  db.exec("UPDATE orchestration_v2_projection_turn_items SET status='completed'");
  assert.equal(count(), 0);
  db.exec(`INSERT INTO orchestration_v2_projection_turn_items VALUES
    ('t','r','dynamic_tool','running','{"input":{"persistent":true}}')`);
  assert.equal(count(), 0);
});
