/** Shared building blocks: media tiles, the library picker, file upload, form fields and status messages. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AudioLines, FileText, ImageIcon, Loader2, Upload, X } from "lucide-react";
import { api, type MediaView } from "./api";
import { kindLabel, relative, usd, via } from "./format";
import { onLink } from "./router";

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="spinner" role="status">
      <Loader2 size={18} className="spin" aria-hidden="true" />
      {label && <span>{label}</span>}
    </span>
  );
}

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p className="error" role="alert">
      {error instanceof Error ? error.message : String(error)}
    </p>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

export function Select({
  value,
  onChange,
  options,
}: {
  value: string;
  onChange: (value: string) => void;
  options: (string | [string, string])[];
}) {
  return (
    <select value={value} onChange={(event) => onChange(event.target.value)}>
      {options.map((option) => {
        const [key, label] = Array.isArray(option) ? option : [option, option];
        return (
          <option key={key} value={key}>
            {label}
          </option>
        );
      })}
    </select>
  );
}

function KindIcon({ item, size = 28 }: { item: MediaView; size?: number }) {
  if (item.kind === "text") return <FileText size={size} aria-hidden="true" />;
  if (item.kind === "audio") return <AudioLines size={size} aria-hidden="true" />;
  return <ImageIcon size={size} aria-hidden="true" />;
}

/** A library tile: preview, kind, how it was made, when and what it cost. */
export function MediaTile({ item, onClick }: { item: MediaView; onClick?: () => void }) {
  const preview =
    item.kind === "image" && item.url ? (
      <img src={item.url} alt={item.prompt ?? "Image"} loading="lazy" />
    ) : (
      <div className="tile-icon">
        <KindIcon item={item} />
        {item.prompt && <p>{item.prompt}</p>}
      </div>
    );
  const meta = (
    <div className="tile-meta">
      <span className="tile-kind">{kindLabel(item)}</span>
      <span className={`badge ${item.channel ?? "none"}`}>{via(item)}</span>
      <span className="tile-sub">
        {relative(item.created)}
        {item.cost_usd ? ` · ${usd(item.cost_usd)}` : ""}
      </span>
    </div>
  );
  if (onClick) {
    return (
      <button type="button" className="tile" onClick={onClick}>
        <div className="tile-preview">{preview}</div>
        {meta}
      </button>
    );
  }
  return (
    <a className="tile" href={`/app/media/${item.id}`} onClick={(event) => onLink(event, `/media/${item.id}`)}>
      <div className="tile-preview">{preview}</div>
      {meta}
    </a>
  );
}

/** Picks one item of a kind from the user's library. */
export function LibraryPicker({
  kind,
  onPick,
  onClose,
}: {
  kind: "image" | "audio";
  onPick: (item: MediaView) => void;
  onClose: () => void;
}) {
  const [items, setItems] = useState<MediaView[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    api
      .media({ kind, limit: 60 })
      .then((page) => setItems(page.items))
      .catch(setError);
  }, [kind]);
  return (
    <dialog ref={dialog} className="picker" onClose={onClose} aria-label={`Choose ${kind} from library`}>
      <header>
        <h2>Choose from library</h2>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Close">
          <X size={20} />
        </button>
      </header>
      <ErrorBox error={error} />
      {!items && !error && <Spinner label="Loading…" />}
      {items?.length === 0 && <p className="muted">Nothing here yet.</p>}
      <div className="grid small">
        {items?.map((item) => (
          <MediaTile
            key={item.id}
            item={item}
            onClick={() => {
              onPick(item);
              onClose();
            }}
          />
        ))}
      </div>
    </dialog>
  );
}

/** Upload from the device or choose from the library; reports the chosen library item. */
export function MediaInput({
  kind,
  accept,
  label,
  onChosen,
}: {
  kind: "image" | "audio";
  accept: string;
  label: string;
  onChosen: (item: MediaView) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [picking, setPicking] = useState(false);
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const upload = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const { item } = await api.upload(file);
      if (item.kind !== kind) throw new Error(`That is not ${kind === "image" ? "an image" : "an audio file"}.`);
      onChosen(item);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  };

  return (
    <div
      className={`drop ${dragging ? "dragging" : ""}`}
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        void upload(event.dataTransfer.files[0]);
      }}
    >
      <input
        ref={input}
        type="file"
        accept={accept}
        hidden
        onChange={(event) => void upload(event.target.files?.[0])}
      />
      <div className="drop-actions">
        <button type="button" className="secondary" onClick={() => input.current?.click()} disabled={busy}>
          <Upload size={16} aria-hidden="true" /> {label}
        </button>
        <button type="button" className="secondary" onClick={() => setPicking(true)} disabled={busy}>
          From library
        </button>
        {busy && <Spinner label="Uploading…" />}
      </div>
      <span className="field-hint">or drop a file here</span>
      <ErrorBox error={error} />
      {picking && <LibraryPicker kind={kind} onPick={onChosen} onClose={() => setPicking(false)} />}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}
