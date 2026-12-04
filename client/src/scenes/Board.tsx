import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { socket } from "../net/socket.ts";
import { shareInvite } from "../net/share.ts";
import {
  cellSize,
  clampAspect,
  frameOrigin,
  wellPlacedSet,
  type Game,
  type Piece as PieceData,
  type Player,
} from "../../../shared/types.ts";
import { buildGeometries, coverFit, type PieceGeometry } from "../puzzle/shape.ts";
import { SHADOW_MARGIN, usePieceBitmaps } from "../puzzle/bitmaps.ts";
import type { Completion } from "../App.tsx";

const CURSOR_MS = 45;
const MOVE_MS = 33; // ~30 envois / s pendant un glisser
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2.5;
const TRAY_THUMB = 64; // taille max d'une vignette du bac

type Interaction =
  | { mode: "idle" }
  | { mode: "pan"; panX: number; panY: number; ptrX: number; ptrY: number }
  | {
      mode: "drag";
      pieceId: string;
      group: number | null; // connu à l'accusé de saisie
      offCx: number;
      offCy: number;
      gx: number; // dernière position visée
      gy: number;
      sentGx: number; // dernière position envoyée
      sentGy: number;
    };

interface BoardProps {
  game: Game;
  myId: string;
  completion: Completion | null;
  onReplay: () => void;
  onLocalMove: (group: number, anchorId: string, gx: number, gy: number) => void;
}

export function Board({ game, myId, completion, onReplay, onLocalMove }: BoardProps) {
  const grid = game.grid!;
  const board = game.board!;
  const image = game.image!;
  const aspect = clampAspect(image.aspect);
  const { w: cellW, h: cellH } = cellSize(grid, aspect);
  const boardPxW = board.cols * cellW;
  const boardPxH = board.rows * cellH;
  const puzzleW = grid.cols * cellW;
  const puzzleH = grid.rows * cellH;
  const frame = frameOrigin(grid, board);
  const isHost = game.hostId === myId;

  // Fond « cover » calculé sur le vrai ratio de l'image (pas de déformation).
  const cover = useMemo(
    () => coverFit(puzzleW, puzzleH, image.aspect ?? aspect),
    [puzzleW, puzzleH, image.aspect, aspect]
  );
  const shapes = useMemo(
    () => buildGeometries(grid, { w: cellW, h: cellH }, cover),
    [grid.rows, grid.cols, cellW, cellH, cover]
  );

  // GIF animé : les pièces s'animent. On garde une image fixe (1re frame)
  // pour pouvoir couper l'animation sur les machines modestes.
  const isGif = image.url.startsWith("data:image/gif");
  const [animate, setAnimate] = useState(true);
  const still = useStillFrame(image.url, isGif);
  const displayUrl = isGif && !animate && still ? still : image.url;
  // Pièces pré-découpées pour les images fixes (et un GIF mis en pause).
  const bitmaps = usePieceBitmaps(displayUrl, shapes, !isGif || (!animate && !!still));
  const [showGuide, setShowGuide] = useState(false);
  const [inviteMsg, setInviteMsg] = useState("");
  const placed = useMemo(() => wellPlacedSet(game.pieces).size, [game.pieces]);
  const total = game.pieces.length;

  const canvasRef = useRef<HTMLDivElement>(null);
  const shelfRef = useRef<HTMLDivElement>(null);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  const panRef = useRef(pan);
  panRef.current = pan;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  const [showRef, setShowRef] = useState(true);
  const [refBig, setRefBig] = useState(false);
  const [moveMode, setMoveMode] = useState<"single" | "block">("single");
  // Shift/Ctrl : mode « bloc » momentané (le temps qu'on maintient la touche).
  const [modeKeyHeld, setModeKeyHeld] = useState(false);
  const modeKeyRef = useRef(false);
  const [endDismissed, setEndDismissed] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  // Reprise d'une pièce depuis le bac (glisser vers le plateau).
  const [trayDrag, setTrayDrag] = useState<{ pieceId: string; sx: number; sy: number } | null>(null);
  const trayDragRef = useRef(trayDrag);
  trayDragRef.current = trayDrag;

  const it = useRef<Interaction>({ mode: "idle" });
  const lastCursor = useRef(0);
  const lastMove = useRef(0);
  // Multi-touch : pointeurs actifs pour le pincer-zoomer.
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ dist: number; zoom: number } | null>(null);
  // Appui long tactile → envoie la pièce au bac (équivalent du clic droit).
  const longPress = useRef<{ timer: number; x: number; y: number } | null>(null);
  const trayLongPress = useRef<{ timer: number; x: number; y: number } | null>(null);
  const clearLongPress = useCallback(() => {
    if (longPress.current) {
      clearTimeout(longPress.current.timer);
      longPress.current = null;
    }
  }, []);

  // Cadre la vue sur tout le plateau, puzzle au centre de l'écran.
  const fitView = useCallback(() => {
    const el = canvasRef.current;
    if (!el) return;
    const vw = el.clientWidth;
    const vh = el.clientHeight;
    const z = clamp(
      Math.min(1.4, (vw * 0.94) / boardPxW, (vh * 0.8) / boardPxH),
      MIN_ZOOM,
      MAX_ZOOM
    );
    const cx = (frame.gx * cellW + puzzleW / 2) * z;
    const cy = (frame.gy * cellH + puzzleH / 2) * z;
    setZoom(z);
    setPan({ x: vw / 2 - cx, y: vh / 2 - cy });
  }, [boardPxW, boardPxH, frame.gx, frame.gy, cellW, cellH, puzzleW, puzzleH]);

  useLayoutEffect(fitView, [fitView]);

  // Raccourcis clavier : Échap ouvre le menu ; Shift/Ctrl active le mode
  // « bloc » de façon momentanée (seulement tant que la touche est maintenue),
  // pour éviter de rester coincé en mode bloc après une pression accidentelle.
  useEffect(() => {
    function setBlockKey(on: boolean) {
      modeKeyRef.current = on;
      setModeKeyHeld(on);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setMenuOpen((o) => !o);
        return;
      }
      if (e.key === "Shift" || e.key === "Control") setBlockKey(true);
    }
    function onKeyUp(e: KeyboardEvent) {
      if (e.key === "Shift" || e.key === "Control") setBlockKey(false);
    }
    // Si la fenêtre perd le focus touche enfoncée, on ne reste pas bloqué.
    function onBlur() {
      setBlockKey(false);
    }
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    function onWheel(e: WheelEvent) {
      e.preventDefault();
      const rect = el!.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const old = zoomRef.current;
      const next = clamp(old * (e.deltaY < 0 ? 1.12 : 1 / 1.12), MIN_ZOOM, MAX_ZOOM);
      const wx = (mx - panRef.current.x) / old;
      const wy = (my - panRef.current.y) / old;
      setPan({ x: mx - wx * next, y: my - wy * next });
      setZoom(next);
    }
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const toWorld = useCallback((clientX: number, clientY: number) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return {
      x: (clientX - rect.left - panRef.current.x) / zoomRef.current,
      y: (clientY - rect.top - panRef.current.y) / zoomRef.current,
    };
  }, []);

  // Envoie la position visée au serveur (limité à MOVE_MS sauf si `force`).
  function flushMove(cur: Extract<Interaction, { mode: "drag" }>, force: boolean) {
    const now = performance.now();
    if (!force && now - lastMove.current < MOVE_MS) return;
    const gx = Math.round(cur.gx * 100) / 100;
    const gy = Math.round(cur.gy * 100) / 100;
    if (gx === cur.sentGx && gy === cur.sentGy) return;
    cur.sentGx = gx;
    cur.sentGy = gy;
    lastMove.current = now;
    socket.emit("group:move", { pieceId: cur.pieceId, gx, gy });
  }

  const onPointerDown = useCallback(
    (e: ReactPointerEvent) => {
      if (e.button !== 0) return; // clic gauche seulement (droit = bac)
      canvasRef.current?.setPointerCapture(e.pointerId);
      pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

      // Deux doigts → pincer-zoomer : on annule toute autre interaction.
      if (pointers.current.size === 2) {
        clearLongPress();
        if (it.current.mode === "drag") {
          socket.emit("piece:drop", { pieceId: it.current.pieceId });
        }
        it.current = { mode: "idle" };
        const pts = [...pointers.current.values()];
        pinch.current = { dist: dist(pts[0], pts[1]), zoom: zoomRef.current };
        return;
      }
      if (pointers.current.size > 2) return;

      const el = (e.target as HTMLElement).closest("[data-piece-id]");
      const pieceId = (el as HTMLElement | null)?.dataset.pieceId;
      const piece = pieceId ? game.pieces.find((p) => p.id === pieceId) : undefined;
      const grabbable =
        piece &&
        !piece.tray &&
        game.status !== "completed" &&
        !(piece.heldBy && piece.heldBy !== myId);

      if (piece && grabbable) {
        // Touche maintenue → bloc ; sinon le mode choisi par le bouton.
        const single = !modeKeyRef.current && moveMode === "single";
        const w = toWorld(e.clientX, e.clientY);
        it.current = {
          mode: "drag",
          pieceId: piece.id,
          group: null,
          offCx: piece.gx - w.x / cellW,
          offCy: piece.gy - w.y / cellH,
          gx: piece.gx,
          gy: piece.gy,
          sentGx: piece.gx,
          sentGy: piece.gy,
        };
        socket.emit("piece:grab", { pieceId: piece.id, single }, (res) => {
          const cur = it.current;
          if (cur.mode !== "drag" || cur.pieceId !== piece.id) return;
          if (!res.ok || res.group === undefined) {
            it.current = { mode: "idle" };
            return;
          }
          cur.group = res.group;
          // Rattrape le mouvement fait pendant l'attente de l'accusé.
          onLocalMove(res.group, cur.pieceId, cur.gx, cur.gy);
          flushMove(cur, true);
        });
        // Appui long (tactile) → envoie la pièce au bac.
        if (e.pointerType === "touch") {
          longPress.current = {
            x: e.clientX,
            y: e.clientY,
            timer: window.setTimeout(() => {
              socket.emit("piece:tray", { pieceId: piece.id });
              it.current = { mode: "idle" };
              longPress.current = null;
            }, 500),
          };
        }
      } else {
        it.current = {
          mode: "pan",
          panX: panRef.current.x,
          panY: panRef.current.y,
          ptrX: e.clientX,
          ptrY: e.clientY,
        };
      }
    },
    [game.status, game.pieces, myId, cellW, cellH, toWorld, moveMode, clearLongPress, onLocalMove]
  );

  const onPointerMove = useCallback(
    (e: ReactPointerEvent) => {
      if (pointers.current.has(e.pointerId)) {
        pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }

      // Pincer-zoomer : deux doigts pilotent le zoom autour de leur milieu.
      if (pinch.current && pointers.current.size >= 2) {
        const pts = [...pointers.current.values()];
        const next = clamp(
          (pinch.current.zoom * dist(pts[0], pts[1])) / pinch.current.dist,
          MIN_ZOOM,
          MAX_ZOOM
        );
        const rect = canvasRef.current!.getBoundingClientRect();
        const cx = (pts[0].x + pts[1].x) / 2 - rect.left;
        const cy = (pts[0].y + pts[1].y) / 2 - rect.top;
        const old = zoomRef.current;
        const wx = (cx - panRef.current.x) / old;
        const wy = (cy - panRef.current.y) / old;
        setPan({ x: cx - wx * next, y: cy - wy * next });
        setZoom(next);
        return;
      }

      const w = toWorld(e.clientX, e.clientY);
      const now = performance.now();
      if (now - lastCursor.current > CURSOR_MS) {
        lastCursor.current = now;
        socket.emit("cursor:move", { x: Math.round(w.x), y: Math.round(w.y) });
      }

      // Annule l'appui long si le doigt s'éloigne (c'est un glisser).
      if (longPress.current) {
        const ddx = e.clientX - longPress.current.x;
        const ddy = e.clientY - longPress.current.y;
        if (ddx * ddx + ddy * ddy > 100) clearLongPress();
      }

      const cur = it.current;
      if (cur.mode === "drag") {
        // Déplacement libre (pas de cases) : affiché tout de suite chez soi,
        // envoyé au serveur à cadence limitée.
        cur.gx = w.x / cellW + cur.offCx;
        cur.gy = w.y / cellH + cur.offCy;
        if (cur.group === null) return;
        onLocalMove(cur.group, cur.pieceId, cur.gx, cur.gy);
        flushMove(cur, false);
      } else if (cur.mode === "pan") {
        setPan({
          x: cur.panX + (e.clientX - cur.ptrX),
          y: cur.panY + (e.clientY - cur.ptrY),
        });
      }
    },
    [toWorld, cellW, cellH, clearLongPress, onLocalMove]
  );

  const onPointerUp = useCallback(
    (e: ReactPointerEvent) => {
      pointers.current.delete(e.pointerId);
      clearLongPress();
      canvasRef.current?.releasePointerCapture(e.pointerId);

      // Fin du pincer-zoomer : on ignore le drop tant que 2 doigts sont posés.
      if (pinch.current) {
        if (pointers.current.size < 2) pinch.current = null;
        it.current = { mode: "idle" };
        return;
      }

      const cur = it.current;
      if (cur.mode === "drag") {
        if (cur.group !== null) flushMove(cur, true); // position finale exacte
        socket.emit("piece:drop", { pieceId: cur.pieceId });
      }
      it.current = { mode: "idle" };
    },
    [clearLongPress]
  );

  // Clic droit : envoie la pièce dans le bac partagé.
  const onContextMenu = useCallback(
    (e: ReactMouseEvent) => {
      e.preventDefault();
      const el = (e.target as HTMLElement).closest("[data-piece-id]");
      const pieceId = (el as HTMLElement | null)?.dataset.pieceId;
      const piece = pieceId ? game.pieces.find((p) => p.id === pieceId) : undefined;
      if (!piece || piece.tray) return;
      if (piece.heldBy && piece.heldBy !== myId) return;
      socket.emit("piece:tray", { pieceId: piece.id });
    },
    [game.pieces, myId]
  );

  // --- Reprise depuis le bac ---
  function onTrayDown(e: ReactPointerEvent, pieceId: string) {
    if (e.button !== 0) return;
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setTrayDrag({ pieceId, sx: e.clientX, sy: e.clientY });
    // Appui long (tactile) → remet la pièce en jeu au hasard.
    if (e.pointerType === "touch") {
      trayLongPress.current = {
        x: e.clientX,
        y: e.clientY,
        timer: window.setTimeout(() => {
          setTrayDrag(null);
          trayLongPress.current = null;
          onTrayReturn(pieceId);
        }, 500),
      };
    }
  }
  function onTrayMove(e: ReactPointerEvent) {
    if (trayLongPress.current) {
      const ddx = e.clientX - trayLongPress.current.x;
      const ddy = e.clientY - trayLongPress.current.y;
      if (ddx * ddx + ddy * ddy > 100) {
        clearTimeout(trayLongPress.current.timer);
        trayLongPress.current = null;
      }
    }
    if (!trayDragRef.current) return;
    setTrayDrag((d) => (d ? { ...d, sx: e.clientX, sy: e.clientY } : d));
  }
  function onTrayUp(e: ReactPointerEvent) {
    if (trayLongPress.current) {
      clearTimeout(trayLongPress.current.timer);
      trayLongPress.current = null;
    }
    const d = trayDragRef.current;
    setTrayDrag(null);
    if (!d) return;
    const shelf = shelfRef.current?.getBoundingClientRect();
    const overShelf = shelf && e.clientY >= shelf.top;
    if (!overShelf) {
      // Le fantôme est centré sur le pointeur : origine de la pièce = -½ case.
      const w = toWorld(e.clientX, e.clientY);
      const gx = Math.round((w.x / cellW - 0.5) * 100) / 100;
      const gy = Math.round((w.y / cellH - 0.5) * 100) / 100;
      socket.emit("piece:untray", { pieceId: d.pieceId, gx, gy });
    }
  }

  // Clic droit sur une pièce du bac : le serveur la repose sur une case
  // valide au hasard (remise en jeu).
  function onTrayReturn(pieceId: string) {
    socket.emit("piece:untray-random", { pieceId });
  }

  const trayPieces = game.pieces
    .filter((p) => p.tray)
    .sort((a, b) => a.trayOrder - b.trayOrder);

  return (
    <div className="game">
      <div
        className="canvas"
        ref={canvasRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onContextMenu={onContextMenu}
      >
        <div
          className="world"
          style={{
            width: boardPxW,
            height: boardPxH,
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
          }}
        >
          <div
            className={`puzzle-frame${showGuide ? " guide" : ""}`}
            style={{
              left: frame.gx * cellW,
              top: frame.gy * cellH,
              width: puzzleW,
              height: puzzleH,
              backgroundImage: showGuide ? `url(${displayUrl})` : undefined,
              backgroundSize: `${cover.w}px ${cover.h}px`,
              backgroundPosition: `${cover.x}px ${cover.y}px`,
            }}
          />
          <PiecesLayer
            pieces={game.pieces}
            shapes={shapes}
            cellW={cellW}
            cellH={cellH}
            url={displayUrl}
            bitmaps={bitmaps}
            myId={myId}
            players={game.players}
            lite={isGif && animate}
          />
        </div>
      </div>

      {/* Curseurs des autres joueurs, en espace écran. */}
      <CursorsLayer pan={pan} zoom={zoom} players={game.players} myId={myId} />

      {/* HUD flottant */}
      <div className="overlay hud">
        <div className="hud-panel top-left">
          <button
            className="hud-code"
            title="Partager le lien d'invitation"
            onClick={async () => {
              const res = await shareInvite(game.id);
              if (res === "shared") return;
              setInviteMsg(res === "copied" ? "Lien copié ✓" : "Copie impossible");
              setTimeout(() => setInviteMsg(""), 1600);
            }}
          >
            Code {game.id} {inviteMsg ? `· ${inviteMsg}` : "· Inviter 🔗"}
          </button>
          <div className="hud-progress" title="Pièces bien placées">
            <div className="bar">
              <div
                className="bar-fill"
                style={{ width: `${total ? (placed / total) * 100 : 0}%` }}
              />
            </div>
            <span>
              {placed} / {total}
            </span>
          </div>
        </div>

        <div className="hud-panel top-right">
          <div className="players-inline">
            {Object.values(game.players).map((p) => (
              <span key={p.id} className="player-chip" title={p.pseudo}>
                <span className="dot" style={{ background: p.color }} />
                {p.pseudo}
                {p.id === myId && " (toi)"}
                <span className="chip-score">{p.piecesPlaced}</span>
              </span>
            ))}
          </div>
          <div className="controls">
            <button
              className={`btn small mode ${
                modeKeyHeld || moveMode === "block" ? "block" : "single"
              }`}
              onClick={() =>
                setMoveMode((m) => (m === "single" ? "block" : "single"))
              }
              title="Sens du glisser. Maintenir Shift ou Ctrl force le mode bloc."
            >
              {modeKeyHeld || moveMode === "block" ? "🟦 Bloc" : "🧩 Pièce"}
            </button>
            <button className="btn small" onClick={() => zoomBy(0.8)}>
              −
            </button>
            <button className="btn small" onClick={() => zoomBy(1.25)}>
              +
            </button>
            <button className="btn small" onClick={fitView} title="Recentrer sur le puzzle">
              ⤢
            </button>
            <button className="btn small" onClick={() => setMenuOpen(true)}>
              Menu
            </button>
          </div>
        </div>

        {showRef && (
          <div
            className={`reference${refBig ? " big" : ""}`}
            onClick={() => setRefBig((b) => !b)}
            title={refBig ? "Réduire le modèle" : "Agrandir le modèle"}
          >
            <img src={displayUrl} alt="Modèle" style={{ aspectRatio: `${puzzleW} / ${puzzleH}` }} />
            <span>Modèle {refBig ? "▾" : "▸"}</span>
          </div>
        )}

        {/* Bac partagé */}
        <div
          className={`tray-shelf${showRef && refBig ? " shifted" : ""}`}
          ref={shelfRef}
        >
          <span className="tray-label">
            Bac {trayPieces.length > 0 ? `(${trayPieces.length})` : ""}
          </span>
          <div className="tray-items">
            {trayPieces.map((p) => (
              <TrayPiece
                key={p.id}
                id={p.id}
                geom={shapes.get(p.id)!}
                url={displayUrl}
                src={bitmaps?.get(p.id)}
                dragging={trayDrag?.pieceId === p.id}
                onDown={onTrayDown}
                onMove={onTrayMove}
                onUp={onTrayUp}
                onReturn={onTrayReturn}
              />
            ))}
          </div>
        </div>
      </div>

      {/* Fantôme suivant le curseur pendant la reprise. */}
      {trayDrag &&
        (() => {
          const geom = shapes.get(trayDrag.pieceId);
          if (!geom) return null;
          const s = TRAY_THUMB / Math.max(geom.boxW, geom.boxH);
          return (
            <div
              className="tray-ghost"
              style={{
                left: trayDrag.sx,
                top: trayDrag.sy,
                width: geom.boxW * s,
                height: geom.boxH * s,
              }}
            >
              <PieceThumb
                geom={geom}
                scale={s}
                url={displayUrl}
                src={bitmaps?.get(trayDrag.pieceId)}
                shadow="drop-shadow(0 3px 5px rgba(0,0,0,0.6))"
              />
            </div>
          );
        })()}

      {menuOpen && (
        <div className="menu-overlay" onClick={() => setMenuOpen(false)}>
          <div className="menu-card card" onClick={(e) => e.stopPropagation()}>
            <h2>Menu</h2>
            <ul className="shortcuts">
              <li>
                <kbd>Shift</kbd> / <kbd>Ctrl</kbd> (maintenir) Déplacer le bloc entier
              </li>
              <li>
                <kbd>Clic droit</kbd> / <kbd>Appui long</kbd> Envoyer la pièce au bac
                / Reprendre la pièce du bac
              </li>
              <li>
                <kbd>Molette</kbd> / <kbd>Pincer</kbd> Zoomer
              </li>
              <li>
                <kbd>Échap</kbd> Ouvrir / fermer ce menu
              </li>
            </ul>
            <label className="menu-toggle">
              <input
                type="checkbox"
                checked={showRef}
                onChange={(e) => setShowRef(e.target.checked)}
              />
              Afficher le modèle
            </label>
            <label className="menu-toggle">
              <input
                type="checkbox"
                checked={showGuide}
                onChange={(e) => setShowGuide(e.target.checked)}
              />
              Image fantôme dans le cadre
            </label>
            {isGif && (
              <label className="menu-toggle">
                <input
                  type="checkbox"
                  checked={animate}
                  onChange={(e) => setAnimate(e.target.checked)}
                />
                Animer le GIF (décocher si ça rame)
              </label>
            )}
            <div className="menu-actions">
              <button className="btn" onClick={() => setMenuOpen(false)}>
                Reprendre
              </button>
              <button className="btn primary" onClick={() => location.assign("/")}>
                Quitter
              </button>
            </div>
          </div>
        </div>
      )}

      {game.status === "completed" && !endDismissed && (
        <EndScreen
          game={game}
          completion={completion}
          isHost={isHost}
          onReplay={onReplay}
          onDismiss={() => setEndDismissed(true)}
        />
      )}
    </div>
  );

  function zoomBy(factor: number) {
    const el = canvasRef.current;
    if (!el) return;
    const cx = el.clientWidth / 2;
    const cy = el.clientHeight / 2;
    const old = zoomRef.current;
    const next = clamp(old * factor, MIN_ZOOM, MAX_ZOOM);
    const wx = (cx - panRef.current.x) / old;
    const wy = (cy - panRef.current.y) / old;
    setPan({ x: cx - wx * next, y: cy - wy * next });
    setZoom(next);
  }
}

// --- Couche des pièces (mémoïsée : ne se re-rend pas pendant pan / zoom) ---

const PiecesLayer = memo(function PiecesLayer({
  pieces,
  shapes,
  cellW,
  cellH,
  url,
  bitmaps,
  myId,
  players,
  lite,
}: {
  pieces: PieceData[];
  shapes: Map<string, PieceGeometry>;
  cellW: number;
  cellH: number;
  url: string;
  bitmaps: Map<string, string> | null;
  myId: string;
  players: Record<string, Player>;
  lite: boolean;
}) {
  return (
    <>
      {pieces.map((p) => {
        if (p.tray) return null; // au bac : pas sur le plateau
        const geom = shapes.get(p.id)!;
        return (
          <Piece
            key={p.id}
            id={p.id}
            left={p.gx * cellW - geom.pad}
            top={p.gy * cellH - geom.pad}
            geom={geom}
            url={url}
            src={bitmaps?.get(p.id)}
            mine={p.heldBy === myId}
            holderColor={p.heldBy ? players[p.heldBy]?.color : undefined}
            lite={lite}
          />
        );
      })}
    </>
  );
});

// --- Pièce sur le plateau (mémoïsée) ---
// Deux calques : l'enveloppe porte l'ombre / la couleur du joueur (un filtre
// sur l'élément découpé serait lui-même découpé, donc invisible), la face
// porte la découpe et l'image. Seule la face capte le pointeur.
// Avec un bitmap pré-découpé (forme + ombre déjà dedans), l'enveloppe affiche
// le bitmap et la face, vide, ne sert plus qu'à capter le pointeur.

interface PieceProps {
  id: string;
  left: number;
  top: number;
  geom: PieceGeometry;
  url: string;
  src?: string; // bitmap pré-découpé, sinon rendu CSS (GIF animé)
  mine: boolean;
  holderColor?: string;
  lite: boolean; // GIF animé : pas d'ombre sur les pièces au repos (coûteux)
}

const Piece = memo(function Piece({
  id,
  left,
  top,
  geom,
  url,
  src,
  mine,
  holderColor,
  lite,
}: PieceProps) {
  const heldByOther = !!holderColor && !mine;
  const glow = holderColor
    ? `drop-shadow(0 0 2px ${holderColor}) drop-shadow(0 0 3px ${holderColor})`
    : undefined;
  const M = src ? SHADOW_MARGIN : 0;
  const filter = src
    ? glow
    : holderColor
      ? `${glow} drop-shadow(0 4px 6px rgba(0,0,0,0.5))`
      : lite
        ? undefined
        : "drop-shadow(0 1px 2px rgba(0,0,0,0.55))";
  return (
    <div
      className={`piece${mine ? " mine" : ""}`}
      data-piece-id={id}
      style={{
        left: left - M,
        top: top - M,
        width: geom.boxW + 2 * M,
        height: geom.boxH + 2 * M,
        filter,
        zIndex: mine ? 1000 : heldByOther ? 500 : 10,
        ...(src && { backgroundImage: `url(${src})`, backgroundSize: "100% 100%" }),
      }}
    >
      <div
        className="piece-face"
        style={{
          inset: M,
          ...(!src && {
            backgroundImage: `url(${url})`,
            backgroundSize: `${geom.bgW}px ${geom.bgH}px`,
            backgroundPosition: `${geom.bgX}px ${geom.bgY}px`,
          }),
          clipPath: geom.clip,
          WebkitClipPath: geom.clip,
          pointerEvents: heldByOther ? "none" : "auto",
          cursor: mine ? "grabbing" : "grab",
        }}
      />
    </div>
  );
});

// --- Vignette d'une pièce (bac, fantôme de reprise) ---

function PieceThumb({
  geom,
  scale,
  url,
  src,
  shadow,
}: {
  geom: PieceGeometry;
  scale: number;
  url: string;
  src?: string;
  shadow: string;
}) {
  if (src) {
    const M = SHADOW_MARGIN * scale;
    return (
      <img
        src={src}
        alt=""
        draggable={false}
        style={{
          position: "absolute",
          left: -M,
          top: -M,
          width: geom.boxW * scale + 2 * M,
          height: geom.boxH * scale + 2 * M,
          pointerEvents: "none",
        }}
      />
    );
  }
  return (
    <div
      style={{
        width: geom.boxW,
        height: geom.boxH,
        transform: `scale(${scale})`,
        transformOrigin: "top left",
        backgroundImage: `url(${url})`,
        backgroundSize: `${geom.bgW}px ${geom.bgH}px`,
        backgroundPosition: `${geom.bgX}px ${geom.bgY}px`,
        clipPath: geom.clip,
        WebkitClipPath: geom.clip,
        filter: shadow,
        pointerEvents: "none",
      }}
    />
  );
}

// --- Vignette d'une pièce dans le bac ---

function TrayPiece({
  id,
  geom,
  url,
  src,
  dragging,
  onDown,
  onMove,
  onUp,
  onReturn,
}: {
  id: string;
  geom: PieceGeometry;
  url: string;
  src?: string;
  dragging: boolean;
  onDown: (e: ReactPointerEvent, id: string) => void;
  onMove: (e: ReactPointerEvent) => void;
  onUp: (e: ReactPointerEvent) => void;
  onReturn: (id: string) => void;
}) {
  const s = TRAY_THUMB / Math.max(geom.boxW, geom.boxH);
  return (
    <div
      className="tray-piece"
      style={{ width: geom.boxW * s, height: geom.boxH * s, opacity: dragging ? 0.3 : 1 }}
      onPointerDown={(e) => onDown(e, id)}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onContextMenu={(e) => {
        e.preventDefault();
        onReturn(id);
      }}
      title="Glisse sur le plateau, ou clic droit pour la remettre en jeu"
    >
      <PieceThumb
        geom={geom}
        scale={s}
        url={url}
        src={src}
        shadow="drop-shadow(0 1px 2px rgba(0,0,0,0.55))"
      />
    </div>
  );
}

// --- Curseur d'un autre joueur ---

function Cursor({
  x,
  y,
  color,
  pseudo,
}: {
  x: number;
  y: number;
  color: string;
  pseudo: string;
}) {
  return (
    <div className="cursor" style={{ left: x, top: y }}>
      <svg width="18" height="18" viewBox="0 0 18 18">
        <path
          d="M2 2 L2 14 L6 10 L9 16 L11 15 L8 9 L14 9 Z"
          fill={color}
          stroke="white"
          strokeWidth="1"
        />
      </svg>
      <span className="cursor-label" style={{ background: color }}>
        {pseudo}
      </span>
    </div>
  );
}

// --- Curseurs des autres joueurs (état local : n'entraîne pas le plateau) ---

function CursorsLayer({
  pan,
  zoom,
  players,
  myId,
}: {
  pan: { x: number; y: number };
  zoom: number;
  players: Record<string, Player>;
  myId: string;
}) {
  const [cursors, setCursors] = useState<Record<string, { x: number; y: number }>>({});

  useEffect(() => {
    function onCursor({ playerId, x, y }: { playerId: string; x: number; y: number }) {
      setCursors((prev) => ({ ...prev, [playerId]: { x, y } }));
    }
    socket.on("cursor:update", onCursor);
    return () => {
      socket.off("cursor:update", onCursor);
    };
  }, []);

  return (
    <div className="overlay cursors">
      {Object.entries(cursors).map(([pid, pos]) => {
        if (pid === myId) return null;
        const player = players[pid];
        if (!player) return null; // joueur parti
        return (
          <Cursor
            key={pid}
            x={pan.x + pos.x * zoom}
            y={pan.y + pos.y * zoom}
            color={player.color}
            pseudo={player.pseudo}
          />
        );
      })}
    </div>
  );
}

// Première image d'un GIF, figée (pour couper l'animation à la demande).
function useStillFrame(url: string, enabled: boolean): string | null {
  const [still, setStill] = useState<string | null>(null);
  useEffect(() => {
    setStill(null);
    if (!enabled) return;
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(img, 0, 0);
      setStill(canvas.toDataURL("image/png"));
    };
    img.src = url;
    return () => {
      cancelled = true;
    };
  }, [url, enabled]);
  return still;
}

// --- Écran de fin ---

function EndScreen({
  game,
  completion,
  isHost,
  onReplay,
  onDismiss,
}: {
  game: Game;
  completion: Completion | null;
  isHost: boolean;
  onReplay: () => void;
  onDismiss: () => void;
}) {
  const durationMs =
    completion?.durationMs ??
    (game.completedAt ? game.completedAt - game.createdAt : 0);
  const contributions =
    completion?.contributions ??
    Object.fromEntries(
      Object.values(game.players).map((p) => [p.id, p.piecesPlaced])
    );
  const ranking = Object.entries(contributions)
    .map(([id, count]) => ({ id, count, player: game.players[id] }))
    .sort((a, b) => b.count - a.count);

  return (
    <div className="end-overlay">
      <div className="end-card card">
        <h2>Puzzle terminé ! 🎉</h2>
        <img className="end-image" src={game.image!.url} alt="Puzzle résolu" />
        <p className="end-time">Temps : {formatDuration(durationMs)}</p>
        <h3>Contributions</h3>
        <ul className="end-ranking">
          {ranking.map(({ id, count, player }) => (
            <li key={id}>
              <span className="dot" style={{ background: player?.color ?? "#888" }} />
              <span className="pseudo">{player?.pseudo ?? "Joueur parti"}</span>
              <span className="count">{count} pièces</span>
            </li>
          ))}
        </ul>
        <div className="end-actions">
          <button className="btn" onClick={onDismiss}>
            Revoir le puzzle
          </button>
          {isHost && (
            <button className="btn primary" onClick={onReplay}>
              Nouvelle partie
            </button>
          )}
        </div>
        {!isHost && <p className="hint">L'hôte peut lancer une nouvelle partie.</p>}
      </div>
    </div>
  );
}

function clamp(v: number, min: number, max: number) {
  return Math.min(Math.max(v, min), max);
}

function dist(a: { x: number; y: number }, b: { x: number; y: number }) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function formatDuration(ms: number) {
  const total = Math.round(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m} min ${s.toString().padStart(2, "0")} s`;
}
