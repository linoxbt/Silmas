import { api } from "@/server/deps";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const handle = (req: Request) => api()(req);
export { handle as GET, handle as POST, handle as PUT, handle as DELETE, handle as PATCH };
