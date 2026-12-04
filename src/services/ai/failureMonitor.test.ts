import { describe, it, expect, beforeEach } from "vitest";
import { useUIStore } from "@/stores/uiStore";
import { AiError } from "./errors";
import {
  AI_FAILURE_THRESHOLD,
  recordAiFailure,
  recordAiSuccess,
  dismissAiFailure,
  __resetAiFailureMonitorForTests,
} from "./failureMonitor";

const auth = () => new AiError("AUTH_ERROR", "Invalid API key");

function fail(times: number, err: unknown = auth(), provider = "kilo") {
  for (let i = 0; i < times; i++) recordAiFailure(provider, err);
}

describe("failureMonitor", () => {
  beforeEach(() => {
    __resetAiFailureMonitorForTests();
    useUIStore.setState({ isOnline: true, aiFailure: null });
  });

  it("raises the warning only once the threshold is reached", () => {
    fail(AI_FAILURE_THRESHOLD - 1);
    expect(useUIStore.getState().aiFailure).toBeNull();
    fail(1);
    expect(useUIStore.getState().aiFailure).toMatchObject({ provider: "kilo", kind: "auth" });
  });

  it("classifies a raw 401 as auth and other failures as unreachable", () => {
    fail(AI_FAILURE_THRESHOLD, Object.assign(new Error("401 Your authentication token is invalid"), { status: 401 }));
    expect(useUIStore.getState().aiFailure?.kind).toBe("auth");
    recordAiSuccess("kilo");
    fail(AI_FAILURE_THRESHOLD, new Error("503 model overloaded"));
    expect(useUIStore.getState().aiFailure?.kind).toBe("unreachable");
  });

  it("a success resets the count and clears the warning", () => {
    fail(AI_FAILURE_THRESHOLD);
    recordAiSuccess("kilo");
    expect(useUIStore.getState().aiFailure).toBeNull();
    fail(AI_FAILURE_THRESHOLD - 1);
    expect(useUIStore.getState().aiFailure).toBeNull();
  });

  it("ignores rate limits — the limiter handles them, they are not a broken setup", () => {
    fail(AI_FAILURE_THRESHOLD * 2, new AiError("RATE_LIMITED", "Rate limited"));
    fail(AI_FAILURE_THRESHOLD * 2, new Error("429 Too Many Requests"));
    expect(useUIStore.getState().aiFailure).toBeNull();
  });

  it("ignores failures while offline", () => {
    useUIStore.setState({ isOnline: false });
    fail(AI_FAILURE_THRESHOLD * 2);
    expect(useUIStore.getState().aiFailure).toBeNull();
  });

  it("counts per provider: a success elsewhere does not reset it", () => {
    fail(AI_FAILURE_THRESHOLD - 1, auth(), "kilo");
    recordAiSuccess("nvidia");
    fail(1, auth(), "kilo");
    expect(useUIStore.getState().aiFailure?.provider).toBe("kilo");
  });

  it("dismissing hides it until another full run of failures", () => {
    fail(AI_FAILURE_THRESHOLD);
    dismissAiFailure();
    expect(useUIStore.getState().aiFailure).toBeNull();
    fail(AI_FAILURE_THRESHOLD - 1);
    expect(useUIStore.getState().aiFailure).toBeNull();
    fail(1);
    expect(useUIStore.getState().aiFailure).not.toBeNull();
  });
});
