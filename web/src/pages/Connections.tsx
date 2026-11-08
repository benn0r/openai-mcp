/** MCP clients (e.g. Claude) the user connected, with the MCP address and a way to disconnect them. */
import { useEffect, useState } from "react";
import { Copy, Unplug } from "lucide-react";
import { api, type Connection } from "../api";
import { dateTime } from "../format";
import { Empty, ErrorBox, Spinner } from "../ui";

export function Connections() {
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const mcpUrl = `${window.location.origin}/mcp`;
  const load = () =>
    api
      .connections()
      .then((data) => setConnections(data.connections))
      .catch(setError);
  useEffect(() => {
    void load();
  }, []);

  const revoke = async (connection: Connection) => {
    if (!window.confirm(`Disconnect ${connection.clientName}? It has to be connected again to use these tools.`))
      return;
    try {
      await api.revoke(connection.id);
      await load();
    } catch (err) {
      setError(err);
    }
  };

  return (
    <section className="connections">
      <div className="card">
        <h2>Connect Claude</h2>
        <p className="muted">
          Add this address as a custom connector in Claude (Settings → Connectors) or with <code>claude mcp add</code>.
          You sign in here once; everything it creates lands in your library.
        </p>
        <div className="copy-field">
          <code>{mcpUrl}</code>
          <button type="button" className="secondary" onClick={() => void navigator.clipboard.writeText(mcpUrl)}>
            <Copy size={16} aria-hidden="true" /> Copy
          </button>
        </div>
      </div>
      <div className="card">
        <h2>Connected apps</h2>
        <ErrorBox error={error} />
        {!connections && !error && <Spinner label="Loading…" />}
        {connections?.length === 0 && <Empty>No apps connected yet.</Empty>}
        {connections && connections.length > 0 && (
          <ul className="list">
            {connections.map((connection) => (
              <li key={connection.id}>
                <div>
                  <strong>{connection.clientName}</strong>
                  <span className="field-hint">
                    Connected {dateTime(connection.createdAt)}
                    {connection.lastUsedAt ? ` · last used ${dateTime(connection.lastUsedAt)}` : ""}
                  </span>
                </div>
                <button type="button" className="danger" onClick={() => void revoke(connection)}>
                  <Unplug size={16} aria-hidden="true" /> Disconnect
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
