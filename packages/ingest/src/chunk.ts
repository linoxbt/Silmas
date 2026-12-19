import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMdx from "remark-mdx";
import { toString } from "mdast-util-to-string";
import { createHash } from "node:crypto";
import { sha256 } from "@silmas/core";

export interface Chunk {
  /** stable ID: hash of (source path, heading path, ordinal); survives edits */
  id: string;
  /** SHA-256 of the normalised text; changes whenever the text does */
  contentHash: string;
  headingPath: string[];
  title: string;
  /** file path for repo docs */
  filePath?: string;
  /** URL (and anchor) for crawled docs */
  url?: string;
  lineStart: number;
  lineEnd: number;
  tokens: number;
  text: string;
}

export const MIN_TOKENS = 300;
export const MAX_TOKENS = 800;
/** Cheap token estimate: ~4 characters per token. */
export const estimateTokens = (s: string) => Math.ceil(s.length / 4);

export function normaliseText(s: string): string {
  return s
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Stable chunk id from where the chunk sits: source, heading path and position in its section. A
 * heading path repeated in one page (two "Example" sections under one parent) adds its occurrence,
 * so the second is not mistaken for the first and dropped; unique headings keep their old ids.
 */
const chunkId = (source: string, headingPath: string[], ordinal: number, occurrence = 0) =>
  "chk_" +
  createHash("sha256")
    .update(`${source}\u0000${headingPath.join("\u0001")}\u0000${ordinal}${occurrence ? `\u0000${occurrence}` : ""}`)
    .digest("hex")
    .slice(0, 20);

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

interface Section {
  headingPath: string[];
  lineStart: number;
  lineEnd: number;
  /** top-level node line ranges inside the section, used to split long sections */
  blocks: { start: number; end: number }[];
}

/**
 * Parse Markdown/MDX and split on the heading hierarchy (spec 6.1). A section runs from a heading to the
 * next heading of any level. Sections above MAX_TOKENS are split between top-level blocks, never inside
 * a code block or table. Chunk text is the exact source slice, so quotes can be verified as substrings.
 */
export function chunkMarkdown(source: string, opts: { filePath?: string; url?: string; mdx?: boolean }): Chunk[] {
  const processor = unified().use(remarkParse).use(remarkGfm);
  if (opts.mdx) processor.use(remarkMdx);
  const tree = processor.parse(source) as any;
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const sections: Section[] = [];
  const stack: { depth: number; text: string }[] = [];
  let current: Section | undefined;
  const close = (endLine: number) => {
    if (current) {
      current.lineEnd = Math.max(current.lineStart, endLine);
      sections.push(current);
    }
  };

  for (const node of tree.children as any[]) {
    const start = node.position.start.line;
    const end = node.position.end.line;
    if (node.type === "heading") {
      close(start - 1);
      while (stack.length && stack[stack.length - 1]!.depth >= node.depth) stack.pop();
      stack.push({ depth: node.depth, text: toString(node).trim() });
      current = { headingPath: stack.map((s) => s.text), lineStart: start, lineEnd: end, blocks: [] };
      continue;
    }
    // strip MDX import/export chrome
    if (node.type === "mdxjsEsm") continue;
    current ??= { headingPath: [], lineStart: start, lineEnd: end, blocks: [] };
    current.blocks.push({ start, end });
    current.lineEnd = end;
  }
  close(current?.lineEnd ?? 0);

  const source_ = opts.filePath ?? opts.url ?? "inline";
  const chunks: Chunk[] = [];
  const seenPaths = new Map<string, number>();
  for (const sec of sections) {
    const pathKey = sec.headingPath.join("\u0001");
    const occurrence = seenPaths.get(pathKey) ?? 0;
    seenPaths.set(pathKey, occurrence + 1);
    const slice = (a: number, b: number) => lines.slice(a - 1, b).join("\n");
    const whole = normaliseText(slice(sec.lineStart, sec.lineEnd));
    if (!whole) continue;
    const parts: { start: number; end: number }[] = [];
    if (estimateTokens(whole) <= MAX_TOKENS || sec.blocks.length <= 1) {
      parts.push({ start: sec.lineStart, end: sec.lineEnd });
    } else {
      let pStart = sec.lineStart;
      let pEnd = sec.blocks[0]!.end;
      for (const b of sec.blocks.slice(1)) {
        if (estimateTokens(slice(pStart, b.end)) > MAX_TOKENS && estimateTokens(slice(pStart, pEnd)) >= MIN_TOKENS / 2) {
          parts.push({ start: pStart, end: pEnd });
          pStart = b.start;
        }
        pEnd = b.end;
      }
      parts.push({ start: pStart, end: pEnd });
    }
    parts.forEach((p, ordinal) => {
      const text = normaliseText(slice(p.start, p.end));
      if (!text) return;
      const title = sec.headingPath[sec.headingPath.length - 1] ?? opts.filePath ?? "Untitled";
      chunks.push({
        id: chunkId(source_, sec.headingPath, ordinal, occurrence),
        contentHash: sha256(text),
        headingPath: sec.headingPath,
        title,
        filePath: opts.filePath,
        url: opts.url ? `${opts.url}${sec.headingPath.length ? "#" + slug(title) : ""}` : undefined,
        lineStart: p.start,
        lineEnd: p.end,
        tokens: estimateTokens(text),
        text,
      });
    });
  }
  return chunks;
}
