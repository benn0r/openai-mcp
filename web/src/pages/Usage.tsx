/** Spend against the shared limits, the user's own spend, and the breakdown by tool and by user. */
import { useEffect, useState } from "react";
import { api, type Usage as UsageData } from "../api";
import { usd } from "../format";
import { ErrorBox, Spinner } from "../ui";

const TOOL_LABELS: Record<string, string> = {
  generate_image: "Generate image",
  edit_image: "Edit image",
  text_to_speech: "Text to speech",
  transcribe_audio: "Transcribe",
};

function Meter({ label, used, limit }: { label: string; used: number; limit: number }) {
  const share = limit > 0 ? Math.min(1, used / limit) : 1;
  return (
    <div className="meter">
      <div className="meter-head">
        <span>{label}</span>
        <span>
          <strong>{usd(used)}</strong> of {usd(limit)}
        </span>
      </div>
      <progress
        className={share > 0.9 ? "high" : ""}
        value={Math.min(used, limit)}
        max={limit || 1}
        aria-label={label}
      />
    </div>
  );
}

function ToolTable({ rows }: { rows: { tool: string; calls: number; usd: number }[] }) {
  if (rows.length === 0) return <p className="muted">No calls this month.</p>;
  return (
    <table>
      <thead>
        <tr>
          <th>Tool</th>
          <th className="num">Calls</th>
          <th className="num">Cost</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.tool}>
            <td>{TOOL_LABELS[row.tool] ?? row.tool}</td>
            <td className="num">{row.calls}</td>
            <td className="num">{usd(row.usd)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Usage() {
  const [usage, setUsage] = useState<UsageData | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    api.usage().then(setUsage).catch(setError);
  }, []);
  if (error) return <ErrorBox error={error} />;
  if (!usage) return <Spinner label="Loading…" />;
  return (
    <section className="usage">
      <div className="card">
        <h2>Shared limits</h2>
        <p className="muted">Everyone's calls count against these limits.</p>
        <Meter label="Today" used={usage.todayUsd} limit={usage.dailyLimitUsd} />
        <Meter label="This month" used={usage.monthUsd} limit={usage.monthlyLimitUsd} />
        {usage.unpricedCallsThisMonth > 0 && (
          <p className="field-hint">
            {usage.unpricedCallsThisMonth} call(s) this month reported no usage and are not priced.
          </p>
        )}
      </div>
      {usage.mine && (
        <div className="card">
          <h2>You</h2>
          <p>
            Today <strong>{usd(usage.mine.todayUsd)}</strong> · this month <strong>{usd(usage.mine.monthUsd)}</strong>
          </p>
          <ToolTable rows={usage.mine.byTool} />
        </div>
      )}
      <div className="card">
        <h2>This month by tool</h2>
        <ToolTable rows={usage.byTool} />
      </div>
      <div className="card">
        <h2>This month by user</h2>
        <table>
          <thead>
            <tr>
              <th>User</th>
              <th className="num">Calls</th>
              <th className="num">Cost</th>
            </tr>
          </thead>
          <tbody>
            {usage.byUser.map((row) => (
              <tr key={row.userId ?? "none"}>
                <td>
                  {row.name}
                  {row.me ? " (you)" : ""}
                </td>
                <td className="num">{row.calls}</td>
                <td className="num">{usd(row.usd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="field-hint">
        Estimates from the usage OpenAI reports and the configured prices; OpenAI's billing page is authoritative.
      </p>
    </section>
  );
}
