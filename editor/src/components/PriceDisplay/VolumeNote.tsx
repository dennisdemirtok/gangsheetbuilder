import { metreText, volumeStatus } from "../../services/volumeTiers";
import { theme } from "../../styles/theme";

/**
 * The volume price, told where the customer decides: above "Lägg i varukorg"
 * in the builder and in the ready-sheet dialog. The button and the total
 * stay at the ordinary price, because that is what goes in the cart; the
 * discount comes off there. Without this line a customer ordering 50 m saw
 * 10 000 kr and never heard it would be 7 500.
 *
 * - below the first step: the steps, and once within reach how much more
 *   film reaches the next one
 * - on a step: what it takes off, and the next step if there is one
 */
export function VolumeNote({ metres, sheetsTotal }: { metres: number; sheetsTotal: number | null }) {
  const status = volumeStatus(metres, sheetsTotal);
  if (!status || metres <= 0) return null;
  const { tiers, current, next, saving } = status;

  if (current) {
    return (
      <div role="status" style={{ ...S.box, ...S.reached }}>
        <div>
          <strong>Mängdpris {current.pricePerM} kr/m.</strong>{" "}
          {saving > 0 ? `${saving.toLocaleString("sv-SE")} kr dras av i varukorgen.` : "Dras av i varukorgen."}
        </div>
        {next && (
          <div style={S.small}>
            Från {next.fromM} m: {next.pricePerM} kr/m. Du har {metreText(metres)}.
          </div>
        )}
      </div>
    );
  }

  // Close enough to the first step that a few more metres are worth saying.
  const first = tiers[0];
  const missing = first.fromM - metres;
  const near = metres >= first.fromM * 0.6;
  return (
    <div style={{ ...S.box, ...S.quiet }}>
      <div>
        Mängdpris: {tiers.map((t) => `${t.pricePerM} kr/m från ${t.fromM} m`).join(", ")}.
      </div>
      {near && (
        <div style={S.small}>
          {metreText(missing)} till ger {first.pricePerM} kr/m på alla ark. Rabatten räknas på hela varukorgen.
        </div>
      )}
    </div>
  );
}

const S: Record<string, React.CSSProperties> = {
  box: {
    display: "flex",
    flexDirection: "column",
    gap: 4,
    padding: "8px 12px",
    borderRadius: theme.radiusSm,
    fontSize: theme.fontSize.labelMd,
    lineHeight: 1.4,
    color: theme.text,
  },
  reached: {
    background: theme.successBg,
    border: `1px solid ${theme.success}40`,
  },
  quiet: {
    background: theme.bgCard,
    border: `1px solid ${theme.border}`,
    color: theme.textMuted,
  },
  small: {
    fontSize: theme.fontSize.labelSm,
    color: theme.textMuted,
  },
};
