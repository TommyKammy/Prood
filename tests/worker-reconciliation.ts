import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { createWorkerService, KyselyBackedDatabaseClient } from "@prood/persistence-common";

// A slow generation can produce more than one page of heartbeat events.
export async function readPilotAudit(
  service: ReturnType<typeof createWorkerService>,
  actor: Parameters<typeof service.audit>[0],
) {
  let page = await service.audit(actor);
  const items = [...page.items];
  while (page.nextCursor) {
    page = await service.audit({ ...actor, cursor: page.nextCursor });
    items.push(...page.items);
  }
  return items;
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

// Only for an isolated fixture with one duty. Never retain bearer tokens or draft text.
export function observeSubmissions(send: (path: string, init: RequestInit) => Response | Promise<Response>) {
  const attempts: {
    assignmentId: string;
    claimId: string;
    version: number;
    keyDigest: string;
    summaryDigest: string;
    runId: string;
    trace: string;
  }[] = [];
  const request = async (path: string, init: RequestInit) => {
    const response = await send(path, init);
    if (path.endsWith("/result") && response.ok) {
      const headers = new Headers(init.headers);
      const { assignmentId, claimId, baseVersion, summary } = JSON.parse(String(init.body));
      attempts.push({
        assignmentId,
        claimId,
        version: baseVersion,
        keyDigest: digest(headers.get("idempotency-key")!),
        summaryDigest: digest(summary),
        runId: headers.get("x-worker-run-id")!,
        trace: headers.get("traceparent")!,
      });
    }
    return response;
  };
  async function verify(
    db: KyselyBackedDatabaseClient,
    scope: { workspaceId: string; workerId: string; dutyId: string; projectId: string },
    expected: { assignmentId: string; taskId: string; attempts: number }[],
  ) {
    const sql = db.kysely;
    const rows = await sql.selectFrom("worker_audit").selectAll().execute();
    const results = await sql.selectFrom("worker_results").selectAll().execute();
    const receipts = await sql
      .selectFrom("worker_operations")
      .selectAll()
      .where("operation", "=", "result")
      .execute();
    const successful = rows.filter(
      (r) => r.operation === "result" && JSON.parse(r.details_json).outcome === "succeeded",
    );
    assert.equal(
      attempts.length,
      expected.reduce((n, item) => n + item.attempts, 0),
    );
    assert.equal(successful.length, attempts.length);
    assert.equal(new Set(expected.map((e) => e.assignmentId)).size, expected.length);
    assert.equal(results.length, expected.length);
    assert.equal(receipts.length, expected.length);
    assert.equal(new Set(attempts.map((a) => a.trace)).size, attempts.length);
    assert.equal(new Set(attempts.map((a) => a.runId)).size, expected.length);
    for (const { assignmentId, taskId, attempts: count } of expected) {
      const assignment = await sql
        .selectFrom("worker_assignments")
        .selectAll()
        .where("id", "=", assignmentId)
        .executeTakeFirstOrThrow();
      assert.equal(assignment.task_id, taskId);
      assert.equal(assignment.project_id, scope.projectId);
      assert.equal(assignment.duty_id, scope.dutyId);
      const result = results.find((r) => r.assignment_id === assignmentId);
      const receipt = receipts.find((r) => r.assignment_id === assignmentId);
      assert.ok(result && receipt);
      assert.equal(receipt.state, "review");
      assert.equal(receipt.duty_id, scope.dutyId);
      assert.equal(assignment.input_hash, result.input_hash);
      assert.equal(assignment.base_version, result.base_version);
      assert.equal(receipt.input_hash, result.input_hash);
      assert.equal(receipt.task_version, result.base_version);
      assert.equal(receipt.claim_id, result.claim_id);
      const submitted = attempts.filter((a) => a.assignmentId === assignmentId);
      assert.equal(submitted.length, count);
      assert.equal(new Set(submitted.map((a) => a.runId)).size, 1);
      for (const a of submitted) {
        assert.ok(a.summaryDigest === digest(result.summary), "stored draft differs from submission");
        assert.equal(a.claimId, result.claim_id);
        assert.equal(a.version, result.base_version);
        assert.equal(a.keyDigest, receipt.key_digest);
        const row = successful.find((r) => r.traceparent === a.trace);
        assert.ok(row && a.trace && a.runId, "missing submission trace");
        assert.equal(row.attempts, 1);
        assert.equal(row.run_id, a.runId);
        assert.equal(row.worker_id, scope.workerId);
        assert.equal(row.workspace_id, scope.workspaceId);
        assert.equal(row.duty_id, scope.dutyId);
        const details = JSON.parse(row.details_json);
        assert.equal(details.actor, "ai_worker");
        assert.equal(details.taskId, taskId);
        assert.equal(details.projectId, scope.projectId);
      }
      assert.ok(
        !rows.some((row) => row.details_json.includes(JSON.stringify(result.summary).slice(1, -1))),
        "draft in audit",
      );
    }
    assert.ok(!rows.some((row) => /pw[ct]_[a-f0-9]{64}/.test(row.details_json)), "credential in audit");
  }
  return { request, verify };
}
