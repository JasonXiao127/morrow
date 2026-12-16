// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Proposal } from "@/api";

vi.mock("@/lib/proposals", () => ({
  proposalCardSummary: (proposal: Proposal) => proposal.summary,
  proposalStateLabel: (proposal: Proposal) => proposal.status,
  useApplyProposal: () => ({ mutate: vi.fn(), isPending: false }),
  useDismissProposal: () => ({ mutate: vi.fn(), isPending: false }),
  useUndoProposal: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    params: _params,
    to: _to,
    ...props
  }: {
    children?: React.ReactNode;
    params?: unknown;
    to?: unknown;
    [key: string]: unknown;
  }) => <a {...props}>{children}</a>,
}));

import { ProposalCard } from "@/components/ProposalCard";

function makeProposal(overrides: Partial<Proposal> = {}): Proposal {
  return {
    id: "prop-1",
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
    preview: [0, 1, 2].map((index) => ({
      operationId: `op-${index}`,
      kind: "create_task" as const,
      taskId: null,
      title: null,
      detail: `Change ${index + 1}`,
    })),
    ...overrides,
  };
}

function checkboxes(): HTMLInputElement[] {
  return screen.getAllByRole("checkbox") as HTMLInputElement[];
}

describe("ProposalCard selection reset", () => {
  afterEach(() => {
    cleanup();
  });

  it("keeps deselections across a same-rev refetch but resets on a new rev", () => {
    const first = makeProposal();
    const { rerender } = render(<ProposalCard proposal={first} />);
    expect(checkboxes().map((box) => box.checked)).toEqual([true, true, true]);

    fireEvent.click(checkboxes()[1]!);
    expect(checkboxes()[1]!.checked).toBe(false);

    // A background refetch returns fresh preview objects for the same rev:
    // the user's deselection must survive it.
    const refetch = makeProposal({
      preview: first.preview.map((item) => ({ ...item })),
    });
    rerender(<ProposalCard proposal={refetch} />);
    expect(checkboxes().map((box) => box.checked)).toEqual([true, false, true]);

    // A genuine new revision resets the selection to all items.
    rerender(
      <ProposalCard
        proposal={makeProposal({ rev: 2, preview: refetch.preview })}
      />,
    );
    expect(checkboxes().map((box) => box.checked)).toEqual([true, true, true]);
  });

  it("does not stick the action row in compact (inbox) use, but keeps it on the full card", () => {
    const compactView = render(<ProposalCard proposal={makeProposal()} compact />);
    const compactRow = screen.getByRole("button", {
      name: /Apply all/,
    }).parentElement;
    expect(compactRow?.className).not.toContain("sticky");
    compactView.unmount();

    render(<ProposalCard proposal={makeProposal()} />);
    const fullRow = screen.getByRole("button", {
      name: /Apply selected/,
    }).parentElement;
    expect(fullRow?.className).toContain("sticky");
    expect(fullRow?.className).toContain("bottom-0");
  });
});
