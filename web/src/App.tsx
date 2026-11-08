/** App shell: loads the signed-in user, shows the navigation and the page for the current path. */
import { useEffect, useState } from "react";
import { BarChart3, ImageIcon, LogOut, Plug, Sparkles } from "lucide-react";
import { api, type Me } from "./api";
import { navigate, onLink, useLocation } from "./router";
import { ErrorBox, Spinner } from "./ui";
import { Connections } from "./pages/Connections";
import { Create, type Tool } from "./pages/Create";
import { Item } from "./pages/Item";
import { Library } from "./pages/Library";
import { Usage } from "./pages/Usage";

const NAV = [
  { path: "/create", label: "Create", icon: Sparkles },
  { path: "/library", label: "Library", icon: ImageIcon },
  { path: "/usage", label: "Usage", icon: BarChart3 },
  { path: "/connections", label: "Connections", icon: Plug },
];

export function App() {
  const location = useLocation();
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    api.me().then(setMe).catch(setError);
  }, []);

  useEffect(() => {
    if (location.path === "/" || location.path === "/create") navigate("/create/image", true);
  }, [location.path]);

  if (error) {
    return (
      <main className="page">
        <ErrorBox error={error} />
      </main>
    );
  }
  if (!me) {
    return (
      <main className="page center">
        <Spinner label="Loading…" />
      </main>
    );
  }

  const path = location.path;
  const section = NAV.find((entry) => path === entry.path || path.startsWith(`${entry.path}/`))?.path;
  let page;
  const create = /^\/create\/(image|edit|speech|transcribe)$/.exec(path);
  const media = /^\/media\/([A-Za-z0-9_-]+)$/.exec(path);
  if (create) page = <Create me={me} tool={create[1] as Tool} from={location.query.get("from") ?? undefined} />;
  else if (path === "/library") page = <Library location={location} />;
  else if (media) page = <Item id={media[1]!} />;
  else if (path === "/usage") page = <Usage />;
  else if (path === "/connections") page = <Connections />;
  else page = <p className="muted">This page does not exist.</p>;

  return (
    <div className="shell">
      <header className="topbar">
        <a className="brand" href="/app/create/image" onClick={(event) => onLink(event, "/create/image")}>
          <img src="/app/favicon.svg" alt="" width={24} height={24} />
          <span>Studio</span>
        </a>
        <nav aria-label="Main">
          {NAV.map(({ path: target, label, icon: Icon }) => (
            <a
              key={target}
              href={`/app${target}`}
              className={section === target || (target === "/library" && media) ? "active" : ""}
              aria-current={section === target ? "page" : undefined}
              onClick={(event) => onLink(event, target === "/create" ? "/create/image" : target)}
            >
              <Icon size={18} aria-hidden="true" />
              <span>{label}</span>
            </a>
          ))}
        </nav>
        <form method="post" action="/app/logout" className="account">
          <span className="user" title={me.user.email ?? undefined}>
            {me.user.name}
          </span>
          <input type="hidden" name="csrf" value={me.csrf} />
          <button type="submit" className="icon-button" aria-label="Sign out" title="Sign out">
            <LogOut size={18} />
          </button>
        </form>
      </header>
      <main className="page">{page}</main>
    </div>
  );
}
