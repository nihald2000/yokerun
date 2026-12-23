import type { EventBus, EventEnvelope, StateStore } from "../agent/deps.ts";

export class EventReplayGateway {
  constructor(
    private readonly stateStore: StateStore,
    private readonly eventBus: EventBus
  ) {}

  async subscribeWithReplay(
    filter: { tenantId: string; sessionId?: string; afterSeq?: number },
    onEvent: (envelope: EventEnvelope) => void
  ): Promise<() => void> {
    let lastSeq = filter.afterSeq ?? 0;
    let replaying = true;
    const buffered: EventEnvelope[] = [];

    const deliver = (env: EventEnvelope) => {
      if (env.seq <= lastSeq) return;
      lastSeq = env.seq;
      onEvent(env);
    };

    // Another node's event 6 can arrive before its event 5. Delivering 6 first would make 5 look old and drop it, so
    // when the bus is distributed each live event waits behind a store read of anything below it. The read is
    // best effort: an event that has not committed yet cannot be found, so it is only as safe as the store's commits.
    const distributed = this.eventBus.distributed === true;
    let ordered: Promise<void> = Promise.resolve();
    const live = (env: EventEnvelope) => {
      if (!distributed) return deliver(env);
      ordered = ordered
        .then(async () => {
          if (env.seq > lastSeq + 1) {
            const missing = await this.stateStore.listEventsAfter(filter.tenantId, lastSeq, filter.sessionId);
            for (const earlier of missing) if (earlier.seq < env.seq) deliver(earlier);
          }
          deliver(env);
        })
        .catch(() => deliver(env));
    };

    const unsub = this.eventBus.subscribe(
      { tenantId: filter.tenantId, sessionId: filter.sessionId },
      (env) => {
        if (replaying) buffered.push(env);
        else live(env);
      }
    );

    const history = await this.stateStore.listEventsAfter(
      filter.tenantId,
      lastSeq,
      filter.sessionId
    );
    for (const env of history) deliver(env);
    replaying = false;
    for (const env of buffered) live(env);

    return unsub;
  }
}
