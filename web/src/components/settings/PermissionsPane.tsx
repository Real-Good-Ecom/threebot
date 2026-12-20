import { useContext, useId, useLayoutEffect, useRef, useState } from "react";
import { Pencil, Trash2 } from "lucide-react";
import { useT } from "../../i18n";
import { Group, Row, Select } from "../SettingsParts";
import { IconButton, Pill, Switch } from "../ui";
import { SettingsSave } from "./SettingsContext";
import { TeamSpacesSection } from "./TeamSpacesSection";
import type { Settings } from "../../lib/types";

export function PermissionsPane({ s }: { s: Settings }) {
  const t = useT();
  const save = useContext(SettingsSave);
  const rules = s.rules ?? { alwaysAsk: [], allowWithoutAsking: [] };
  const autoReview = s.autoReview !== false;

  return (
    <>
      <Group>
        <Row title={t("settings.permissions.approvalsTitle")} desc={t("settings.permissions.approvalsDesc")}>
          <Select label={t("settings.permissions.approvalsTitle")} value={autoReview ? "auto" : "full"} onChange={(v) => save({ autoReview: v === "auto" })} options={[["auto", t("settings.permissions.autoReview")], ["full", t("settings.permissions.fullAccess")]]} />
        </Row>
        <Row title={t("settings.permissions.chatPermissionsTitle")} desc={t("settings.permissions.chatPermissionsDesc")}>
          <Switch checked={s.chatPermissions !== false} onChange={(v) => save({ chatPermissions: v })} label={t("settings.permissions.chatPermissionsTitle")} />
        </Row>
      </Group>
      {/* Rules are enforced by the reviewer, so say so when it is off rather than letting them look active. */}
      {!autoReview && <p className="permissions-rules-note mb-4 pl-3.5 text-[13px] text-attention">{t("settings.permissions.rulesInactive")}</p>}
      <RuleList title={t("settings.permissions.alwaysAskTitle")} desc={t("settings.permissions.alwaysAskDesc")} rules={rules.alwaysAsk} onChange={(r) => save({ rules: { ...rules, alwaysAsk: r } })} />
      <RuleList title={t("settings.permissions.allowWithoutAskingTitle")} desc={t("settings.permissions.allowWithoutAskingDesc")} rules={rules.allowWithoutAsking} onChange={(r) => save({ rules: { ...rules, allowWithoutAsking: r } })} />
      <TeamSpacesSection />
      <p className="permissions-boundary">{t("settings.permissions.boundary")}</p>
    </>
  );
}

function RuleList({ title, desc, rules, onChange }: { title: string; desc: string; rules: string[]; onChange: (r: string[]) => Promise<boolean> }) {
  const t = useT();
  const [editor, setEditor] = useState<"add" | number | null>(null);
  const [draft, setDraft] = useState("");
  const opener = useRef<HTMLButtonElement | null>(null);
  const placeholder = title === t("settings.permissions.alwaysAskTitle") ? "Purchases over $50" : "Emails to my team at acme.com";
  const open = (button: HTMLButtonElement, index: "add" | number) => {
    opener.current = button;
    setDraft(index === "add" ? "" : rules[index]);
    setEditor(index);
  };
  const cancel = () => setEditor(null);
  useLayoutEffect(() => {
    if (editor !== null || !opener.current) return;
    opener.current.focus({ preventScroll: true });
    opener.current = null;
  }, [editor]);
  const commit = async () => {
    const value = draft.trim();
    if (editor === null || !value) return;
    const next = editor === "add" ? [...rules, value] : rules.map((rule, index) => (index === editor ? value : rule));
    if (await onChange(next)) setEditor(null);
  };
  const ruleEditor = (saveLabel: string) => <RuleEditor draft={draft} setDraft={setDraft} commit={commit} cancel={cancel} placeholder={placeholder} saveLabel={saveLabel} />;
  return (
    <div className="mb-6">
      <div className="mb-2 flex items-end gap-3 pl-3.5">
        <div className="min-w-0 flex-1">
          <div className="text-[14.5px]">{title}</div>
          <div className="text-[13px] text-muted">{desc}</div>
        </div>
        <Pill variant="soft" onClick={(event) => open(event.currentTarget, "add")} disabled={editor !== null || rules.length >= 20}>{t("settings.permissions.addRule")}</Pill>
      </div>
      <div className="settings-card overflow-hidden rounded-[18px]">
        {rules.length === 0 && editor !== "add" && <p className="px-5 py-3.5 text-[14.5px] text-muted">{t("settings.permissions.noRulesYet")}</p>}
        {rules.map((rule, index) => (
          <div key={index}>
            <div hidden={editor === index} className="group flex items-center gap-2 px-5 py-3.5 text-[14.5px]">
              <span className="settings-rule-text min-w-0 flex-1 whitespace-pre-wrap">{rule}</span>
              <IconButton className="settings-rule-actions" disabled={editor !== null} onClick={(event) => open(event.currentTarget, index)} aria-label="Edit rule"><Pencil size={14} /></IconButton>
              <IconButton className="settings-rule-actions" disabled={editor !== null} onClick={() => onChange(rules.filter((_, i) => i !== index))} aria-label="Delete rule"><Trash2 size={14} /></IconButton>
            </div>
            {editor === index && ruleEditor(t("common.save"))}
          </div>
        ))}
        {editor === "add" && ruleEditor("Add rule")}
      </div>
    </div>
  );
}

function RuleEditor({ draft, setDraft, commit, cancel, placeholder, saveLabel }: { placeholder: string; draft: string; setDraft: (v: string) => void; commit: () => void; cancel: () => void; saveLabel: string }) {
  const t = useT();
  const id = useId();
  return (
    <form className="settings-rule-editor flex flex-col gap-2.5 px-5 py-4" onSubmit={(event) => { event.preventDefault(); commit(); }} onKeyDown={(event) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      cancel();
    }}>
      <label htmlFor={id} className="text-[14.5px]">{t("settings.permissions.appliesTo")}</label>
      <textarea id={id} aria-describedby={`${id}-hint`} autoFocus value={draft} maxLength={1000} onChange={(event) => setDraft(event.target.value)} placeholder={placeholder} rows={3} className="settings-input w-full resize-y py-2" />
      <p id={`${id}-hint`} className="text-[13px] text-muted">{t("settings.permissions.ruleHint")}</p>
      <div className="flex flex-wrap justify-end gap-2">
        <Pill variant="soft" onClick={cancel}>{t("common.cancel")}</Pill>
        <Pill type="submit" disabled={!draft.trim()}>{saveLabel}</Pill>
      </div>
    </form>
  );
}
