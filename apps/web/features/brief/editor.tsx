"use client";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type ReactNode,
} from "react";
import {
  BriefInputSchema,
  StoredBriefInputShape,
  defaultBrief,
  type BriefInput,
} from "../../../../packages/contracts/src/channel-brief";
import { ProductionFields } from "./production-fields";
import { Alert, Badge, Button, Panel, StateMessage } from "../../components/ui/primitives";
import { useActiveWorkspace } from "../../components/studio-workspace-context";
import { draftEdited, registerDraft } from "../../components/studio-navigation";
import { ensureCsrfToken } from "../../lib/csrf";
import { BriefClient } from "./client";
import { IdentityFields, JsonField, ScheduleBudget, StyleFields } from "./fields";
import styles from "./editor.module.css";

const seed = (): BriefInput =>
  defaultBrief({
    niche: "My channel",
    audience: "General audience",
    language: "English",
    voiceId: "Kore",
    cadence: { shortsPerDay: 1, localTime: "18:00", timezone: "UTC" },
  });
export function BriefEditor({ channelId }: { channelId: string }): JSX.Element {
  const workspace = useActiveWorkspace();
  return (
    <Editor
      key={`${workspace.id}:${workspace.role}:${channelId}`}
      workspaceId={workspace.id}
      channelId={channelId}
      editable={workspace.role !== "VIEWER"}
    />
  );
}
function Editor({
  workspaceId,
  channelId,
  editable,
}: {
  workspaceId: string;
  channelId: string;
  editable: boolean;
}): JSX.Element {
  const state = useEditorState({ workspaceId, channelId, editable });
  return <EditorView {...state} />;
}
type EditorState = {
  channelId: string;
  editable: boolean;
  dirty: boolean;
  value: BriefInput;
  setValue: (value: BriefInput) => void;
  version: number;
  offerL3: boolean;
  loaded: boolean;
  message: string;
  error: string;
  busy: boolean;
  discard: () => void;
  formVersion: number;
  submit: (event: FormEvent) => Promise<void>;
};
type EditorScope = { workspaceId: string; channelId: string; editable: boolean };
function useEditorState({ workspaceId, channelId, editable }: EditorScope): EditorState {
  const { value, dirty, edit, accept, reset } = useBriefDraft(channelId);
  const [formVersion, setFormVersion] = useState(0);
  const [version, setVersion] = useState(0);
  const [offerL3, setOfferL3] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEditorLoad(workspaceId, channelId, accept, setVersion, setOfferL3, setLoaded, setError);
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await ensureCsrfToken();
      const saved = await new BriefClient(workspaceId).save(
        channelId,
        BriefInputSchema.parse(value),
      );
      accept(value);
      setVersion(saved.version);
      setMessage("Channel brief saved.");
    } catch {
      setError(
        "Brief was not saved. Check the fields and reload if another editor saved a version.",
      );
    } finally {
      setBusy(false);
    }
  };
  return {
    channelId,
    editable,
    value,
    dirty,
    setValue: (next): void => {
      setMessage("");
      edit(next);
    },
    formVersion,
    discard: (): void => {
      reset();
      setFormVersion((v) => v + 1);
      setMessage("");
      setError("");
    },
    version,
    offerL3,
    loaded,
    message,
    error,
    busy,
    submit,
  };
}
function useBriefDraft(channelId: string): {
  value: BriefInput;
  dirty: boolean;
  edit: (value: BriefInput) => void;
  reset: () => void;
  accept: (value: BriefInput) => void;
} {
  const [value, setValue] = useState<BriefInput>(seed);
  const [dirty, setDirty] = useState(false);
  const saved = useRef(value);
  const accept = useCallback((next: BriefInput): void => {
    saved.current = next;
    setValue(next);
    setDirty(false);
  }, []);
  const edit = (next: BriefInput): void => {
    draftEdited();
    setDirty(true);
    setValue(next);
  };
  useEffect(() => {
    if (!dirty) return;
    return registerDraft(`brief:${channelId}`, () => accept(saved.current));
  }, [accept, channelId, dirty]);
  return { value, dirty, edit, accept, reset: () => accept(saved.current) };
}
const sections = [
  {
    id: "direction",
    title: "Channel direction",
    description: "Who you make Shorts for, and what they should cover.",
  },
  {
    id: "schedule",
    title: "Schedule and budget",
    description: "Set your publishing cadence and spending limits.",
  },
  {
    id: "style",
    title: "Style and guardrails",
    description: "Define the look of your Shorts and what they should avoid.",
  },
  {
    id: "production",
    title: "Voice and video",
    description: "Choose how your Shorts sound and how they are rendered.",
  },
] as const;

function EditorView(state: EditorState): JSX.Element {
  const { version, editable, loaded, dirty, error, message } = state;
  return (
    <div className="rf-stack">
      <Panel>
        <div className="rf-toolbar">
          <h2>Channel Brief</h2>
          {loaded && (
            <Badge tone={dirty ? "warning" : "neutral"}>
              {dirty ? "Unsaved changes" : version ? `Saved version ${version}` : "Not saved yet"}
            </Badge>
          )}
        </div>
        <p className="rf-lede">
          {editable
            ? "Set the direction for new Shorts from this channel. Saving keeps the previous version."
            : "You can view this Brief. Only people with edit access can change it."}
        </p>
        {loaded && (
          <nav aria-label="Jump to a Brief section" className={styles.links}>
            {sections.map(({ id, title }) => (
              <button key={id} type="button" onClick={() => jumpToBriefSection(id)}>
                {title}
              </button>
            ))}
          </nav>
        )}
      </Panel>
      {error && (
        <Alert tone="danger" title="Brief needs attention">
          {error}
        </Alert>
      )}
      {!loaded && !error && <StateMessage kind="loading" description="Loading Brief…" />}
      {loaded && <BriefForm key={state.formVersion} {...state} />}
      {message && <StateMessage kind="success" description={message} />}
    </div>
  );
}

function jumpToBriefSection(id: (typeof sections)[number]["id"]): void {
  const panel = document.getElementById(`brief-section-${id}`);
  panel?.focus({ preventScroll: true });
  panel?.scrollIntoView?.({ block: "start" });
}

function BriefForm({
  editable,
  value,
  setValue,
  offerL3,
  busy,
  submit,
  discard,
}: EditorState): JSX.Element {
  const content: Record<(typeof sections)[number]["id"], JSX.Element> = {
    direction: <IdentityFields value={value} onChange={setValue} offerL3={offerL3} />,
    schedule: <ScheduleBudget value={value} onChange={setValue} />,
    style: <StyleFields value={value} onChange={setValue} />,
    production: <DetailedFields value={value} onChange={setValue} />,
  };
  return (
    <form onSubmit={submit} aria-label="Channel Brief">
      <fieldset className={styles.form} disabled={!editable || busy}>
        {sections.map((section, index) => (
          <BriefSection key={section.id} section={section} index={index}>
            {content[section.id]}
          </BriefSection>
        ))}
        {editable && (
          <div className={`rf-action-row ${styles.footer}`}>
            <Button tone="secondary" onClick={discard}>
              Discard changes
            </Button>
            <Button type="submit" loading={busy}>
              Save new version
            </Button>
          </div>
        )}
      </fieldset>
    </form>
  );
}

function BriefSection({
  section,
  index,
  children,
}: {
  section: (typeof sections)[number];
  index: number;
  children: ReactNode;
}): JSX.Element {
  const id = `brief-section-${section.id}`;
  return (
    <Panel id={id} aria-labelledby={`${id}-title`} tabIndex={-1} className={styles.section}>
      <div className={styles.intro}>
        <span aria-hidden="true" className={styles.index}>
          {String(index + 1).padStart(2, "0")}
        </span>
        <div>
          <h3 id={`${id}-title`}>{section.title}</h3>
          <p>{section.description}</p>
        </div>
      </div>
      <div className={styles.content}>{children}</div>
    </Panel>
  );
}

function DetailedFields({
  value,
  onChange,
}: {
  value: BriefInput;
  onChange: (value: BriefInput) => void;
}): JSX.Element {
  const fields = ["onCameraVoice", "tuningBounds", "references", "referenceDefaults"] as const;
  return (
    <>
      <ProductionFields value={value} onChange={onChange} />
      <details>
        <summary>Advanced reference and tuning settings</summary>
        <p>
          Reference pins use an asset ID and immutable version. No recurring characters is the
          default. Null tuning bounds keep learning recommendations only.
        </p>
        {fields.map((key) => (
          <JsonField
            key={key}
            label={key}
            value={value[key]}
            onChange={(next) => onChange({ ...value, [key]: next } as BriefInput)}
          />
        ))}
        <JsonField
          label="recurringCharacters"
          value={value.styleBible.recurringCharacters}
          onChange={(next) =>
            onChange({
              ...value,
              styleBible: {
                ...value.styleBible,
                recurringCharacters: next as BriefInput["styleBible"]["recurringCharacters"],
              },
            })
          }
        />
        <Advanced value={value} onChange={onChange} />
      </details>
    </>
  );
}

function Advanced({
  value,
  onChange,
}: {
  value: BriefInput;
  onChange: (value: BriefInput) => void;
}): JSX.Element {
  return (
    <details>
      <summary>Advanced</summary>
      <JsonField
        label="constraints"
        value={value.constraints}
        onChange={(next) => onChange({ ...value, constraints: next as BriefInput["constraints"] })}
      />
    </details>
  );
}

function useEditorLoad(
  workspaceId: string,
  channelId: string,
  setValue: (v: BriefInput) => void,
  setVersion: (v: number) => void,
  setOfferL3: (v: boolean) => void,
  setLoaded: (v: boolean) => void,
  setError: (v: string) => void,
): void {
  useEffect(() => {
    let active = true;
    const client = new BriefClient(workspaceId);
    void Promise.all([client.briefs(channelId), client.eligibility(channelId)])
      .then(([briefs, eligible]) => {
        if (!active) return;
        const latest = briefs[0];
        if (latest) {
          const input = Object.fromEntries(
            Object.entries(latest).filter(
              ([key]) =>
                !["id", "workspaceId", "channelId", "version", "schemaVersion"].includes(key),
            ),
          );
          setValue(StoredBriefInputShape.parse(input));
          setVersion(latest.version);
        }
        setOfferL3(eligible);
        setLoaded(true);
      })
      .catch(() => {
        if (active) setError("Unable to load this channel Brief.");
      });
    return (): void => {
      active = false;
    };
  }, [workspaceId, channelId]);
}
