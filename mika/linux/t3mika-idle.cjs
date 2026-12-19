// A completed run can still own provider tasks or live commands and monitors.
// A queued run survives a restart and counts only for its first hour.
const { DatabaseSync } = require("node:sqlite");
const d = new DatabaseSync(process.argv[2], { readOnly: true });
const ignored = (process.argv[3] ?? "").split(",").filter(Boolean);
const queuedSince = new Date(Date.now() - 3600 * 1000).toISOString();
// A missing projection or unreadable task must fail the probe, never report idle.
const row = d
  .prepare(
    `WITH busy AS (
      SELECT thread_id FROM orchestration_v2_projection_runs
      WHERE status IN ('preparing','starting','running','pending')
         OR (status = 'queued' AND requested_at >= ?)
      UNION
      SELECT thread_id FROM orchestration_v2_projection_provider_threads
      WHERE json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
      UNION
      SELECT item.thread_id FROM orchestration_v2_projection_turn_items item
      LEFT JOIN orchestration_v2_projection_runs run ON run.run_id = item.run_id
      WHERE item.status IN ('pending','running','waiting')
        AND item.type IN ('command_execution','dynamic_tool','subagent')
        AND run.status IS NOT 'rolled_back'
        AND (item.type != 'dynamic_tool' OR json_extract(item.payload_json, '$.input.persistent') IS NOT 1)
    ) SELECT count(*) n FROM busy${
      ignored.length === 0 ? "" : ` WHERE thread_id NOT IN (${ignored.map(() => "?").join(",")})`
    }`,
  )
  .get(queuedSince, ...ignored);
console.log(row.n);
