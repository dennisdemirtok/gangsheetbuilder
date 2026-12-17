import { useEffect, useMemo, useState } from "react";
import {
  useEditorStore,
  groupImages,
  type EditorImage,
  type ImageGroup,
} from "../../store/editorStore";
import {
  calculateDisplayDpi,
  getDpiLevel,
  isVectorDesign,
  DPI_LEVEL_COLORS,
  DPI_LEVEL_LABELS,
  cmText,
} from "../../utils/units";
import { freeCapacityFor, imageBbox } from "../../utils/layout";
import { cropDesign, removeBg, getAppProxyUrl, sharpenDesign, type SharpenedDesign } from "../../services/api";
import { MAX_COPIES } from "../../config/sheets";
import { theme } from "../../styles/theme";
import { useSheetStats } from "../../utils/sheetStats";
import { isPhoneScreenshot } from "../../utils/screenshot";
import { showToast } from "../../utils/toast";
import { NumberInput } from "../Fields/NumberInput";
import { AddSizeForm, ADD_SIZE_LABEL } from "./AddSize";

export function ImageList() {
  const { images, selectedImageId } = useEditorStore();

  const groups = useMemo(() => groupImages(images), [images]);
  const stats = useSheetStats();

  if (groups.length === 0) {
    return (
      <p
        style={{
          color: theme.textDim,
          fontSize: 13,
          textAlign: "center",
          padding: 20,
        }}
      >
        Inga designs uppladdade.
      </p>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <WhiteBackgroundBar groups={groups} />
      {groups.map((group) => (
        <GroupItem
          key={group.groupId}
          group={group}
          isSelected={group.members.some((m) => m.id === selectedImageId)}
          hasOverlap={group.members.some((m) => stats.overlappingIds.has(m.id))}
          isOutside={group.members.some((m) => stats.outsideIds.has(m.id))}
        />
      ))}
    </div>
  );
}

/**
 * One click for every design with a background left on — white, black or a
 * colour. Taking them off one by one was the step customers skipped, and a
 * background prints as a box.
 */
export function WhiteBackgroundBar({ groups }: { groups: ImageGroup[] }) {
  const updateGroup = useEditorStore((s) => s.updateGroup);
  const [busy, setBusy] = useState(false);
  // bgRemoved is also set for files that came in transparent — an EPS
  // with a white box inside a transparent margin is one — so check for an
  // actual background-free version instead.
  // A background the customer chose to print is not one to nag about.
  const white = groups.filter(
    (g) =>
      (g.master.hasWhiteBackground || g.master.backgroundColor) &&
      !g.master.bgRemovedUrl &&
      !g.master.keepBackground,
  );
  if (white.length === 0) return null;

  const removeAll = async () => {
    setBusy(true);
    let failed = 0;
    const base = getAppProxyUrl();
    const queue = [...white];
    const worker = async () => {
      while (queue.length > 0) {
        const group = queue.shift()!;
        try {
          const result = await removeBg(group.master.dbId || group.master.id);
          const url = result.bgRemovedUrl.startsWith("/") ? base + result.bgRemovedUrl : result.bgRemovedUrl;
          updateGroup(group.groupId, {
            bgRemoved: true,
            bgRemovedUrl: url,
            hasWhiteBackground: false,
            backgroundColor: undefined,
            keepBackground: false,
          });
        } catch {
          failed++;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, white.length) }, worker));
    setBusy(false);
    if (failed > 0) showToast(`Bakgrunden kunde inte tas bort på ${failed} motiv.`, "error");
  };

  return (
    <div
      style={{
        padding: "8px 10px",
        borderRadius: theme.radiusSm,
        background: theme.warningBg,
        color: theme.warning,
        fontSize: 11.5,
        display: "flex",
        alignItems: "center",
        gap: 8,
      }}
    >
      <span style={{ flex: 1 }}>
        {white.length === 1 ? "1 motiv har" : `${white.length} motiv har`} en
        bakgrund, som trycks som en ruta runt motivet.
      </span>
      <button
        onClick={() => void removeAll()}
        disabled={busy}
        style={{
          flexShrink: 0,
          padding: "5px 9px",
          border: "none",
          borderRadius: 6,
          background: theme.warning,
          color: "#fff",
          fontSize: 11.5,
          fontWeight: 600,
          fontFamily: theme.fontFamily,
          cursor: busy ? "wait" : "pointer",
        }}
      >
        {busy ? "Tar bort…" : white.length > 1 ? "Ta bort på alla" : "Ta bort"}
      </button>
    </div>
  );
}

/** Take the white background off a design, on every copy. Throws when it fails. */
export async function removeGroupBackground(
  group: ImageGroup,
  updateGroup: (groupId: string, updates: Partial<EditorImage>) => void,
) {
  const image = group.master;
  const result = await removeBg(image.dbId || image.id);
  const base = getAppProxyUrl();
  const bgUrl = result.bgRemovedUrl.startsWith("/") ? base + result.bgRemovedUrl : result.bgRemovedUrl;
  updateGroup(group.groupId, {
    bgRemoved: true,
    bgRemovedUrl: bgUrl,
    hasWhiteBackground: false,
    backgroundColor: undefined,
    keepBackground: false,
  });
}

/**
 * Print the background after all, on every copy: the file as uploaded.
 * The guide took a white background off by itself, and once the design was
 * on the sheet there was no way back (a white box behind black text, meant
 * for a dark shirt, could only be uploaded again). Nothing to ask the server:
 * the sheet saves useBgRemoved from bgRemovedUrl, and the print file follows.
 */
export function restoreGroupBackground(
  group: ImageGroup,
  updateGroup: (groupId: string, updates: Partial<EditorImage>) => void,
) {
  updateGroup(group.groupId, { bgRemovedUrl: undefined, keepBackground: true });
  showToast("Bakgrunden är tillbaka och trycks som en ruta runt motivet.", "success");
}

/**
 * A pixelated or stair-stepped logo traced into clean shapes on the
 * server, for the largest size it is placed at. Nothing changes yet: the
 * customer compares first. Throws with a message to show (a photo is refused).
 */
export async function sharpenGroup(group: ImageGroup, withoutWhite = false): Promise<SharpenedDesign> {
  const image = group.master;
  const longSideMm = Math.max(...group.members.map((m) => Math.max(m.displayWidth, m.displayHeight)));
  return sharpenDesign(image.dbId || image.id, Boolean(image.bgRemovedUrl), longSideMm, withoutWhite);
}

/** Put the sharp logo in place of the design, on every copy, at the same size. */
export function placeSharpened(
  group: ImageGroup,
  result: SharpenedDesign,
  updateGroup: (groupId: string, updates: Partial<EditorImage>) => void,
) {
  const base = getAppProxyUrl();
  updateGroup(group.groupId, {
    dbId: result.id,
    filename: result.filename,
    originalUrl: result.originalUrl.startsWith("/") ? base + result.originalUrl : result.originalUrl,
    thumbnailUrl: result.thumbnailUrl,
    widthPx: result.width,
    heightPx: result.height,
    dpiX: 300,
    dpiY: 300,
    // The traced logo is already on transparency; nothing else to print.
    bgRemoved: true,
    bgRemovedUrl: undefined,
    hasWhiteBackground: false,
    backgroundColor: undefined,
    vector: false,
  });
  showToast("Loggan är skarp nu, på alla kopior.", "success");
}

/**
 * Cut the empty margin off a design, on every copy. Throws when it fails.
 *
 * The motif keeps the size it has on the sheet and only the margin goes.
 * The cut file is a row of its own, which the sheet saves and prints from:
 * the old way changed the picture on screen but printed the uncut file,
 * squeezed into the cut one's size.
 */
export async function cropGroup(
  group: ImageGroup,
  updateGroup: (groupId: string, updates: Partial<EditorImage>) => void,
) {
  const { dbId, id, bgRemovedUrl, displayWidth, displayHeight } = group.master;
  const result = await cropDesign(dbId || id, Boolean(bgRemovedUrl), Math.max(displayWidth, displayHeight));
  if (!result) {
    showToast("Motivet har ingen tom kant att beskära.", "info");
    return;
  }
  // As it is now: the size may have been changed meanwhile, or the design removed.
  const now = groupImages(useEditorStore.getState().images).find((g) => g.groupId === group.groupId)?.master;
  if (!now) return;
  const base = getAppProxyUrl();
  const absolute = (url: string) => (url.startsWith("/") ? base + url : url);
  const size = {
    displayWidth: now.displayWidth * result.keptWidth,
    displayHeight: now.displayHeight * result.keptHeight,
  };
  updateGroup(group.groupId, {
    dbId: result.id,
    filename: result.filename,
    originalUrl: absolute(result.originalUrl),
    thumbnailUrl: absolute(result.thumbnailUrl),
    bgRemovedUrl: result.bgRemovedUrl ? absolute(result.bgRemovedUrl) : undefined,
    widthPx: result.width,
    heightPx: result.height,
    dpiX: result.dpi,
    dpiY: result.dpi,
    // A picture from here on, also when it came from a vector.
    vector: false,
    ...size,
  });
  showToast(`Kanten är borta. Motivet är ${cmText(size.displayWidth)} × ${cmText(size.displayHeight)} cm.`, "success");
}

function GroupItem({
  group,
  isSelected,
  hasOverlap,
  isOutside,
}: {
  group: ImageGroup;
  isSelected: boolean;
  hasOverlap: boolean;
  isOutside: boolean;
}) {
  const {
    images,
    sheetSize,
    gapMm,
    selectImage,
    removeGroup,
    updateGroup,
    setGroupCount,
    autoFillGroup,
    resizeImage,
  } = useEditorStore();

  const image = group.master;
  const [isRemovingBg, setIsRemovingBg] = useState(false);
  const [sharpening, setSharpening] = useState(false);
  const [sharpened, setSharpened] = useState<SharpenedDesign | null>(null);
  const [aspectLocked, setAspectLocked] = useState(true);
  const [addingSize, setAddingSize] = useState(false);
  // A half-filled "another size" closes with the row, not reopens with it.
  useEffect(() => {
    if (!isSelected) setAddingSize(false);
  }, [isSelected]);

  // A vector is drawn again at its print size: no DPI to show or warn about.
  const vector = isVectorDesign(image);
  const dpi = calculateDisplayDpi(image.widthPx, image.displayWidth);
  const dpiLevel = vector ? "optimal" : getDpiLevel(dpi);
  const dpiColor = DPI_LEVEL_COLORS[dpiLevel];
  const ratio = image.widthPx / image.heightPx;

  // How many more copies would fit in the space left over.
  const roomLeft = useMemo(() => {
    if (!isSelected) return 0;
    const bbox = imageBbox({ ...image, positionX: 0, positionY: 0 });
    const blockers = images
      .filter((i) => i.placed && !group.members.some((m) => m.id === i.id))
      .map(imageBbox);
    return Math.max(
      0,
      freeCapacityFor(bbox.w, bbox.h, sheetSize, gapMm, blockers) - group.count,
    );
  }, [isSelected, image, images, group, sheetSize, gapMm]);

  const handleRemoveBg = async () => {
    setIsRemovingBg(true);
    try {
      await removeGroupBackground(group, updateGroup);
    } catch {
      alert("Bakgrundsbortagning misslyckades");
    } finally {
      setIsRemovingBg(false);
    }
  };

  const handleSharpen = async () => {
    setSharpening(true);
    try {
      setSharpened(await sharpenGroup(group));
    } catch (error) {
      showToast((error as Error).message, "error");
    } finally {
      setSharpening(false);
    }
  };

  const applySharpened = (result: SharpenedDesign) => {
    placeSharpened(group, result, updateGroup);
    setSharpened(null);
  };

  const handleWidthChange = (val: string) => {
    const w = parseFloat(val.replace(",", ".")) * 10;
    if (isNaN(w) || w <= 0) return;
    resizeImage(image.id, w, aspectLocked ? w / ratio : image.displayHeight, aspectLocked);
  };

  const handleHeightChange = (val: string) => {
    const h = parseFloat(val.replace(",", ".")) * 10;
    if (isNaN(h) || h <= 0) return;
    resizeImage(image.id, aspectLocked ? h * ratio : image.displayWidth, h, aspectLocked);
  };

  const borderColor = hasOverlap || isOutside
    ? theme.danger
    : isSelected
      ? theme.accent
      : theme.border;

  return (
    <div
      onClick={() => selectImage(image.id)}
      style={{
        padding: 10,
        borderRadius: theme.radiusSm,
        border: `1px solid ${borderColor}`,
        background: isSelected ? "rgba(220,47,60,0.03)" : theme.bgCard,
        cursor: "pointer",
        transition: "all 0.15s",
        boxShadow: isSelected ? `0 0 0 1px ${theme.accent}` : "none",
      }}
    >
      {/* Top row: thumbnail + info + actions */}
      <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <Thumbnail image={image} count={group.count} />

        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <p
              style={{
                margin: 0,
                fontSize: 12.5,
                fontWeight: 600,
                fontFamily: theme.fontFamily,
                color: theme.text,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                flex: 1,
              }}
            >
              {image.filename}
            </p>
            <button
              onClick={(e) => {
                e.stopPropagation();
                setGroupCount(group.groupId, group.count + 1);
              }}
              title="Lägg till en kopia"
              style={S.iconBtn}
            >
              +
            </button>
            <button
              onClick={(e) => {
                e.stopPropagation();
                removeGroup(group.groupId);
              }}
              title="Ta bort designen och alla dess kopior"
              style={S.removeBtn}
            >
              ×
            </button>
          </div>

          <div
            style={{
              display: "flex",
              gap: 6,
              marginTop: 4,
              alignItems: "center",
              flexWrap: "wrap",
            }}
          >
            <span
              style={{
                fontSize: 11,
                padding: "2px 6px",
                borderRadius: 4,
                background: dpiColor + "15",
                color: dpiColor,
                fontWeight: 600,
              }}
              title={vector ? "Vektor: trycks skarpt i alla storlekar" : `${DPI_LEVEL_LABELS[dpiLevel]} upplösning för DTF-tryck`}
            >
              {vector ? "Vektor" : `${dpi} DPI`}
            </span>
            <span style={{ fontSize: 11, color: theme.textDim }}>
              {cmText(image.displayWidth)} × {cmText(image.displayHeight)} cm
            </span>
            {(dpiLevel === "bad" || dpiLevel === "low") && (
              <span style={{ fontSize: 11, color: dpiColor, fontWeight: 600 }}>
                {DPI_LEVEL_LABELS[dpiLevel]}
              </span>
            )}
            {(dpiLevel === "bad" || dpiLevel === "low") && !image.text && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  void handleSharpen();
                }}
                disabled={sharpening}
                title="Vi ritar om loggan med rena kanter, så den blir skarp i alla storlekar"
                style={{
                  padding: "2px 7px",
                  border: "none",
                  borderRadius: 4,
                  background: theme.accent,
                  color: "#fff",
                  fontSize: 11,
                  fontWeight: 600,
                  fontFamily: theme.fontFamily,
                  cursor: sharpening ? "wait" : "pointer",
                }}
              >
                {sharpening ? "Gör skarp…" : "Gör skarp"}
              </button>
            )}
            {group.count > 1 && (
              <span style={{ fontSize: 11, fontWeight: 700, color: theme.accent }}>
                ×{group.count}
              </span>
            )}
          </div>
        </div>
      </div>

      {(hasOverlap || isOutside) && (
        <p style={S.rowAlert}>
          {hasOverlap
            ? "⚠ Ligger ovanpå ett annat motiv"
            : "⚠ Ligger utanför tryckytan"}
          . Klicka på "Ordna om arket".
        </p>
      )}

      {!vector && !image.text && isPhoneScreenshot(image.widthPx, image.heightPx) && (
        <p style={S.rowAlert}>
          ⚠ Ser ut som en skärmdump från mobilen. Hela skärmen trycks med, även klockan och sökfältet. Beskär bilden i
          mobilen och ladda upp den igen.
        </p>
      )}

      {/* Expanded controls when selected */}
      {isSelected && (
        <div
          style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 8 }}
          onClick={(e) => e.stopPropagation()}
        >
          {/* Size row */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr auto",
              gap: 6,
              alignItems: "end",
            }}
          >
            <NumberField
              label="Bredd (cm)"
              value={(image.displayWidth / 10).toFixed(1)}
              onChange={handleWidthChange}
            />
            <NumberField
              label="Höjd (cm)"
              value={(image.displayHeight / 10).toFixed(1)}
              onChange={handleHeightChange}
            />
            <button
              onClick={() => setAspectLocked(!aspectLocked)}
              title={aspectLocked ? "Lås upp proportioner" : "Lås proportioner"}
              style={{
                width: 34,
                height: 34,
                border: `1px solid ${theme.border}`,
                borderRadius: 6,
                background: aspectLocked ? theme.accentBg : "transparent",
                color: aspectLocked ? theme.accent : theme.textDim,
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
              >
                {aspectLocked ? (
                  <>
                    <rect x="3" y="11" width="18" height="11" rx="2" />
                    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                  </>
                ) : (
                  <>
                    <rect x="3" y="11" width="18" height="11" rx="2" />
                    <path d="M7 11V7a5 5 0 0 1 9.9-1" />
                  </>
                )}
              </svg>
            </button>
          </div>

          {/* The same design at another size, as a design of its own:
              the fields above change every copy of this one. */}
          {addingSize ? (
            <AddSizeForm group={group} onClose={() => setAddingSize(false)} />
          ) : (
            <button onClick={() => setAddingSize(true)} style={S.addSize}>
              + {ADD_SIZE_LABEL}
            </button>
          )}

          {/* Count */}
          <div>
            <label style={S.label}>Antal på arket</label>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <button
                onClick={() => setGroupCount(group.groupId, group.count - 1)}
                disabled={group.count <= 1}
                style={{
                  ...S.stepBtn,
                  opacity: group.count <= 1 ? 0.4 : 1,
                  cursor: group.count <= 1 ? "not-allowed" : "pointer",
                }}
              >
                −
              </button>
              <NumberInput
                value={group.count}
                min={1}
                max={MAX_COPIES}
                ariaLabel="Antal på arket"
                onCommit={(n) => setGroupCount(group.groupId, n)}
                style={{ ...S.input, textAlign: "center", flex: 1 }}
              />
              <button
                onClick={() => setGroupCount(group.groupId, group.count + 1)}
                style={S.stepBtn}
              >
                +
              </button>
            </div>
            {roomLeft > 0 && (
              <p style={S.roomHint}>
                {roomLeft} till ryms på arket utan att det kostar mer.
              </p>
            )}
          </div>

          {/* Actions */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4 }}>
            <ActionButton
              label={roomLeft > 0 ? `Fyll (+${roomLeft})` : "Fyll arket"}
              onClick={() => autoFillGroup(group.groupId)}
              disabled={roomLeft <= 0}
            />
            <ActionButton
              label={image.rotation === 0 ? "Rotera" : `${image.rotation}°`}
              onClick={() =>
                updateGroup(group.groupId, {
                  rotation: (image.rotation + 90) % 360,
                })
              }
            />
            {image.bgRemovedUrl ? (
              <ActionButton
                label="Återställ BG"
                onClick={() => restoreGroupBackground(group, updateGroup)}
              />
            ) : (
              <ActionButton
                label={isRemovingBg ? "Tar bort…" : "Ta bort BG"}
                onClick={handleRemoveBg}
                disabled={isRemovingBg}
              />
            )}
            {!vector && !image.text && (
              <ActionButton
                label={sharpening ? "Gör skarp…" : "Gör loggan skarp"}
                onClick={() => void handleSharpen()}
                disabled={sharpening}
              />
            )}
            <ActionButton
              label="Beskär"
              onClick={async () => {
                try {
                  await cropGroup(group, updateGroup);
                } catch {
                  alert("Beskärning misslyckades");
                }
              }}
            />
          </div>

          {image.keepBackground && !image.bgRemovedUrl && (
            <div style={{ fontSize: 11, color: theme.textMuted }}>
              Bakgrunden trycks som en ruta runt motivet.
            </div>
          )}
          {image.hasWhiteBackground && !image.bgRemovedUrl && !image.keepBackground && !sharpened && (
            <div
              style={{
                padding: "5px 8px",
                borderRadius: 4,
                background: theme.warningBg,
                fontSize: 11,
                color: theme.warning,
              }}
            >
              ⚠ Bilden har vit bakgrund, och den trycks som vit film. Klicka på "Ta
              bort bakgrund".
            </div>
          )}
        </div>
      )}
      {sharpened && (
        <SharpenCompare
          before={image.bgRemovedUrl || image.thumbnailUrl}
          after={sharpened}
          withoutWhite={() => sharpenGroup(group, true)}
          onUse={applySharpened}
          onKeep={() => setSharpened(null)}
        />
      )}
    </div>
  );
}

/**
 * The traced logo next to the one the customer uploaded, before anything
 * changes. Tracing redraws the shapes, so the customer chooses.
 *
 * White left in the holes of a one-colour logo prints as white film on a
 * coloured garment. Some want it, so it is offered here and never taken out
 * by itself; the By Size page asks the same.
 */
export function SharpenCompare({
  before,
  after,
  withoutWhite,
  onUse,
  onKeep,
}: {
  before: string;
  after: SharpenedDesign;
  withoutWhite: () => Promise<SharpenedDesign>;
  onUse: (design: SharpenedDesign) => void;
  onKeep: () => void;
}) {
  const [cleared, setCleared] = useState<SharpenedDesign | null>(null);
  const [clearing, setClearing] = useState(false);
  const shown = cleared ?? after;
  const offer = Boolean(after.whiteInside) && !cleared;
  const clearWhite = async () => {
    setClearing(true);
    try {
      setCleared(await withoutWhite());
    } catch (error) {
      showToast((error as Error).message, "error");
    } finally {
      setClearing(false);
    }
  };
  // White holes vanish against the light checks, before and after alike.
  const checks = after.whiteInside
    ? "repeating-conic-gradient(#9aa3ad 0% 25%, #b4bbc4 0% 50%) 50% / 14px 14px"
    : "repeating-conic-gradient(#d5d9de 0% 25%, #eef0f2 0% 50%) 50% / 14px 14px";
  const button = (label: string, onClick: () => void, primary = false) => (
    <button
      onClick={onClick}
      disabled={clearing}
      style={{
        padding: "9px 14px",
        border: primary ? "none" : `1px solid ${theme.border}`,
        borderRadius: 8,
        background: primary ? theme.accent : "transparent",
        color: primary ? "#fff" : theme.text,
        fontSize: 13,
        fontWeight: primary ? 600 : 400,
        fontFamily: theme.fontFamily,
        cursor: clearing ? "wait" : "pointer",
      }}
    >
      {label}
    </button>
  );
  const picture = (url: string, label: string) => (
    <div style={{ flex: 1, minWidth: 0 }}>
      <p style={{ margin: "0 0 6px", fontSize: 12, fontWeight: 600, color: theme.textDim }}>{label}</p>
      <div style={{ background: checks, borderRadius: 8, height: 220, display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
        <img src={url} alt="" style={{ maxWidth: "100%", maxHeight: "100%", display: "block" }} />
      </div>
    </div>
  );
  return (
    <div
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onKeep();
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 60,
        background: "rgba(0,0,0,0.45)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
        cursor: "default",
      }}
    >
      <div
        style={{
          width: "min(640px, 100%)",
          background: theme.bgCard,
          borderRadius: theme.radius,
          padding: 20,
          fontFamily: theme.fontFamily,
          boxShadow: "0 12px 40px rgba(0,0,0,0.25)",
        }}
      >
        <h3 style={{ margin: "0 0 4px", fontSize: 16, color: theme.text }}>Vill du använda den skarpa loggan?</h3>
        <p style={{ margin: "0 0 14px", fontSize: 12.5, color: theme.textDim, lineHeight: 1.45 }}>
          {cleared ? (
            "Nu är allt vitt borttaget, även inuti motivet. Där syns plaggets färg i stället. Kontrollera att inget i motivet försvann."
          ) : (
            <>
              Vi har ritat om loggan med rena kanter
              {after.colors.length > 0 ? ` i ${after.colors.length} ${after.colors.length === 1 ? "färg" : "färger"}` : ""}, så
              den blir skarp i alla storlekar. Jämför och kontrollera att allt är med.
            </>
          )}
        </p>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          {picture(before, "Din fil")}
          {picture(shown.thumbnailUrl, cleared ? "Skarp, utan vitt" : "Skarp")}
        </div>
        {offer && (
          <p
            style={{
              margin: "14px 0 0",
              padding: "8px 10px",
              borderRadius: 8,
              background: theme.warningBg,
              fontSize: 12.5,
              lineHeight: 1.45,
              color: theme.text,
            }}
          >
            Det finns vitt kvar inuti motivet, till exempel i bokstäver eller blad, och det trycks också. Ska vi ta bort det?
          </p>
        )}
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 16, flexWrap: "wrap" }}>
          {button("Behåll min fil", onKeep)}
          {button(offer ? "Använd ändå" : "Använd den skarpa", () => onUse(shown), !offer)}
          {offer && button(clearing ? "Tar bort…" : "Ta bort vitt även inuti", () => void clearWhite(), true)}
        </div>
      </div>
    </div>
  );
}

function Thumbnail({ image, count }: { image: EditorImage; count: number }) {
  return (
    <div
      style={{
        width: 44,
        height: 44,
        borderRadius: 6,
        overflow: "hidden",
        flexShrink: 0,
        // Checks, so a white design shows (on plain grey it disappeared).
        background: "repeating-conic-gradient(#d5d9de 0% 25%, #eef0f2 0% 50%) 50% / 10px 10px",
        position: "relative",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <img
        src={image.bgRemovedUrl || image.thumbnailUrl}
        alt={image.filename}
        style={{ width: "100%", height: "100%", objectFit: "contain" }}
        onError={(e) => {
          const el = e.target as HTMLImageElement;
          el.style.display = "none";
          const ext = image.filename.split(".").pop()?.toUpperCase() || "?";
          const parent = el.parentElement;
          if (parent && !parent.querySelector(".gs-file-icon")) {
            const icon = document.createElement("div");
            icon.className = "gs-file-icon";
            icon.style.cssText =
              "width:100%;height:100%;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:2px;";
            icon.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="${theme.textDim}" stroke-width="1.5"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg><span style="font-size:8px;font-weight:600;color:${theme.textDim}">${ext}</span>`;
            parent.appendChild(icon);
          }
        }}
      />
      {count > 1 && (
        <span
          style={{
            position: "absolute",
            bottom: 0,
            right: 0,
            padding: "0 4px",
            borderTopLeftRadius: 4,
            background: theme.accent,
            color: "#fff",
            fontSize: 9,
            fontWeight: 700,
          }}
        >
          {count}
        </span>
      )}
    </div>
  );
}

function NumberField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (val: string) => void;
}) {
  return (
    <div style={{ minWidth: 0 }}>
      <label style={S.label}>{label}</label>
      {/* inputMode=decimal keeps the native spinners away — they used to
          overlap the value and render "10,0" as "10,C" in the sidebar. */}
      <input
        type="text"
        inputMode="decimal"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        style={S.input}
      />
    </div>
  );
}

function ActionButton({
  label,
  onClick,
  disabled,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      style={{
        padding: "7px 6px",
        border: `1px solid ${theme.border}`,
        borderRadius: 6,
        background: theme.bgCard,
        color: disabled ? theme.textDim : theme.text,
        fontSize: 11.5,
        fontFamily: theme.fontFamily,
        fontWeight: 500,
        cursor: disabled ? "not-allowed" : "pointer",
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
      }}
    >
      {label}
    </button>
  );
}

const S: Record<string, React.CSSProperties> = {
  label: {
    fontSize: 11,
    color: theme.textDim,
    display: "block",
    marginBottom: 2,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  input: {
    width: "100%",
    padding: "7px 8px",
    border: `1px solid ${theme.border}`,
    borderRadius: 6,
    fontSize: 13,
    fontFamily: theme.fontFamily,
    background: theme.bgInput,
    color: theme.text,
    boxSizing: "border-box",
  },
  iconBtn: {
    width: 24,
    height: 24,
    border: `1px solid ${theme.border}`,
    borderRadius: 6,
    background: theme.bgCard,
    color: theme.accent,
    cursor: "pointer",
    fontSize: 15,
    fontWeight: 600,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  removeBtn: {
    width: 24,
    height: 24,
    border: "none",
    borderRadius: 6,
    background: theme.dangerBg,
    color: theme.danger,
    cursor: "pointer",
    fontSize: 13,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  stepBtn: {
    width: 34,
    height: 34,
    border: `1px solid ${theme.border}`,
    borderRadius: 6,
    background: theme.bgCard,
    color: theme.text,
    fontSize: 16,
    lineHeight: 1,
    flexShrink: 0,
  },
  addSize: {
    padding: "7px 8px",
    border: `1px dashed ${theme.borderHover}`,
    borderRadius: 6,
    background: "transparent",
    color: theme.text,
    fontSize: 11.5,
    fontWeight: 600,
    fontFamily: theme.fontFamily,
    cursor: "pointer",
    textAlign: "left",
  },
  roomHint: {
    margin: "4px 0 0",
    fontSize: 11,
    color: theme.success,
  },
  rowAlert: {
    margin: "6px 0 0",
    padding: "5px 8px",
    borderRadius: 4,
    background: theme.dangerBg,
    color: theme.danger,
    fontSize: 11,
  },
};
