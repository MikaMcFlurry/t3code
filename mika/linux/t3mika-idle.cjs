// Counts threads whose work a restart would cut off: active runs, runs queued within the hour,
// awaited background tasks (never monitors or unawaited commands), and open turn items of runs
// active or ended within 24 hours. Deleted threads never count; a delegated child counts through
// its own runs, not through its parent's subagent item.
const { DatabaseSync } = require("node:sqlite");
const d = new DatabaseSync(process.argv[2], { readOnly: true });
const ignored = (process.argv[3] ?? "").split(",").filter(Boolean);
const now = Number(process.env.T3MIKA_IDLE_NOW_MS ?? Date.now());
const queuedSince = new Date(now - 3600 * 1000).toISOString();
const endedSince = new Date(now - 24 * 3600 * 1000).toISOString();
const ACTIVE_RUN = `('preparing','starting','running','pending')`;
// A missing projection or unreadable task must fail the probe, never report idle.
const row = d
  .prepare(
    `WITH busy AS (
      SELECT thread_id FROM orchestration_v2_projection_runs
      WHERE status IN ${ACTIVE_RUN}
         OR (status = 'queued' AND requested_at >= ?)
      UNION
      SELECT pt.thread_id FROM orchestration_v2_projection_provider_threads pt,
        json_each(pt.payload_json, '$.pendingBackgroundTasks') task
      WHERE json_extract(task.value, '$.kind') != 'monitor'
        AND (json_extract(task.value, '$.awaited') IS 1
          OR json_extract(task.value, '$.kind') IN ('subagent','background_task'))
      UNION
      SELECT item.thread_id FROM orchestration_v2_projection_turn_items item
      JOIN orchestration_v2_projection_runs run ON run.run_id = item.run_id
      WHERE item.status IN ('pending','running','waiting')
        AND item.type IN ('command_execution','dynamic_tool','subagent')
        AND (run.status IN ${ACTIVE_RUN}
          OR (run.status != 'rolled_back' AND coalesce(run.completed_at, run.requested_at) >= ?))
        AND (item.type != 'command_execution' OR json_extract(item.payload_json, '$.monitor') IS NOT 1)
        AND (item.type != 'dynamic_tool' OR json_extract(item.payload_json, '$.input.persistent') IS NOT 1)
        AND (item.type != 'subagent' OR json_extract(item.payload_json, '$.childThreadId') IS NULL)
    ) SELECT count(*) n FROM busy
      JOIN orchestration_v2_projection_threads thread USING (thread_id)
      WHERE thread.deleted_at IS NULL${
        ignored.length === 0 ? "" : ` AND thread_id NOT IN (${ignored.map(() => "?").join(",")})`
      }`,
  )
  .get(queuedSince, endedSince, ...ignored);
console.log(row.n);
