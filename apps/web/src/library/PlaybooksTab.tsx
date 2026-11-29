import type { PlaybookSummary } from "@legallabs/contracts";
import { LibraryList, LibraryListSkeleton } from "@legallabs/ui";
import { BookOpen } from "lucide-react";
import { useEffect, useState } from "react";
import { playbookApi } from "../playbooks/api.js";
import { goPlaybooks } from "../playbooks/route.js";
import { messageOf } from "../vaults/shared.js";

/** The playbooks the person can see; each opens on its own screen. */
export function PlaybooksTab() {
  const [playbooks, setPlaybooks] = useState<PlaybookSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    playbookApi.list().then(setPlaybooks, (err) => setError(messageOf(err)));
  }, []);

  if (error) {
    return (
      <p role="alert" className="py-3 text-destructive">
        {error}
      </p>
    );
  }
  if (!playbooks) return <LibraryListSkeleton />;
  return (
    <LibraryList
      label="Playbooks"
      entries={playbooks.map((p) => ({
        id: p.id,
        name: p.name,
        meta: `${p.contract_type} · ${p.rule_count} rules`,
        badges: [p.status === "published" ? "Published" : "Unpublished"],
        actions: [
          {
            label: "Open",
            primary: true,
            onClick: () => goPlaybooks({ page: "playbook", playbookId: p.id, version: null }),
          },
        ],
      }))}
      empty={{
        icon: BookOpen,
        title: "No playbooks yet",
        description:
          "A playbook holds your negotiation positions, and contracts are checked against it.",
        action: { label: "Go to Playbooks", onClick: () => goPlaybooks({ page: "list" }) },
      }}
    />
  );
}
