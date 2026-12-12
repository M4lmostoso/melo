import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/stores/uiStore", () => ({
  useUIStore: {
    getState: vi.fn(() => ({ isOnline: true, setPendingOpsCount: vi.fn() })),
  },
}));

vi.mock("../db/pendingOperations", () => ({
  getPendingOperations: vi.fn(() => Promise.resolve([])),
  updateOperationStatus: vi.fn(() => Promise.resolve()),
  deleteOperation: vi.fn(() => Promise.resolve()),
  incrementRetry: vi.fn(() => Promise.resolve("retrying")),
  getPendingOpsCount: vi.fn(() => Promise.resolve(0)),
  compactQueue: vi.fn(() => Promise.resolve(0)),
  promoteExpiredUndoOperations: vi.fn(() => Promise.resolve(0)),
  claimUndoOperation: vi.fn(() => Promise.resolve(true)),
  releaseUndoOperation: vi.fn(() => Promise.resolve(true)),
  getOperation: vi.fn(() => Promise.resolve(null)),
}));

vi.mock("../emailActions", () => ({
  executeQueuedAction: vi.fn(() => Promise.resolve()),
}));

vi.mock("@/utils/networkErrors", () => ({
  classifyError: vi.fn(() => ({
    type: "permanent",
    isRetryable: false,
    message: "error",
  })),
}));

// network-classified failures fire-and-forget into the real connectivity
// monitor, whose probe always rejects in jsdom → unhandled setOnline(false)
vi.mock("../connectivityMonitor", () => ({
  reportNetworkFailure: vi.fn(),
}));

vi.mock("../backgroundCheckers", () => ({
  createBackgroundChecker: vi.fn((_name: string, fn: () => Promise<void>) => ({
    start: () => fn(),
    stop: vi.fn(),
  })),
}));

import { useUIStore } from "@/stores/uiStore";
import {
  getPendingOperations,
  updateOperationStatus,
  deleteOperation,
  incrementRetry,
  compactQueue,
  promoteExpiredUndoOperations,
  claimUndoOperation,
  releaseUndoOperation,
  getOperation,
} from "../db/pendingOperations";
import { executeQueuedAction } from "../emailActions";
import { classifyError } from "@/utils/networkErrors";
import {
  startQueueProcessor,
  stopQueueProcessor,
  triggerQueueFlush,
  runExpiredUndoOperation,
} from "./queueProcessor";
import { createMockUIStoreState } from "@/test/mocks";

const mockSetPendingOpsCount = vi.fn();

describe("queueProcessor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useUIStore.getState).mockReturnValue(createMockUIStoreState({
      setPendingOpsCount: mockSetPendingOpsCount,
    }) as never);
    vi.mocked(getPendingOperations).mockResolvedValue([]);
  });

  it("skips processing when offline", async () => {
    vi.mocked(useUIStore.getState).mockReturnValue(createMockUIStoreState({
      isOnline: false,
      setPendingOpsCount: mockSetPendingOpsCount,
    }) as never);
    await triggerQueueFlush();
    expect(getPendingOperations).not.toHaveBeenCalled();
  });

  it("compacts queue before processing", async () => {
    await triggerQueueFlush();
    expect(compactQueue).toHaveBeenCalled();
  });

  it("processes pending operations successfully", async () => {
    vi.mocked(getPendingOperations).mockResolvedValueOnce([
      {
        id: "op-1",
        account_id: "acct-1",
        operation_type: "archive",
        resource_id: "t1",
        params: '{"threadId":"t1","messageIds":[]}',
        status: "pending",
        retry_count: 0,
        max_retries: 10,
        next_retry_at: null,
        created_at: 1000,
        error_message: null,
      },
    ]);

    await triggerQueueFlush();

    expect(updateOperationStatus).toHaveBeenCalledWith("op-1", "executing");
    expect(executeQueuedAction).toHaveBeenCalledWith("acct-1", "archive", {
      threadId: "t1",
      messageIds: [],
    });
    expect(deleteOperation).toHaveBeenCalledWith("op-1");
  });

  it("retries on retryable errors", async () => {
    vi.mocked(getPendingOperations).mockResolvedValueOnce([
      {
        id: "op-1",
        account_id: "acct-1",
        operation_type: "star",
        resource_id: "t1",
        params: '{"threadId":"t1","messageIds":[],"starred":true}',
        status: "pending",
        retry_count: 0,
        max_retries: 10,
        next_retry_at: null,
        created_at: 1000,
        error_message: null,
      },
    ]);
    vi.mocked(executeQueuedAction).mockRejectedValueOnce(new Error("Failed to fetch"));
    vi.mocked(classifyError).mockReturnValueOnce({
      type: "network",
      isRetryable: true,
      message: "Failed to fetch",
    });

    await triggerQueueFlush();

    expect(updateOperationStatus).toHaveBeenCalledWith("op-1", "pending", "Failed to fetch");
    expect(incrementRetry).toHaveBeenCalledWith("op-1");
    expect(deleteOperation).not.toHaveBeenCalled();
  });

  it("marks as failed on permanent errors", async () => {
    vi.mocked(getPendingOperations).mockResolvedValueOnce([
      {
        id: "op-1",
        account_id: "acct-1",
        operation_type: "archive",
        resource_id: "t1",
        params: '{"threadId":"t1","messageIds":[]}',
        status: "pending",
        retry_count: 0,
        max_retries: 10,
        next_retry_at: null,
        created_at: 1000,
        error_message: null,
      },
    ]);
    vi.mocked(executeQueuedAction).mockRejectedValueOnce(new Error("Bad request"));
    vi.mocked(classifyError).mockReturnValueOnce({
      type: "permanent",
      isRetryable: false,
      message: "Bad request",
    });

    await triggerQueueFlush();

    expect(updateOperationStatus).toHaveBeenCalledWith("op-1", "failed", "Bad request");
  });

  it("updates pending count after processing", async () => {
    await triggerQueueFlush();
    expect(mockSetPendingOpsCount).toHaveBeenCalledWith(0);
  });

  it("promotes expired undo-send rows before processing", async () => {
    await triggerQueueFlush();
    expect(promoteExpiredUndoOperations).toHaveBeenCalled();
  });

  it("does not promote undo rows when offline", async () => {
    vi.mocked(useUIStore.getState).mockReturnValue(createMockUIStoreState({
      isOnline: false,
      setPendingOpsCount: mockSetPendingOpsCount,
    }) as never);
    await triggerQueueFlush();
    expect(promoteExpiredUndoOperations).not.toHaveBeenCalled();
  });

  it("start and stop work without errors", () => {
    startQueueProcessor();
    stopQueueProcessor();
  });

  describe("runExpiredUndoOperation", () => {
    const op = {
      id: "u1", account_id: "acc", operation_type: "archive", resource_id: "t1",
      params: JSON.stringify({ threadId: "t1", messageIds: [] }), status: "executing",
      retry_count: 0, max_retries: 10, next_retry_at: null, created_at: 0, error_message: null,
    };

    it("claims the row, runs it and deletes it", async () => {
      vi.mocked(getOperation).mockResolvedValueOnce(op);
      expect(await runExpiredUndoOperation("u1")).toBe(true);
      expect(claimUndoOperation).toHaveBeenCalledWith("u1");
      expect(executeQueuedAction).toHaveBeenCalledWith("acc", "archive", { threadId: "t1", messageIds: [] });
      expect(deleteOperation).toHaveBeenCalledWith("u1");
    });

    it("does nothing when someone else already took the row", async () => {
      vi.mocked(claimUndoOperation).mockResolvedValueOnce(false);
      expect(await runExpiredUndoOperation("u1")).toBe(false);
      expect(executeQueuedAction).not.toHaveBeenCalled();
    });

    it("offline: hands the row to the queue instead of running it", async () => {
      vi.mocked(useUIStore.getState).mockReturnValue(createMockUIStoreState({
        isOnline: false,
        setPendingOpsCount: mockSetPendingOpsCount,
      }) as never);
      expect(await runExpiredUndoOperation("u1")).toBe(false);
      expect(releaseUndoOperation).toHaveBeenCalledWith("u1");
      expect(claimUndoOperation).not.toHaveBeenCalled();
      expect(executeQueuedAction).not.toHaveBeenCalled();
    });

    it("a failure settles the row like any queued op", async () => {
      vi.mocked(getOperation).mockResolvedValueOnce(op);
      vi.mocked(executeQueuedAction).mockRejectedValueOnce(new Error("boom"));
      expect(await runExpiredUndoOperation("u1")).toBe(false);
      expect(updateOperationStatus).toHaveBeenCalledWith("u1", "failed", "error");
      expect(deleteOperation).not.toHaveBeenCalled();
    });
  });
});
