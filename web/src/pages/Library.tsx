/** The user's media library: everything made on the web and through MCP, newest first, with filters. */
import { useEffect, useState } from "react";
import { Search } from "lucide-react";
import { api, type MediaView } from "../api";
import { navigate, type Location } from "../router";
import { Empty, ErrorBox, MediaTile, Spinner } from "../ui";

const KINDS: [string, string][] = [
  ["", "All"],
  ["image", "Images"],
  ["audio", "Audio"],
  ["text", "Transcripts"],
];
const CHANNELS: [string, string][] = [
  ["", "Anywhere"],
  ["web", "Web"],
  ["mcp", "MCP"],
];

export function Library({ location }: { location: Location }) {
  const kind = location.query.get("kind") ?? "";
  const channel = location.query.get("channel") ?? "";
  const query = location.query.get("q") ?? "";
  const [search, setSearch] = useState(query);
  const [items, setItems] = useState<MediaView[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const setFilter = (name: string, value: string) => {
    const params = new URLSearchParams(location.query);
    if (value) params.set(name, value);
    else params.delete(name);
    navigate(`/library${params.size ? `?${params}` : ""}`, true);
  };

  useEffect(() => {
    let cancelled = false;
    setItems(null);
    setError(null);
    api
      .media({ kind, channel, query })
      .then((page) => {
        if (cancelled) return;
        setItems(page.items);
        setNext(page.next);
      })
      .catch((err) => !cancelled && setError(err));
    return () => {
      cancelled = true;
    };
  }, [kind, channel, query]);

  const more = async () => {
    if (!next) return;
    setLoadingMore(true);
    try {
      const page = await api.media({ kind, channel, query, before: next });
      setItems((current) => [...(current ?? []), ...page.items]);
      setNext(page.next);
    } catch (err) {
      setError(err);
    } finally {
      setLoadingMore(false);
    }
  };

  return (
    <section>
      <div className="toolbar">
        <div className="chips" role="group" aria-label="Kind">
          {KINDS.map(([value, label]) => (
            <button
              key={value}
              type="button"
              className={kind === value ? "chip active" : "chip"}
              aria-pressed={kind === value}
              onClick={() => setFilter("kind", value)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="chips" role="group" aria-label="Made through">
          {CHANNELS.map(([value, label]) => (
            <button
              key={value}
              type="button"
              className={channel === value ? "chip active" : "chip"}
              aria-pressed={channel === value}
              onClick={() => setFilter("channel", value)}
            >
              {label}
            </button>
          ))}
        </div>
        <form
          className="search"
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            setFilter("q", search.trim());
          }}
        >
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search prompts"
            aria-label="Search prompts"
          />
        </form>
      </div>
      <ErrorBox error={error} />
      {!items && !error && <Spinner label="Loading…" />}
      {items?.length === 0 && (
        <Empty>
          <p>Nothing here yet.</p>
          <p className="muted">
            Images, speech and transcripts you make here or through Claude show up in this library.
          </p>
        </Empty>
      )}
      <div className="grid">
        {items?.map((item) => (
          <MediaTile key={item.id} item={item} />
        ))}
      </div>
      {next && (
        <div className="more">
          <button type="button" className="secondary" onClick={() => void more()} disabled={loadingMore}>
            {loadingMore ? "Loading…" : "Load more"}
          </button>
        </div>
      )}
    </section>
  );
}
