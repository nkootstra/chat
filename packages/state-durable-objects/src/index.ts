import type { Lock, StateAdapter } from "chat";

// =============================================================================
// Cloudflare type declarations (self-contained, no external types needed)
// =============================================================================

/**
 * Minimal Durable Object storage interface matching the Cloudflare Workers
 * runtime API. Consumers with `@cloudflare/workers-types` will have the full
 * type, which is a superset of this interface.
 */
export interface DurableObjectStorageLike {
  delete(key: string): Promise<boolean>;
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
}

/** Minimal Durable Object state matching the Workers runtime. */
export interface DurableObjectStateLike {
  readonly storage: DurableObjectStorageLike;
}

/** Anything that can make `fetch` calls (a DO stub or a Service Binding). */
export interface Fetchable {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

/** Minimal Durable Object namespace binding. */
export interface DurableObjectNamespaceLike {
  get(id: { toString(): string }): Fetchable;
  idFromName(name: string): { toString(): string };
}

// =============================================================================
// Internal types
// =============================================================================

interface CachedEntry<T = unknown> {
  expiresAt: number | null;
  value: T;
}

interface StoredLock {
  expiresAt: number;
  threadId: string;
  token: string;
}

type Action =
  | "acquire-lock"
  | "delete"
  | "extend-lock"
  | "get"
  | "is-subscribed"
  | "release-lock"
  | "set"
  | "subscribe"
  | "unsubscribe";

// =============================================================================
// Durable Object
// =============================================================================

/**
 * Durable Object class that provides persistent state storage for the
 * chat SDK.
 *
 * Re-export this class from your Worker and configure it in `wrangler.toml`:
 *
 * ```toml
 * [[durable_objects.bindings]]
 * name = "CHAT_STATE"
 * class_name = "ChatStateDurableObject"
 * ```
 *
 * If your project uses `cloudflare:workers`, you can extend the base
 * `DurableObject` class in a thin wrapper instead of using this class directly.
 */
export class ChatStateDurableObject {
  private readonly storage: DurableObjectStorageLike;

  constructor(ctx: DurableObjectStateLike, _env: unknown) {
    this.storage = ctx.storage;
  }

  /** Handle incoming fetch requests from the adapter. */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const action = url.pathname.slice(1) as Action;
    const body =
      request.method === "POST"
        ? ((await request.json()) as Record<string, unknown>)
        : {};

    switch (action) {
      case "acquire-lock": {
        const result = await this.acquireLock(
          body.threadId as string,
          body.ttlMs as number
        );
        return Response.json(result);
      }
      case "release-lock": {
        await this.releaseLock(body.token as string, body.threadId as string);
        return new Response(null, { status: 204 });
      }
      case "extend-lock": {
        const extended = await this.extendLock(
          body.token as string,
          body.threadId as string,
          body.ttlMs as number
        );
        return Response.json(extended);
      }
      case "subscribe": {
        await this.subscribe(body.threadId as string);
        return new Response(null, { status: 204 });
      }
      case "unsubscribe": {
        await this.unsubscribe(body.threadId as string);
        return new Response(null, { status: 204 });
      }
      case "is-subscribed": {
        const subscribed = await this.isSubscribed(body.threadId as string);
        return Response.json(subscribed);
      }
      case "get": {
        const value = await this.getValue(body.key as string);
        return Response.json(value);
      }
      case "set": {
        await this.setValue(
          body.key as string,
          body.value,
          body.ttlMs as number | undefined
        );
        return new Response(null, { status: 204 });
      }
      case "delete": {
        await this.deleteValue(body.key as string);
        return new Response(null, { status: 204 });
      }
      default:
        return new Response("Unknown action", { status: 404 });
    }
  }

  // ---------------------------------------------------------------------------
  // Locking
  // ---------------------------------------------------------------------------

  private async acquireLock(
    threadId: string,
    ttlMs: number
  ): Promise<Lock | null> {
    const key = `lock:${threadId}`;
    const existing = await this.storage.get<StoredLock>(key);

    if (existing && existing.expiresAt > Date.now()) {
      return null;
    }

    const token = generateToken();
    const expiresAt = Date.now() + ttlMs;
    const lock: StoredLock = { token, threadId, expiresAt };

    await this.storage.put(key, lock);
    return { token, threadId, expiresAt };
  }

  private async releaseLock(token: string, threadId: string): Promise<void> {
    const key = `lock:${threadId}`;
    const existing = await this.storage.get<StoredLock>(key);

    if (existing && existing.token === token) {
      await this.storage.delete(key);
    }
  }

  private async extendLock(
    token: string,
    threadId: string,
    ttlMs: number
  ): Promise<boolean> {
    const key = `lock:${threadId}`;
    const existing = await this.storage.get<StoredLock>(key);

    if (!existing || existing.token !== token) {
      return false;
    }

    if (existing.expiresAt <= Date.now()) {
      await this.storage.delete(key);
      return false;
    }

    existing.expiresAt = Date.now() + ttlMs;
    await this.storage.put(key, existing);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Subscriptions
  // ---------------------------------------------------------------------------

  private async subscribe(threadId: string): Promise<void> {
    await this.storage.put(`sub:${threadId}`, true);
  }

  private async unsubscribe(threadId: string): Promise<void> {
    await this.storage.delete(`sub:${threadId}`);
  }

  private async isSubscribed(threadId: string): Promise<boolean> {
    const value = await this.storage.get<boolean>(`sub:${threadId}`);
    return value === true;
  }

  // ---------------------------------------------------------------------------
  // Cache
  // ---------------------------------------------------------------------------

  private async getValue<T = unknown>(key: string): Promise<T | null> {
    const entry = await this.storage.get<CachedEntry<T>>(`cache:${key}`);

    if (!entry) {
      return null;
    }

    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      await this.storage.delete(`cache:${key}`);
      return null;
    }

    return entry.value;
  }

  private async setValue<T = unknown>(
    key: string,
    value: T,
    ttlMs?: number
  ): Promise<void> {
    const entry: CachedEntry<T> = {
      value,
      expiresAt: ttlMs ? Date.now() + ttlMs : null,
    };
    await this.storage.put(`cache:${key}`, entry);
  }

  private async deleteValue(key: string): Promise<void> {
    await this.storage.delete(`cache:${key}`);
  }
}

// =============================================================================
// State Adapter
// =============================================================================

const DO_BASE_URL = "http://chat-state";

/**
 * Cloudflare Durable Objects state adapter.
 *
 * Provides persistent subscriptions, distributed locking, and key-value
 * caching backed by a Durable Object instance. Communication with the DO
 * uses HTTP fetch, which works with any `DurableObjectStub`.
 *
 * @example
 * ```ts
 * import { ChatStateDurableObject, createDurableObjectState } from "@chat-adapter/state-durable-objects";
 *
 * // Re-export the DO class so Cloudflare can instantiate it
 * export { ChatStateDurableObject };
 *
 * export default {
 *   async fetch(request: Request, env: Env) {
 *     const state = createDurableObjectState({
 *       namespace: env.CHAT_STATE,
 *     });
 *     const chat = new Chat({
 *       userName: "mybot",
 *       adapters: { slack },
 *       state,
 *     });
 *   },
 * };
 * ```
 */
export class DurableObjectStateAdapter implements StateAdapter {
  private readonly stub: Fetchable;
  private connected = false;

  constructor(stub: Fetchable) {
    this.stub = stub;
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  async acquireLock(threadId: string, ttlMs: number): Promise<Lock | null> {
    this.ensureConnected();
    const res = await this.rpc("acquire-lock", { threadId, ttlMs });
    return (await res.json()) as Lock | null;
  }

  async releaseLock(lock: Lock): Promise<void> {
    this.ensureConnected();
    await this.rpc("release-lock", {
      token: lock.token,
      threadId: lock.threadId,
    });
  }

  async extendLock(lock: Lock, ttlMs: number): Promise<boolean> {
    this.ensureConnected();
    const res = await this.rpc("extend-lock", {
      token: lock.token,
      threadId: lock.threadId,
      ttlMs,
    });
    return (await res.json()) as boolean;
  }

  async subscribe(threadId: string): Promise<void> {
    this.ensureConnected();
    await this.rpc("subscribe", { threadId });
  }

  async unsubscribe(threadId: string): Promise<void> {
    this.ensureConnected();
    await this.rpc("unsubscribe", { threadId });
  }

  async isSubscribed(threadId: string): Promise<boolean> {
    this.ensureConnected();
    const res = await this.rpc("is-subscribed", { threadId });
    return (await res.json()) as boolean;
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    this.ensureConnected();
    const res = await this.rpc("get", { key });
    return (await res.json()) as T | null;
  }

  async set<T = unknown>(key: string, value: T, ttlMs?: number): Promise<void> {
    this.ensureConnected();
    await this.rpc("set", { key, value, ttlMs });
  }

  async delete(key: string): Promise<void> {
    this.ensureConnected();
    await this.rpc("delete", { key });
  }

  private rpc(
    action: Action,
    body: Record<string, unknown>
  ): Promise<Response> {
    return this.stub.fetch(`${DO_BASE_URL}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  private ensureConnected(): void {
    if (!this.connected) {
      throw new Error(
        "DurableObjectStateAdapter is not connected. Call connect() first."
      );
    }
  }
}

// =============================================================================
// Factory
// =============================================================================

export interface DurableObjectStateOptions {
  /** Name used to derive the DO instance ID (default: "chat-sdk") */
  name?: string;
  /** The Durable Object namespace binding from your Worker's env */
  namespace: DurableObjectNamespaceLike;
}

/**
 * Create a Durable Objects state adapter.
 *
 * @example
 * ```ts
 * const state = createDurableObjectState({
 *   namespace: env.CHAT_STATE,
 * });
 * ```
 */
export function createDurableObjectState(
  options: DurableObjectStateOptions
): DurableObjectStateAdapter {
  const name = options.name ?? "chat-sdk";
  const id = options.namespace.idFromName(name);
  const stub = options.namespace.get(id);
  return new DurableObjectStateAdapter(stub);
}

// =============================================================================
// Helpers
// =============================================================================

function generateToken(): string {
  return `do_${Date.now()}_${Math.random().toString(36).substring(2, 15)}`;
}
