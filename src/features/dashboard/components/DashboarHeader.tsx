"use client";

import { useDashboardSync } from "./useDashboardSync";
import ConnectButtonComponent from "@/components/connectBank/ConnectButtonComponent";

type Props = { institutionNames?: Record<string, string> };

function DashboardHeader({ institutionNames }: Props) {
  const { syncButton, resultPanel } = useDashboardSync({ institutionNames });
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <header className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <h1 className="text-3xl font-bold tracking-tight text-slate-100">
          Dashboard
        </h1>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <ConnectButtonComponent title="Add Bank" />
          {syncButton}
        </div>
      </header>
      {resultPanel}
    </div>
  );
}

export default DashboardHeader;
