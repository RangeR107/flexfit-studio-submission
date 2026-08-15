"use client";

import { trpc } from "@/lib/trpc";

/**
 * Same two-piece split as top-up-form.tsx, for the same layout reason.
 *
 * The search query and its results are also owned by the page, not this
 * component: originally the query lived in the never-unmounting page and ran
 * regardless of whether the form was open. Keeping it local here would both
 * lose a half-typed query on close and stop refetching while the panel is
 * hidden — lifting it up preserves both behaviors exactly.
 */

interface AddMemberSummaryCardProps {
  linkedCount: number;
  onToggle: () => void;
}

export function AddMemberSummaryCard({ linkedCount, onToggle }: AddMemberSummaryCardProps) {
  return (
    <div className="panel p-4">
      <div className="muted text-xs uppercase tracking-wide mb-2">Linked Members</div>
      <div className="text-2xl font-semibold">{linkedCount}</div>
      <button onClick={onToggle} className="btn btn-sm mt-3">
        Add Member
      </button>
    </div>
  );
}

interface AddMemberFormPanelProps {
  companyId: number;
  existingMembers: { id: number }[];
  query: string;
  onQueryChange: (value: string) => void;
  searchResults: { id: number; name: string; email: string }[] | undefined;
  onDone: () => void;
  onChanged: () => void;
}

export function AddMemberFormPanel({
  companyId,
  existingMembers,
  query: memberQuery,
  onQueryChange: setMemberQuery,
  searchResults: memberSearchData,
  onDone,
  onChanged,
}: AddMemberFormPanelProps) {
  const linkMutation = trpc.adminCompanies.linkMember.useMutation({
    onSuccess: () => {
      setMemberQuery("");
      onDone();
      onChanged();
    },
  });

  const handleLinkMember = (userId: number) => {
    linkMutation.mutate({ companyId, userId });
  };

  return (
    <div className="panel p-4 space-y-3">
      <div>
        <label className="block text-sm font-medium mb-2">Search Members</label>
        <input
          type="text"
          value={memberQuery}
          onChange={(e) => setMemberQuery(e.target.value)}
          className="w-full px-3 py-2 border rounded"
          style={{ borderColor: "var(--border)" }}
          placeholder="Search by name or email (3+ chars)"
          disabled={linkMutation.isPending}
        />
      </div>

      {memberSearchData && memberSearchData.length > 0 && (
        <div className="space-y-2 max-h-64 overflow-y-auto">
          {memberSearchData
            .filter(
              (user) =>
                !existingMembers.some((m) => m.id === user.id),
            )
            .map((user) => (
              <div
                key={user.id}
                className="flex items-center justify-between p-2 border rounded"
                style={{ borderColor: "var(--border)" }}
              >
                <div className="flex-1">
                  <div className="font-medium text-sm">{user.name}</div>
                  <div className="text-xs muted">{user.email}</div>
                </div>
                <button
                  onClick={() => handleLinkMember(user.id)}
                  className="btn btn-sm"
                  disabled={linkMutation.isPending}
                >
                  Add
                </button>
              </div>
            ))}
        </div>
      )}

      <button
        type="button"
        className="btn-outline"
        onClick={() => {
          onDone();
          setMemberQuery("");
        }}
        disabled={linkMutation.isPending}
      >
        Done
      </button>
    </div>
  );
}
