/** The four tools, as forms: generate an image, edit images, text to speech and transcription. */
import { useEffect, useState } from "react";
import { Copy, Sparkles, X } from "lucide-react";
import { api, type ImageView, type MediaView, type Me } from "../api";
import { duration, usd } from "../format";
import { navigate } from "../router";
import { ErrorBox, Field, MediaInput, MediaTile, Select, Spinner } from "../ui";

export type Tool = "image" | "edit" | "speech" | "transcribe";

const TOOLS: { id: Tool; label: string; feature: string }[] = [
  { id: "image", label: "Image", feature: "generate_image" },
  { id: "edit", label: "Edit", feature: "edit_image" },
  { id: "speech", label: "Speech", feature: "text_to_speech" },
  { id: "transcribe", label: "Transcribe", feature: "transcribe_audio" },
];

const SIZES: [string, string][] = [
  ["1024x1024", "Square 1024×1024"],
  ["1536x1024", "Landscape 1536×1024"],
  ["1024x1536", "Portrait 1024×1536"],
  ["auto", "Auto"],
];

export function Create({ me, tool, from }: { me: Me; tool: Tool; from?: string }) {
  const tools = TOOLS.filter((entry) => me.features.includes(entry.feature));
  const active = tools.find((entry) => entry.id === tool) ?? tools[0];
  if (!active) return <p className="muted">All tools are disabled on this server.</p>;
  return (
    <section>
      <div className="tabs" role="tablist">
        {tools.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={entry.id === active.id}
            className={entry.id === active.id ? "active" : ""}
            onClick={() => navigate(`/create/${entry.id}`)}
          >
            {entry.label}
          </button>
        ))}
      </div>
      {active.id === "image" && <ImageForm me={me} />}
      {active.id === "edit" && <EditForm me={me} from={from} />}
      {active.id === "speech" && <SpeechForm me={me} />}
      {active.id === "transcribe" && <TranscribeForm me={me} from={from} />}
    </section>
  );
}

interface ImageOptions {
  model: string;
  size: string;
  quality: string;
  background: string;
  format: string;
  n: number;
}

function ImageOptionFields({
  me,
  value,
  onChange,
}: {
  me: Me;
  value: ImageOptions;
  onChange: (value: ImageOptions) => void;
}) {
  const set = <K extends keyof ImageOptions>(key: K, next: ImageOptions[K]) => onChange({ ...value, [key]: next });
  return (
    <div className="options">
      <Field label="Model">
        <Select value={value.model} onChange={(v) => set("model", v)} options={me.options.imageModels.allowed} />
      </Field>
      <Field label="Size">
        <Select value={value.size} onChange={(v) => set("size", v)} options={SIZES} />
      </Field>
      <Field label="Quality" hint={value.quality === "high" ? "About 4× the cost of medium" : undefined}>
        <Select value={value.quality} onChange={(v) => set("quality", v)} options={["low", "medium", "high", "auto"]} />
      </Field>
      <Field label="Background">
        <Select
          value={value.background}
          onChange={(v) => set("background", v)}
          options={["auto", "opaque", "transparent"]}
        />
      </Field>
      <Field label="Format">
        <Select value={value.format} onChange={(v) => set("format", v)} options={["png", "jpeg", "webp"]} />
      </Field>
      <Field label="Images">
        <Select
          value={String(value.n)}
          onChange={(v) => set("n", Number(v))}
          options={Array.from({ length: me.options.maxImages }, (_, i) => String(i + 1))}
        />
      </Field>
    </div>
  );
}

function useImageOptions(me: Me) {
  return useState<ImageOptions>({
    model: me.options.imageModels.default,
    size: "1024x1024",
    quality: me.options.imageQuality,
    background: "auto",
    format: "png",
    n: 1,
  });
}

function imageBody(prompt: string, options: ImageOptions) {
  return {
    prompt,
    model: options.model,
    size: options.size,
    quality: options.quality,
    background: options.background === "auto" ? undefined : options.background,
    output_format: options.format,
    n: options.n,
  };
}

function ImageResults({ images, cost }: { images: ImageView[]; cost?: number }) {
  return (
    <div className="results">
      <p className="muted">
        {images.length} image{images.length === 1 ? "" : "s"} · {usd(cost)} · {duration(images[0]?.duration_ms)} · saved
        to your library
      </p>
      <div className="grid">
        {images.map((image) => (
          <MediaTile key={image.id} item={image} />
        ))}
      </div>
      {images[0]?.revised_prompt && (
        <details>
          <summary>Revised prompt</summary>
          <p>{images[0].revised_prompt}</p>
        </details>
      )}
    </div>
  );
}

function Submit({ busy, label, disabled }: { busy: boolean; label: string; disabled?: boolean }) {
  return (
    <div className="submit">
      <button type="submit" className="primary" disabled={busy || disabled}>
        <Sparkles size={16} aria-hidden="true" /> {label}
      </button>
      {busy && <Spinner label="Working… this can take up to a minute" />}
    </div>
  );
}

function ImageForm({ me }: { me: Me }) {
  const [prompt, setPrompt] = useState("");
  const [options, setOptions] = useImageOptions(me);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<{ images: ImageView[]; cost_usd?: number } | null>(null);
  return (
    <form
      className="card form"
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        setError(null);
        try {
          setResult(await api.generate(imageBody(prompt, options)));
        } catch (err) {
          setError(err);
        } finally {
          setBusy(false);
        }
      }}
    >
      <Field label="Prompt">
        <textarea
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          rows={4}
          maxLength={32000}
          required
          placeholder="A watercolour fox in a snowy forest at dawn"
        />
      </Field>
      <ImageOptionFields me={me} value={options} onChange={setOptions} />
      <Submit busy={busy} label="Generate" disabled={!prompt.trim()} />
      <ErrorBox error={error} />
      {result && <ImageResults images={result.images} cost={result.cost_usd} />}
    </form>
  );
}

function Chosen({ items, onRemove }: { items: MediaView[]; onRemove: (id: string) => void }) {
  if (items.length === 0) return null;
  return (
    <div className="chosen">
      {items.map((item) => (
        <div key={item.id} className="chosen-item">
          {item.kind === "image" && item.url ? <img src={item.url} alt="" /> : <span>{item.id}</span>}
          <button type="button" className="icon-button" aria-label="Remove" onClick={() => onRemove(item.id)}>
            <X size={16} />
          </button>
        </div>
      ))}
    </div>
  );
}

/** Loads the item passed as ?from= (e.g. "Edit this image" on an item page). */
function useFrom(from: string | undefined, kind: "image" | "audio", add: (item: MediaView) => void) {
  useEffect(() => {
    if (!from) return;
    api
      .item(from)
      .then(({ item }) => {
        if (item.kind === kind) add(item);
      })
      .catch(() => undefined);
  }, [from]);
}

function EditForm({ me, from }: { me: Me; from?: string }) {
  const [prompt, setPrompt] = useState("");
  const [images, setImages] = useState<MediaView[]>([]);
  const [mask, setMask] = useState<MediaView | null>(null);
  const [options, setOptions] = useImageOptions(me);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<{ images: ImageView[]; cost_usd?: number } | null>(null);
  const add = (item: MediaView) =>
    setImages((current) =>
      current.some((entry) => entry.id === item.id) || current.length >= 16 ? current : [...current, item],
    );
  useFrom(from, "image", add);
  return (
    <form
      className="card form"
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        setError(null);
        try {
          setResult(
            await api.edit({
              ...imageBody(prompt, options),
              images: images.map((image) => ({ media_id: image.id })),
              mask: mask ? { media_id: mask.id } : undefined,
            }),
          );
        } catch (err) {
          setError(err);
        } finally {
          setBusy(false);
        }
      }}
    >
      <Field label="Images" hint="The first image is the main one; add up to 16 references.">
        <Chosen items={images} onRemove={(id) => setImages((current) => current.filter((item) => item.id !== id))} />
        <MediaInput kind="image" accept="image/png,image/jpeg,image/webp" label="Upload image" onChosen={add} />
      </Field>
      <Field label="Prompt">
        <textarea
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          rows={3}
          maxLength={32000}
          required
          placeholder="Put the product on a marble table in soft morning light"
        />
      </Field>
      <details>
        <summary>Mask (optional)</summary>
        <p className="field-hint">
          A PNG with transparent areas, same size as the first image; only those areas change.
        </p>
        <Chosen items={mask ? [mask] : []} onRemove={() => setMask(null)} />
        {!mask && <MediaInput kind="image" accept="image/png" label="Upload mask" onChosen={setMask} />}
      </details>
      <ImageOptionFields me={me} value={options} onChange={setOptions} />
      <Submit busy={busy} label="Edit" disabled={!prompt.trim() || images.length === 0} />
      <ErrorBox error={error} />
      {result && <ImageResults images={result.images} cost={result.cost_usd} />}
    </form>
  );
}

function SpeechForm({ me }: { me: Me }) {
  const [textValue, setText] = useState("");
  const [voice, setVoice] = useState("alloy");
  const [model, setModel] = useState(me.options.speechModels.default);
  const [instructions, setInstructions] = useState("");
  const [format, setFormat] = useState("mp3");
  const [speed, setSpeed] = useState("1");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<{ audio: MediaView; cost_usd?: number } | null>(null);
  return (
    <form
      className="card form"
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        setError(null);
        try {
          setResult(
            await api.speech({
              text: textValue,
              voice,
              model,
              instructions: instructions.trim() || undefined,
              format,
              speed: Number(speed),
            }),
          );
        } catch (err) {
          setError(err);
        } finally {
          setBusy(false);
        }
      }}
    >
      <Field label="Text" hint={`${textValue.length} / 4096`}>
        <textarea
          value={textValue}
          onChange={(event) => setText(event.target.value)}
          rows={5}
          maxLength={4096}
          required
        />
      </Field>
      <div className="options">
        <Field label="Voice">
          <Select value={voice} onChange={setVoice} options={me.options.voices} />
        </Field>
        <Field label="Model">
          <Select value={model} onChange={setModel} options={me.options.speechModels.allowed} />
        </Field>
        <Field label="Format">
          <Select value={format} onChange={setFormat} options={["mp3", "opus", "aac", "flac", "wav", "pcm"]} />
        </Field>
        <Field label="Speed">
          <Select value={speed} onChange={setSpeed} options={["0.75", "1", "1.25", "1.5"]} />
        </Field>
      </div>
      <Field label="Style instructions" hint="gpt-4o-mini-tts only, e.g. calm and slow, warm tone">
        <input value={instructions} onChange={(event) => setInstructions(event.target.value)} maxLength={2000} />
      </Field>
      <Submit busy={busy} label="Create speech" disabled={!textValue.trim()} />
      <ErrorBox error={error} />
      {result && (
        <div className="results">
          <p className="muted">
            {usd(result.cost_usd)} · {duration(result.audio.duration_ms)} · saved to your library
          </p>
          {result.audio.url && <audio controls src={result.audio.url} />}
          <p>
            <a
              href={`/app/media/${result.audio.id}`}
              onClick={(e) => (e.preventDefault(), navigate(`/media/${result.audio.id}`))}
            >
              Open in library
            </a>
          </p>
        </div>
      )}
    </form>
  );
}

function TranscribeForm({ me, from }: { me: Me; from?: string }) {
  const [audio, setAudio] = useState<MediaView | null>(null);
  const [model, setModel] = useState(me.options.transcriptionModels.default);
  const [language, setLanguage] = useState("");
  const [prompt, setPrompt] = useState("");
  const [format, setFormat] = useState("text");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<{ transcript: MediaView; text: string; cost_usd?: number } | null>(null);
  useFrom(from, "audio", setAudio);
  return (
    <form
      className="card form"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!audio) return;
        setBusy(true);
        setError(null);
        try {
          setResult(
            await api.transcribe({
              audio: { media_id: audio.id },
              model,
              language: language || undefined,
              prompt: prompt.trim() || undefined,
              format,
            }),
          );
        } catch (err) {
          setError(err);
        } finally {
          setBusy(false);
        }
      }}
    >
      <Field
        label="Recording"
        hint={`mp3, mp4, m4a, wav, webm, ogg or flac, up to ${Math.round(me.options.maxInputBytes / 1048576)} MB`}
      >
        {audio ? (
          <div className="chosen-audio">
            {audio.url && <audio controls src={audio.url} />}
            <button type="button" className="icon-button" aria-label="Remove" onClick={() => setAudio(null)}>
              <X size={16} />
            </button>
          </div>
        ) : (
          <MediaInput kind="audio" accept="audio/*,video/mp4,video/webm" label="Upload recording" onChosen={setAudio} />
        )}
      </Field>
      <div className="options">
        <Field label="Model">
          <Select value={model} onChange={setModel} options={me.options.transcriptionModels.allowed} />
        </Field>
        <Field label="Language">
          <Select
            value={language}
            onChange={setLanguage}
            options={[
              ["", "Detect"],
              ["de", "German"],
              ["en", "English"],
              ["fr", "French"],
              ["it", "Italian"],
              ["es", "Spanish"],
            ]}
          />
        </Field>
        <Field label="Format" hint={format !== "text" ? "Timestamps need whisper-1" : undefined}>
          <Select value={format} onChange={setFormat} options={["text", "srt", "vtt", "verbose_json"]} />
        </Field>
      </div>
      <Field label="Spelling hints" hint="Names or terms that appear in the recording">
        <input value={prompt} onChange={(event) => setPrompt(event.target.value)} maxLength={1000} />
      </Field>
      <Submit busy={busy} label="Transcribe" disabled={!audio} />
      <ErrorBox error={error} />
      {result && (
        <div className="results">
          <p className="muted">
            {usd(result.cost_usd)} · {duration(result.transcript.duration_ms)} · saved to your library
          </p>
          <pre className="transcript">{result.text}</pre>
          <button type="button" className="secondary" onClick={() => void navigator.clipboard.writeText(result.text)}>
            <Copy size={16} aria-hidden="true" /> Copy
          </button>
        </div>
      )}
    </form>
  );
}
