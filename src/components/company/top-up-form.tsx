"use client";

import { trpc } from "@/lib/trpc";

/**
 * Split into two pieces, not one, to preserve the page's exact layout: the
 * summary card sits inside a 2-column grid, but the expanded form is a
 * full-width sibling BELOW that grid in the original markup — not inside it.
 * Bundling them into one component would put the form inside a grid cell
 * instead of full-width whenever it's open, a silent layout regression with
 * no test able to catch it. The "is this open" boolean is therefore owned by
 * the page (a layout decision).
 *
 * The amount field's state is also owned by the page, not this component:
 * originally it lived in the never-unmounting page component, so a half-typed
 * amount survived closing and reopening the form. This component unmounts on
 * close, so keeping the state local would destroy it on close — lifting it up
 * preserves the original persistence.
 */

interface TopUpSummaryCardProps {
  creditPoolBalance: number;
  onToggle: () => void;
}

export function TopUpSummaryCard({ creditPoolBalance, onToggle }: TopUpSummaryCardProps) {
  return (
    <div className="panel p-4">
      <div className="muted text-xs uppercase tracking-wide mb-2">Credit Pool Balance</div>
      <div className="text-2xl font-semibold">{creditPoolBalance}</div>
      <button onClick={onToggle} className="btn btn-sm mt-3">
        Top Up
      </button>
    </div>
  );
}

interface TopUpFormPanelProps {
  companyId: number;
  amount: string;
  onAmountChange: (value: string) => void;
  onDone: () => void;
  onChanged: () => void;
}

export function TopUpFormPanel({
  companyId,
  amount: topUpAmount,
  onAmountChange: setTopUpAmount,
  onDone,
  onChanged,
}: TopUpFormPanelProps) {
  const topUpMutation = trpc.adminCompanies.topUp.useMutation({
    onSuccess: () => {
      setTopUpAmount("");
      onDone();
      onChanged();
    },
  });

  const handleTopUp = (e: React.FormEvent) => {
    e.preventDefault();
    const amount = parseInt(topUpAmount);
    if (amount > 0) {
      topUpMutation.mutate({ id: companyId, amount });
    }
  };

  return (
    <div className="panel p-4">
      <form onSubmit={handleTopUp} className="space-y-3">
        <div>
          <label className="block text-sm font-medium mb-2">Top Up Amount</label>
          <input
            type="number"
            value={topUpAmount}
            onChange={(e) => setTopUpAmount(e.target.value)}
            className="w-full px-3 py-2 border rounded"
            style={{ borderColor: "var(--border)" }}
            placeholder="Number of credits"
            disabled={topUpMutation.isPending}
            min="1"
          />
        </div>
        <div className="flex gap-2">
          <button
            type="submit"
            className="btn"
            disabled={topUpMutation.isPending || !topUpAmount}
          >
            {topUpMutation.isPending ? "Processing..." : "Top Up"}
          </button>
          <button
            type="button"
            className="btn-outline"
            onClick={onDone}
            disabled={topUpMutation.isPending}
          >
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}
