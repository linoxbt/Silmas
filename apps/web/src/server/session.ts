import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { appDeps } from "./deps";
import { viewerForToken, type Viewer } from "./dashboard";

export const SESSION_COOKIE = "silmas_session";

/** Dashboard sessions carry an org API token in an httpOnly cookie. */
export async function requireViewer(): Promise<Viewer> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const viewer = await viewerForToken(appDeps().db, token);
  if (!viewer) redirect("/login");
  return viewer;
}
