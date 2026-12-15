"use client";

import { useEffect, useRef, useState } from "react";
import { cssVar, seeded, useCanvasLoop } from "./canvas-loop";

/** Requests recorded during the refunds run the landing page tells the story of. */
const LOG = [
  ["POST /v1/customers 201", false],
  ["POST /v1/charges 201", false],
  ["GET /v1/charges?limit=3 200", false],
  ["POST /v1/charges/ch_4Lq9/refund 404", true],
  ["GET /v1/customers/cus_8Kd2 200", false],
  ["POST /v1/refunds 201", false],
  ["POST /v1/payment_methods/pm_2Ja/attach 200", false],
  ["POST /v1/charges/ch_7Tw1/refund 404", true],
  ["GET /v1/charges?starting_after=ch_3 200", false],
  ["Authorization: Bearer SILMAS_TEST_KEY", false],
  ["POST /v1/customers/cus_8Kd2/payment_methods 200", false],
  ["GET /v1/invoices?customer=cus_8Kd2 200", false],
] as const;

function fontFamily() {
  const v = cssVar("--font-geist-mono");
  return v ? `${v}, ui-monospace, monospace` : "ui-monospace, monospace";
}

const ease = (x: number) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);

/**
 * The hero graphic: the run's request log wound into a logarithmic spiral,
 * slowly turning. It unwinds from the centre on load and dives toward the
 * reader as the hero scrolls away.
 */
export function RequestSpiral() {
  const cache = useRef<{ key: string; img: HTMLCanvasElement; r: number } | null>(null);
  const [fontsReady, setFontsReady] = useState(0);
  useEffect(() => {
    document.fonts?.ready.then(() => {
      cache.current = null;
      setFontsReady((n) => n + 1);
    });
  }, []);

  const ref = useCanvasLoop(({ ctx, w, h, t, scroll, still }) => {
    const cx = w * 0.56;
    const cy = h * 0.5;
    const reach = Math.hypot(Math.max(cx, w - cx), Math.max(cy, h - cy)) * 1.05;
    const key = `${Math.round(reach)}:${fontsReady}`;
    if (!cache.current || cache.current.key !== key) cache.current = { key, img: paintSpiral(reach), r: reach };
    const { img, r } = cache.current;
    const dive = ease((scroll - 0.5) * 2.2);
    const reveal = still ? 1 : ease(t / 1.8);
    ctx.save();
    ctx.translate(cx, cy);
    ctx.beginPath();
    ctx.arc(0, 0, Math.max(1, reveal * r * (1 + dive * 2)), 0, Math.PI * 2);
    ctx.clip();
    ctx.globalAlpha = 1 - dive * 0.85;
    ctx.rotate(-t * 0.045 - dive * 0.9);
    const s = 1 + dive * 2.4;
    ctx.scale(s, s);
    ctx.drawImage(img, -r, -r, r * 2, r * 2);
    ctx.restore();
  });

  return <canvas ref={ref} className="spiral" aria-hidden="true" />;
}

function paintSpiral(reach: number) {
  const dpr = Math.min(1.5, window.devicePixelRatio || 1);
  const size = Math.ceil(reach * 2 * dpr);
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const g = c.getContext("2d")!;
  g.scale(dpr, dpr);
  g.translate(reach, reach);
  g.textBaseline = "middle";
  const paper = cssVar("--paper") || "#eeebe3";
  const fail = cssVar("--fail") || "#d9432b";
  const family = fontFamily();
  // r = r0 * e^(k θ); font size grows with r so every ring keeps its spacing.
  const fsRatio = 0.072;
  const k = Math.log(1 + fsRatio * 1.32) / (Math.PI * 2);
  const step = fsRatio * 0.6;
  const text: { ch: string; bad: boolean }[] = [];
  for (const [line, bad] of LOG) for (const ch of `${line}    `) text.push({ ch, bad });
  let i = 0;
  for (let theta = 0; ; theta += step, i++) {
    const r = 5 * Math.exp(k * theta);
    if (r > reach) break;
    const fs = Math.max(2.5, r * fsRatio);
    const { ch, bad } = text[i % text.length];
    if (ch === " ") continue;
    g.save();
    g.rotate(theta);
    g.translate(r, 0);
    g.rotate(Math.PI / 2);
    g.font = `500 ${fs}px ${family}`;
    g.globalAlpha = Math.min(1, 0.25 + r / reach);
    g.fillStyle = bad ? fail : paper;
    g.fillText(ch, 0, 0);
    g.restore();
  }
  return c;
}

/**
 * A sphere of trial glyphs on a character grid. Each point is one trial; the
 * cluster that turns to × is the run's failing trials.
 */
export function TrialSphere() {
  const pts = useRef<{ x: number; y: number; z: number; ch: string; bad: boolean }[] | null>(null);
  if (!pts.current) {
    const rand = seeded(41);
    const n = 2600;
    const golden = Math.PI * (3 - Math.sqrt(5));
    const letters = "GETPOSTv1refundschargescustomers201404";
    const d = norm(0.55, -0.35, 0.76);
    pts.current = Array.from({ length: n }, (_, i) => {
      const y = 1 - (i / (n - 1)) * 2;
      const rr = Math.sqrt(1 - y * y);
      const th = golden * i;
      const x = Math.cos(th) * rr;
      const z = Math.sin(th) * rr;
      const bad = x * d[0] + y * d[1] + z * d[2] > 0.8;
      return { x, y, z, bad, ch: letters[Math.floor(rand() * letters.length)] };
    });
  }

  const ref = useCanvasLoop(({ ctx, w, h, t }) => {
    const cw = 7.4;
    const chh = 13;
    const cols = Math.floor(w / cw);
    const rows = Math.floor(h / chh);
    const R = Math.min(w / cw, (h / chh) * 1.75) * 0.42;
    const grid = new Map<number, { z: number; ch: string; bad: boolean }>();
    const a = t * 0.22;
    const tilt = 0.32;
    const [ca, sa, ct, st] = [Math.cos(a), Math.sin(a), Math.cos(tilt), Math.sin(tilt)];
    for (const p of pts.current!) {
      const x1 = p.x * ca + p.z * sa;
      const z1 = -p.x * sa + p.z * ca;
      const y2 = p.y * ct - z1 * st;
      const z2 = p.y * st + z1 * ct;
      const col = Math.round(cols / 2 + x1 * R);
      const row = Math.round(rows / 2 + (y2 * R) / 1.75);
      const key = row * 10000 + col;
      const cur = grid.get(key);
      if (!cur || cur.z < z2) grid.set(key, { z: z2, ch: p.ch, bad: p.bad });
    }
    const paper = cssVar("--paper") || "#eeebe3";
    const fail = cssVar("--fail") || "#d9432b";
    ctx.font = `500 11.5px ${fontFamily()}`;
    ctx.textBaseline = "top";
    for (const [key, g] of grid) {
      const row = Math.floor(key / 10000);
      const col = key - row * 10000;
      const front = (g.z + 1) / 2;
      const ch = g.bad && g.z > -0.1 ? "×" : front < 0.3 ? "." : front < 0.5 ? ":" : g.ch;
      const hit = g.bad && g.z > -0.1;
      ctx.globalAlpha = hit ? 0.55 + front * 0.45 : 0.14 + front * 0.8;
      ctx.fillStyle = hit ? fail : paper;
      ctx.fillText(ch, col * cw, row * chh);
    }
    ctx.globalAlpha = 1;
  });

  return <canvas ref={ref} className="sphere" aria-hidden="true" />;
}

function norm(x: number, y: number, z: number) {
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
}

/**
 * The seam between the light and dark halves of the page: a character field
 * that fills in from the bottom as it scrolls past.
 */
export function GlyphDissolve() {
  const glyphs = "POST/v1/refunds404GET200charge_idSILMAS×·:";
  const ref = useCanvasLoop(({ ctx, w, h, t, scroll }) => {
    const cw = 9;
    const chh = 15;
    const cols = Math.ceil(w / cw);
    const rows = Math.ceil(h / chh);
    const carbon = cssVar("--carbon") || "#222221";
    ctx.font = `500 11px ${fontFamily()}`;
    ctx.textBaseline = "top";
    const tick = Math.floor(t * 9);
    for (let row = 0; row < rows; row++) {
      const v = (row + 0.5) / rows;
      const edge = v * 1.45 - 0.32 + (scroll - 0.5) * 0.7;
      for (let col = 0; col < cols; col++) {
        const r = hash(col, row);
        const x = col * cw;
        const y = row * chh;
        if (row === rows - 1 || r < edge - 0.14) {
          ctx.fillStyle = carbon;
          ctx.fillRect(x, y, cw + 0.5, chh + 0.5);
        } else if (r < edge) {
          ctx.fillStyle = carbon;
          ctx.fillText(glyphs[(Math.floor(r * 997) + tick * (r > edge - 0.05 ? 1 : 0)) % glyphs.length], x, y);
        }
      }
    }
  });
  return <canvas ref={ref} className="dissolve" aria-hidden="true" />;
}

function hash(a: number, b: number) {
  let x = Math.imul(a * 374761393 + b * 668265263, 1274126177) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 1274126177) >>> 0;
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

export type Segment = { text: string; className?: string };

/**
 * Types its text out once it scrolls into view. Untyped characters are laid
 * out but transparent, so nothing shifts and screen readers get all of it.
 */
export function Typewriter({ segments, cps = 55 }: { segments: Segment[]; cps?: number }) {
  const total = segments.reduce((n, s) => n + s.text.length, 0);
  const [shown, setShown] = useState(total);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    setShown(0);
    const el = ref.current!;
    let timer = 0;
    const io = new IntersectionObserver(
      ([e]) => {
        if (!e.isIntersecting) return;
        io.disconnect();
        const start = performance.now();
        const tick = () => {
          const n = Math.min(total, Math.floor(((performance.now() - start) / 1000) * cps));
          setShown(n);
          if (n < total) timer = requestAnimationFrame(tick);
        };
        timer = requestAnimationFrame(tick);
      },
      { threshold: 0.4 },
    );
    io.observe(el);
    return () => {
      io.disconnect();
      cancelAnimationFrame(timer);
    };
  }, [total, cps]);

  let left = shown;
  return (
    <div ref={ref} className="typed">
      {segments.map((s, i) => {
        const vis = s.text.slice(0, Math.max(0, left));
        const rest = s.text.slice(vis.length);
        const caret = left >= 0 && left < s.text.length;
        left -= s.text.length;
        return (
          <span key={i}>
            {vis && <span className={s.className}>{vis}</span>}
            {caret && shown < total && <i className="caret" aria-hidden="true" />}
            {rest && <span className={`${s.className ?? ""} untyped`}>{rest}</span>}
          </span>
        );
      })}
    </div>
  );
}
