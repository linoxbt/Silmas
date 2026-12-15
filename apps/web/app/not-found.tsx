import Link from "next/link";

export default function NotFound() {
  return (
    <main>
      <h1>Not found</h1>
      <p className="sub">It does not exist, or your token cannot see it.</p>
      <Link href="/">Back to projects</Link>
    </main>
  );
}
