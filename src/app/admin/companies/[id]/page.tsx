"use client";

import { useParams } from "next/navigation";
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { TopUpSummaryCard, TopUpFormPanel } from "@/components/company/top-up-form";
import { AddMemberSummaryCard, AddMemberFormPanel } from "@/components/company/add-member-form";
import { MembersList } from "@/components/company/members-list";
import { RecentBookings } from "@/components/company/recent-bookings";

export default function CompanyDetailsPage() {
  const params = useParams();
  const id = parseInt(params.id as string);
  const { data: company, isLoading, refetch } = trpc.adminCompanies.getById.useQuery({ id });
  const [showTopUpForm, setShowTopUpForm] = useState(false);
  const [showMemberForm, setShowMemberForm] = useState(false);
  const [topUpAmount, setTopUpAmount] = useState("");
  const [memberQuery, setMemberQuery] = useState("");
  const { data: memberSearchData } = trpc.members.search.useQuery(
    { q: memberQuery },
    { enabled: memberQuery.length > 2 },
  );

  const activeMutation = trpc.adminCompanies.updateActive.useMutation({
    onSuccess: () => {
      refetch();
    },
  });

  const handleToggleActive = () => {
    if (company) {
      activeMutation.mutate({ id, active: !company.active });
    }
  };

  if (isLoading) return <p className="muted">Loading...</p>;
  if (!company) return <p className="muted">Company not found</p>;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{company.name}</h1>
          <p className="muted text-sm">{company.contactEmail}</p>
        </div>
        <button
          onClick={handleToggleActive}
          className={company.active ? "btn btn-danger btn-sm" : "btn btn-sm"}
          disabled={activeMutation.isPending}
        >
          {company.active ? "Deactivate" : "Activate"}
        </button>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <TopUpSummaryCard
          creditPoolBalance={company.creditPoolBalance}
          onToggle={() => setShowTopUpForm(!showTopUpForm)}
        />
        <AddMemberSummaryCard
          linkedCount={company.members.length}
          onToggle={() => setShowMemberForm(!showMemberForm)}
        />
      </div>

      {showTopUpForm && (
        <TopUpFormPanel
          companyId={id}
          amount={topUpAmount}
          onAmountChange={setTopUpAmount}
          onDone={() => setShowTopUpForm(false)}
          onChanged={refetch}
        />
      )}

      {showMemberForm && (
        <AddMemberFormPanel
          companyId={id}
          existingMembers={company.members}
          query={memberQuery}
          onQueryChange={setMemberQuery}
          searchResults={memberSearchData}
          onDone={() => setShowMemberForm(false)}
          onChanged={refetch}
        />
      )}

      <MembersList members={company.members} onChanged={refetch} />
      <RecentBookings bookings={company.recentBookings} />
    </div>
  );
}
