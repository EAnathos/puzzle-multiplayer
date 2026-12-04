// Pré-découpe des pièces en bitmaps (une fois par partie).
// Sans ça, chaque pièce affiche l'image entière en fond + un clip-path + un
// filtre drop-shadow : à chaque zoom/pan, le navigateur re-pixellise l'image
// (souvent un SVG) et recalcule l'ombre pour des centaines d'éléments.
// Ici, la forme et l'ombre sont « cuites » dans un petit PNG par pièce.
// Pas pour un GIF animé : un bitmap figerait l'animation.

import { useEffect, useState } from "react";
import type { PieceGeometry } from "./shape.ts";

// Budget mémoire total des bitmaps (pixels), pour les grosses grilles.
const PIXEL_BUDGET = 16_000_000;

// Canvas en mémoire CPU : avec un canvas GPU, chaque toBlob() relit la carte
// graphique et fige la page (~0,8 s au lancement d'une partie Difficile).
const CPU_2D: CanvasRenderingContext2DSettings = { willReadFrequently: true };

// Marge autour de la boîte de la pièce pour que l'ombre ne soit pas rognée.
export const SHADOW_MARGIN = 4;

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

function toBlobUrl(canvas: HTMLCanvasElement): Promise<string> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(URL.createObjectURL(b)) : reject(new Error("toBlob"))));
  });
}

export async function buildPieceBitmaps(
  url: string,
  shapes: Map<string, PieceGeometry>
): Promise<Map<string, string>> {
  const img = await loadImage(url);
  const first = shapes.values().next().value as PieceGeometry;
  const { bgW, bgH, boxW, boxH } = first;

  // Résolution : assez pour zoomer net sur écran haute densité, dans le budget.
  const wanted = Math.min(3, Math.max(1.5, devicePixelRatio * 1.5));
  const M = SHADOW_MARGIN;
  const R = Math.min(
    wanted,
    Math.sqrt(PIXEL_BUDGET / (shapes.size * (boxW + 2 * M) * (boxH + 2 * M)))
  );

  // Image complète pixellisée une seule fois (étirée comme le faisait le fond CSS).
  const full = document.createElement("canvas");
  full.width = Math.round(bgW * R);
  full.height = Math.round(bgH * R);
  full.getContext("2d", CPU_2D)!.drawImage(img, 0, 0, full.width, full.height);

  const sw = boxW + 2 * M;
  const sh = boxH + 2 * M;
  const pw = Math.ceil(sw * R);
  const ph = Math.ceil(sh * R);

  // L'ombre est floue : on la calcule en résolution 1 puis on l'agrandit
  // (shadowBlur coûte cher, proportionnellement au nombre de pixels).
  const shadow = document.createElement("canvas");
  shadow.width = sw;
  shadow.height = sh;
  const sctx = shadow.getContext("2d", CPU_2D)!;
  const OFF = 10_000; // forme dessinée hors champ : seule son ombre est visible
  sctx.shadowColor = "rgba(0,0,0,0.55)";
  sctx.shadowBlur = 3;
  sctx.shadowOffsetX = OFF;
  sctx.shadowOffsetY = 2;

  const out = new Map<string, string>();
  const jobs: Promise<void>[] = [];
  let n = 0;
  for (const [id, g] of shapes) {
    const path = new Path2D(g.d);

    // 1. Ombre portée (équivalent de drop-shadow(0 2px 3px rgba(0,0,0,.55))).
    sctx.setTransform(1, 0, 0, 1, 0, 0);
    sctx.clearRect(0, 0, sw, sh);
    sctx.setTransform(1, 0, 0, 1, M - OFF, M);
    sctx.fill(path);

    const piece = document.createElement("canvas");
    piece.width = pw;
    piece.height = ph;
    const pctx = piece.getContext("2d", CPU_2D)!;
    pctx.drawImage(shadow, 0, 0, pw, ph);

    // 2. Découpe : la portion d'image, masquée par la forme de la pièce.
    pctx.setTransform(R, 0, 0, R, M * R, M * R);
    pctx.clip(path);
    pctx.drawImage(full, -g.bgX * R, -g.bgY * R, boxW * R, boxH * R, 0, 0, boxW, boxH);

    jobs.push(toBlobUrl(piece).then((u) => void out.set(id, u)));
    // Rend la main au navigateur régulièrement : le plateau reste affiché.
    if (++n % 40 === 0) await new Promise((r) => setTimeout(r));
  }
  await Promise.all(jobs);
  return out;
}

// Bitmaps des pièces pour l'image et la grille courantes (null tant que pas
// prêts, ou si désactivé).
export function usePieceBitmaps(
  url: string,
  shapes: Map<string, PieceGeometry>,
  enabled: boolean
): Map<string, string> | null {
  const [bitmaps, setBitmaps] = useState<Map<string, string> | null>(null);
  useEffect(() => {
    let cancelled = false;
    let made: Map<string, string> | null = null;
    setBitmaps(null);
    if (!enabled) return;
    buildPieceBitmaps(url, shapes).then(
      (m) => {
        made = m;
        if (cancelled) m.forEach((u) => URL.revokeObjectURL(u));
        else setBitmaps(m);
      },
      () => {} // échec : on garde le rendu CSS de repli
    );
    return () => {
      cancelled = true;
      made?.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [url, shapes, enabled]);
  return bitmaps;
}
