import Link from "next/link";

export default function NotFound() {
  return (
    <main className="not-found">
      <h1>Not found</h1>
      <p className="sub">It does not exist, or your token cannot see it.</p>
      <Link href="/projects">Back to projects</Link>
    </main>
  );
}
