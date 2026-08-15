"use client";

import { trpc } from "@/lib/trpc";

interface MembersListProps {
  members: { id: number; companyMemberId: number; name: string; email: string }[];
  onChanged: () => void;
}

export function MembersList({ members, onChanged }: MembersListProps) {
  const unlinkMutation = trpc.adminCompanies.unlinkMember.useMutation({
    onSuccess: () => {
      onChanged();
    },
  });

  return (
    <div className="space-y-3">
      <h2 className="font-medium">Linked Members ({members.length})</h2>
      {members.length > 0 ? (
        <div className="panel divide-y" style={{ borderColor: "var(--border)" }}>
          {members.map((member) => (
            <div key={member.id} className="flex items-center gap-4 p-3">
              <div className="flex-1">
                <div className="font-medium text-sm">{member.name}</div>
                <div className="text-xs muted">{member.email}</div>
              </div>
              <button
                onClick={() => unlinkMutation.mutate({ companyMemberId: member.companyMemberId })}
                className="btn-outline btn-sm text-red-600"
                disabled={unlinkMutation.isPending}
              >
                Remove
              </button>
            </div>
          ))}
        </div>
      ) : (
        <div className="panel p-4 text-center muted">No members linked yet</div>
      )}
    </div>
  );
}
