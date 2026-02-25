import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChatStateDurableObject,
  createDurableObjectState,
  DurableObjectStateAdapter,
  type DurableObjectStateLike,
  type DurableObjectStorageLike,
} from "./index";

// =============================================================================
// Mock Durable Object Storage
// =============================================================================

function createMockStorage(): DurableObjectStorageLike {
  const store = new Map<string, unknown>();

  return {
    get: vi.fn(async (key: string) => store.get(key)),
    put: vi.fn(async (key: string, value: unknown) => {
      store.set(key, value);
    }),
    delete: vi.fn(async (key: string) => store.delete(key)),
  };
}

function createMockCtx(): DurableObjectStateLike {
  return { storage: createMockStorage() };
}

function createDO(): ChatStateDurableObject {
  return new ChatStateDurableObject(createMockCtx(), {});
}

/** Create a Fetchable stub that delegates to a real DO instance. */
function createStubFromDO(durableObject: ChatStateDurableObject) {
  return {
    fetch: (input: string | Request, init?: RequestInit) =>
      durableObject.fetch(new Request(input, init)),
  };
}

// =============================================================================
// ChatStateDurableObject Tests (via fetch)
// =============================================================================

describe("ChatStateDurableObject", () => {
  let durableObject: ChatStateDurableObject;

  beforeEach(() => {
    durableObject = createDO();
  });

  describe("subscriptions", () => {
    it("should subscribe to a thread", async () => {
      await durableObject.fetch(
        new Request("http://do/subscribe", {
          method: "POST",
          body: JSON.stringify({ threadId: "slack:C123:1234.5678" }),
        })
      );
      const res = await durableObject.fetch(
        new Request("http://do/is-subscribed", {
          method: "POST",
          body: JSON.stringify({ threadId: "slack:C123:1234.5678" }),
        })
      );
      expect(await res.json()).toBe(true);
    });

    it("should return false for unsubscribed thread", async () => {
      const res = await durableObject.fetch(
        new Request("http://do/is-subscribed", {
          method: "POST",
          body: JSON.stringify({ threadId: "slack:C123:1234.5678" }),
        })
      );
      expect(await res.json()).toBe(false);
    });

    it("should unsubscribe from a thread", async () => {
      await durableObject.fetch(
        new Request("http://do/subscribe", {
          method: "POST",
          body: JSON.stringify({ threadId: "slack:C123:1234.5678" }),
        })
      );
      await durableObject.fetch(
        new Request("http://do/unsubscribe", {
          method: "POST",
          body: JSON.stringify({ threadId: "slack:C123:1234.5678" }),
        })
      );
      const res = await durableObject.fetch(
        new Request("http://do/is-subscribed", {
          method: "POST",
          body: JSON.stringify({ threadId: "slack:C123:1234.5678" }),
        })
      );
      expect(await res.json()).toBe(false);
    });
  });

  describe("locking", () => {
    it("should acquire a lock", async () => {
      const res = await durableObject.fetch(
        new Request("http://do/acquire-lock", {
          method: "POST",
          body: JSON.stringify({ threadId: "thread1", ttlMs: 5000 }),
        })
      );
      const lock = await res.json();
      expect(lock).not.toBeNull();
      expect(lock.threadId).toBe("thread1");
      expect(lock.token).toBeTruthy();
    });

    it("should prevent double-locking", async () => {
      const res1 = await durableObject.fetch(
        new Request("http://do/acquire-lock", {
          method: "POST",
          body: JSON.stringify({ threadId: "thread1", ttlMs: 5000 }),
        })
      );
      const lock1 = await res1.json();

      const res2 = await durableObject.fetch(
        new Request("http://do/acquire-lock", {
          method: "POST",
          body: JSON.stringify({ threadId: "thread1", ttlMs: 5000 }),
        })
      );
      const lock2 = await res2.json();

      expect(lock1).not.toBeNull();
      expect(lock2).toBeNull();
    });

    it("should release a lock", async () => {
      const res = await durableObject.fetch(
        new Request("http://do/acquire-lock", {
          method: "POST",
          body: JSON.stringify({ threadId: "thread1", ttlMs: 5000 }),
        })
      );
      const lock = await res.json();

      await durableObject.fetch(
        new Request("http://do/release-lock", {
          method: "POST",
          body: JSON.stringify({ token: lock.token, threadId: "thread1" }),
        })
      );

      const res2 = await durableObject.fetch(
        new Request("http://do/acquire-lock", {
          method: "POST",
          body: JSON.stringify({ threadId: "thread1", ttlMs: 5000 }),
        })
      );
      const lock2 = await res2.json();
      expect(lock2).not.toBeNull();
    });

    it("should not release a lock with wrong token", async () => {
      await durableObject.fetch(
        new Request("http://do/acquire-lock", {
          method: "POST",
          body: JSON.stringify({ threadId: "thread1", ttlMs: 5000 }),
        })
      );

      await durableObject.fetch(
        new Request("http://do/release-lock", {
          method: "POST",
          body: JSON.stringify({ token: "fake-token", threadId: "thread1" }),
        })
      );

      const res = await durableObject.fetch(
        new Request("http://do/acquire-lock", {
          method: "POST",
          body: JSON.stringify({ threadId: "thread1", ttlMs: 5000 }),
        })
      );
      expect(await res.json()).toBeNull();
    });

    it("should allow re-locking after expiry", async () => {
      const res1 = await durableObject.fetch(
        new Request("http://do/acquire-lock", {
          method: "POST",
          body: JSON.stringify({ threadId: "thread1", ttlMs: 10 }),
        })
      );
      const lock1 = await res1.json();

      await new Promise((resolve) => setTimeout(resolve, 20));

      const res2 = await durableObject.fetch(
        new Request("http://do/acquire-lock", {
          method: "POST",
          body: JSON.stringify({ threadId: "thread1", ttlMs: 5000 }),
        })
      );
      const lock2 = await res2.json();
      expect(lock2).not.toBeNull();
      expect(lock2.token).not.toBe(lock1.token);
    });

    it("should extend a lock", async () => {
      const res = await durableObject.fetch(
        new Request("http://do/acquire-lock", {
          method: "POST",
          body: JSON.stringify({ threadId: "thread1", ttlMs: 100 }),
        })
      );
      const lock = await res.json();

      const extRes = await durableObject.fetch(
        new Request("http://do/extend-lock", {
          method: "POST",
          body: JSON.stringify({
            token: lock.token,
            threadId: "thread1",
            ttlMs: 5000,
          }),
        })
      );
      expect(await extRes.json()).toBe(true);

      // Should still be locked
      const res2 = await durableObject.fetch(
        new Request("http://do/acquire-lock", {
          method: "POST",
          body: JSON.stringify({ threadId: "thread1", ttlMs: 5000 }),
        })
      );
      expect(await res2.json()).toBeNull();
    });

    it("should not extend an expired lock", async () => {
      const res = await durableObject.fetch(
        new Request("http://do/acquire-lock", {
          method: "POST",
          body: JSON.stringify({ threadId: "thread1", ttlMs: 10 }),
        })
      );
      const lock = await res.json();

      await new Promise((resolve) => setTimeout(resolve, 20));

      const extRes = await durableObject.fetch(
        new Request("http://do/extend-lock", {
          method: "POST",
          body: JSON.stringify({
            token: lock.token,
            threadId: "thread1",
            ttlMs: 5000,
          }),
        })
      );
      expect(await extRes.json()).toBe(false);
    });
  });

  describe("cache", () => {
    it("should set and get a value", async () => {
      await durableObject.fetch(
        new Request("http://do/set", {
          method: "POST",
          body: JSON.stringify({ key: "key1", value: { hello: "world" } }),
        })
      );
      const res = await durableObject.fetch(
        new Request("http://do/get", {
          method: "POST",
          body: JSON.stringify({ key: "key1" }),
        })
      );
      expect(await res.json()).toEqual({ hello: "world" });
    });

    it("should return null for missing key", async () => {
      const res = await durableObject.fetch(
        new Request("http://do/get", {
          method: "POST",
          body: JSON.stringify({ key: "missing" }),
        })
      );
      expect(await res.json()).toBeNull();
    });

    it("should delete a value", async () => {
      await durableObject.fetch(
        new Request("http://do/set", {
          method: "POST",
          body: JSON.stringify({ key: "key1", value: "value1" }),
        })
      );
      await durableObject.fetch(
        new Request("http://do/delete", {
          method: "POST",
          body: JSON.stringify({ key: "key1" }),
        })
      );
      const res = await durableObject.fetch(
        new Request("http://do/get", {
          method: "POST",
          body: JSON.stringify({ key: "key1" }),
        })
      );
      expect(await res.json()).toBeNull();
    });

    it("should return null for expired value", async () => {
      await durableObject.fetch(
        new Request("http://do/set", {
          method: "POST",
          body: JSON.stringify({ key: "key1", value: "value1", ttlMs: 10 }),
        })
      );

      await new Promise((resolve) => setTimeout(resolve, 20));

      const res = await durableObject.fetch(
        new Request("http://do/get", {
          method: "POST",
          body: JSON.stringify({ key: "key1" }),
        })
      );
      expect(await res.json()).toBeNull();
    });

    it("should return value when TTL has not expired", async () => {
      await durableObject.fetch(
        new Request("http://do/set", {
          method: "POST",
          body: JSON.stringify({ key: "key1", value: "value1", ttlMs: 5000 }),
        })
      );
      const res = await durableObject.fetch(
        new Request("http://do/get", {
          method: "POST",
          body: JSON.stringify({ key: "key1" }),
        })
      );
      expect(await res.json()).toBe("value1");
    });
  });

  it("should return 404 for unknown action", async () => {
    const res = await durableObject.fetch(
      new Request("http://do/unknown-action", { method: "POST", body: "{}" })
    );
    expect(res.status).toBe(404);
  });
});

// =============================================================================
// DurableObjectStateAdapter Tests
// =============================================================================

describe("DurableObjectStateAdapter", () => {
  let adapter: DurableObjectStateAdapter;

  beforeEach(async () => {
    const durableObject = createDO();
    const stub = createStubFromDO(durableObject);
    adapter = new DurableObjectStateAdapter(stub);
    await adapter.connect();
  });

  describe("connection", () => {
    it("should throw when not connected", async () => {
      const stub = createStubFromDO(createDO());
      const disconnected = new DurableObjectStateAdapter(stub);
      await expect(disconnected.subscribe("test")).rejects.toThrow(
        "not connected"
      );
    });
  });

  describe("subscriptions", () => {
    it("should subscribe to a thread", async () => {
      await adapter.subscribe("slack:C123:1234.5678");
      expect(await adapter.isSubscribed("slack:C123:1234.5678")).toBe(true);
    });

    it("should unsubscribe from a thread", async () => {
      await adapter.subscribe("slack:C123:1234.5678");
      await adapter.unsubscribe("slack:C123:1234.5678");
      expect(await adapter.isSubscribed("slack:C123:1234.5678")).toBe(false);
    });
  });

  describe("locking", () => {
    it("should acquire a lock", async () => {
      const lock = await adapter.acquireLock("thread1", 5000);
      expect(lock).not.toBeNull();
      expect(lock?.threadId).toBe("thread1");
    });

    it("should prevent double-locking", async () => {
      const lock1 = await adapter.acquireLock("thread1", 5000);
      const lock2 = await adapter.acquireLock("thread1", 5000);
      expect(lock1).not.toBeNull();
      expect(lock2).toBeNull();
    });

    it("should release a lock", async () => {
      const lock = await adapter.acquireLock("thread1", 5000);
      expect(lock).not.toBeNull();
      await adapter.releaseLock(lock as NonNullable<typeof lock>);

      const lock2 = await adapter.acquireLock("thread1", 5000);
      expect(lock2).not.toBeNull();
    });

    it("should extend a lock", async () => {
      const lock = await adapter.acquireLock("thread1", 100);
      expect(lock).not.toBeNull();

      const extended = await adapter.extendLock(
        lock as NonNullable<typeof lock>,
        5000
      );
      expect(extended).toBe(true);
    });
  });

  describe("cache", () => {
    it("should set and get a value", async () => {
      await adapter.set("key1", { hello: "world" });
      const value = await adapter.get("key1");
      expect(value).toEqual({ hello: "world" });
    });

    it("should return null for missing key", async () => {
      const value = await adapter.get("missing");
      expect(value).toBeNull();
    });

    it("should delete a value", async () => {
      await adapter.set("key1", "value1");
      await adapter.delete("key1");
      const value = await adapter.get("key1");
      expect(value).toBeNull();
    });

    it("should expire values with TTL", async () => {
      await adapter.set("key1", "value1", 10);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const value = await adapter.get("key1");
      expect(value).toBeNull();
    });
  });
});

// =============================================================================
// Factory Tests
// =============================================================================

describe("createDurableObjectState", () => {
  it("should export createDurableObjectState function", () => {
    expect(typeof createDurableObjectState).toBe("function");
  });

  it("should create an adapter from a namespace binding", () => {
    const mockStub = { fetch: vi.fn() };
    const mockId = { toString: () => "test-id" };
    const mockNamespace = {
      idFromName: vi.fn(() => mockId),
      get: vi.fn(() => mockStub),
    };

    const adapter = createDurableObjectState({
      namespace: mockNamespace,
    });

    expect(adapter).toBeInstanceOf(DurableObjectStateAdapter);
    expect(mockNamespace.idFromName).toHaveBeenCalledWith("chat-sdk");
    expect(mockNamespace.get).toHaveBeenCalledWith(mockId);
  });

  it("should use custom name for DO instance", () => {
    const mockStub = { fetch: vi.fn() };
    const mockId = { toString: () => "custom-id" };
    const mockNamespace = {
      idFromName: vi.fn(() => mockId),
      get: vi.fn(() => mockStub),
    };

    createDurableObjectState({
      namespace: mockNamespace,
      name: "my-custom-prefix",
    });

    expect(mockNamespace.idFromName).toHaveBeenCalledWith("my-custom-prefix");
  });
});
