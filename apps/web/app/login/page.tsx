import Link from "next/link";
import { Logo } from "@/logo";
import { githubConfig } from "@/server/github";
import { TokenLogin } from "./token-login";

export const dynamic = "force-dynamic";

const ERRORS: Record<string, string> = {
  github_denied: "GitHub sign-in was cancelled.",
  github_failed: "GitHub sign-in did not complete. Try again.",
  state: "That sign-in link expired or was opened in another browser. Try again.",
  github_not_configured: "GitHub sign-in is not set up on this deployment yet.",
};

export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const { error } = await searchParams;
  const cfg = await githubConfig().catch(() => null);
  const github = !!(cfg?.clientId && cfg.clientSecret);
  return (
    <div className="login-page">
      <div className="login panel">
        <Link href="/" aria-label="Silmas home">
          <Logo size={30} />
        </Link>
        <h1 style={{ marginTop: 28 }}>Sign in to Silmas</h1>
        <p className="sub">
          {github
            ? "Use your GitHub account. You see the organizations whose repositories have the Silmas app installed, and a personal one to start with."
            : "GitHub sign-in is not set up on this deployment yet. Sign in with an API token for now."}
        </p>
        {error && ERRORS[error] && <p className="error">{ERRORS[error]}</p>}
        {github && (
          <a className="github-button" href="/auth/github">
            <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true">
              <path
                fill="currentColor"
                d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"
              />
            </svg>
            Continue with GitHub
          </a>
        )}
        <TokenLogin open={!github} />
      </div>
    </div>
  );
}
