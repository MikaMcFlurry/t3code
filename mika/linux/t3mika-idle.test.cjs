const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const NOW = Date.parse("2026-12-19T12:00:00Z");
const hoursAgo = (hours) => new Date(NOW - hours * 3600 * 1000).toISOString();

const setup = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "idle-"));
  const file = join(dir, "test.sqlite");
  const db = new DatabaseSync(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true });
  });
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads(thread_id, deleted_at);
    CREATE TABLE orchestration_v2_projection_runs(run_id, thread_id, status, requested_at, completed_at);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id, payload_json);
    CREATE TABLE orchestration_v2_projection_turn_items(thread_id, run_id, type, status, payload_json);
    INSERT INTO orchestration_v2_projection_threads VALUES ('t', NULL), ('child', NULL);
  `);
  const count = (ignore = "") =>
    Number(
      execFileSync(process.execPath, [join(__dirname, "t3mika-idle.cjs"), file, ignore], {
        env: { ...process.env, T3MIKA_IDLE_NOW_MS: String(NOW) },
      }),
    );
  return { db, count };
};

test("restart waits for active runs and awaited background work", (t) => {
  const { db, count } = setup(t);
  db.exec(
    `INSERT INTO orchestration_v2_projection_runs VALUES ('r','t','running','${hoursAgo(1)}',NULL)`,
  );
  assert.equal(count(), 1);
  db.exec(
    `UPDATE orchestration_v2_projection_runs SET status='completed', completed_at='${hoursAgo(0.5)}'`,
  );
  assert.equal(count(), 0);

  db.exec(`INSERT INTO orchestration_v2_projection_provider_threads VALUES
    ('t','{"pendingBackgroundTasks":[{"kind":"background_task","taskId":"b"}]}')`);
  assert.equal(count(), 1);
  assert.equal(count("t"), 0);
  db.exec(`UPDATE orchestration_v2_projection_provider_threads SET payload_json=
    '{"pendingBackgroundTasks":[{"kind":"command","taskId":"dev"},{"kind":"monitor","taskId":"m"}]}'`);
  assert.equal(count(), 0, "dev servers and monitors nobody awaits never hold an update");
  db.exec(`UPDATE orchestration_v2_projection_provider_threads SET payload_json=
    '{"pendingBackgroundTasks":[{"kind":"monitor","taskId":"m","awaited":true}]}'`);
  assert.equal(count(), 0, "a monitor never holds an update");
  db.exec(`UPDATE orchestration_v2_projection_provider_threads SET payload_json=
    '{"pendingBackgroundTasks":[{"kind":"command","taskId":"c","awaited":true}]}'`);
  assert.equal(count(), 1, "a command the agent waits on holds the update");
  db.exec("DELETE FROM orchestration_v2_projection_provider_threads");

  db.exec(`INSERT INTO orchestration_v2_projection_turn_items VALUES
    ('t','r','command_execution','running','{"monitor":true}')`);
  assert.equal(count(), 0, "a monitor item never holds an update");
  db.exec(`INSERT INTO orchestration_v2_projection_turn_items VALUES
    ('t','r','command_execution','running','{}')`);
  assert.equal(count(), 1);
  db.exec("UPDATE orchestration_v2_projection_turn_items SET status='completed'");
  assert.equal(count(), 0);
  db.exec(`INSERT INTO orchestration_v2_projection_turn_items VALUES
    ('t','r','dynamic_tool','running','{"input":{"persistent":true}}')`);
  assert.equal(count(), 0);
});

test("open items of runs that ended over a day ago no longer hold an update", (t) => {
  const { db, count } = setup(t);
  db.exec(`
    INSERT INTO orchestration_v2_projection_runs VALUES
      ('old-int','t','interrupted','${hoursAgo(50)}','${hoursAgo(49)}'),
      ('old-fail','t','failed','${hoursAgo(30)}','${hoursAgo(26)}'),
      ('old-cancel','t','cancelled','${hoursAgo(80)}',NULL);
    INSERT INTO orchestration_v2_projection_turn_items VALUES
      ('t','old-int','command_execution','running','{}'),
      ('t','old-fail','dynamic_tool','pending','{}'),
      ('t','old-cancel','subagent','waiting','{}');
  `);
  assert.equal(count(), 0);
  db.exec(`INSERT INTO orchestration_v2_projection_runs VALUES
    ('recent','t','interrupted','${hoursAgo(3)}','${hoursAgo(2)}')`);
  db.exec(`INSERT INTO orchestration_v2_projection_turn_items VALUES
    ('t','recent','command_execution','running','{}')`);
  assert.equal(count(), 1, "a run that ended within a day may still own live work");
});

test("a delegated child counts through its own runs, not the parent's item", (t) => {
  const { db, count } = setup(t);
  db.exec(`
    INSERT INTO orchestration_v2_projection_runs VALUES
      ('r','t','completed','${hoursAgo(2)}','${hoursAgo(1)}'),
      ('cr','child','interrupted','${hoursAgo(2)}','${hoursAgo(1)}');
    INSERT INTO orchestration_v2_projection_turn_items VALUES
      ('t','r','subagent','running','{"childThreadId":"child"}');
  `);
  assert.equal(count(), 0);
  db.exec("UPDATE orchestration_v2_projection_runs SET status='running' WHERE run_id='cr'");
  assert.equal(count(), 1);
});

test("deleted threads never hold an update", (t) => {
  const { db, count } = setup(t);
  db.exec(`
    INSERT INTO orchestration_v2_projection_runs VALUES ('r','t','running','${hoursAgo(1)}',NULL);
    INSERT INTO orchestration_v2_projection_provider_threads VALUES
      ('t','{"pendingBackgroundTasks":[{"kind":"subagent","taskId":"s"}]}');
    INSERT INTO orchestration_v2_projection_turn_items VALUES ('t','r','command_execution','running','{}');
  `);
  assert.equal(count(), 1);
  db.exec(
    `UPDATE orchestration_v2_projection_threads SET deleted_at='${hoursAgo(0.1)}' WHERE thread_id='t'`,
  );
  assert.equal(count(), 0);
});
