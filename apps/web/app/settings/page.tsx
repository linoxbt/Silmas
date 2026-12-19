import { desc, eq, apiTokens, inboundDeliveries, orgs, projects } from "@silmas/db";
import { normalizeScopes } from "@silmas/core";
import { installUrl, orgsForUser } from "@silmas/github";
import { Shell, ago } from "@/components";
import { revokeToken, switchOrg } from "@/server/actions";
import { appDeps } from "@/server/deps";
import { canAdmin, githubConfig } from "@/server/github";
import { requireViewer } from "@/server/session";
import { TokenForm } from "./token-form";

export const dynamic = "force-dynamic";

const MESSAGES: Record<string, string> = {
  registered: "The GitHub App is registered. Install it on the repositories Silmas should check.",
  not_admin: "Only organization owners can change this.",
  no_kms: "Set SILMAS_MASTER_KEY first: the App's private key is stored encrypted with it.",
  app_exists: "A GitHub App is already configured for this deployment.",
  bad_name: "App names are up to 34 letters, digits, spaces, dots, dashes or underscores.",
  bad_owner: "That is not a valid GitHub organization name.",
  state: "The request to GitHub expired or did not come from this browser. Try again.",
  register_failed: "GitHub did not hand over the App's credentials. Try again; if it repeats, delete the half-made App on GitHub first.",
};

export default async function SettingsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const viewer = await requireViewer();
  const q = await searchParams;
  const db = appDeps().db;
  const admin = canAdmin(viewer);
  const [cfg, org, tokens, projectRows, myOrgs] = await Promise.all([
    githubConfig(),
    db.query.orgs.findFirst({ where: eq(orgs.id, viewer.orgId) }),
    admin ? db.select().from(apiTokens).where(eq(apiTokens.orgId, viewer.orgId)).orderBy(desc(apiTokens.createdAt)) : [],
    db.select({ id: projects.id, slug: projects.slug }).from(projects).where(eq(projects.orgId, viewer.orgId)),
    viewer.userId ? orgsForUser(db, viewer.userId) : [],
  ]);
  // webhook deliveries belong to the App, so only owners of the org that registered it see them
  const appOwner = admin && !!cfg && cfg.registeredByOrgId === viewer.orgId;
  const deliveries = appOwner
    ? await db.select().from(inboundDeliveries).where(eq(inboundDeliveries.source, "github")).orderBy(desc(inboundDeliveries.receivedAt)).limit(10)
    : [];
  const notice = q.registered ? MESSAGES.registered : q.error ? (MESSAGES[q.error] ?? "Something went wrong.") : null;
  const install = cfg ? installUrl(cfg) : undefined;

  return (
    <Shell>
      <h1>Settings</h1>
      <p className="sub">
        {org?.name ?? "Organization"} <span className="mono" title="Organization ID, for support and SILMAS_SHARED_KEY_ORGS">{viewer.orgId}</span>
      </p>
      {notice && <p className={q.error ? "notice error" : "notice"}>{notice}</p>}

      <section className="settings-block" id="github">
        <h2>GitHub App</h2>
        {cfg ? (
          <div className="panel settings-panel">
            <p>
              Silmas runs as <strong>{cfg.name ?? cfg.slug ?? `App ${cfg.appId}`}</strong>
              {cfg.source === "env" ? ", configured through environment variables." : "."} It checks pull requests on the repositories it is installed on, and lets people sign in with GitHub.
            </p>
            {install && (
              <a className="button-link" href={install}>
                Install on repositories
              </a>
            )}
            {appOwner && (
              <>
                <h3>Recent deliveries from GitHub</h3>
                {deliveries.length === 0 ? (
                  <p className="hint">None yet. GitHub sends one when the App is installed and when a pull request opens or changes.</p>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <th>Event</th>
                        <th>Result</th>
                        <th>Received</th>
                      </tr>
                    </thead>
                    <tbody>
                      {deliveries.map((d) => (
                        <tr key={d.deliveryId}>
                          <td className="mono">
                            {d.event}
                            {d.action ? `.${d.action}` : ""}
                          </td>
                          <td className={d.status.startsWith("failed") ? "mono delivery-failed" : "mono"}>{d.status.replace(/_/g, " ")}</td>
                          <td>{ago(d.receivedAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </>
            )}
          </div>
        ) : admin ? (
          <form className="panel settings-panel" method="post" action="/api/github/app/register">
            <p>
              Silmas needs a GitHub App to check pull requests and to let people sign in with GitHub. GitHub creates it for you: you review
              the name and permissions there and click <em>Create GitHub App</em>. Its keys come back here, encrypted.
            </p>
            <label>
              App name
              <input name="name" defaultValue="Silmas" maxLength={34} />
            </label>
            <label>
              Create it under a GitHub organization (leave empty for your own account)
              <input name="owner" placeholder="your-org" autoComplete="off" />
            </label>
            <p className="hint">Permissions: check runs and pull request comments (write), repository contents (read). Events: pull requests, pushes, check runs.</p>
            <button className="primary" type="submit">Register on GitHub</button>
          </form>
        ) : (
          <div className="panel settings-panel"><p>No GitHub App is configured yet. An organization owner can register one here.</p></div>
        )}
      </section>

      {myOrgs.length > 1 && (
        <section className="settings-block" id="orgs">
          <h2>Organizations</h2>
          <div className="panel settings-panel org-list">
            {myOrgs.map((o) => (
              <form key={o.id} action={switchOrg}>
                <input type="hidden" name="org" value={o.id} />
                <button type="submit" className={o.id === viewer.orgId ? "org current" : "org"} disabled={o.id === viewer.orgId}>
                  {o.name} <span>{o.id === viewer.orgId ? "current" : o.role}</span>
                </button>
              </form>
            ))}
          </div>
        </section>
      )}

      {admin && (
        <section className="settings-block" id="tokens">
          <h2>API tokens</h2>
          <p className="sub">For the <code>silmas</code> CLI, the GitHub Action (as the <code>SILMAS_TOKEN</code> secret) and the REST API. A token is shown once, when you create it.</p>
          <div className="panel">
            <TokenForm projects={projectRows} />
            {tokens.length > 0 && (
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Access</th>
                    <th>Can</th>
                    <th>Expires</th>
                    <th>Created</th>
                    <th>Last used</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {tokens.map((t) => (
                    <tr key={t.id}>
                      <td>{t.name}</td>
                      <td className="mono">{t.projectId ? (projectRows.find((p) => p.id === t.projectId)?.slug ?? "one project") : "organization"}</td>
                      <td>{scopeLabel(t.scopes)}</td>
                      <td>{t.expiresAt ? (t.expiresAt <= new Date() ? "expired" : t.expiresAt.toISOString().slice(0, 10)) : "never"}</td>
                      <td>{ago(t.createdAt)}</td>
                      <td>{t.lastUsedAt ? ago(t.lastUsedAt) : "never"}</td>
                      <td className="num">
                        <form action={revokeToken}>
                          <input type="hidden" name="id" value={t.id} />
                          <button type="submit" className="link-button">Revoke</button>
                        </form>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>
      )}
    </Shell>
  );
}

function scopeLabel(raw: unknown) {
  const s = normalizeScopes(raw);
  return s.includes("admin") ? "everything" : s.includes("run") ? "read, run" : "read";
}
