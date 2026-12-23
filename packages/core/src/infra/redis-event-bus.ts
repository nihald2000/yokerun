import crypto from "node:crypto";
import { createRequire } from "node:module";
import type { EventBus, EventEnvelope } from "../agent/deps.ts";
import { InProcessEventBus } from "./state-store.ts";

/** The part of an ioredis connection the bus uses. */
export interface RedisPubSubClient {
  publish(channel: string, message: string): Promise<unknown>;
  subscribe(channel: string): Promise<unknown>;
  on(event: "message", listener: (channel: string, message: string) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  quit(): Promise<unknown>;
}

export interface RedisEventBusOptions {
  redisUrl?: string;
  channel?: string;
  createClient?: (url: string) => RedisPubSubClient;
  onError?: (error: Error) => void;
}

function createIoRedis(url: string): RedisPubSubClient {
  // Loaded on demand so local deployments never load the Redis client.
  const { Redis } = createRequire(import.meta.url)("ioredis") as typeof import("ioredis");
  return new Redis(url);
}

/**
 * Cross-process live event fan-out over Redis pub/sub.
 *
 * Pub/sub is best effort: it is only the live path. The durable record is the StateStore, and a
 * reconnecting client must replay from it (see EventReplayGateway). Events for one session must be
 * published in seq order by their writer, because consumers drop anything at or below their cursor.
 */
export class RedisEventBus implements EventBus {
  readonly distributed = true;
  private readonly local = new InProcessEventBus();
  private readonly origin = crypto.randomUUID();
  private readonly channel: string;
  private readonly publisher: RedisPubSubClient;
  private readonly subscriber: RedisPubSubClient;
  private readonly subscribed: Promise<void>;
  private readonly onError: (error: Error) => void;

  constructor(opts: RedisEventBusOptions = {}) {
    const url = opts.redisUrl ?? process.env.REDIS_URL;
    if (!url) {
      throw new Error("RedisEventBus requires REDIS_URL to be configured (fail closed)");
    }
    this.channel = opts.channel ?? "yokerun:events";
    this.onError = opts.onError ?? ((error) => console.warn(`Redis event bus: ${error.message}`));
    const create = opts.createClient ?? createIoRedis;
    this.publisher = create(url);
    this.subscriber = create(url); // A subscribed connection cannot issue other commands.
    this.publisher.on("error", this.onError);
    this.subscriber.on("error", this.onError);
    this.subscriber.on("message", (channel, message) => this.receive(channel, message));
    this.subscribed = this.subscriber.subscribe(this.channel).then(() => undefined);
    this.subscribed.catch(this.onError);
  }

  /** Resolves once this instance receives events published by others. */
  ready(): Promise<void> {
    return this.subscribed;
  }

  publish(envelope: EventEnvelope): void {
    this.local.publish(envelope);
    this.publisher
      .publish(this.channel, JSON.stringify({ origin: this.origin, envelope }))
      .catch(this.onError);
  }

  subscribe(
    filter: { tenantId?: string; sessionId?: string },
    listener: (envelope: EventEnvelope) => void
  ): () => void {
    return this.local.subscribe(filter, listener);
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.publisher.quit(), this.subscriber.quit()]);
  }

  private receive(channel: string, message: string): void {
    if (channel !== this.channel) return;
    try {
      const { origin, envelope } = JSON.parse(message) as { origin: string; envelope: EventEnvelope };
      // Local subscribers already got our own events synchronously in publish().
      if (origin !== this.origin && envelope?.tenantId) this.local.publish(envelope);
    } catch (error) {
      this.onError(error as Error);
    }
  }
}
