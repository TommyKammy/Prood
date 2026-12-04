import assert from 'node:assert/strict';
import type { ConformanceHost, Delivery, Scene } from './contract.js';
import { approvedRequest, pendingRequest, type ConformanceCase } from './kit.js';

const delivery = (c: Omit<ConformanceCase, 'contract'>): ConformanceCase => ({
  ...c,
  contract: 'workflow-delivery',
  needs: ['workflowDelivery', ...(c.needs ?? [])],
});

const LEASE_MS = 30_000;

/** Days between two `YYYY-MM-DD` dates: the same in every time zone. */
const days = (from: string, to: string) => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86_400_000);

/** The `YYYY-MM-DD` date a number of days after another. */
const shift = (date: string, by: number) => new Date(Date.parse(date + 'T00:00:00Z') + by * 86_400_000).toISOString().slice(0, 10);

/** Claims and confirms every delivery that is due, returning them in claim order. */
async function drain(host: ConformanceHost, scene: Scene): Promise<Delivery[]> {
  const queue = host.workflowDelivery!;
  const claimed: Delivery[] = [];
  for (let index = 0; index < 100; index++) {
    const token = `drain-${index}`;
    const next = await queue.claim({ tenantId: scene.tenantId, leaseToken: token, leaseMs: LEASE_MS });
    if (!next) return claimed;
    claimed.push(next);
    assert.equal(await queue.confirm({ tenantId: scene.tenantId, deliveryId: next.deliveryId, leaseToken: token, receipt: 'r-' + index }), true);
  }
  throw new Error('The queue did not run dry');
}

/** Workflow delivery (I1a plan D-I1): business requests and decisions reach Draflow through the host's queue. */
export const deliveryCases: readonly ConformanceCase[] = [
  delivery({
    id: 'delivery.request',
    covers: ['D-I1', 'X-04'],
    title: 'a business request queues one delivery with its subject, version and delayDays, in the same commit',
    async run(host) {
      const scene = await host.setup();
      const before = await host.record(scene.tenantId);
      // Relative to the host's own subject, so any starting date gives one later and one earlier request.
      const laterValue = shift(before.subject, 10);
      const earlierValue = shift(before.subject, -16);
      const later = await host.openOperation({ tenantId: scene.tenantId, actor: scene.requester, value: laterValue });
      const earlier = await host.openOperation({ tenantId: scene.tenantId, actor: scene.requester, value: earlierValue });
      const [first, second, ...rest] = await drain(host, scene);
      assert.deepEqual(rest, []);
      for (const [claimed, operationId, requested] of [
        [first, later.operationId, laterValue],
        [second, earlier.operationId, earlierValue],
      ] as const) {
        assert.equal(claimed?.eventType, 'operation.requested');
        assert.equal(claimed.attempt, 1);
        assert.ok(typeof claimed.eventId === 'string' && claimed.eventId.length > 0);
        assert.deepEqual(claimed.payload, {
          tenantId: scene.tenantId,
          operationId,
          resourceType: before.resourceType,
          resourceId: before.resourceId,
          previousSubject: before.subject,
          requestedSubject: requested,
          subjectContentVersion: before.subjectContentVersion,
          delayDays: days(before.subject, requested),
        });
      }
      const delay = (entry: Delivery | undefined) => (entry?.eventType === 'operation.requested' ? entry.payload.delayDays : NaN);
      assert.ok(delay(first) > 0 && delay(second) < 0, 'an earlier date counts down');
      assert.notEqual(first!.eventId, second!.eventId);
    },
  }),
  delivery({
    id: 'delivery.request-faults',
    covers: ['D-I1', 'X-04'],
    needs: ['faults'],
    title: 'a request that stops before commit queues nothing; one whose response is lost is queued once',
    async run(host) {
      const scene = await host.setup();
      host.faults!.arm('beforeCommit');
      await assert.rejects(host.openOperation({ tenantId: scene.tenantId, actor: scene.requester, value: '2027-02-20' }));
      assert.deepEqual(await drain(host, scene), []);
      host.faults!.arm('afterCommit');
      await assert.rejects(host.openOperation({ tenantId: scene.tenantId, actor: scene.requester, value: '2027-02-21' }));
      const queued = await drain(host, scene);
      assert.equal(queued.length, 1);
      assert.equal(queued[0]!.eventType, 'operation.requested');
    },
  }),
  delivery({
    id: 'delivery.decision',
    covers: ['D-I1', 'H-A13'],
    title: 'every decision queues one delivery carrying the decision event, with its event ID, after the request',
    async run(host) {
      const approved = await approvedRequest(host);
      const { scene } = approved;
      const canceled = await host.openOperation({ tenantId: scene.tenantId, actor: scene.requester, value: '2027-03-01' });
      const pending = await host.approvals(scene.tenantId).create(
        { ...approved.request, operationId: canceled.operationId },
        'delivery-cancel-' + canceled.operationId,
        new AbortController().signal,
      );
      assert.equal(pending.status, 'created');
      const requestId = (pending as { requestId: string }).requestId;
      assert.equal((await host.cancelTask({ tenantId: scene.tenantId, actor: scene.requester, requestId })).status, 'canceled');

      const queued = await drain(host, scene);
      assert.deepEqual(
        queued.map((entry) => entry.eventType),
        ['operation.requested', 'approval.decision.committed', 'operation.requested', 'approval.decision.committed'],
      );
      const decisions = await host.decisionEvents(scene.tenantId);
      assert.deepEqual(
        queued.filter((entry) => entry.eventType === 'approval.decision.committed').map((entry) => [entry.eventId, entry.payload]),
        decisions.map((event) => [event.eventId, event]),
      );
    },
  }),
  delivery({
    id: 'delivery.lease',
    covers: ['D-I1', 'X-05'],
    title: 'a lease hides a delivery until it runs out; then the same event comes again and only the latest lease confirms',
    async run(host) {
      const { scene } = await pendingRequest(host);
      const queue = host.workflowDelivery!;
      const tenantId = scene.tenantId;
      const first = await queue.claim({ tenantId, leaseToken: 'a', leaseMs: LEASE_MS });
      assert.ok(first);
      assert.equal(await queue.claim({ tenantId, leaseToken: 'b', leaseMs: LEASE_MS }), undefined, 'leased');

      await host.clock.advance(LEASE_MS);
      const again = await queue.claim({ tenantId, leaseToken: 'b', leaseMs: LEASE_MS });
      assert.ok(again);
      assert.equal(again.deliveryId, first.deliveryId);
      assert.equal(again.eventId, first.eventId);
      assert.equal(again.attempt, 2);
      assert.deepEqual(again.payload, first.payload);

      assert.equal(await queue.confirm({ tenantId, deliveryId: first.deliveryId, leaseToken: 'a', receipt: 'run-a' }), false);
      assert.equal(await queue.confirm({ tenantId, deliveryId: first.deliveryId, leaseToken: 'b', receipt: 'run-b' }), true);
      assert.equal(await queue.confirm({ tenantId, deliveryId: first.deliveryId, leaseToken: 'b', receipt: 'run-b' }), true, 'a resend');
      assert.equal(await queue.confirm({ tenantId, deliveryId: first.deliveryId, leaseToken: 'b', receipt: 'run-c' }), false);
      await host.clock.advance(LEASE_MS);
      assert.equal(await queue.claim({ tenantId, leaseToken: 'c', leaseMs: LEASE_MS }), undefined, 'a confirmed delivery is done');
    },
  }),
  delivery({
    id: 'delivery.late-confirm',
    covers: ['D-I1'],
    title: 'a lease that ran out still confirms while nobody else has claimed the delivery',
    async run(host) {
      const { scene } = await pendingRequest(host);
      const queue = host.workflowDelivery!;
      const claimed = await queue.claim({ tenantId: scene.tenantId, leaseToken: 'slow', leaseMs: LEASE_MS });
      assert.ok(claimed);
      await host.clock.advance(2 * LEASE_MS);
      assert.equal(await queue.confirm({ tenantId: scene.tenantId, deliveryId: claimed.deliveryId, leaseToken: 'slow', receipt: 'run' }), true);
      assert.equal(await queue.claim({ tenantId: scene.tenantId, leaseToken: 'next', leaseMs: LEASE_MS }), undefined);
    },
  }),
  delivery({
    id: 'delivery.scope',
    covers: ['D-I1', 'X-02'],
    title: 'a tenant sees only its own deliveries, and edits and final commands queue none',
    async run(host) {
      const { scene, operationId } = await approvedRequest(host);
      assert.equal(
        await host.workflowDelivery!.claim({ tenantId: scene.foreign.tenantId, leaseToken: 'foreign', leaseMs: LEASE_MS }),
        undefined,
      );
      assert.equal((await drain(host, scene)).length, 2);
      const { recordVersion } = await host.record(scene.tenantId);
      await host.edit({ tenantId: scene.tenantId, actor: scene.requester, field: 'note', value: 'n', expectedRecordVersion: recordVersion });
      const applied = await host.execute({
        tenantId: scene.tenantId,
        actor: scene.requester,
        commandId: 'delivery-scope-apply',
        operationId,
        expectedRecordVersion: recordVersion + 1,
      });
      assert.equal(applied.status, 'committed');
      assert.deepEqual(await drain(host, scene), []);
    },
  }),
];
