import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deliverSubagentAnnouncement,
  resolveAnnounceOrigin,
  runAnnounceDeliveryWithRetry,
  __testing,
} from "./subagent-announce-delivery.js";

type GatewayCall = {
  method?: string;
  expectFinal?: boolean;
  params?: Record<string, unknown>;
};

afterEach(() => {
  __testing.setDepsForTest();
});

describe("resolveAnnounceOrigin telegram forum topics", () => {
  it("preserves stored forum topic thread ids when requester origin omits one for the same chat", () => {
    expect(
      resolveAnnounceOrigin(
        {
          lastChannel: "telegram",
          lastTo: "telegram:-1001234567890:topic:99",
          lastThreadId: 99,
        },
        {
          channel: "telegram",
          to: "telegram:-1001234567890",
        },
      ),
    ).toEqual({
      channel: "telegram",
      to: "telegram:-1001234567890",
      threadId: 99,
    });
  });

  it("preserves stored forum topic thread ids for legacy group-prefixed requester targets", () => {
    expect(
      resolveAnnounceOrigin(
        {
          lastChannel: "telegram",
          lastTo: "telegram:-1001234567890:topic:99",
          lastThreadId: 99,
        },
        {
          channel: "telegram",
          to: "group:-1001234567890",
        },
      ),
    ).toEqual({
      channel: "telegram",
      to: "group:-1001234567890",
      threadId: 99,
    });
  });

  it("still strips stale thread ids when the stored telegram route points at a different chat", () => {
    expect(
      resolveAnnounceOrigin(
        {
          lastChannel: "telegram",
          lastTo: "telegram:-1009999999999:topic:99",
          lastThreadId: 99,
        },
        {
          channel: "telegram",
          to: "telegram:-1001234567890",
        },
      ),
    ).toEqual({
      channel: "telegram",
      to: "telegram:-1001234567890",
    });
  });
});

describe("deliverSubagentAnnouncement bootstrap context", () => {
  it("uses lightweight bootstrap for completion direct parent agent calls", async () => {
    const calls: GatewayCall[] = [];
    __testing.setDepsForTest({
      callGateway: async (request: unknown) => {
        calls.push(request as GatewayCall);
        return {};
      },
      loadConfig: () =>
        ({
          session: {
            mainKey: "main",
            scope: "per-sender",
            store: "/tmp/openclaw-subagent-announce-delivery-test-sessions.json",
          },
        }) as never,
    });

    await deliverSubagentAnnouncement({
      requesterSessionKey: "agent:main:telegram:group:-100123:topic:8116",
      triggerMessage: "child finished",
      steerMessage: "child finished",
      targetRequesterSessionKey: "agent:main:telegram:group:-100123:topic:8116",
      requesterIsSubagent: false,
      expectsCompletionMessage: true,
      directIdempotencyKey: "announce:test",
      requesterOrigin: {
        channel: "telegram",
        to: "telegram:-100123",
        threadId: "8116",
      },
      directOrigin: {
        channel: "telegram",
        to: "telegram:-100123",
        threadId: "8116",
      },
    });

    const directAgentCall = calls.find((call) => call.method === "agent");
    expect(directAgentCall?.expectFinal).toBe(false);
    expect(directAgentCall?.params?.bootstrapContextMode).toBe("lightweight");
    expect(directAgentCall?.params?.bootstrapContextRunKind).toBe("default");
  });
});

describe("runAnnounceDeliveryWithRetry", () => {
  it("treats session-store lock timeouts as transient announce delivery failures", async () => {
    try {
      vi.stubEnv("OPENCLAW_TEST_FAST", "1");
      const run = vi
        .fn<() => Promise<string>>()
        .mockRejectedValueOnce(
          new Error(
            "timeout waiting for session store lock: /home/openclaw/.openclaw/agents/plastinka/sessions/sessions.json",
          ),
        )
        .mockResolvedValue("delivered");

      await expect(
        runAnnounceDeliveryWithRetry({
          operation: "completion direct agent call",
          run,
        }),
      ).resolves.toBe("delivered");

      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
