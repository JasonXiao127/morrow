import { describe, expect, it } from "vitest";
import type { Proposal } from "@/api";
import {
  isProposalUndone,
  pendingProposalSummary,
  proposalCardSummary,
  proposalPageCopy,
  proposalReceiptLabel,
  proposalStateLabel,
} from "../src/lib/proposals.js";

function proposal(overrides: Partial<Proposal> = {}): Proposal {
  return {
    id: "proposal-1",
    conversationId: "conv-1",
    summary: "Suggested changes",
    operations: [],
    baseRev: null,
    payloadHash: "a".repeat(64),
    expiresAt: "2026-11-15T00:00:00.000Z",
    status: "pending",
    appliedRev: null,
    appliedActivityId: null,
    createdAt: "2026-11-14T00:00:00.000Z",
    updatedAt: "2026-11-14T00:00:00.000Z",
    rev: 1,
    preview: [],
    ...overrides,
  };
}

describe("proposal presentation state", () => {
  it("distinguishes a real dismissal from undo-after-apply", () => {
    const dismissed = proposal({ status: "dismissed" });
    const undone = proposal({
      status: "dismissed",
      appliedActivityId: 42,
    });

    expect(isProposalUndone(dismissed)).toBe(false);
    expect(proposalStateLabel(dismissed)).toBe("dismissed");
    expect(proposalCardSummary(dismissed)).toBe(
      "Dismissed. Nothing changed.",
    );

    expect(isProposalUndone(undone)).toBe(true);
    expect(proposalStateLabel(undone)).toBe("undone");
    expect(proposalCardSummary(undone)).toBe(
      "Undone. The previous state was restored.",
    );
  });

  it("keeps applied and expired copy accurate", () => {
    expect(
      proposalCardSummary(proposal({ status: "applied" })),
    ).toBe("Applied. Undo all restores the previous state.");
    expect(
      proposalCardSummary(proposal({ status: "expired" })),
    ).toBe("Expired. Ask again for a fresh plan.");
    expect(proposalCardSummary(proposal())).toBe("Suggested changes");
  });

  it("does not show pending copy after a proposal is applied or undone", () => {    const applied = proposalPageCopy(
      proposal({ status: "applied", summary: "Suggested changes. Nothing changed yet." }),
    );
    expect(applied.title).not.toContain("Nothing changed yet");
    expect(applied.description).not.toContain("Nothing changes until you apply");
    expect(applied.description).toContain("Applied.");
    expect(applied.description).toContain("Undo all restores");

    const undone = proposalPageCopy(
      proposal({
        status: "dismissed",
        appliedActivityId: 42,
        summary: "Suggested changes. Nothing changed yet.",
      }),
    );
    expect(undone.title).not.toContain("Nothing changed yet");
    expect(undone.description).toContain("Undone.");
    expect(undone.description).toContain("previous state");

    const dismissed = proposalPageCopy(proposal({ status: "dismissed" }));
    expect(dismissed.description).toBe("Dismissed. No tasks were changed.");

    const pending = proposalPageCopy(proposal());
    expect(pending.title).toBe("Suggested changes");
    expect(pending.description).toContain("Nothing changes until you apply it");
  });
});

describe("proposal inbox summary helpers", () => {
  function withPreview(count: number, id: string): Proposal {
    return proposal({
      id,
      preview: Array.from({ length: count }, (_, index) => ({
        operationId: `${id}-${index}`,
        kind: "update_task" as const,
        taskId: null,
        title: null,
        detail: `Change ${index + 1}`,
      })),
    });
  }

  it("counts proposals and their approval items", () => {
    const summary = pendingProposalSummary([
      withPreview(2, "one"),
      withPreview(3, "two"),
    ]);
    expect(summary.proposalCount).toBe(2);
    expect(summary.changeCount).toBe(5);
    expect(summary.text).toBe(
      "2 proposals · 5 changes waiting for approval.",
    );
  });

  it("uses singular copy for one proposal and one change", () => {
    const summary = pendingProposalSummary([withPreview(1, "one")]);
    expect(summary.text).toBe("1 proposal · 1 change waiting for approval.");
    expect(proposalReceiptLabel(withPreview(1, "one"))).toBe("1 change applied");
    expect(proposalReceiptLabel(withPreview(2, "one"))).toBe(
      "2 changes applied",
    );
  });

  it("describes an empty inbox without inventing a count", () => {
    const summary = pendingProposalSummary([]);
    expect(summary).toEqual({
      proposalCount: 0,
      changeCount: 0,
      text: "0 proposals · 0 changes waiting for approval.",
    });
  });
});
