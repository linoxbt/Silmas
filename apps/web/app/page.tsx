import Link from "next/link";
import { GlyphDissolve, RequestSpiral, TrialSphere, Typewriter } from "@/landing/graphics";
import { Logo } from "@/logo";

export const metadata = {
  title: "Silmas: integration tests for API documentation",
  description:
    "Silmas reruns your integration tasks on every pull request to your API docs, with several AI models, and traces any drop in pass rate to the sentence that caused it.",
};

const FEED = [
  "trial 0412 beta refund-charge POST /v1/charges/ch_4Lq9/refund 404 contract violation",
  "trial 0413 alpha create-customer POST /v1/customers 201 pass",
  "trial 0414 alpha list-charges-paginated GET /v1/charges?limit=3 200 pass",
  "trial 0415 beta partial-refund POST /v1/charges/ch_7Tw1/refund 404 contract violation",
  "trial 0416 alpha attach-payment-method POST /v1/payment_methods/pm_2Ja/attach 200 pass",
  "trial 0417 beta create-charge POST /v1/charges 201 pass",
];

type Row = { task: string; base: string; head?: string; gating?: boolean; worst?: boolean };

const RAN: Row[] = [
  { task: "charge-customer", base: "20/20", head: "10/10" },
  { task: "get-charge", base: "20/20", head: "10/10" },
  { task: "idempotent-charge", base: "19/20", head: "9/10" },
  { task: "new-customer-first-charge", base: "20/20", head: "10/10" },
  { task: "partial-refund", base: "20/20", head: "3/10", gating: true },
  { task: "charge-then-refund", base: "20/20", head: "2/10", gating: true },
  { task: "refund-charge", base: "20/20", head: "2/10", gating: true, worst: true },
];

const REUSED = [
  "attach-card-existing-customer",
  "auth-smoke",
  "charge-in-euros",
  "create-customer",
  "create-customer-attach-card",
  "customer-invoices",
  "delete-customer",
  "get-customer",
  "list-customers-first-page",
  "list-invoices-paginated",
  "register-webhook",
  "search-customer-by-email",
  "update-customer-email",
].map((task): Row => ({ task, base: "20/20" }));

const PIPELINE: [string, string][] = [
  ["Read the diff", "The changed docs and OpenAPI are split into passages. Only the tasks whose passages moved are run again; the rest are reused from the last good run."],
  ["Hand the docs to agents", "Each model gets the docs, never your source code, and plans the HTTP calls a developer would make to finish the task."],
  ["Record every request", "Calls go through a recorder that swaps a placeholder for your sandbox key and keeps the whole exchange."],
  ["Check the contract", "Requests are validated against your OpenAPI spec, then against the task's own assertions. Each trial ends with one verdict."],
  ["Compare with the baseline", "A one-sided Fisher test on pass rates. A check only fails on a real drop that shows up on more than one model."],
  ["Find the sentence", "The failure is matched to the passage the agents relied on, down to file, heading and line."],
  ["Report on the pull request", "A GitHub check with the verdict, the evidence and an annotation on the line to fix."],
];

export default function Landing() {
  return (
    <div className="landing">
      <header className="dock">
        <nav aria-label="Main">
          <Link href="/" className="dock-brand" aria-label="Silmas home">
            <Logo />
            <span>Silmas</span>
          </Link>
          <a href="#ledger">Example run</a>
          <a href="#pipeline">How it works</a>
          <a href="#setup">Set up</a>
          <Link href="/login" className="dock-cta">
            Sign in
          </Link>
        </nav>
        <div className="ticker" aria-hidden="true">
          <div>
            {[...FEED, ...FEED].map((l, i) => (
              <span key={i} className={l.endsWith("violation") ? "bad" : undefined}>
                {l}
              </span>
            ))}
          </div>
        </div>
      </header>

      <section className="hero">
        <div className="hero-copy">
          <h1>Every docs pull request, tested by the agents that will read it.</h1>
          <p>
            Silmas reruns your integration tasks whenever your API docs change. Several models try each task, their requests hit a recorded copy of your API, and
            any drop in pass rate is traced back to the sentence that caused it.
          </p>
          <div className="hero-actions">
            <a href="#setup" className="btn btn-dark">
              Add it to a repository
            </a>
            <a href="#ledger" className="btn btn-quiet">
              See an example run
            </a>
          </div>
          <a href="#ledger" className="dive-hint">
            <span aria-hidden="true" className="dive-dot" />
            Scroll to follow one run
          </a>
        </div>
        <div className="hero-art">
          <RequestSpiral />
          <CheckPanel />
        </div>
      </section>

      <section className="ledger-section" id="ledger">
        <div className="ledger-copy">
          <h2>One edited sentence broke three integrations.</h2>
          <p>
            Pull request 41 rewrote line 7 of the refunds guide to point at a retired endpoint. Nothing else in the docs moved. Silmas ran the seven tasks that
            touch refunds and charges and reused the other thirteen.
          </p>
          <div className="drop">
            <span className="drop-figure">−80</span>
            <span className="drop-label">
              percentage points of pass rate on refund-charge <span className="chip">gating</span>
            </span>
          </div>
        </div>
        <figure className="ledger" aria-label="Run 218 pass rates, baseline against pull request">
          <figcaption>
            <span>Run 218, PR 41</span>
            <span>baseline → head</span>
          </figcaption>
          <LedgerGroup title="Ran again" count={`${RAN.length} tasks`} rows={RAN} />
          <LedgerGroup title="Reused from the last good run" count={`${REUSED.length} tasks`} rows={REUSED} />
          <p className="ledger-foot">Pooled over two models: ten baseline and five head trials each.</p>
        </figure>
      </section>

      <GlyphDissolve />

      <section className="dark pipeline" id="pipeline">
        <div className="pipeline-list">
          <h2>What happens on each pull request</h2>
          <ol>
            {PIPELINE.map(([title, body], i) => (
              <li key={title} style={{ marginLeft: `${[0, 3, 1, 5, 2, 6, 3][i] * 0.9}rem` }}>
                <h3>
                  <span className="step">{String(i + 1).padStart(3, "0")}</span> {title}
                </h3>
                <p>{body}</p>
              </li>
            ))}
          </ol>
        </div>
        <div className="pipeline-art">
          <TrialSphere />
          <p className="sphere-note">
            Each mark is a recorded request. <span className="bad">×</span> marks the ones sent to the retired refunds path.
          </p>
        </div>
      </section>

      <section className="dark finding-section">
        <h2>The finding names the line, not just the test.</h2>
        <article className="finding-card">
          <header>
            <span>F-0001</span>
            <span>Contract violation on refund-charge</span>
          </header>
          <Typewriter
            segments={[
              { text: "docs/guides/refunds.md:7  Refunds › Create a refund\n\n", className: "where" },
              { text: "Create a refund with POST /v1/charges/{charge_id}/refund", className: "mark" },
              { text: "\n\nBoth models followed this sentence and called a path that is not in your OpenAPI spec. 8 of 10 head trials got a 404 for an unknown path.\n\n" },
              { text: "Suggested fix: document POST /v1/refunds and pass the charge ID as charge in the request body.", className: "fix" },
            ]}
          />
        </article>
      </section>

      <section className="dark cli" id="setup">
        <div className="cli-copy">
          <h2>Run it before you push, and on every pull request.</h2>
          <p>
            <code>silmas init</code> writes <code>.silmas/silmas.yaml</code> and suggests tasks from your docs. The same pipeline then runs from the command line
            against your working tree, or as a GitHub Action on each pull request, and exits non-zero when a regression would block the merge.
          </p>
          <pre className="terminal workflow" aria-label="GitHub Actions workflow step">
            <code>
              <span className="dim"># .github/workflows/docs.yml{"\n"}</span>
              - uses: linoxbt/silmas/apps/action@main{"\n"}
              {"  "}with:{"\n"}
              {"    "}project: <span className="dim">prj_…</span>{"\n"}
              {"    "}token: {"${{ secrets.SILMAS_TOKEN }}"}
            </code>
          </pre>
        </div>
        <pre className="terminal" aria-label="Example terminal session">
          <code>
            <span className="prompt">$ </span>silmas run --base main{"\n"}
            <span className="dim">  ingest    </span>48 passages, 1 changed{"\n"}
            <span className="dim">  select    </span>7 tasks to run, 13 reused{"\n"}
            <span className="dim">  trials    </span>70 of 70 finished{"\n"}
            <span className="dim">  regress   </span>3 gating, 0 watch{"\n"}
            {"\n"}
            <span className="bad">  ✕ refund-charge          20/20 → 2/10{"\n"}</span>
            <span className="bad">  ✕ charge-then-refund     20/20 → 2/10{"\n"}</span>
            <span className="bad">  ✕ partial-refund         20/20 → 3/10{"\n"}</span>
            {"\n"}
            <span className="dim">  F-0001 </span>docs/guides/refunds.md:7{"\n"}
            <span className="dim">  exit 1</span>
          </code>
        </pre>
      </section>

      <footer className="dark foot">
        <div>
          <Logo />
          <span>Silmas</span>
        </div>
        <nav aria-label="Footer">
          <Link href="/projects">Dashboard</Link>
          <Link href="/login">Sign in</Link>
          <a href="https://github.com/linoxbt/Silmas">Source</a>
        </nav>
      </footer>
    </div>
  );
}

/** What Silmas leaves on the pull request: the check and its annotation, from run 218 below. */
function CheckPanel() {
  return (
    <aside className="check-panel" aria-label="Example check on a docs pull request">
      <header>
        <span className="pr-title">Point refunds at the charge endpoint</span>
        <span className="pr-meta">Pull request 41 · 1 file changed</span>
      </header>
      <div className="check-row">
        <span className="check-icon" aria-hidden="true">
          ✕
        </span>
        <span>
          <strong>Silmas</strong> found 3 regressions on both models
        </span>
        <a href="#ledger">Details</a>
      </div>
      <div className="annotation">
        <span className="where">docs/guides/refunds.md, line 7</span>
        <p>
          <mark>Create a refund with POST /v1/charges/{"{charge_id}"}/refund</mark>
        </p>
        <p className="why">
          The agents followed this sentence to a path your OpenAPI spec doesn&apos;t have. refund-charge fell from 20/20 to 2/10.
        </p>
      </div>
      <div className="check-row quiet">
        <span className="check-icon ok" aria-hidden="true">
          ✓
        </span>
        <span>13 unaffected tasks reused from the last good run</span>
      </div>
    </aside>
  );
}

function LedgerGroup({ title, count, rows }: { title: string; count: string; rows: Row[] }) {
  return (
    <section className="ledger-group">
      <h3>
        <span>{title}</span>
        <span>{count}</span>
      </h3>
      <ol>
        {rows.map((r) => (
          <li key={r.task} className={r.worst ? "worst" : r.gating ? "down" : r.head ? undefined : "kept"}>
            <span className="task">{r.task}</span>
            <span className="leader" aria-hidden="true" />
            <span className="rate">{r.head ? `${r.base} → ${r.head}` : r.base}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
