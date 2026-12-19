import { Eye, Shield, UserCheck } from "lucide-react";
import { useApp } from "../store";

/**
 * Compact Team Mode role bar rendered only when Team Mode is enabled on the gateway.
 * Single-owner installs (`teamMode === false`) render nothing.
 */
export function TeamRoleBanner() {
  const teamMode = useApp((s) => s.teamMode);
  const user = useApp((s) => s.teamUser);
  if (!teamMode || !user) return null;

  const isViewer = user.role === "viewer";
  const isMember = user.role === "member";
  const roleLabel = user.role === "admin" ? "Admin" : isMember ? "Member" : "Viewer";
  const Icon = user.role === "admin" ? Shield : isMember ? UserCheck : Eye;

  return (
    <div
      role="status"
      data-testid="team-role-banner"
      data-team-role={user.role}
      className={`flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-3 py-1.5 text-[12px] ${
        isViewer ? "bg-card text-fg" : "bg-app text-muted"
      }`}
    >
      <span className="inline-flex items-center gap-1 rounded-full border border-line bg-elevated px-2 py-0.5 font-medium text-fg">
        <Icon size={12} aria-hidden="true" />
        <span>{roleLabel}</span>
      </span>
      <span className="truncate font-medium text-fg">{user.name}</span>
      {isViewer && (
        <span className="text-muted">Read-only access — sending messages, editing drafts, and approvals are disabled.</span>
      )}
      {isMember && (
        <span className="text-muted">Team Mode — admin approval is required to send/decline drafts or run privileged actions.</span>
      )}
    </div>
  );
}
