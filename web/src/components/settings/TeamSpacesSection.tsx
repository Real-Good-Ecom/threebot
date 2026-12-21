import { useEffect, useState } from "react";
import { Pencil, Plus, Shield, Trash2 } from "lucide-react";
import { api, type SpaceSharedMemoryMode, type TeamSpace } from "../../lib/api";
import { toast, useApp } from "../../store";
import { IconButton, Pill, Switch } from "../ui";
import { Select } from "../SettingsParts";

const parseCsv = (raw: string) =>
  raw
    .split(/[\n,;]+/)
    .map((part) => part.trim())
    .filter(Boolean);

const EMPTY_SPACES: TeamSpace[] = [];

export function TeamSpacesSection() {
  const teamMode = useApp((s) => s.teamMode);
  const teamUser = useApp((s) => s.teamUser);
  const bots = useApp((s) => s.bots);
  const rooms = useApp((s) => s.rooms);
  const spaces = useApp((s) => s.teamSpaces ?? EMPTY_SPACES);
  const isAdmin = !teamMode || !teamUser || teamUser.role === "admin";

  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [membersText, setMembersText] = useState("");
  const [selectedBots, setSelectedBots] = useState<string[]>([]);
  const [selectedRooms, setSelectedRooms] = useState<string[]>([]);
  const [areasText, setAreasText] = useState("");
  const [sharedMemoryMode, setSharedMemoryMode] = useState<SpaceSharedMemoryMode>("space");
  const [isolateBots, setIsolateBots] = useState(true);

  const reload = async () => {
    const res = await api.teamSpaces().catch(() => null);
    if (!res) return;
    useApp.setState({ teamSpaces: res.spaces, teamSpacesActive: res.spacesActive });
  };

  useEffect(() => {
    if (isAdmin && teamUser) void reload();
  }, [isAdmin, teamUser]);

  if (!isAdmin) return null;

  const openEditor = (target: "new" | TeamSpace) => {
    if (target === "new") {
      setEditing("new");
      setName("");
      setDescription("");
      setMembersText("");
      setSelectedBots([]);
      setSelectedRooms([]);
      setAreasText("");
      setSharedMemoryMode("space");
      setIsolateBots(true);
    } else {
      setEditing(target.id);
      setName(target.name);
      setDescription(target.description ?? "");
      setMembersText((target.members ?? []).join(", "));
      setSelectedBots([...target.bots]);
      setSelectedRooms([...target.rooms]);
      setAreasText(target.projectAreas.join(", "));
      setSharedMemoryMode(target.sharedMemoryMode);
      setIsolateBots(target.isolateBots);
    }
  };

  const toggleItem = (list: string[], value: string, setter: (next: string[]) => void) => {
    setter(list.includes(value) ? list.filter((x) => x !== value) : [...list, value]);
  };

  const saveSpace = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      const payload = {
        name: name.trim(),
        description: description.trim(),
        members: parseCsv(membersText),
        bots: selectedBots,
        rooms: selectedRooms,
        projectAreas: parseCsv(areasText),
        sharedMemoryMode,
        isolateBots,
      };
      if (editing === "new") {
        await api.createTeamSpace(payload);
        toast(`Created Space "${payload.name}"`);
      } else if (editing) {
        await api.updateTeamSpace(editing, payload);
        toast(`Updated Space "${payload.name}"`);
      }
      await reload();
      setEditing(null);
    } catch (err) {
      toast((err as Error).message || "Could not save Space.");
    } finally {
      setBusy(false);
    }
  };

  const deleteSpace = async (space: TeamSpace) => {
    if (busy) return;
    setBusy(true);
    try {
      await api.deleteTeamSpace(space.id);
      toast(`Deleted Space "${space.name}"`);
      if (useApp.getState().activeSpaceId === space.id) useApp.setState({ activeSpaceId: null });
      await reload();
    } catch (err) {
      toast((err as Error).message || "Could not delete Space.");
    } finally {
      setBusy(false);
    }
  };

  const botList = Object.values(bots).sort((a, b) => a.name.localeCompare(b.name));
  const roomList = Object.values(rooms).sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="mb-6" data-team-spaces-section="">
      <div className="mb-2 flex items-end gap-3 pl-3.5">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[14.5px]">
            <Shield size={14} className="text-muted" aria-hidden="true" />
            <span>Team Spaces &amp; Isolation</span>
          </div>
          <div className="text-[13px] text-muted">
            Scope teammates and mechanically isolate client Bots, Rooms, shared memory, and Projects board areas.
          </div>
        </div>
        <Pill variant="soft" onClick={() => openEditor("new")} disabled={editing !== null || busy}>
          <Plus size={13} className="mr-1 inline" aria-hidden="true" />
          New Space
        </Pill>
      </div>

      <div className="settings-card overflow-hidden rounded-[18px]">
        {spaces.length === 0 && editing !== "new" && (
          <p className="px-5 py-3.5 text-[13.5px] text-muted">
            No Spaces configured yet. All Bots and Rooms share default flat visibility.
          </p>
        )}

        {spaces.map((space) => (
          <div key={space.id} className="flex items-center gap-3 border-b border-line/50 px-5 py-3.5 last:border-b-0">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2 text-[14.5px] font-medium">
                <span>{space.name}</span>
                <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] font-normal text-muted">
                  {space.bots.length} Bot{space.bots.length === 1 ? "" : "s"}
                </span>
                {space.isolateBots && (
                  <span className="rounded-full bg-attention/15 px-2 py-0.5 text-[11px] font-normal text-attention">
                    Isolated
                  </span>
                )}
                <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] font-normal text-muted">
                  Memory: {space.sharedMemoryMode}
                </span>
              </div>
              <div className="mt-0.5 truncate text-[12.5px] text-muted">
                {[
                  space.members?.length ? `${space.members.length} member${space.members.length === 1 ? "" : "s"}` : "Admin-only / single-owner",
                  space.rooms.length ? `${space.rooms.length} room${space.rooms.length === 1 ? "" : "s"}` : null,
                  space.projectAreas.length ? `Areas: ${space.projectAreas.join(", ")}` : null,
                ].filter(Boolean).join(" · ")}
              </div>
            </div>
            <IconButton disabled={editing !== null || busy} onClick={() => openEditor(space)} aria-label={`Edit Space ${space.name}`}>
              <Pencil size={14} />
            </IconButton>
            <IconButton disabled={editing !== null || busy} onClick={() => void deleteSpace(space)} aria-label={`Delete Space ${space.name}`}>
              <Trash2 size={14} />
            </IconButton>
          </div>
        ))}

        {editing !== null && (
          <form className="flex flex-col gap-3 border-t border-line/60 px-5 py-4" onSubmit={(e) => void saveSpace(e)}>
            <div className="text-[14px] font-medium">{editing === "new" ? "Create Space" : `Edit Space (${editing})`}</div>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Space name (e.g. Come and See, RGE SaaS)"
              maxLength={80}
              required
              className="settings-input w-full py-2"
            />
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Short description (optional)"
              maxLength={240}
              className="settings-input w-full py-2"
            />
            <label className="flex flex-col gap-1 text-[13px]">
              <span className="text-muted">Member emails (comma-separated, non-admin access)</span>
              <input
                type="text"
                value={membersText}
                onChange={(e) => setMembersText(e.target.value)}
                placeholder="alice@company.com, bob@company.com"
                className="settings-input w-full py-2"
              />
            </label>
            <label className="flex flex-col gap-1 text-[13px]">
              <span className="text-muted">Projects board areas (comma-separated, e.g. rge, ooak-cas)</span>
              <input
                type="text"
                value={areasText}
                onChange={(e) => setAreasText(e.target.value)}
                placeholder="rge"
                className="settings-input w-full py-2"
              />
            </label>

            {botList.length > 0 && (
              <div className="flex flex-col gap-1.5 text-[13px]">
                <span className="text-muted">Bots in this Space</span>
                <div className="flex flex-wrap gap-1.5">
                  {botList.map((bot) => {
                    const active = selectedBots.includes(bot.slug);
                    return (
                      <button
                        key={bot.slug}
                        type="button"
                        onClick={() => toggleItem(selectedBots, bot.slug, setSelectedBots)}
                        className={`rounded-full border px-2.5 py-1 text-[12px] transition-colors ${active ? "border-fg bg-active text-fg" : "border-line text-muted hover:bg-hover"}`}
                      >
                        {bot.name}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {roomList.length > 0 && (
              <div className="flex flex-col gap-1.5 text-[13px]">
                <span className="text-muted">Rooms in this Space</span>
                <div className="flex flex-wrap gap-1.5">
                  {roomList.map((room) => {
                    const active = selectedRooms.includes(room.id);
                    return (
                      <button
                        key={room.id}
                        type="button"
                        onClick={() => toggleItem(selectedRooms, room.id, setSelectedRooms)}
                        className={`rounded-full border px-2.5 py-1 text-[12px] transition-colors ${active ? "border-fg bg-active text-fg" : "border-line text-muted hover:bg-hover"}`}
                      >
                        {room.name}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex items-center gap-2 text-[13px]">
                <span className="text-muted">Shared memory:</span>
                <Select
                  label="Shared memory mode"
                  value={sharedMemoryMode}
                  onChange={(v) => setSharedMemoryMode(v as SpaceSharedMemoryMode)}
                  options={[
                    ["space", "Space-only shared memory"],
                    ["none", "Disabled (strictest isolation)"],
                    ["global", "Global shared-memory.md"],
                  ]}
                />
              </div>
              <label className="flex items-center gap-2 text-[13px]">
                <span className="text-muted">Mechanically isolate Bots</span>
                <Switch checked={isolateBots} onChange={setIsolateBots} label="Mechanically isolate Bots" />
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <Pill variant="soft" disabled={busy} onClick={() => setEditing(null)}>Cancel</Pill>
              <Pill type="submit" disabled={busy || !name.trim()}>Save Space</Pill>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
