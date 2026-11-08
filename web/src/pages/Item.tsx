/** One library item: preview, everything recorded about how it was made, related items and actions. */
import { useEffect, useState } from "react";
import { ArrowLeft, Copy, Download, FileText, Pencil, Trash2 } from "lucide-react";
import { api, type ItemDetail } from "../api";
import { bytes, dateTime, duration, kindLabel, toolLabel, tokenRows, usd, via } from "../format";
import { navigate, onLink } from "../router";
import { ErrorBox, MediaTile, Spinner } from "../ui";

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

const PARAM_LABELS: Record<string, string> = {
  size: "Size",
  quality: "Quality",
  background: "Background",
  format: "Format",
  compression: "Compression",
  n: "Images in call",
  voice: "Voice",
  instructions: "Style",
  speed: "Speed",
  language: "Language",
};

export function Item({ id }: { id: string }) {
  const [detail, setDetail] = useState<ItemDetail | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setDetail(null);
    setError(null);
    api.item(id).then(setDetail).catch(setError);
  }, [id]);

  if (error) return <ErrorBox error={error} />;
  if (!detail) return <Spinner label="Loading…" />;
  const { item, parents, children, text } = detail;
  const revised = typeof item.params.revised_prompt === "string" ? item.params.revised_prompt : undefined;
  const params = Object.entries(item.params).filter(
    ([key, value]) => key !== "revised_prompt" && value !== undefined && value !== null && value !== "",
  );
  const tokens = tokenRows(item.usage);

  const remove = async () => {
    if (!window.confirm("Delete this item permanently? Its links stop working.")) return;
    try {
      await api.remove(item.id);
      navigate("/library", true);
    } catch (err) {
      setError(err);
    }
  };

  return (
    <section className="item">
      <a className="back" href="/app/library" onClick={(event) => onLink(event, "/library")}>
        <ArrowLeft size={16} aria-hidden="true" /> Library
      </a>
      <div className="item-layout">
        <div className="item-preview card">
          {item.kind === "image" && item.url && <img src={item.url} alt={item.prompt ?? "Image"} />}
          {item.kind === "audio" && item.url && <audio controls src={item.url} />}
          {item.kind === "text" &&
            (text !== undefined ? (
              <pre className="transcript">{text}</pre>
            ) : (
              <p className="muted">Too long to show; download it.</p>
            ))}
        </div>
        <aside className="item-meta card">
          <h1>
            {kindLabel(item)} <span className={`badge ${item.channel ?? "none"}`}>{via(item)}</span>
          </h1>
          {item.prompt && (
            <div className="prompt">
              <span className="field-label">
                {item.kind === "audio" && item.source === "speech" ? "Text" : "Prompt"}
              </span>
              <p>{item.prompt}</p>
            </div>
          )}
          {revised && revised !== item.prompt && (
            <details>
              <summary>Revised prompt</summary>
              <p>{revised}</p>
            </details>
          )}
          <dl>
            <Row label="Created">{dateTime(item.created)}</Row>
            <Row label="Tool">{toolLabel(item)}</Row>
            <Row label="Made through">{via(item)}</Row>
            {item.model && <Row label="Model">{item.model}</Row>}
            {params.map(([key, value]) => (
              <Row key={key} label={PARAM_LABELS[key] ?? key}>
                {String(value)}
              </Row>
            ))}
            {tokens.map(([label, value]) => (
              <Row key={label} label={label}>
                {value}
              </Row>
            ))}
            <Row label="Time">{duration(item.duration_ms)}</Row>
            <Row label="Cost">{usd(item.cost_usd)}</Row>
            <Row label="File">
              {item.mime} · {bytes(item.bytes)}
            </Row>
            <Row label="Kept until">{item.expires ? dateTime(item.expires) : "Forever"}</Row>
            <Row label="Id">
              <code>{item.id}</code>
            </Row>
          </dl>
          <div className="actions">
            {item.url && (
              <a className="button secondary" href={item.url} download>
                <Download size={16} aria-hidden="true" /> Download
              </a>
            )}
            {item.url && (
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  void navigator.clipboard.writeText(item.url!);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }}
              >
                <Copy size={16} aria-hidden="true" /> {copied ? "Copied" : "Copy link"}
              </button>
            )}
            {item.kind === "image" && (
              <button type="button" className="secondary" onClick={() => navigate(`/create/edit?from=${item.id}`)}>
                <Pencil size={16} aria-hidden="true" /> Edit
              </button>
            )}
            {item.kind === "audio" && (
              <button
                type="button"
                className="secondary"
                onClick={() => navigate(`/create/transcribe?from=${item.id}`)}
              >
                <FileText size={16} aria-hidden="true" /> Transcribe
              </button>
            )}
            <button type="button" className="danger" onClick={() => void remove()}>
              <Trash2 size={16} aria-hidden="true" /> Delete
            </button>
          </div>
          <p className="field-hint">The link works without signing in until {dateTime(item.link_expires)}.</p>
        </aside>
      </div>
      {parents.length > 0 && (
        <>
          <h2>Made from</h2>
          <div className="grid small">
            {parents.map((parent) => (
              <MediaTile key={parent.id} item={parent} />
            ))}
          </div>
        </>
      )}
      {children.length > 0 && (
        <>
          <h2>Made with this</h2>
          <div className="grid small">
            {children.map((child) => (
              <MediaTile key={child.id} item={child} />
            ))}
          </div>
        </>
      )}
    </section>
  );
}
